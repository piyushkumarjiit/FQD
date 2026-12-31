import type {
  LimitSeverity,
  ProviderType,
  QuotaBucket,
  QuotaWindowType,
  SyncStatus,
  UsageSnapshot,
} from '../../models/types';
/** Access tokens are refreshed proactively within this window before expiry. */
export const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
/** Map a numeric utilization percentage (0..100) to a severity level. */
export const calculateSeverity = (utilization: number | null): LimitSeverity =>
  utilization === null || Number.isNaN(utilization)
    ? 'unavailable'
    : utilization >= 100
      ? 'exhausted'
      : utilization >= 90
        ? 'critical'
        : utilization >= 70
          ? 'warning'
          : ('normal' as LimitSeverity);
/** Return whole seconds remaining until `resetsAtIso`, clamped at zero. */
export const secondsUntil = (resetsAtIso: string | null): number | undefined => {
  if (!resetsAtIso) return undefined;
  const epochMs = Date.parse(resetsAtIso);
  return Number.isNaN(epochMs) ? undefined : Math.max(0, Math.floor((epochMs - Date.now()) / 1000));
};
const roundTenth = (value: number): number => Math.round(value * 10) / 10;
/** Construct a normalized `QuotaBucket` with clamped/rounded percentages and severity. */
export const makeBucket = (
  ...args: [
    id: string,
    label: string,
    windowType: QuotaWindowType,
    utilization: number | null,
    resetsAt: string | null,
    details?: Record<string, any>,
  ]
): QuotaBucket => {
  const [id, label, windowType, utilization, resetsAt, details] = args;
  const valid = utilization !== null && !Number.isNaN(utilization);
  const clamped = valid ? Math.min(100, Math.max(0, roundTenth(utilization))) : null;
  return Object.assign(
    { id, label, windowType },
    {
      utilizationPercent: clamped,
      remainingPercent: clamped === null ? null : roundTenth(100 - clamped),
      resetsAt,
      resetSecondsRemaining: secondsUntil(resetsAt),
      isExhausted: clamped !== null && clamped >= 100,
      severity: calculateSeverity(clamped),
      details,
    },
  );
};
/** Build an empty `UsageSnapshot` representing an error or unconfigured state. */
export const failureSnapshot = (
  ...args: [
    accountId: string,
    providerType: ProviderType,
    status: SyncStatus,
    errorMessage: string,
    planName?: string,
  ]
): UsageSnapshot => {
  const [accountId, providerType, status, errorMessage, planName = ''] = args;
  return Object.assign(
    { accountId, providerType },
    { planName, status, errorMessage },
    { fetchedAt: new Date().toISOString(), buckets: [] as QuotaBucket[] },
  );
};
/** Return true when an OAuth access token expires within `TOKEN_REFRESH_MARGIN_MS`. */
export const needsRefresh = (expiresAt: number | undefined): boolean =>
  typeof expiresAt === 'number' && expiresAt > 0 && expiresAt - Date.now() < TOKEN_REFRESH_MARGIN_MS;
const withoutActionUrl = (snapshot: UsageSnapshot): UsageSnapshot => {
  const copy = { ...snapshot };
  delete copy.actionUrl;
  return copy;
};
/** Preserve the last known quota buckets as stale during transient sync failures instead of clearing them. */
export const mergeWithPrevious = (
  ...[fresh, previous]: [UsageSnapshot, UsageSnapshot | undefined]
): UsageSnapshot => {
  if (fresh.status === 'ok' || fresh.status === 'not_configured') return withoutActionUrl(fresh);
  if (!previous?.buckets.length) {
    return fresh.status === 'rate_limited' ? withoutActionUrl(fresh) : fresh;
  }
  const staleFlag = true;
  const stale: UsageSnapshot = Object.assign({}, previous, {
    isStale: staleFlag,
    status: fresh.status, errorMessage: fresh.errorMessage,
  });
  if (fresh.status === 'rate_limited') delete stale.actionUrl;
  else if (fresh.actionUrl !== undefined) stale.actionUrl = fresh.actionUrl;
  else if (fresh.status !== previous.status) delete stale.actionUrl;
  return stale;
};
/** Return the non-monthly quota bucket with the highest utilization. */
export const bindingBucket = (snapshot: UsageSnapshot | undefined): QuotaBucket | undefined =>
  snapshot?.buckets.reduce<QuotaBucket | undefined>((best, candidate) => {
    if (candidate.utilizationPercent === null || candidate.windowType === 'monthly_30d') return best;
    if (!best || (candidate.utilizationPercent ?? 0) > (best.utilizationPercent ?? 0)) return candidate;
    return best;
  }, undefined);
