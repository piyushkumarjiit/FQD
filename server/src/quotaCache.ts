import { createHash } from 'node:crypto';
import type { CpaManualHoldRecord, ServerAccount } from './store';
import type { AvailableModelInfo, QuotaBucket } from '../../src/models/types';
import type { RoutingConfig, WeightPlan } from '../../src/services/cpa/routingPlanner';
import { headroom } from '../../src/services/cpa/routingPlanner';
import { dualRingData } from '../../src/services/capacity';
import { forecastWindow, type StatPoint } from '../../src/services/stats';
import type { CpaLink } from '../../src/services/cpa/reconcile';
import type { CpaSyncStatus } from './cpaSync';
import {
  canonicalProvider,
  resolveAdvisoryConfig,
  type FullWatermarkPolicy,
} from './cpaWatermarkPolicy';

export type LocalGuidance = 'maximize' | 'normal' | 'conserve' | 'cooldown';

export interface AdvisoryCooldown {
  untilMs: number;
  statusCode: number;
  reason?: string;
}

export interface QuotaContext {
  intervalSec?: number;
  policy?: FullWatermarkPolicy | null;
  cpaStatus?: CpaSyncStatus | null;
  cpaLinks?: CpaLink[];
  manualHolds?: CpaManualHoldRecord[];
  advisoryCooldowns?: Map<string, AdvisoryCooldown>;
  idleSkipConfirmedAt?: Map<string, number>;
  cpaRouting?: {
    config?: RoutingConfig;
    activeWeights?: Record<string, number>;
    plans?: WeightPlan[];
    writesCount?: { ok: number; error: number; skipped: number };
    blockedReason?: string | null;
  };
  getHistory?: (accountId: string) => StatPoint[];
}

export interface QuotaQuery {
  provider?: string[]; // repeatable: claude, chatgpt, gemini, antigravity
  source?: 'cpa' | 'native' | 'local_linux' | 'all';
  account?: string;
  email?: string;
  linuxUser?: string;
  linuxHost?: string;
  model?: string;
  minRemainingPct?: number;
}

export interface QuotaWindowItem {
  id: string;
  type: string;
  usedPct: number | null;
  remainingPct: number | null;
  resetsAt: string | null;
  resetInSec: number | null;
  burnPctPerHour: number | null;
  exhaustAt: string | null;
  exhausted: boolean;
  severity: string;
  stale?: boolean;
  reason?: string;
}

export interface QuotaCpaAccountInfo {
  authIndex: string | null;
  name: string;
  linkState: string;
}

export interface QuotaRoutingAccountInfo {
  planned: number | null;
  applied: number | null;
  managed: boolean;
  cooldown: boolean;
  reason: string;
}

export interface QuotaAccountItem {
  id: string;
  name: string;
  provider: string;
  source: 'cpa' | 'native' | 'local_linux';
  isActive?: boolean;
  readOnly?: boolean;
  linuxUser?: string | null;
  linuxHost?: string | null;
  lastActiveAt?: string | null;
  idleSkipConfirmedAt?: string | null;
  hold?: {
    holdType: string;
    reason: string | null;
    expiresAt: string | null;
  } | null;
  advisoryCooldown?: {
    until: string;
    statusCode: number;
    reason: string | null;
  } | null;
  cpa: QuotaCpaAccountInfo | null;
  email: string | null;
  plan: string;
  status: string;
  error: string | null;
  fetchedAt: string | null;
  ageSeconds: number;
  stale: boolean;
  headroom: number | null;
  effectiveRemainingPct: number | null;
  modelRemainingPct?: number | null;
  modelWindows?: QuotaWindowItem[];
  currentWindowUsage?: {
    fiveHour?: { requests: number; totalTokens: number };
    sevenDay?: { requests: number; totalTokens: number };
  };
  guidance?: LocalGuidance;
  guidanceReason?: string | null;
  windows: QuotaWindowItem[];
  availableModels?: AvailableModelInfo[];
  routing: QuotaRoutingAccountInfo;
}

