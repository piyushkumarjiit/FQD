import type {
  WatermarkFleetOverview,
  WatermarkAccountView,
  WatermarkAccountState,
  ManualHoldType,
} from '../../../../server/src/cpaWatermarkTypes';
import { effectiveAccountState } from '../../../../server/src/cpaWatermarkTypes';
import type { Account } from '../../api';
import { dualRingData, type RingWindow } from '../../../../src/services/capacity';
import { DEFAULT_STATUS_LEVELS, levelsForTier, type TieredStatusLevels } from '../../../../src/constants/statusLevels';

/* ---------------- 2. Invariant Violation Detection ---------------- */

export interface InvariantViolation {
  id: string;
  accountId: string;
  accountName: string;
  provider: string;
  type: 'leaked_weight' | 'not_disabled' | 'unairgapped_429';
  message: string;
  currentWeight: number;
  upstreamState: string;
  recent429Count: number;
}

export function detectInvariantViolations(
  overview: WatermarkFleetOverview | null,
  fallbackAccounts: Account[] = [],
  levels: TieredStatusLevels = DEFAULT_STATUS_LEVELS
): InvariantViolation[] {
  const violations: InvariantViolation[] = [];
  const accountViews = overview?.accounts || [];

  if (accountViews.length > 0) {
    for (const acc of accountViews) {
      const isExhaustedOrQuarantined =
        acc.state === 'exhausted' ||
        acc.state === 'quarantined' ||
        acc.manualHold === 'quarantine' ||
        acc.manualHold === 'airgap';

      if (isExhaustedOrQuarantined && acc.currentWeight > 0) {
        violations.push({
          id: `inv-weight-${acc.accountId}`,
          accountId: acc.accountId,
          accountName: acc.name,
          provider: acc.provider,
          type: 'leaked_weight',
          message: `Account marked upstream as ${acc.state.toUpperCase()} but still has active routing weight ${acc.currentWeight} > 0. Traffic is leaking to an unviable credential!`,
          currentWeight: acc.currentWeight,
          upstreamState: acc.state,
          recent429Count: acc.recentErrors15m?.http429 || 0,
        });
      }

      const strikes = acc.recentErrors15m?.http429 || 0;
      // Quarantine and airgap both take the account out of CLIProxy (weight 0, disabled).
      const outOfPool = acc.state === 'airgapped' || acc.state === 'quarantined' || acc.manualHold !== 'none';
      if (strikes > 0 && !outOfPool) {
        violations.push({
          id: `inv-429-${acc.accountId}`,
          accountId: acc.accountId,
          accountName: acc.name,
          provider: acc.provider,
          type: 'unairgapped_429',
          message: `${strikes} HTTP 429 rate limit strike(s) logged on this account within the last 15m. Put it in cooldown to take it out of the pool.`,
          currentWeight: acc.currentWeight,
          upstreamState: acc.state,
          recent429Count: strikes,
        });
      }
    }
  } else if (fallbackAccounts.length > 0) {
    for (const a of fallbackAccounts) {
      if (a.readOnly) continue;
      const buckets = a.latestSnapshot?.buckets || [];
      const lowest = buckets.length > 0
        ? Math.min(...buckets.map((b) => b.remainingPercent ?? 100))
        : 100;
      const is429 = a.latestSnapshot?.status === 'rate_limited';
      const isExhausted = is429 || lowest <= levels.pro.exhaustedPct;

      if (isExhausted && a.isActive) {
        violations.push({
          id: `inv-fb-${a.id}`,
          accountId: a.id,
          accountName: a.name,
          provider: a.providerType,
          type: is429 ? 'unairgapped_429' : 'leaked_weight',
          message: is429
            ? 'Account suffered 429 rate limit strikes but remains active in routing pool!'
            : `Account exhausted (${lowest}% headroom) but still enabled and active!`,
          currentWeight: 100,
          upstreamState: is429 ? 'rate_limited' : 'exhausted',
          recent429Count: is429 ? 1 : 0,
        });
      }
    }
  }

  return violations;
}

/* ---------------- 3. Routing State ---------------- */

