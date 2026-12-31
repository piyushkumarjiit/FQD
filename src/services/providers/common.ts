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
export function calculateSeverity(utilization: number | null): LimitSeverity {
  if (utilization === null || Number.isNaN(utilization)) {
    return 'unavailable';
  }
  if (utilization >= 100) {
    return 'exhausted';
  }
  if (utilization >= 90) {
    return 'critical';
  }
  if (utilization >= 70) {
    return 'warning';
  }
  return 'normal';
}

/** Return whole seconds remaining until `resetsAtIso`, clamped at zero. */
export function secondsUntil(resetsAtIso: string | null): number | undefined {
  if (!resetsAtIso) {
    return undefined;
  }
  const targetMs = Date.parse(resetsAtIso);
  if (Number.isNaN(targetMs)) {
    return undefined;
  }
  return Math.max(0, Math.floor((targetMs - Date.now()) / 1000));
}

/** Construct a normalized `QuotaBucket` with clamped/rounded percentages and severity. */
export function makeBucket(
  id: string,
  label: string,
  windowType: QuotaWindowType,
  utilization: number | null,
  resetsAt: string | null,
  details?: Record<string, any>
): QuotaBucket {
  const clamped =
    utilization === null || Number.isNaN(utilization)
      ? null
      : Math.min(100, Math.max(0, Math.round(utilization * 10) / 10));

  return {
    id,
    label,
    windowType,
    utilizationPercent: clamped,
    remainingPercent: clamped === null ? null : Math.round((100 - clamped) * 10) / 10,
    resetsAt,
    resetSecondsRemaining: secondsUntil(resetsAt),
    isExhausted: clamped !== null && clamped >= 100,
    severity: calculateSeverity(clamped),
    details,
  };
}

/** Build an empty `UsageSnapshot` representing an error or unconfigured state. */
export function failureSnapshot(
  accountId: string,
  providerType: ProviderType,
  status: SyncStatus,
  errorMessage: string,
  planName = ''
): UsageSnapshot {
  return {
    accountId,
    providerType,
    planName,
    status,
    errorMessage,
    fetchedAt: new Date().toISOString(),
    buckets: [],
  };
}

/** Return true when an OAuth access token expires within `TOKEN_REFRESH_MARGIN_MS`. */
export function needsRefresh(expiresAt: number | undefined): boolean {
  if (!expiresAt) {
    return false;
  }
  return expiresAt - Date.now() < TOKEN_REFRESH_MARGIN_MS;
}

/**
 * Preserve the last known quota buckets as stale during transient sync failures
 * instead of clearing the displayed metrics.
 */
export function mergeWithPrevious(
  fresh: UsageSnapshot,
  previous: UsageSnapshot | undefined
): UsageSnapshot {
  if (fresh.status === 'ok' || fresh.status === 'not_configured') {
    const { actionUrl: _drop, ...rest } = fresh;
    return rest;
  }
  if (!previous || !previous.buckets.length) {
    if (fresh.status === 'rate_limited') {
      const { actionUrl: _drop, ...rest } = fresh;
      return rest;
    }
    return fresh;
  }
  const merged: UsageSnapshot = {
    ...previous,
    status: fresh.status,
    errorMessage: fresh.errorMessage,
    fetchedAt: previous.fetchedAt,
    isStale: true,
  };
  if (fresh.status === 'rate_limited') {
    delete merged.actionUrl;
  } else if (fresh.actionUrl !== undefined) {
    merged.actionUrl = fresh.actionUrl;
  } else if (fresh.status !== previous.status) {
    delete merged.actionUrl;
  }
  return merged;
}

/** Return the non-monthly quota bucket with the highest utilization. */
export function bindingBucket(snapshot: UsageSnapshot | undefined): QuotaBucket | undefined {
  if (!snapshot) {
    return undefined;
  }
  let highest: QuotaBucket | undefined;
  for (const bucket of snapshot.buckets) {
    if (bucket.utilizationPercent === null || bucket.windowType === 'monthly_30d') {
      continue;
    }
    if (!highest || (bucket.utilizationPercent ?? 0) > (highest.utilizationPercent ?? 0)) {
      highest = bucket;
    }
  }
  return highest;
}
