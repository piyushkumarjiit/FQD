import { createHash, randomBytes } from 'node:crypto';
import type { AccountCredentials, ProviderType, UsageSnapshot } from '../../src/models/types';
import { parseManualInput } from '../../src/services/curlParser';
import { parseAuthCode } from '../../src/services/oauth/authCode';
import { buildAntigravityAuthorizeUrl, exchangeAntigravityCode } from '../../src/services/oauth/antigravityOAuth';
import { buildChatGPTAuthorizeUrl, exchangeChatGPTCode } from '../../src/services/oauth/chatgptOAuth';
import { buildClaudeAuthorizeUrl, exchangeClaudeCode } from '../../src/services/oauth/claudeOAuth';
import { bindingBucket, mergeWithPrevious } from '../../src/services/providers/common';
import { getProvider } from '../../src/services/providers';
import type { ProviderFetchResult, UsageProvider } from '../../src/services/providers/UsageProvider';
import { PROVIDER_NAMES } from '../../src/constants/theme';
import { notify } from './notify';
import { ServerAccount, Store } from './store';
import { circuitBreakers } from './cpaTripwireEngine';
import { holdOwner } from './cpaHoldState';
import { DEFAULT_STATUS_LEVELS, type StatusLevels } from '../../src/constants/statusLevels';

const b64url = (buf: Buffer) => buf.toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

interface PendingLogin {
  provider: ProviderType;
  verifier: string;
  state: string;
  accountId?: string;
  createdAt: number;
}

export type ConnectResult = { ok: true; account: ServerAccount } | { ok: false; error: string };

export class Tracker {
  private pending = new Map<string, PendingLogin>();
  private inFlight = new Map<string, Promise<void>>();
  private inFlightSyncAll: Promise<void> | null = null;
  private queuedForcedSync: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private onSyncAllCallbacks: Array<() => void | Promise<void>> = [];
  private onSyncedCallbacks: Array<(accountId: string) => void | Promise<void>> = [];
  private reactive429Handler?: (accountId: string) => Promise<void> | void;
  private cpaUsageCollector?: { isHealthy(): boolean };
  private idleSkipConfirmedAt = new Map<string, number>();

  lastSyncAllAt: string | null = null;
  cpaJitterEnabled: boolean = true;
  cpaJitterMaxMs?: number;
  cpaInterAccountDelayMinMs: number = 2000;
  cpaInterAccountDelayMaxMs: number = 5000;

  constructor(private store: Store, private cpaProvider?: UsageProvider) {}

  /** Tight / exhausted levels for an account; wired to the active policy at startup. */
  private statusLevelsFor: (accountId: string) => StatusLevels = () => DEFAULT_STATUS_LEVELS.pro;
  private shouldSuppressTightAlert: (accountId: string) => boolean = () => false;

  setStatusLevels(fn: (accountId: string) => StatusLevels): void {
    this.statusLevelsFor = fn;
  }

  setSuppressTightAlert(fn: (accountId: string) => boolean): void {
    this.shouldSuppressTightAlert = fn;
  }

  onSyncAll(cb: () => void | Promise<void>): void {
    this.onSyncAllCallbacks.push(cb);
  }

  onSynced(cb: (accountId: string) => void | Promise<void>): void {
    this.onSyncedCallbacks.push(cb);
  }

  setReactive429Handler(handler: (accountId: string) => Promise<void> | void): void {
    this.reactive429Handler = handler;
  }

  triggerReactive429(accountId: string): Promise<void> | void {
    circuitBreakers.recordError(accountId, '429');
    if (this.reactive429Handler) {
      return this.reactive429Handler(accountId);
    }
  }

  setCpaProvider(provider: UsageProvider): void {
    this.cpaProvider = provider;
  }

  getCpaProvider(): UsageProvider | undefined {
    return this.cpaProvider;
  }

  setCpaUsageCollector(collector: { isHealthy(): boolean }): void {
    this.cpaUsageCollector = collector;
  }

  getIdleSkipConfirmedAt(): Map<string, number> {
    return this.idleSkipConfirmedAt;
  }

  /* ---------------- Polling ---------------- */

  isPollingPaused(): boolean {
    const mode = this.store.getSetting('polling_mode');
    if (mode === 'manual') return true;
    const raw = this.store.getSetting('interval_min');
    if (raw !== null && Number(raw) === 0) return true;
    return false;
  }