export function deriveRoutingEnforcement(
  account: Account,
  accountView?: WatermarkAccountView | null,
  levels: TieredStatusLevels = DEFAULT_STATUS_LEVELS
): {
  effectiveState: 'Active' | 'Tight' | 'Quarantined' | 'Airgapped';
  origin: 'manual' | 'auto';
  originLabel: string;
  weight: number;
  badgeClass: string;
} {
  const manualHold: ManualHoldType = accountView?.manualHold || 'none';
  let autoState: WatermarkAccountState = 'healthy';

  if (accountView) {
    autoState = accountView.state;
  } else {
    const buckets = account.latestSnapshot?.buckets || [];
    const lowest = buckets.length > 0
      ? Math.min(...buckets.map((b) => b.remainingPercent ?? 100))
      : 100;
    const lv = levelsForTier(levels, null);
    if (account.latestSnapshot?.status === 'rate_limited' || lowest <= lv.exhaustedPct) {
      autoState = 'exhausted';
    } else if (lowest <= lv.tightPct) {
      autoState = 'tight';
    }
  }

  const effective = effectiveAccountState(manualHold, autoState);
  const isManual = manualHold !== 'none';
  const origin: 'manual' | 'auto' = isManual ? 'manual' : 'auto';
  const originLabel = isManual
    ? `MANUAL HOLD (${manualHold.toUpperCase()})`
    : 'AUTO-TRIPWIRE';

  let effectiveLabel: 'Active' | 'Tight' | 'Quarantined' | 'Airgapped' = 'Active';
  let badgeClass = 'cpa-indicator-pill--route-active';

  if (effective === 'airgapped') {
    effectiveLabel = 'Airgapped';
    badgeClass = 'cpa-indicator-pill--route-airgapped';
  } else if (effective === 'quarantined') {
    effectiveLabel = 'Quarantined';
    badgeClass = 'cpa-indicator-pill--route-quarantined';
  } else if (effective === 'tight' || effective === 'draining' || effective === 'probation') {
    effectiveLabel = 'Tight';
    badgeClass = 'cpa-indicator-pill--route-tight';
  } else if (effective === 'exhausted') {
    effectiveLabel = 'Quarantined';
    badgeClass = 'cpa-indicator-pill--route-quarantined';
  }

  const weight = accountView?.currentWeight ?? (effectiveLabel === 'Airgapped' || effectiveLabel === 'Quarantined' ? 0 : 100);

  return {
    effectiveState: effectiveLabel,
    origin,
    originLabel,
    weight,
    badgeClass,
  };
}

/* ---------------- 4. Account Status ---------------- */

export type AccountStatus =
  | 'cooldown'
  | 'exhausted'
  | 'healthy'
  | 'tos'
  | 'quarantined'
  | 'needs_verification'
  | 'paused'
  | 'reauth'
  | 'logged_out';

export type AttentionStatus = 'exhausted' | 'tos' | 'quarantined' | 'needs_verification' | 'reauth';

export const ACCOUNT_STATUS_LABEL: Record<AccountStatus, string> = {
  cooldown: 'Cooldown',
  exhausted: 'Exhausted',
  healthy: 'Healthy',
  tos: 'TOS',
  quarantined: 'Quarantined',
  needs_verification: 'Verify',
  paused: 'Paused',
  reauth: 'Reauth',
  logged_out: 'Logged out',
};

export const ACCOUNT_STATUS_BADGE: Record<AccountStatus, string> = {
  cooldown: 'badge-cool',
  exhausted: 'badge-bad',
  healthy: 'badge-ok',
  tos: 'badge-tos',
  quarantined: 'badge-tos',
  needs_verification: 'badge-warn',
  paused: 'badge-cool',
  reauth: 'badge-warn',
  logged_out: 'badge-muted',
};