/** Projects elapsed reset timestamps for a local_linux account without polling. */
export function projectLocalAccount(
  acc: ServerAccount,
  t: number = Date.now()
): { status: string; error: string | null; snapshot: ServerAccount['latestSnapshot'] } {
  const snapshot = acc.latestSnapshot;
  let status = snapshot?.status || acc.lastStatus || 'not_configured';
  let error = snapshot?.errorMessage || acc.lastError || null;

  const hadResetTimestamp = Boolean(snapshot?.buckets?.some((b) => Boolean(b.resetsAt)));
  const projectedSnapshot = snapshot
    ? {
        ...snapshot,
        buckets: snapshot.buckets.map((b) => {
          const resetMs = b.resetsAt ? new Date(b.resetsAt).getTime() : NaN;
          if (!Number.isNaN(resetMs) && resetMs <= t) {
            return {
              ...b,
              utilizationPercent: 0,
              remainingPercent: 100,
              resetsAt: null,
              resetSecondsRemaining: 0,
              isExhausted: false,
              severity: 'normal' as const,
            };
          }
          return b;
        }),
      }
    : undefined;

  if (!acc.isActive) {
    status = 'paused';
  } else if (
    status === 'rate_limited' &&
    hadResetTimestamp &&
    projectedSnapshot &&
    projectedSnapshot.buckets.every((b) => b.resetsAt === null)
  ) {
    status = 'ok';
    error = null;
  }

  return { status, error, snapshot: projectedSnapshot };
}

/** Computes advisory soft-shaping guidance for a projected local_linux account. */
export function computeLocalAdvisory(
  projected: {
    isActive: boolean;
    providerType: string;
    status: string;
    snapshot?: ServerAccount['latestSnapshot'];
  } | null | undefined,
  policy?: FullWatermarkPolicy | null,
  now: number = Date.now()
): { guidance: LocalGuidance; guidanceReason: string | null } {
  if (!projected) {
    return { guidance: 'normal', guidanceReason: null };
  }
  const st = projected.status;
  if (st === 'not_configured' || st === 'logged_out' || st === 'error' || st === 'idle') {
    return { guidance: 'normal', guidanceReason: null };
  }
  if (!projected.isActive || st === 'paused' || st === 'quarantined' || st === 'reauth_required' || st === 'rate_limited') {
    const reason =
      !projected.isActive || st === 'paused'
        ? 'Account paused in FQD'
        : st === 'quarantined'
          ? 'Account quarantined'
          : st === 'reauth_required'
            ? 'Re-authentication required'
            : 'Rate limited';
    return { guidance: 'cooldown', guidanceReason: reason };
  }

  const adv = resolveAdvisoryConfig(policy, projected.providerType);
  const buckets = projected.snapshot?.buckets ?? [];
  if (!adv.enabled || buckets.length === 0) {
    return { guidance: 'normal', guidanceReason: null };
  }

  const remaining = dualRingData(projected.snapshot).effectiveRemaining;
  if (typeof remaining !== 'number' || !Number.isFinite(remaining)) {
    return { guidance: 'normal', guidanceReason: null };
  }

  if (remaining <= adv.conserveMaxRemainingPct) {
    return {
      guidance: 'conserve',
      guidanceReason: `${Math.round(remaining)}% remaining (<= ${adv.conserveMaxRemainingPct}%) — conserve quota`,
    };
  }

  const weeklyWithReset = buckets.filter((b) => b.windowType === 'weekly_7d' && b.resetsAt);
  const resetCandidates = weeklyWithReset.length > 0 ? weeklyWithReset : buckets.filter((b) => Boolean(b.resetsAt));
  const limitHours = weeklyWithReset.length > 0 ? adv.extractionWindowHours : adv.shortWindowExtractionHours;

  let nearestHours = Infinity;
  for (const b of resetCandidates) {
    const ms = b.resetsAt ? new Date(b.resetsAt).getTime() : NaN;
    if (!Number.isNaN(ms) && ms > now) {
      const h = (ms - now) / 3600000;
      if (h < nearestHours) nearestHours = h;
    }
  }

  if (remaining >= adv.maximizeMinRemainingPct && nearestHours <= limitHours) {
    return {
      guidance: 'maximize',
      guidanceReason: `${Math.round(remaining)}% remaining, resets in ${nearestHours.toFixed(1)}h — maximize this account`,
    };
  }

  return { guidance: 'normal', guidanceReason: null };
}