  intervalMin(): number {
    const raw = Number(this.store.getSetting('interval_min'));
    const fallback = Number(process.env.POLL_INTERVAL_MIN) || 15;
    const val = Number.isFinite(raw) && raw > 0 ? raw : fallback;
    return Math.max(5, Math.min(120, Math.round(val)));
  }

  setIntervalMin(min: number): void {
    if (typeof min === 'number' && Number.isFinite(min) && min === 0) {
      // Preserve existing interval_min when switching to manual via interval 0
      if (this.store.getSetting('interval_min') === '0' || !this.store.getSetting('interval_min')) {
        this.store.setSetting('interval_min', String(this.intervalMin()));
      }
      this.store.setSetting('polling_mode', 'manual');
    } else {
      const safeMin = typeof min === 'number' && Number.isFinite(min) ? min : 5;
      const clamped = Math.max(5, Math.min(120, Math.round(safeMin)));
      this.store.setSetting('interval_min', String(clamped));
      this.store.setSetting('polling_mode', 'auto');
    }
    this.start();
  }

  setPollingMode(mode: 'auto' | 'manual'): void {
    if (mode === 'manual') {
      // Migrate legacy interval_min='0' without losing saved interval
      if (this.store.getSetting('interval_min') === '0' || !this.store.getSetting('interval_min')) {
        this.store.setSetting('interval_min', String(this.intervalMin()));
      }
      this.store.setSetting('polling_mode', 'manual');
    } else {
      this.store.setSetting('polling_mode', 'auto');
      if (this.store.getSetting('interval_min') === '0' || !this.store.getSetting('interval_min')) {
        this.store.setSetting('interval_min', String(this.intervalMin()));
      }
    }
    this.start();
  }

  start(): void {
    this.stop();
    if (!this.isPollingPaused()) {
      this.scheduleNextSync();
      this.syncAll().catch(() => {});
    }
    // Keep roughly 13 months of history and 90 days of local_usage
    this.store.pruneHistory(Date.now() - 400 * 86400 * 1000);
    this.store.pruneLocalUsage(Date.now() - 90 * 86400 * 1000);
  }

  /** Stops the polling timer (shutdown); in-flight syncs are left to finish or be cut by the hard timeout. */
  stop(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleNextSync(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.isPollingPaused()) {
      return;
    }
    const baseMs = this.intervalMin() * 60 * 1000;
    if (baseMs <= 0) return;
    let intervalMs = baseMs;
    if (this.cpaJitterEnabled) {
      // ±20-30% jitter: random factor between 0.70 and 1.30
      const jitterFactor = 0.70 + Math.random() * 0.60;
      intervalMs = Math.round(baseMs * jitterFactor);
    }
    this.timer = setTimeout(async () => {
      try {
        await this.syncAll();
      } catch (err) {
        console.error('[tracker] syncAll failed during scheduled cycle:', err);
      } finally {
        this.scheduleNextSync();
      }
    }, intervalMs);
    this.timer?.unref?.();
  }

  private activeProbeCount = 0;
  private probeQueue: Array<() => void> = [];
  static readonly GLOBAL_CONCURRENCY_CAP = 2;

  private async acquireProbeSlot(): Promise<() => void> {
    if (this.activeProbeCount < Tracker.GLOBAL_CONCURRENCY_CAP) {
      this.activeProbeCount++;
      let released = false;
      return () => {
        if (!released) {
          released = true;
          this.releaseProbeSlot();
        }
      };
    }
    return new Promise<() => void>((resolve) => {
      this.probeQueue.push(() => {
        let released = false;
        resolve(() => {
          if (!released) {
            released = true;
            this.releaseProbeSlot();
          }
        });
      });
    });
  }

  private releaseProbeSlot(): void {
    const next = this.probeQueue.shift();
    if (next) {
      next();
    } else {
      this.activeProbeCount = Math.max(0, this.activeProbeCount - 1);
    }
  }

  syncAll(force = false): Promise<void> {
    if (!force && this.isPollingPaused()) {
      return Promise.resolve();
    }
    if (this.inFlightSyncAll) {
      if (!force) return this.inFlightSyncAll;
      if (!this.queuedForcedSync) {
        this.queuedForcedSync = this.inFlightSyncAll
          .catch(() => {})
          .then(() => {
            this.queuedForcedSync = null;
            return this.syncAll(true);
          });
      }
      return this.queuedForcedSync;
    }
    this.inFlightSyncAll = this.doSyncAll(force).finally(() => {
      this.inFlightSyncAll = null;
    });
    return this.inFlightSyncAll;
  }

