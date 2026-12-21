import { createHash } from 'node:crypto';
import type { CpaManualHoldRecord, ServerAccount } from './store';
import type { AvailableModelInfo, QuotaBucket } from '../../src/models/types';
import type { RoutingConfig, WeightPlan } from '../../src/services/cpa/routingPlanner';
import { headroom } from '../../src/services/cpa/routingPlanner';
import { dualRingData } from '../../src/services/capacity';
import { forecastWindow, type StatPoint } from '../../src/services/stats';
import type { CpaLink } from '../../src/services/cpa/reconcile';
import type { CpaSyncStatus } from './cpaSync';
import { accountFamily } from '../../src/services/liteLlmUsage';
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
  openIncidents?: Array<{ accountId: string; credMtimeMs: number | null }>;
}

export interface QuotaQuery {
  provider?: string[]; // repeatable: claude, chatgpt, gemini, antigravity
  source?: 'cpa' | 'native' | 'local_linux' | 'all';
  account?: string;
  email?: string;
  linuxUser?: string | string[];
  excludeLinuxUser?: string | string[];
  linuxHost?: string;
  model?: string;
  minRemainingPct?: number;
  maxAgeSeconds?: number;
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
  actionUrl?: string | null;
  incidentCredMtimeMs?: number | null;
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
  operational?: boolean;
  nonOperationalReason?: string | null;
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
  if (!projected.isActive || st === 'paused' || st === 'quarantined' || st === 'reauth_required' || st === 'needs_verification' || st === 'rate_limited') {
    const reason =
      !projected.isActive || st === 'paused'
        ? 'Account paused in FQD'
        : st === 'quarantined'
          ? 'Account quarantined'
          : st === 'needs_verification'
            ? 'Account verification required'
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

export interface QuotaProviderBucketSummary {
  key: string;
  windowType: string;
  sampleCount: number;
  avgRemainingPct: number | null;
  minRemainingPct: number | null;
  maxRemainingPct: number | null;
  exhaustedCount: number;
  earliestResetAt: string | null;
  earliestResetInSec: number | null;
}

export interface QuotaProviderSummary {
  family: string;
  providerTypes: string[];
  sources: { cpa: number; native: number; local_linux: number };
  accountsTotal: number;
  accountsOperational: number;
  accountsExhausted: number;
  accountsAttention: number;
  stale5hCount: number;
  tightestAvgRemainingPct: number | null;
  fiveHourAvgRemainingPct: number | null;
  sevenDayAvgRemainingPct: number | null;
  maxRemainingPct: number | null;
  bestAccountId: string | null;
  earliestResetAt: string | null;
  oldestFetchedAt: string | null;
  maxAgeSeconds: number | null;
  buckets: QuotaProviderBucketSummary[];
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
  providers?: QuotaProviderSummary[];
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

    const openIncident = ctx?.openIncidents?.find((inc) => inc.accountId === acc.id);
    const baseItem: QuotaAccountItem = {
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
      actionUrl: projectedSnapshot?.actionUrl ?? null,
      incidentCredMtimeMs: openIncident?.credMtimeMs ?? null,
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
    };
    const op = evaluateAccountOperational(baseItem, t);
    accountItems.push({ ...baseItem, operational: op.operational, nonOperationalReason: op.nonOperationalReason });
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

function hasTosIndicator(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    /\btos\b/.test(lower) ||
    lower.includes('tos_violation') ||
    lower.includes('terms of service') ||
    lower.includes('has been disabled') ||
    lower.includes('only authorized for use with claude code') ||
    (lower.includes('403') &&
      (lower.includes('restriction') ||
        lower.includes('violation') ||
        lower.includes('appeal') ||
        lower.includes('disabled')))
  );
}

/** Shared server-side operational eligibility & TOS classification. */
export function evaluateAccountOperational(
  account: QuotaAccountItem,
  now: number = Date.now(),
  maxAgeSeconds?: number
): { operational: boolean; nonOperationalReason: string | null } {
  const errText = account.error || '';
  if (account.status === 'quarantined') {
    return { operational: false, nonOperationalReason: hasTosIndicator(errText) ? 'tos' : 'quarantined' };
  }
  if (account.hold && (!account.hold.expiresAt || Date.parse(account.hold.expiresAt) > now)) {
    if (account.hold.holdType === 'quarantine') {
      const holdText = `${account.hold.reason || ''} ${errText}`;
      return { operational: false, nonOperationalReason: hasTosIndicator(holdText) ? 'tos' : 'quarantined' };
    }
    return { operational: false, nonOperationalReason: 'hold' };
  }
  if (account.isActive === false || account.status === 'paused') {
    return { operational: false, nonOperationalReason: 'paused' };
  }
  if (account.status === 'needs_verification') {
    return { operational: false, nonOperationalReason: 'needs_verification' };
  }
  if (account.status === 'reauth_required') {
    return { operational: false, nonOperationalReason: 'reauth_required' };
  }
  if (account.status === 'logged_out') {
    return { operational: false, nonOperationalReason: 'logged_out' };
  }
  if (account.advisoryCooldown && Date.parse(account.advisoryCooldown.until) > now) {
    return { operational: false, nonOperationalReason: 'advisory_cooldown' };
  }
  if (account.routing.cooldown || account.routing.applied === 0) {
    return { operational: false, nonOperationalReason: 'routing_cooldown' };
  }
  if (account.stale) {
    return { operational: false, nonOperationalReason: 'stale' };
  }
  if (typeof maxAgeSeconds === 'number' && Number.isFinite(maxAgeSeconds) && account.ageSeconds > maxAgeSeconds) {
    return { operational: false, nonOperationalReason: 'max_age_exceeded' };
  }
  if (account.status === 'rate_limited') {
    return { operational: false, nonOperationalReason: 'rate_limited' };
  }
  if (account.status === 'error' || account.status === 'not_configured') {
    return { operational: false, nonOperationalReason: 'error' };
  }
  if (account.guidance === 'cooldown') {
    return { operational: false, nonOperationalReason: 'advisory_cooldown' };
  }
  const rem = account.modelRemainingPct ?? account.effectiveRemainingPct;
  const windows = account.modelWindows ?? account.windows;
  if ((typeof rem === 'number' && rem <= 0) || windows.some((w) => w.exhausted)) {
    return { operational: false, nonOperationalReason: 'exhausted' };
  }
  return { operational: true, nonOperationalReason: null };
}

function normalizeUserList(raw?: string | string[]): string[] {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  return items
    .flatMap((s) => s.split(','))
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/** Aggregates per-provider remaining quota summaries over an already-filtered list of accounts. */
export function buildProviderSummaries(
  accounts: QuotaAccountItem[],
  now: number = Date.now()
): QuotaProviderSummary[] {
  const byFamily = new Map<string, QuotaAccountItem[]>();
  for (const a of accounts) {
    const fam = accountFamily(a.provider);
    const list = byFamily.get(fam) ?? [];
    list.push(a);
    byFamily.set(fam, list);
  }

  const avgInt = (vals: number[]): number | null =>
    vals.length ? Math.round(vals.reduce((s, v) => s + v, 0) / vals.length) : null;

  const summaries: QuotaProviderSummary[] = [];
  for (const [family, accs] of byFamily.entries()) {
    const providerTypes = [...new Set(accs.map((a) => a.provider))].sort();
    const sources = { cpa: 0, native: 0, local_linux: 0 };
    let accountsOperational = 0;
    let accountsExhausted = 0;
    let accountsAttention = 0;
    let stale5hCount = 0;
    let earliestResetMs: number | null = null;
    let oldestFetchedMs: number | null = null;
    let maxAgeSeconds: number | null = null;

    const attentionReasons = new Set(['exhausted', 'rate_limited', 'tos', 'quarantined', 'needs_verification', 'reauth_required']);
    const bucketAgg = new Map<
      string,
      {
        windowType: string;
        vals: number[];
        exhaustedCount: number;
        earliestResetMs: number | null;
      }
    >();

    for (const a of accs) {
      sources[a.source]++;
      const op = a.operational !== undefined ? { operational: a.operational, nonOperationalReason: a.nonOperationalReason ?? null } : evaluateAccountOperational(a, now);
      if (op.operational) accountsOperational++;
      const windows = a.modelWindows ?? a.windows;
      if (op.nonOperationalReason === 'exhausted' || op.nonOperationalReason === 'rate_limited' || windows.some((w) => w.exhausted)) {
        accountsExhausted++;
      }
      if (op.nonOperationalReason && attentionReasons.has(op.nonOperationalReason)) {
        accountsAttention++;
      }
      if (windows.some((w) => w.type === 'session_5h' && w.stale)) {
        stale5hCount++;
      }
      if (a.fetchedAt) {
        const fms = Date.parse(a.fetchedAt);
        if (Number.isFinite(fms) && (oldestFetchedMs === null || fms < oldestFetchedMs)) {
          oldestFetchedMs = fms;
        }
        maxAgeSeconds = maxAgeSeconds === null ? a.ageSeconds : Math.max(maxAgeSeconds, a.ageSeconds);
      }

      for (const w of windows) {
        let b = bucketAgg.get(w.id);
        if (!b) {
          b = { windowType: w.type, vals: [], exhaustedCount: 0, earliestResetMs: null };
          bucketAgg.set(w.id, b);
        }
        if (typeof w.remainingPct === 'number' && Number.isFinite(w.remainingPct) && !w.stale) {
          b.vals.push(w.remainingPct);
        }
        if (w.exhausted) {
          b.exhaustedCount++;
        }
        if (w.resetsAt && (w.resetInSec === null || w.resetInSec > 0)) {
          const rms = Date.parse(w.resetsAt);
          if (Number.isFinite(rms) && rms > now) {
            if (b.earliestResetMs === null || rms < b.earliestResetMs) b.earliestResetMs = rms;
            if (earliestResetMs === null || rms < earliestResetMs) earliestResetMs = rms;
          }
        }
      }
    }

    const opAccs = accs.filter((a) => (a.operational !== undefined ? a.operational : evaluateAccountOperational(a, now).operational));
    const tightestVals: number[] = [];
    const fiveHourVals: number[] = [];
    const sevenDayVals: number[] = [];
    let maxRemainingPct: number | null = null;
    let bestAccountId: string | null = null;

    for (const a of opAccs) {
      const rem = a.modelRemainingPct ?? a.effectiveRemainingPct;
      if (typeof rem === 'number' && Number.isFinite(rem)) {
        tightestVals.push(rem);
        if (maxRemainingPct === null || rem > maxRemainingPct) {
          maxRemainingPct = rem;
          bestAccountId = a.id;
        }
      }
      const windows = a.modelWindows ?? a.windows;
      const f5 = windows
        .filter((w) => w.type === 'session_5h' && !w.stale && typeof w.remainingPct === 'number' && Number.isFinite(w.remainingPct))
        .map((w) => w.remainingPct as number);
      if (f5.length) fiveHourVals.push(Math.min(...f5));

      const f7 = windows
        .filter((w) => w.type === 'weekly_7d' && !w.stale && typeof w.remainingPct === 'number' && Number.isFinite(w.remainingPct))
        .map((w) => w.remainingPct as number);
      if (f7.length) sevenDayVals.push(Math.min(...f7));
    }

    const buckets: QuotaProviderBucketSummary[] = [...bucketAgg.entries()]
      .sort(([ka], [kb]) => ka.localeCompare(kb))
      .map(([key, b]) => ({
        key,
        windowType: b.windowType,
        sampleCount: b.vals.length,
        avgRemainingPct: avgInt(b.vals),
        minRemainingPct: b.vals.length ? Math.round(Math.min(...b.vals)) : null,
        maxRemainingPct: b.vals.length ? Math.round(Math.max(...b.vals)) : null,
        exhaustedCount: b.exhaustedCount,
        earliestResetAt: b.earliestResetMs !== null ? new Date(b.earliestResetMs).toISOString() : null,
        earliestResetInSec: b.earliestResetMs !== null ? Math.max(1, Math.round((b.earliestResetMs - now) / 1000)) : null,
      }));

    summaries.push({
      family,
      providerTypes,
      sources,
      accountsTotal: accs.length,
      accountsOperational,
      accountsExhausted,
      accountsAttention,
      stale5hCount,
      tightestAvgRemainingPct: avgInt(tightestVals),
      fiveHourAvgRemainingPct: avgInt(fiveHourVals),
      sevenDayAvgRemainingPct: avgInt(sevenDayVals),
      maxRemainingPct: maxRemainingPct !== null ? Math.round(maxRemainingPct) : null,
      bestAccountId,
      earliestResetAt: earliestResetMs !== null ? new Date(earliestResetMs).toISOString() : null,
      oldestFetchedAt: oldestFetchedMs !== null ? new Date(oldestFetchedMs).toISOString() : null,
      maxAgeSeconds,
      buckets,
    });
  }

  return summaries.sort((a, b) => b.accountsTotal - a.accountsTotal || a.family.localeCompare(b.family));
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

  const includeUsers = normalizeUserList(query?.linuxUser);
  if (includeUsers.length > 0) {
    const allowedUsers = new Set(includeUsers);
    accounts = accounts.filter((a) => allowedUsers.has((a.linuxUser || '').toLowerCase()));
  }

  const excludeUsers = normalizeUserList(query?.excludeLinuxUser);
  if (excludeUsers.length > 0) {
    const excludedUsers = new Set(excludeUsers);
    accounts = accounts.filter((a) => !excludedUsers.has((a.linuxUser || '').toLowerCase()));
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

  accounts = accounts.map((a) => {
    const op = evaluateAccountOperational(a, t, query?.maxAgeSeconds);
    return { ...a, operational: op.operational, nonOperationalReason: op.nonOperationalReason };
  });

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
  const allowLocalLinux = Boolean(query?.source === 'local_linux' || query?.linuxHost || normalizeUserList(query?.linuxUser).length > 0);
  const t = now ?? Date.now();
  const eligible = filtered.accounts.filter((a) => {
    if (a.source === 'local_linux' && !allowLocalLinux) return false;
    return evaluateAccountOperational(a, t, query?.maxAgeSeconds).operational;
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
    const t = now ?? Date.now();
    const base = this.getView(t);
    const filtered = filterQuotaView(base.view, query, t);
    const providers = buildProviderSummaries(filtered.accounts, t);
    const viewWithProviders: QuotaView = { ...filtered, providers };

    const qKey = query
      ? JSON.stringify({
          provider: query.provider ? [...query.provider].sort() : undefined,
          source: query.source,
          account: query.account,
          email: query.email,
          linuxUser: normalizeUserList(query.linuxUser).sort(),
          excludeLinuxUser: normalizeUserList(query.excludeLinuxUser).sort(),
          linuxHost: query.linuxHost,
          model: query.model,
          minRemainingPct: query.minRemainingPct,
          maxAgeSeconds: query.maxAgeSeconds,
        })
      : '';
    const stateSig = filtered.accounts
      .map((a) => `${a.id}:${a.stale ? 1 : 0}:${a.operational ? 1 : 0}:${a.nonOperationalReason || ''}`)
      .join(',');
    const timeBucket = Math.floor(t / 15_000);
    const hash = createHash('sha1').update(`${this.version}|${qKey}|${timeBucket}|${stateSig}`).digest('hex').slice(0, 12);

    return {
      view: viewWithProviders,
      version: this.version,
      etag: `W/"${this.version}-${hash}"`,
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