export interface QuotaView {
  version: 1;
  generatedAt: string;
  intervalSec: number;
  cpa: {
    enabled: boolean;
    lastDiscoveryAt: string | null;
    lastDiscoveryOk: boolean;
    routingMode: string;
    routingBlocked: string | null;
  };
  accounts: QuotaAccountItem[];
}

/**
 * Maps bucket id/window to canonical window label/name per §5.4:
 * five_hour, seven_day, monthly, or antigravity family + _ + suffix
 */
export function canonicalWindowName(bucket: QuotaBucket, provider: string): string {
  if (provider === 'antigravity') {
    const family = (
      bucket.details?.family ||
      (bucket.id.toLowerCase().startsWith('3p') ? '3p' : 'gemini')
    ).toLowerCase();
    if (family === 'other' && bucket.id.toLowerCase().startsWith('other_')) {
      return bucket.id;
    }
    if (bucket.id.includes('5h') || bucket.windowType === 'session_5h') return `${family}_5h`;
    if (bucket.id.includes('weekly') || bucket.windowType === 'weekly_7d') return `${family}_weekly`;
    return `${family}_quota`;
  }
  // Disambiguate multi-model windows and non-primary buckets per §5.4 / B5
  if (bucket.id === 'seven_day_opus') return 'seven_day_opus';
  if (bucket.id === 'seven_day_sonnet') return 'seven_day_sonnet';
  if (bucket.id === 'code_review') return 'code_review';
  if (bucket.id === 'extra_usage') return 'extra_usage';

  if (bucket.id === 'primary' || bucket.id === 'five_hour' || bucket.windowType === 'session_5h') return 'five_hour';
  if (bucket.id === 'secondary' || bucket.id === 'seven_day' || bucket.windowType === 'weekly_7d') return 'seven_day';
  if (bucket.windowType === 'monthly_30d') return 'monthly';
  return bucket.id;
}