  private inferProviderFromModel(model: string): string | null {
    const m = model.toLowerCase();
    if (m.includes('claude') || m.includes('opus') || m.includes('sonnet') || m.includes('haiku')) return 'claude';
    if (m.includes('gpt') || m.includes('codex') || /\bo[134]\b/.test(m)) return 'chatgpt';
    if (m.includes('gemini')) return 'gemini';
    if (m.includes('antigravity') || m.includes('agy')) return 'antigravity';
    return null;
  }

  private async doSyncAll(force = false): Promise<void> {
    const now = Date.now();
    const useActiveOnly =
      !force &&
      this.store.getCpaActiveOnlyPolling() &&
      Boolean(this.cpaUsageCollector?.isHealthy());

    let recentCpaByEmailProvider: Map<string, Set<string>> | null = null;
    let recentLocalEmails: Set<string> | null = null;
    if (useActiveOnly) {
      const windowMs = this.store.getCpaActiveWindowMin() * 60_000;
      const sinceMs = now - windowMs;
      recentCpaByEmailProvider = new Map();
      for (const row of this.store.getRecentCpaActivity(sinceMs)) {
        const email = row.email.toLowerCase();
        let set = recentCpaByEmailProvider.get(email);
        if (!set) {
          set = new Set();
          recentCpaByEmailProvider.set(email, set);
        }
        const inferred = this.inferProviderFromModel(row.model);
        set.add(inferred ?? '*');
      }
      recentLocalEmails = this.store.getRecentLocalUsageEmails(sinceMs);
    }

    const MAX_IDLE_SKIP_MS = 6 * 3600_000;
    const accounts = this.store.listAccounts().filter((a) => a.isActive);
    const eligibleAccounts = accounts.filter((a) => {
      if (a.readOnly) return false;
      if (a.lastStatus === 'quarantined') return false;
      const creds = this.store.getCredentials(a.id);
      if (creds?.authType === 'local_linux') return false;
      if (creds?.quarantined || creds?.cpaRisk === 'suspended') return false;

      // Never poll accounts with active manual holds (airgap or quarantine)
      const manualHold = this.store.getManualHold(a.id);
      if (manualHold) return false;

      if (creds?.authType === 'cpa') {
        const link = this.store.getCpaLink(a.id);
        if (link && link.state === 'unlinked') return false;
        if (creds.cpaStatus === 'disabled') {
          const owner = holdOwner(this.store, a.id);
          // Only FQD's automated reset-probe may poll disabled accounts, never external or operator holds
          if (owner !== 'fqd') return false;
        }
        if (useActiveOnly && recentCpaByEmailProvider && a.email) {
          const lastSyncMs = a.lastSyncAt ? Date.parse(a.lastSyncAt) : 0;
          const withinMaxSkip = Number.isFinite(lastSyncMs) && lastSyncMs > 0 && now - lastSyncMs < MAX_IDLE_SKIP_MS;
          const resetElapsed = (a.latestSnapshot?.buckets || []).some((b) => {
            if (!b.resetsAt) return false;
            const rMs = Date.parse(b.resetsAt);
            return Number.isFinite(rMs) && rMs <= now && rMs > lastSyncMs;
          });
          if (withinMaxSkip && !resetElapsed) {
            const emailLower = a.email.toLowerCase();
            const activeProviders = recentCpaByEmailProvider.get(emailLower);
            const isCpaActive = Boolean(activeProviders && (activeProviders.has('*') || activeProviders.has(a.providerType)));
            const isLocalActive = Boolean(recentLocalEmails?.has(emailLower));
            if (!isCpaActive && !isLocalActive) {
              this.idleSkipConfirmedAt.set(a.id, now);
              return false;
            }
          }
        }
      }
      this.idleSkipConfirmedAt.delete(a.id);
      return true;
    });

    for (let idx = 0; idx < eligibleAccounts.length; idx++) {
      const acc = eligibleAccounts[idx];
      if (this.cpaJitterEnabled && idx > 0) {
        // Slow random delay between accounts so quota probes never burst in a single wave
        const minDelay = this.cpaInterAccountDelayMinMs;
        const maxDelay = Math.max(minDelay, this.cpaInterAccountDelayMaxMs);
        const delay = Math.floor(Math.random() * (maxDelay - minDelay + 1)) + minDelay;
        if (delay > 0) {
          await new Promise((res) => setTimeout(res, delay));
        }
      }
      try {
        await this.sync(acc.id);
      } catch {
        // Handled inside sync()
      }
    }

    this.lastSyncAllAt = new Date().toISOString();

    for (const cb of this.onSyncAllCallbacks) {
      try {
        await cb();
      } catch (err) {
        console.error('[tracker] onSyncAll callback failed:', err);
      }
    }
  }