export function isGoogleProvider(providerType: string): boolean {
  return providerType === 'antigravity' || providerType === 'gemini';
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

export function isAccountQuarantined(account: Account): boolean {
  return account.latestSnapshot?.status === 'quarantined' || account.lastStatus === 'quarantined';
}

export function isTosAccount(account: Account, accountView?: WatermarkAccountView | null): boolean {
  if (!isAccountQuarantined(account) && accountView?.state !== 'quarantined') {
    return false;
  }
  const snapErr = account.latestSnapshot?.errorMessage || '';
  const lastErr = account.lastError || '';
  const vReason = accountView?.reason || '';
  return hasTosIndicator(snapErr) || hasTosIndicator(lastErr) || hasTosIndicator(vReason);
}

export function attentionGroupHeader(
  st: AttentionStatus,
  accounts: Account[]
): { title: string; subtitle: string } {
  switch (st) {
    case 'exhausted':
      return {
        title: 'Exhausted',
        subtitle: 'Out of quota. Callers routed here may get 429s',
      };
    case 'tos': {
      const allGoogle = accounts.length > 0 && accounts.every((a) => isGoogleProvider(a.providerType));
      return {
        title: 'TOS Restriction',
        subtitle: allGoogle
          ? 'Google 403 TOS notice — polling paused to protect account'
          : 'Provider TOS notice — polling paused to protect account',
      };
    }
    case 'quarantined':
      return {
        title: 'Quarantined',
        subtitle: 'Account quarantined — polling paused',
      };
    case 'needs_verification':
      return {
        title: 'Verification Required',
        subtitle: 'Account requires Google verification or appeal',
      };
    case 'reauth':
      return {
        title: 'Reauth Required',
        subtitle: 'Sign-in or credential refresh needed',
      };
  }
}

/**
 * Projects reset-elapsed buckets for read-only (event-driven) accounts without polling.
 */
export function effectiveSnapshot(account: Account, nowMs: number = Date.now()) {
  const snap = account.latestSnapshot;
  if (!snap || !account.readOnly) return snap;
  return {
    ...snap,
    buckets: snap.buckets.map((b) => {
      const resetMs = b.resetsAt ? new Date(b.resetsAt).getTime() : NaN;
      if (!Number.isNaN(resetMs) && resetMs <= nowMs) {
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
  };
}

/** The 5-hour and weekly windows of an account, each null when the provider does not report it. */
export function quotaWindows(account: Account): {
  fiveHour: RingWindow | null;
  weekly: RingWindow | null;
  binding: RingWindow | null;
  isStale5h: boolean;
  extras: RingWindow[];
} {
  const snap = effectiveSnapshot(account);
  const ring = dualRingData(snap);
  const all = [ring.outer, ring.inner].filter((w): w is RingWindow => Boolean(w));
  const isStale5h = Boolean(
    snap?.buckets?.some((b) => b.windowType === 'session_5h' && (b.remainingPercent === null || b.details?.stale === true))
  );
  return {
    fiveHour: all.find((w) => w.short === '5h') ?? null,
    weekly: all.find((w) => w.short === '7d') ?? null,
    binding: ring.binding,
    isStale5h,
    extras: ring.extras ?? [],
  };
}

/**
 * The status shown for an account, one rule for every page.
 * TOS: Google 403 Terms of Service restriction flagged.
 * Cooldown: FQD or an admin took the account out of the CLIProxy pool.
 * Exhausted: for CLIProxy accounts, the state the server reports from the routing
 * policy; otherwise the tightest window against the policy levels for the account's tier.
 * Healthy: normal operational pool member.
 */
export function accountStatus(
  account: Account,
  accountView?: WatermarkAccountView | null,
  levels: TieredStatusLevels = DEFAULT_STATUS_LEVELS
): AccountStatus {
  if (isTosAccount(account, accountView)) {
    return 'tos';
  }
  if (isAccountQuarantined(account)) {
    return 'quarantined';
  }
  if (
    !account.readOnly &&
    accountView &&
    (accountView.manualHold !== 'none' ||
      accountView.isDisabled ||
      accountView.state === 'quarantined' ||
      accountView.state === 'airgapped')
  ) {
    return 'cooldown';
  }
  if (account.readOnly && !account.isActive) {
    return 'paused';
  }
  const snap = effectiveSnapshot(account);
  if (snap?.status === 'needs_verification' || account.lastStatus === 'needs_verification') return 'needs_verification';
  if (snap?.status === 'reauth_required' || account.lastStatus === 'reauth_required') return 'reauth';
  if (snap?.status === 'not_configured' || account.lastStatus === 'not_configured') return 'logged_out';
  if (snap?.status === 'rate_limited' || account.lastStatus === 'rate_limited') {
    const hasActiveBucket = Boolean(snap?.buckets.some((b) => b.resetsAt !== null));
    if (!account.readOnly || !snap || snap.buckets.length === 0 || hasActiveBucket) {
      return 'exhausted';
    }
  }
  if (!account.readOnly && accountView) {
    if (accountView.state === 'exhausted') return 'exhausted';
    return 'healthy';
  }
  const lv = levelsForTier(levels, null);
  const binding = dualRingData(snap).binding;
  if (binding && binding.remaining <= lv.exhaustedPct) return 'exhausted';
  return 'healthy';
}