export function buildQuotaView(
  accounts: ServerAccount[],
  ctx?: QuotaContext,
  now?: number
): QuotaView {
  const t = now ?? Date.now();
  const generatedAt = new Date(t).toISOString();
  const intervalSec = ctx?.intervalSec ?? 300;

  const cpaStatus = ctx?.cpaStatus;
  const routingCfg = ctx?.cpaRouting?.config;

  const cpaRoot = {
    enabled: Boolean(cpaStatus?.enabled),
    lastDiscoveryAt: cpaStatus?.lastDiscoveryAt ?? null,
    lastDiscoveryOk: Boolean(cpaStatus?.lastDiscoveryOk),
    routingMode: routingCfg?.mode ?? cpaStatus?.routingMode ?? 'off',
    routingBlocked: ctx?.cpaRouting?.blockedReason ?? null,
  };

  const accountItems: QuotaAccountItem[] = [];

  for (const acc of accounts) {
    const provider = acc.providerType;
    const link = ctx?.cpaLinks?.find((l) => l.accountId === acc.id);
    const isCpa = Boolean(link);
    const isLocalLinux = Boolean(acc.readOnly || acc.id.startsWith('local:'));
    const source: 'cpa' | 'native' | 'local_linux' = isLocalLinux ? 'local_linux' : isCpa ? 'cpa' : 'native';

    let cpaInfo: QuotaCpaAccountInfo | null = null;
    if (link) {
      cpaInfo = {
        authIndex: link.authIndex !== undefined && link.authIndex !== null ? String(link.authIndex) : null,
        name: link.cpaName,
        linkState: link.state,
      };
    }

    const snapshot = acc.latestSnapshot;
    const fetchedAt = snapshot?.fetchedAt || acc.lastSyncAt || null;
    const fetchedAtMs = fetchedAt ? new Date(fetchedAt).getTime() : NaN;
    const ageSeconds = !Number.isNaN(fetchedAtMs)
      ? Math.max(0, Math.round((t - fetchedAtMs) / 1000))
      : 0;

    const isStale = Boolean(snapshot?.isStale);
    const idleSkipMs = ctx?.idleSkipConfirmedAt?.get(acc.id);
    const isIdleSkipped = Boolean(idleSkipMs && t - idleSkipMs <= 6 * 3600_000);
    // local_linux accounts (event-driven), manual-polling mode (intervalSec <= 0), and idle-skipped CPA accounts do not go stale from age alone
    const stale =
      isLocalLinux || intervalSec <= 0 || isIdleSkipped
        ? isStale
        : isStale || ageSeconds > 3 * intervalSec;

    let status: string = snapshot?.status || acc.lastStatus || 'not_configured';
    let error = snapshot?.errorMessage || acc.lastError || null;
    let projectedSnapshot = snapshot;
    let guidance: LocalGuidance | undefined;
    let guidanceReason: string | null | undefined;

    const rawHold = ctx?.manualHolds?.find((h) => h.accountId === acc.id && (h.expiresAt == null || h.expiresAt > t));
    const holdInfo = rawHold
      ? {
          holdType: rawHold.holdType,
          reason: rawHold.reason ?? null,
          expiresAt: rawHold.expiresAt != null ? new Date(rawHold.expiresAt).toISOString() : null,
        }
      : null;

    const rawAdvCooldown = ctx?.advisoryCooldowns?.get(acc.id);
    const advisoryCooldown =
      rawAdvCooldown && rawAdvCooldown.untilMs > t
        ? {
            until: new Date(rawAdvCooldown.untilMs).toISOString(),
            statusCode: rawAdvCooldown.statusCode,
            reason: rawAdvCooldown.reason ?? null,
          }
        : null;

    if (isLocalLinux) {
      const proj = projectLocalAccount(acc, t);
      status = proj.status;
      error = proj.error;
      projectedSnapshot = proj.snapshot;
      if (holdInfo) {
        status = holdInfo.holdType === 'quarantine' ? 'quarantined' : 'paused';
        error = holdInfo.reason || `Manual ${holdInfo.holdType} in FQD`;
      }
      const adv = computeLocalAdvisory(
        { isActive: acc.isActive && !holdInfo, providerType: acc.providerType, status, snapshot: projectedSnapshot },
        ctx?.policy,
        t
      );
      guidance = adv.guidance;
      guidanceReason = adv.guidanceReason;
    } else if (holdInfo && status !== 'quarantined') {
      status = holdInfo.holdType === 'quarantine' ? 'quarantined' : 'paused';
      if (!error) error = holdInfo.reason || `Manual ${holdInfo.holdType} in FQD`;
    } else if (!acc.isActive && status === 'ok') {
      status = 'paused';
    }

    const resetProjectedAt = (idx: number): boolean => {
      const origBucket = snapshot?.buckets?.[idx];
      const origResetMs = origBucket?.resetsAt ? new Date(origBucket.resetsAt).getTime() : NaN;
      return !Number.isNaN(origResetMs) && origResetMs <= t;
    };
    const isStale5h = (b: QuotaBucket, idx: number): boolean =>
      b.windowType === 'session_5h' && ageSeconds > 18000 && !b.resetsAt && !resetProjectedAt(idx);
    const ringSnapshot =
      projectedSnapshot && projectedSnapshot.buckets?.some(isStale5h)
        ? { ...projectedSnapshot, buckets: projectedSnapshot.buckets.filter((b, idx) => !isStale5h(b, idx)) }
        : projectedSnapshot;

    // Headroom calculation using §4.2 headroom function
    const history = ctx?.getHistory ? ctx.getHistory(acc.id) : [];
    let headroomScore: number | null = null;
    if (ringSnapshot && status === 'ok' && !stale) {
      headroomScore = headroom(ringSnapshot, history, t);
    }

    // Effective remaining from dualRingData
    const dualRing = dualRingData(ringSnapshot);
    const effectiveRemainingPct = dualRing.effectiveRemaining;

    // Windows
    const seenWindowIds = new Set<string>();
    const windows: QuotaWindowItem[] = (projectedSnapshot?.buckets || []).map((b, idx) => {
      const resetProjected = resetProjectedAt(idx);

      let remainingPct = b.remainingPercent !== undefined ? b.remainingPercent : null;
      let usedPct =
        b.utilizationPercent !== undefined && b.utilizationPercent !== null
          ? b.utilizationPercent
          : remainingPct !== null
          ? 100 - remainingPct
          : null;
      let severity: string = b.severity;
      let exhausted = b.isExhausted;
      const windowStale = isStale5h(b, idx);

      if (windowStale) {
        usedPct = null;
        remainingPct = null;
        severity = 'unavailable';
        exhausted = false;
      }

      let resetInSec: number | null = resetProjected ? 0 : null;
      if (b.resetsAt) {
        const resetMs = new Date(b.resetsAt).getTime();
        if (!Number.isNaN(resetMs)) {
          resetInSec = Math.max(0, Math.round((resetMs - t) / 1000));
        }
      }

      // Burn and forecast
      let burnPctPerHour: number | null = null;
      let exhaustAt: string | null = null;

      if (history.length > 0 && provider !== 'antigravity') {
        const points =
          b.windowType === 'session_5h'
            ? history
                .filter((p) => p.session !== null && p.session !== undefined)
                .map((p) => ({ t: p.t, value: p.session }))
            : b.windowType === 'weekly_7d'
            ? history
                .filter((p) => p.weekly !== null && p.weekly !== undefined)
                .map((p) => ({ t: p.t, value: p.weekly }))
            : [];

        if (points.length >= 2 && usedPct !== null) {
          const fc = forecastWindow(points, usedPct, b.resetsAt, { now: t });
          burnPctPerHour = fc.burnRatePerHour;
          exhaustAt = fc.exhaustAt ? new Date(fc.exhaustAt).toISOString() : null;
        }
      }

      let winId = canonicalWindowName(b, provider);
      if (seenWindowIds.has(winId)) {
        winId = `${winId}_${b.id}`;
        if (seenWindowIds.has(winId)) {
          let suffix = 2;
          while (seenWindowIds.has(`${winId}_${suffix}`)) {
            suffix++;
          }
          winId = `${winId}_${suffix}`;
        }
      }
      seenWindowIds.add(winId);

      const reason = typeof b.details?.reason === 'string' && b.details.reason ? b.details.reason : undefined;
      return {
        id: winId,
        type: b.windowType,
        usedPct,
        remainingPct,
        resetsAt: b.resetsAt,
        resetInSec,
        burnPctPerHour,
        exhaustAt,
        exhausted,
        severity,
        ...(windowStale ? { stale: true } : {}),
        ...(reason ? { reason } : {}),
      };
    });

    // Routing info
    const routingPlan = ctx?.cpaRouting?.plans?.find((p) => p.accountId === acc.id);
    let routingState: any = null;
    if (link && link.routingJson) {
      try {
        routingState = JSON.parse(link.routingJson);
      } catch {
        routingState = null;
      }
    }

    const applied =
      ctx?.cpaRouting?.activeWeights?.[acc.id] ??
      (routingState?.applied !== undefined ? routingState.applied : null);
    const planned = routingPlan ? routingPlan.target : applied;
    const managed = routingState?.managed ?? true;
    const cooldown = routingPlan ? routingPlan.cooldown : (routingState?.cooldown ?? false);
    const reason = routingPlan ? routingPlan.reason : (routingState?.reason ?? (cooldown ? 'exhausted' : 'headroom'));

    accountItems.push({
      id: acc.id,
      name: acc.name,
      provider,
      source,
      isActive: acc.isActive,
      ...(isLocalLinux
        ? {
            readOnly: true,
            linuxUser: acc.linuxUser ?? null,
            linuxHost: acc.linuxHost ?? null,
            lastActiveAt: acc.lastActiveAt ?? fetchedAt,
          }
        : {}),
      ...(idleSkipMs ? { idleSkipConfirmedAt: new Date(idleSkipMs).toISOString() } : {}),
      hold: holdInfo,
      advisoryCooldown,
      cpa: cpaInfo,
      email: acc.email || null,
      plan: acc.plan || snapshot?.planName || '',
      status,
      error,
      fetchedAt,
      ageSeconds,
      stale,
      headroom: headroomScore,
      effectiveRemainingPct,
      ...(isLocalLinux ? { guidance, guidanceReason } : {}),
      windows,
      ...(projectedSnapshot?.availableModels?.length ? { availableModels: projectedSnapshot.availableModels } : {}),
      routing: {
        planned,
        applied,
        managed,
        cooldown,
        reason,
      },
    });
  }

  return {
    version: 1,
    generatedAt,
    intervalSec,
    cpa: cpaRoot,
    accounts: accountItems,
  };
}