  /** One sync per account at a time — refresh tokens rotate and must not race. */
  sync(accountId: string, opts?: { recoveryProbe?: boolean }): Promise<void> {
    const running = this.inFlight.get(accountId);
    if (running) return running;
    const p = this.doSync(accountId, opts).finally(() => this.inFlight.delete(accountId));
    this.inFlight.set(accountId, p);
    return p;
  }

  private async doSync(accountId: string, opts?: { recoveryProbe?: boolean }): Promise<void> {
    const recoveryProbe = opts?.recoveryProbe === true;
    const account = this.store.getAccount(accountId);
    if (!account || account.readOnly) return;
    const creds = this.store.getCredentials(accountId) || {};
    if (creds.authType === 'local_linux') return;

    // Never poll accounts with active manual holds (airgap or quarantine) unless explicit one-shot recoveryProbe
    const manualHold = this.store.getManualHold(accountId);
    if (manualHold && !recoveryProbe) {
      return;
    }

    // Skip quota fetching if account is quarantined, suspended, disabled, or unlinked (unless explicit one-shot recoveryProbe)
    if (!recoveryProbe && (creds.quarantined || account.lastStatus === 'quarantined' || creds.cpaRisk === 'suspended')) {
      return;
    }

    // Delay token refresh / sync attempts until circuit breaker cooldown expires (unless explicit one-shot recoveryProbe)
    if (!recoveryProbe && circuitBreakers.isCooldownActive(accountId)) {
      return;
    }

    // For CPA accounts: skip quota fetch if link is unlinked or cpaStatus === 'disabled' unless FQD holds it
    if (creds.authType === 'cpa') {
      const link = this.store.getCpaLink(accountId);
      if (link && link.state === 'unlinked') {
        if (recoveryProbe) {
          throw new Error('Cannot probe unlinked CPA account.');
        }
        return;
      }
      if (creds.cpaStatus === 'disabled') {
        const owner = holdOwner(this.store, accountId);
        if (owner !== 'fqd') {
          if (recoveryProbe) {
            throw new Error('Cannot probe disabled CPA account without an FQD hold.');
          }
          return;
        }
      }
    }

    const provider =
      creds.authType === 'cpa' && this.cpaProvider
        ? this.cpaProvider
        : getProvider(account.providerType);

    const release = await this.acquireProbeSlot();
    let result: ProviderFetchResult;
    try {
      result = await provider.fetchUsage(accountId, creds, {
        allowDisabled: creds.cpaStatus === 'disabled',
      });
    } catch (err: any) {
      if (err?.status === 429 || err?.statusCode === 429) {
        circuitBreakers.recordError(accountId, '429');
        if (this.reactive429Handler) {
          Promise.resolve(this.reactive429Handler(accountId)).catch((hErr: unknown) => {
            console.error('[tracker] reactive429Handler failed:', hErr);
          });
        }
      }
      throw err;
    } finally {
      release();
    }

    if (result.snapshot.status === 'rate_limited') {
      circuitBreakers.recordError(accountId, '429');
      if (this.reactive429Handler) {
        Promise.resolve(this.reactive429Handler(accountId)).catch((hErr: unknown) => {
          console.error('[tracker] reactive429Handler failed:', hErr);
        });
      }
    }

    if (result.updatedCredentials || (recoveryProbe && result.snapshot.status === 'ok' && creds.quarantined)) {
      const existingCreds = this.store.getCredentials(accountId) || creds;
      const mergedCreds = {
        ...existingCreds,
        ...(result.updatedCredentials || {}),
        ...(recoveryProbe && result.snapshot.status === 'ok'
          ? { quarantined: false, quarantinedAt: undefined, quarantineReason: undefined }
          : {}),
      };
      this.store.setCredentials(accountId, mergedCreds);
    }

    const BLOCK_STATUSES = new Set(['needs_verification', 'quarantined', 'reauth_required']);
    const wasLocked =
      BLOCK_STATUSES.has(account.lastStatus) ||
      Boolean(account.latestSnapshot?.status && BLOCK_STATUSES.has(account.latestSnapshot.status)) ||
      Boolean(creds.quarantined);
    if (recoveryProbe && result.snapshot.status !== 'ok' && !BLOCK_STATUSES.has(result.snapshot.status)) {
      if (wasLocked) {
        throw new Error(result.snapshot.errorMessage || `Recovery probe failed (${result.snapshot.status})`);
      }
    }

    const snapshot = mergeWithPrevious(result.snapshot, account.latestSnapshot);
    const previousStatus = account.lastStatus;
    const nowIso = new Date().toISOString();
    const updated: ServerAccount = {
      ...account,
      plan: (result.snapshot.status === 'ok' && result.snapshot.planName) || account.plan,
      email: result.snapshot.email || account.email,
      lastSyncAt: nowIso,
      lastStatus: result.snapshot.status,
      lastError: result.snapshot.errorMessage,
      latestSnapshot: snapshot,
    };
    // Re-read so a rename made during the request is not overwritten
    const fresh = this.store.getAccount(accountId);
    if (!fresh) return;
    this.store.upsertAccount({ ...updated, name: fresh.name, orderIndex: fresh.orderIndex, isActive: fresh.isActive });

    if (recoveryProbe) {
      if (!BLOCK_STATUSES.has(result.snapshot.status) && result.snapshot.status === 'ok') {
        this.store.clearOpenIncidents(accountId, 'ok', nowIso);
      } else if (BLOCK_STATUSES.has(result.snapshot.status)) {
        this.store.openOrUpdateIncident(accountId, result.snapshot.status, result.snapshot.errorMessage, result.snapshot.actionUrl, undefined, nowIso);
      }
    }

    if (snapshot.status === 'ok' && !snapshot.isStale) this.recordHistory(accountId, snapshot);
    await this.checkAlerts(updated, snapshot, previousStatus);

    for (const cb of this.onSyncedCallbacks) {
      try {
        await cb(accountId);
      } catch (err) {
        console.error('[tracker] onSynced callback failed:', err);
      }
    }
  }