/**
 * Filter QuotaView by repeatable provider and source.
 * Dynamically re-evaluates ageSeconds and stale at request time.
 */
/** Maps a model name to the relevant quota windows for an account, or null if the account cannot serve that model. */
export function matchModelWindows(account: QuotaAccountItem, model: string): QuotaWindowItem[] | null {
  const m = model.trim().toLowerCase();
  const short = m.includes('/') ? m.slice(m.indexOf('/') + 1) : m;
  const prov = account.provider.toLowerCase();

  const isGemini = /gemini|gemma|imagen|veo/.test(short);
  const isClaude = /claude|opus|sonnet|haiku/.test(short);
  const isOpenAi = /gpt|codex|\bo[1-9]\b/.test(short);

  if (prov === 'antigravity') {
    if (account.availableModels && account.availableModels.length > 0) {
      const hasModel = account.availableModels.some((am) => {
        const id = am.id.toLowerCase();
        return id === m || id === short;
      });
      if (!hasModel) return null;
    }
    if (isGemini) {
      const w = account.windows.filter((x) => x.id.startsWith('gemini_'));
      return w.length ? w : null;
    }
    if (isClaude || isOpenAi || /3p/.test(short)) {
      const w = account.windows.filter((x) => x.id.startsWith('3p_'));
      return w.length ? w : null;
    }
    return account.windows;
  }
  if (prov === 'gemini') {
    return isGemini ? account.windows : null;
  }
  if (prov === 'claude') {
    if (!isClaude) return null;
    if (short.includes('opus')) {
      const w = account.windows.filter((x) => x.id === 'five_hour' || x.id === 'seven_day_opus' || x.id === 'seven_day');
      return w.length ? w : account.windows;
    }
    if (short.includes('sonnet')) {
      const w = account.windows.filter((x) => x.id === 'five_hour' || x.id === 'seven_day_sonnet' || x.id === 'seven_day');
      return w.length ? w : account.windows;
    }
    return account.windows;
  }
  if (prov === 'chatgpt') {
    return isOpenAi ? account.windows : null;
  }
  return account.windows;
}