  /**
   * Idempotently ingests an active-use quota snapshot pushed by a local/remote Linux CLI hook.
   * Marks the account readOnly so FQD never polls, reconnects, or throttles it.
   */
  async ingestLocalSnapshot(input: {
    linuxUser: string;
    linuxHost: string;
    providerType: ProviderType;
    email?: string;
    plan?: string;
    name?: string;
    snapshot: UsageSnapshot;
    activeAt?: string;
    recoveryProbe?: boolean;
    source?: string;
    credMtimeMs?: number;
  }): Promise<ServerAccount> {
    const BLOCK_STATUSES = new Set(['needs_verification', 'quarantined', 'reauth_required']);
    const accountId = `local:${input.linuxHost}:${input.linuxUser}:${input.providerType}`;
    const existing = this.store.getAccount(accountId);
    const nowIso = input.activeAt || new Date().toISOString();
    const serverNowIso = new Date().toISOString();
    const isLoggedOut = input.snapshot.status === 'not_configured';
    const emailChanged = Boolean(
      existing?.email && input.email && existing.email.toLowerCase() !== input.email.toLowerCase()
    );
    const snapshot: UsageSnapshot = {
      ...input.snapshot,
      accountId,
      providerType: input.providerType,
      fetchedAt: input.snapshot.fetchedAt || nowIso,
    };

    const stickyBlocked =
      !isLoggedOut &&
      !emailChanged &&
      Boolean(existing?.lastStatus && BLOCK_STATUSES.has(existing.lastStatus)) &&
      !BLOCK_STATUSES.has(snapshot.status) &&
      (input.recoveryProbe !== true || snapshot.status !== 'ok');

    let mergedSnapshot: UsageSnapshot;
    let previousStatus: string;
    if (stickyBlocked && existing) {
      console.log(
        `[tracker] ignoring non-block status ${snapshot.status} for blocked account ${accountId} (currently ${existing.lastStatus})`
      );
      const prevSnap = existing.latestSnapshot;
      if (snapshot.status === 'ok' && snapshot.buckets.length > 0 && prevSnap) {
        mergedSnapshot = {
          ...prevSnap,
          buckets: snapshot.buckets,
          ...(snapshot.availableModels?.length ? { availableModels: snapshot.availableModels } : {}),
          status: prevSnap.status,
          errorMessage: prevSnap.errorMessage,
          actionUrl: prevSnap.actionUrl,
          isStale: true,
        };
      } else {
        mergedSnapshot = prevSnap ?? {
          ...snapshot,
          status: existing.lastStatus as any,
          errorMessage: existing.lastError,
        };
      }
      previousStatus = existing.lastStatus;
    } else {
      mergedSnapshot =
        isLoggedOut || emailChanged
          ? snapshot
          : mergeWithPrevious(snapshot, existing?.latestSnapshot);
      previousStatus = isLoggedOut || emailChanged ? 'idle' : (existing?.lastStatus ?? 'idle');
    }

    if (isLoggedOut || emailChanged) {
      this.store.setAlertState(accountId, { armed20: true, armed10: true, armed0: true });
    }

    const existingCreds = this.store.getCredentials(accountId) || {};
    const nextEmail = isLoggedOut ? undefined : (input.email || mergedSnapshot.email || existing?.email);
    const nextPlan = isLoggedOut
      ? ''
      : (mergedSnapshot.status === 'ok' && mergedSnapshot.planName) || input.plan || existing?.plan || '';

    const defaultName = `${input.linuxUser}@${input.linuxHost}`;
    const account: ServerAccount = {
      id: accountId,
      name: existing?.name || input.name || defaultName,
      providerType: input.providerType,
      plan: nextPlan,
      email: nextEmail,
      orderIndex: existing?.orderIndex ?? this.store.listAccounts().length,
      isActive: existing?.isActive ?? true,
      readOnly: true,
      linuxUser: input.linuxUser,
      linuxHost: input.linuxHost,
      lastActiveAt: nowIso,
      lastSyncAt: nowIso,
      lastStatus: mergedSnapshot.status,
      lastError: mergedSnapshot.errorMessage,
      createdAt: existing?.createdAt ?? nowIso,
      latestSnapshot: mergedSnapshot,
    };

    // Upsert row BEFORE setCredentials() so new accounts don't drop encrypted credentials
    this.store.upsertAccount(account);
    this.store.setCredentials(accountId, {
      ...existingCreds,
      authType: 'local_linux',
      linuxUser: input.linuxUser,
      linuxHost: input.linuxHost,
      lastActiveAt: nowIso,
      email: nextEmail,
      plan: nextPlan,
    });
    if (!stickyBlocked) {
      if (BLOCK_STATUSES.has(mergedSnapshot.status)) {
        this.store.openOrUpdateIncident(
          accountId,
          mergedSnapshot.status,
          mergedSnapshot.errorMessage,
          mergedSnapshot.actionUrl,
          input.credMtimeMs,
          serverNowIso
        );
      } else if (existing?.lastStatus && BLOCK_STATUSES.has(existing.lastStatus)) {
        this.store.clearOpenIncidents(accountId, mergedSnapshot.status, serverNowIso);
        if (input.recoveryProbe !== true) {
          this.store.markRecoveryCheckCompleted(
            accountId,
            'failed',
            isLoggedOut
              ? 'Account logged out before recovery check completed.'
              : 'Account status changed before recovery check completed.',
            Date.now()
          );
        }
      }
      if (mergedSnapshot.status === 'ok' && !mergedSnapshot.isStale) {
        this.recordHistory(accountId, mergedSnapshot);
      }
      if (account.isActive) {
        await this.checkAlerts(account, mergedSnapshot, previousStatus);
      }
    }

    if (input.recoveryProbe === true) {
      if (!stickyBlocked && BLOCK_STATUSES.has(mergedSnapshot.status)) {
        this.store.markRecoveryCheckCompleted(
          accountId,
          'still_locked',
          mergedSnapshot.errorMessage || `Still ${mergedSnapshot.status}`,
          Date.now()
        );
      } else if (!stickyBlocked && !isLoggedOut && !emailChanged && mergedSnapshot.status === 'ok') {
        this.store.markRecoveryCheckCompleted(
          accountId,
          'cleared',
          'Host probe succeeded; lock cleared.',
          Date.now()
        );
      } else {
        this.store.markRecoveryCheckCompleted(
          accountId,
          'failed',
          snapshot.errorMessage || `Host probe failed (${snapshot.status}).`,
          Date.now()
        );
      }
    }

    for (const cb of this.onSyncedCallbacks) {
      try {
        await cb(accountId);
      } catch (err) {
        console.error('[tracker] onSynced callback failed:', err);
      }
    }
    return account;
  }