export function filterQuotaView(view: QuotaView, query?: QuotaQuery, now?: number): QuotaView {
  const t = now ?? Date.now();
  let accounts = view.accounts.map((a) => {
    const fetchedAtMs = a.fetchedAt ? new Date(a.fetchedAt).getTime() : NaN;
    const ageSeconds = !Number.isNaN(fetchedAtMs)
      ? Math.max(0, Math.round((t - fetchedAtMs) / 1000))
      : a.ageSeconds;
    const idleSkipMs = a.idleSkipConfirmedAt ? Date.parse(a.idleSkipConfirmedAt) : NaN;
    const isIdleSkipped = Number.isFinite(idleSkipMs) && t - idleSkipMs <= 6 * 3600_000;
    const stale =
      a.source === 'local_linux' || view.intervalSec <= 0 || isIdleSkipped
        ? a.stale
        : a.stale || ageSeconds > 3 * view.intervalSec;
    return { ...a, ageSeconds, stale };
  });

  if (query?.provider && query.provider.length > 0) {
    const allowed = new Set(query.provider.map((p) => p.toLowerCase()));
    accounts = accounts.filter((a) => allowed.has(a.provider.toLowerCase()));
  }

  if (query?.source && query.source !== 'all') {
    accounts = accounts.filter((a) => a.source === query.source);
  }

  if (query?.account) {
    const target = query.account.trim().toLowerCase();
    accounts = accounts.filter((a) => a.id.toLowerCase() === target || a.name.toLowerCase() === target);
  }

  if (query?.email) {
    const target = query.email.trim().toLowerCase();
    accounts = accounts.filter((a) => (a.email || '').toLowerCase() === target);
  }

  if (query?.linuxUser) {
    const target = query.linuxUser.trim().toLowerCase();
    accounts = accounts.filter((a) => (a.linuxUser || '').toLowerCase() === target);
  }

  if (query?.linuxHost) {
    const target = query.linuxHost.trim().toLowerCase();
    accounts = accounts.filter((a) => (a.linuxHost || '').toLowerCase() === target);
  }

  if (query?.model) {
    const m = query.model;
    const matched: QuotaAccountItem[] = [];
    for (const a of accounts) {
      const mw = matchModelWindows(a, m);
      if (mw === null) continue;
      const remVals = mw.map((w) => w.remainingPct).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
      const modelRemainingPct = remVals.length ? Math.min(...remVals) : a.effectiveRemainingPct;
      matched.push({ ...a, modelRemainingPct, modelWindows: mw });
    }
    accounts = matched;
  }

  if (typeof query?.minRemainingPct === 'number' && Number.isFinite(query.minRemainingPct)) {
    const minRem = query.minRemainingPct;
    accounts = accounts.filter((a) => {
      const rem = a.modelRemainingPct ?? a.effectiveRemainingPct;
      return typeof rem === 'number' && rem >= minRem;
    });
  }

  return {
    ...view,
    accounts,
  };
}