  private recordHistory(accountId: string, s: UsageSnapshot): void {
    const session = s.buckets.find((b) => b.windowType === 'session_5h') || s.buckets[0];
    const weekly = s.buckets.find((b) => b.windowType === 'weekly_7d' && b !== session);
    this.store.addHistory(accountId, Date.now(), session?.utilizationPercent ?? null, weekly?.utilizationPercent ?? null);
  }

  /* ---------------- Alerts ---------------- */

  private async alert(account: ServerAccount, kind: Parameters<Store['logAlert']>[1], title: string, body: string) {
    this.store.logAlert(account.id, kind, title, body);
    await notify(title, body);
  }

  private async checkAlerts(account: ServerAccount, snapshot: UsageSnapshot, previousStatus: string) {
    if (snapshot.status === 'quarantined') {
      if (previousStatus !== 'quarantined') {
        await this.alert(account, 'reauth', 'Account quarantined', `${account.name}: terminal error (${snapshot.errorMessage || 'quarantined'}), polling halted.`);
      }
      return;
    }
    if (snapshot.status === 'needs_verification') {
      if (previousStatus !== 'needs_verification') {
        const lastClosed = this.store.getLastClosedIncident(account.id, 'needs_verification');
        const within24h = Boolean(
          lastClosed?.clearedAt && Date.now() - Date.parse(lastClosed.clearedAt) < 24 * 60 * 60 * 1000
        );
        const hostAndPath = (raw: string | null | undefined): string => {
          if (!raw) return '';
          try {
            const u = new URL(raw);
            return `${u.hostname.toLowerCase()}${u.pathname}`;
          } catch {
            return '';
          }
        };
        const sameChallengeUrl = hostAndPath(lastClosed?.actionUrl) === hostAndPath(snapshot.actionUrl);
        if (!(within24h && sameChallengeUrl)) {
          await this.alert(
            account,
            'reauth',
            'Account verification required',
            `${account.name}: verification required (${snapshot.errorMessage || 'needs_verification'}).`
          );
        }
      }
      return;
    }
    if (snapshot.status === 'reauth_required') {
      if (previousStatus !== 'reauth_required') {
        await this.alert(account, 'reauth', 'Authorization required', `${account.name}: session expired, please sign in again.`);
      }
      return;
    }
    if (snapshot.status !== 'ok' || snapshot.isStale) return;
    const b = bindingBucket(snapshot);
    if (!b || b.utilizationPercent === null) return;
    const used = b.utilizationPercent;
    const left = Math.max(0, Math.round(100 - used));
    const st = this.store.alertState(account.id);
    const next = { ...st };

    if (used >= 100) {
      if (st.armed0) await this.alert(account, 'exhausted', `Limit exhausted: ${account.name}`, `${b.label}: 0% remaining.`);
      next.armed0 = false;
    } else if (!st.armed0) {
      next.armed0 = true;
      await this.alert(account, 'restored', `Limit restored: ${account.name}`, `${b.label}: ${left}% available.`);
    }
    // Alert levels come from the policy (exhausted = hardStopPct, tight = drainPct), the same
    // numbers that drive routing and the panel's statuses. The low10 / low20 keys are kept
    // so existing alert state survives the change.
    const levels = this.statusLevelsFor(account.id);
    const remaining = 100 - used;
    if (remaining <= levels.exhaustedPct) {
      if (used < 100 && st.armed10) await this.alert(account, 'low10', `Exhausted: ${account.name}`, `${b.label}: ${left}% remaining (policy hard stop ${levels.exhaustedPct}%).`);
      next.armed10 = false;
    } else next.armed10 = true;
    if (remaining <= levels.tightPct) {
      if (remaining > levels.exhaustedPct && st.armed20 && !this.shouldSuppressTightAlert(account.id)) {
        await this.alert(account, 'low20', `Low limit: ${account.name}`, `${b.label}: ${left}% remaining (policy drain level ${levels.tightPct}%).`);
      }
      next.armed20 = false;
    } else next.armed20 = true;

    this.store.setAlertState(account.id, next);
  }