/** Picks the best available account for an agent given optional provider/model/source/minRemainingPct filters. */
export function recommendQuotaAccount(
  view: QuotaView,
  query?: QuotaQuery,
  now?: number
): { recommended: QuotaAccountItem | null; candidates: QuotaAccountItem[] } {
  const filtered = filterQuotaView(view, query, now);
  const blocked = new Set(['paused', 'quarantined', 'reauth_required', 'rate_limited', 'error', 'not_configured', 'logged_out']);
  const allowLocalLinux = Boolean(query?.source === 'local_linux' || query?.linuxHost || query?.linuxUser);
  const t = now ?? Date.now();
  const eligible = filtered.accounts.filter((a) => {
    if (a.isActive === false) return false;
    if (a.source === 'local_linux' && !allowLocalLinux) return false;
    if (a.hold && (!a.hold.expiresAt || Date.parse(a.hold.expiresAt) > t)) return false;
    if (a.advisoryCooldown && Date.parse(a.advisoryCooldown.until) > t) return false;
    if (a.routing.cooldown || a.routing.applied === 0) return false;
    if (a.stale) return false;
    if (blocked.has(a.status) || a.guidance === 'cooldown') return false;
    const rem = a.modelRemainingPct ?? a.effectiveRemainingPct;
    if (typeof rem === 'number' && rem <= 0) return false;
    const windows = a.modelWindows ?? a.windows;
    if (windows.some((w) => w.exhausted)) return false;
    return true;
  });

  const guidanceRank = (g?: LocalGuidance): number => (g === 'maximize' ? 0 : g === 'normal' || !g ? 1 : g === 'conserve' ? 2 : 3);
  eligible.sort((a, b) => {
    const ga = guidanceRank(a.guidance);
    const gb = guidanceRank(b.guidance);
    if (ga !== gb) return ga - gb;
    const ra = a.modelRemainingPct ?? a.effectiveRemainingPct ?? 0;
    const rb = b.modelRemainingPct ?? b.effectiveRemainingPct ?? 0;
    if (rb !== ra) return rb - ra;
    return (b.headroom ?? 0) - (a.headroom ?? 0);
  });

  return { recommended: eligible[0] ?? null, candidates: eligible };
}

export class QuotaCache {
  private version: number = 1;
  private cachedView: QuotaView | null = null;
  private cachedMetricsText: string | null = null;
  private cachedMetricsVersion: number = 0;
  private debounceTimer: NodeJS.Timeout | null = null;
  private getAccounts: () => ServerAccount[];
  private getContext: () => QuotaContext | undefined;
  private renderMetricsFn?: (view: QuotaView, now: number) => string;

  constructor(
    getAccounts: () => ServerAccount[],
    getContext?: () => QuotaContext | undefined,
    renderMetricsFn?: (view: QuotaView, now: number) => string
  ) {
    this.getAccounts = getAccounts;
    this.getContext = getContext || (() => undefined);
    this.renderMetricsFn = renderMetricsFn;
  }

  setRenderMetrics(fn: (view: QuotaView, now: number) => string): void {
    this.renderMetricsFn = fn;
  }

  /**
   * Debounced 250ms invalidation per §5.2
   */
  invalidate(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.doInvalidate();
      this.debounceTimer = null;
    }, 250);
  }

  /**
   * Immediate invalidation without debounce (useful for tests and shutdown)
   */
  invalidateImmediate(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.doInvalidate();
  }

  private doInvalidate(): void {
    this.cachedView = null;
    this.cachedMetricsText = null;
    this.version++;
  }

  getVersion(): number {
    return this.version;
  }

  getETag(): string {
    return `W/"${this.version}"`;
  }

  private checkResetProjection(t: number): void {
    if (!this.cachedView) return;
    const needsResetProjection = this.cachedView.accounts.some(
      (a) =>
        (a.hold?.expiresAt && Date.parse(a.hold.expiresAt) <= t) ||
        (a.advisoryCooldown?.until && Date.parse(a.advisoryCooldown.until) <= t) ||
        (a.fetchedAt &&
          Math.round((t - Date.parse(a.fetchedAt)) / 1000) > 18000 &&
          a.windows.some((w) => w.type === 'session_5h' && !w.stale && !w.resetsAt && w.resetInSec !== 0)) ||
        (a.source === 'local_linux' &&
          (a.windows.some(
            (w) =>
              w.resetsAt &&
              new Date(w.resetsAt).getTime() <= t &&
              w.usedPct !== null &&
              w.usedPct !== 0
          ) ||
            (a.status === 'rate_limited' &&
              a.windows.length > 0 &&
              a.windows.every((w) => w.resetsAt !== null && new Date(w.resetsAt).getTime() <= t))))
    );
    if (needsResetProjection) {
      this.doInvalidate();
    }
  }

  getView(now?: number): { view: QuotaView; version: number; etag: string } {
    const t = now ?? Date.now();
    this.checkResetProjection(t);
    if (!this.cachedView) {
      const accounts = this.getAccounts();
      const ctx = this.getContext();
      this.cachedView = buildQuotaView(accounts, ctx, t);
    }
    return {
      view: this.cachedView,
      version: this.version,
      etag: this.getETag(),
    };
  }

  get(query?: QuotaQuery, now?: number): { view: QuotaView; version: number; etag: string } {
    const base = this.getView(now);
    const filtered = filterQuotaView(base.view, query, now);
    return {
      view: filtered,
      version: this.version,
      etag: this.getETag(),
    };
  }

  metricsText(now?: number): string {
    const t = now ?? Date.now();
    this.checkResetProjection(t);
    if (this.cachedMetricsText && this.cachedMetricsVersion === this.version) {
      return this.cachedMetricsText;
    }

    const { view } = this.getView(t);
    if (!this.renderMetricsFn) {
      throw new Error('renderMetricsFn not configured');
    }
    const rendered = this.renderMetricsFn(view, t);
    this.cachedMetricsText = rendered;
    this.cachedMetricsVersion = this.version;
    return rendered;
  }
}