  /* ---------------- Connecting accounts ---------------- */

  /* ---------------- OAuth (Claude / ChatGPT / Antigravity) — keeps accounts alive for weeks ---------------- */

  startOAuth(provider: ProviderType, accountId?: string): { authorizeUrl: string; state: string } {
    if (provider !== 'claude' && provider !== 'chatgpt' && provider !== 'antigravity') throw new Error('OAuth is only available for Claude, ChatGPT and Antigravity');
    for (const [k, v] of this.pending) if (Date.now() - v.createdAt > 15 * 60 * 1000) this.pending.delete(k);

    const verifier = b64url(randomBytes(32));
    const challenge = b64url(createHash('sha256').update(verifier).digest());
    const state = b64url(randomBytes(24));
    this.pending.set(state, { provider, verifier, state, accountId, createdAt: Date.now() });
    const authorizeUrl =
      provider === 'claude'
        ? buildClaudeAuthorizeUrl(challenge, state)
        : provider === 'chatgpt'
          ? buildChatGPTAuthorizeUrl(challenge, state)
          : buildAntigravityAuthorizeUrl(challenge, state);
    return { authorizeUrl, state };
  }

  async finishOAuth(state: string, input: string): Promise<ConnectResult> {
    const parsed = parseAuthCode(input);
    if (!parsed) return { ok: false, error: 'Could not read the code. Paste the code from the page or the address from your browser bar.' };
    const pending = this.pending.get(parsed.state || state);
    if (!pending || (parsed.state && parsed.state !== state)) {
      return { ok: false, error: 'This code belongs to a different sign-in attempt. Start signing in again.' };
    }
    this.pending.delete(pending.state);
    try {
      const creds =
        pending.provider === 'claude'
          ? await exchangeClaudeCode(parsed.code, parsed.state, pending.verifier, pending.state)
          : pending.provider === 'chatgpt'
            ? await exchangeChatGPTCode(parsed.code, pending.verifier)
            : await exchangeAntigravityCode(parsed.code, pending.verifier);
      return await this.connect(pending.provider, creds, pending.accountId);
    } catch (e) {
      // The exchange error can carry internal detail; keep it in the log only.
      console.error('oauth/finish failed:', e);
      return { ok: false, error: 'Could not complete sign-in. Please try again.' };
    }
  }

  async connectManual(provider: ProviderType, input: string, accountId?: string): Promise<ConnectResult> {
    const parsed = parseManualInput(input, provider);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    return this.connect(provider, parsed.credentials, accountId);
  }

  private async connect(provider: ProviderType, credentials: AccountCredentials, existingId?: string): Promise<ConnectResult> {
    const accounts = this.store.listAccounts();
    const id = existingId || `${provider}-${Date.now().toString(36)}`;
    const result = await getProvider(provider).fetchUsage(id, credentials);
    const snapshot = result.snapshot;
    const creds = result.updatedCredentials || credentials;

    if (snapshot.status === 'reauth_required' || snapshot.status === 'not_configured') {
      return { ok: false, error: snapshot.errorMessage || 'Could not authorize' };
    }
    const email = (snapshot.email || creds.email || '').trim().toLowerCase() || undefined;
    if (email) {
      const dup = accounts.find(
        (a) => !a.readOnly && a.providerType === provider && a.id !== existingId && a.email?.toLowerCase() === email
      );
      if (dup) return { ok: false, error: `Account ${email} is already connected as "${dup.name}".` };
    }

    const existing = accounts.find((a) => a.id === existingId);
    const plan = snapshot.planName || existing?.plan || '';
    const base = plan ? `${PROVIDER_NAMES[provider]} (${plan})` : PROVIDER_NAMES[provider];
    let name = existing?.name || base;
    if (!existing) {
      const taken = new Set(accounts.map((a) => a.name));
      for (let i = 2; taken.has(name); i++) name = `${base} #${i}`;
    }

    const account: ServerAccount = {
      id,
      name,
      providerType: provider,
      plan,
      email: email || existing?.email,
      orderIndex: existing?.orderIndex ?? accounts.length,
      isActive: true,
      lastSyncAt: new Date().toISOString(),
      lastStatus: snapshot.status,
      lastError: snapshot.errorMessage,
      createdAt: existing?.createdAt || new Date().toISOString(),
      latestSnapshot: snapshot,
    };
    this.store.upsertAccount(account);
    this.store.setCredentials(id, creds);
    if (snapshot.status === 'ok') this.recordHistory(id, snapshot);
    return { ok: true, account };
  }

  reorder(ids: string[]): void {
    ids.forEach((id, index) => {
      const a = this.store.getAccount(id);
      if (a) this.store.upsertAccount({ ...a, orderIndex: index });
    });
  }
}
