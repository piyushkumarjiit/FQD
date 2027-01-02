import React from 'react';
import type { ProviderType, QuotaBucket } from '../../../../src/models/types';
import type { WatermarkAccountView, WatermarkFleetOverview } from '../../../../server/src/cpaWatermarkTypes';
import type { TelemetryResponse } from '../../../../src/services/telemetryService';
import { DEFAULT_STATUS_LEVELS, levelsForTier, type StatusLevels, type TieredStatusLevels } from '../../../../src/constants/statusLevels';
import { LAB_BRAND_PALETTES, PROVIDER_NAMES } from '../../../../src/constants/theme';
import { accountFamily } from '../../../../src/services/liteLlmUsage';
export { accountFamily };
import { href, setParams } from '../../route';
import type { Account } from '../../api';
import {
  accountStatus,
  effectiveSnapshot,
  isGoogleProvider,
  quotaWindows,
  ACCOUNT_STATUS_LABEL,
  type AccountStatus,
} from './cpaUiUtils';

/* ---------------- data shared by every page ---------------- */

export interface PanelData {
  accounts: Account[];
  overview: WatermarkFleetOverview | null;
  telemetry: TelemetryResponse | null;
  levels: TieredStatusLevels;
  gateways: { cliproxyUrl: string | null; litellmUrl: string | null };
  intervalMin: number;
  pollingMode?: 'auto' | 'manual';
  cpaActiveOnlyPolling?: boolean;
  cpaActiveWindowMin?: number;
  cpaUsageHealthy?: boolean;
  unauthenticatedQuotaRead?: { mode: 'off' | 'allowlist'; allowlist: string[] };
  telegram?: boolean;
  localIngest?: boolean;
  usageWindowRetentionDays?: number;
}

export function viewOf(data: PanelData, accountId: string): WatermarkAccountView | null {
  return data.overview?.accounts.find((v) => v.accountId === accountId) ?? null;
}

export function statusOf(data: PanelData, a: Account): AccountStatus {
  return accountStatus(a, viewOf(data, a.id), data.levels);
}

/** Levels that apply to one account (its policy tier; Pro when unknown). */
export function levelsOf(data: PanelData, a: Account): StatusLevels {
  return levelsForTier(data.levels, viewOf(data, a.id)?.tier);
}

/** Slot number shown next to accounts: their position in the account list. */
export function slotOf(data: PanelData, a: Account): string {
  return String(data.accounts.findIndex((x) => x.id === a.id) + 1).padStart(2, '0');
}

export const familyOf = (a: Account): string => accountFamily(a.providerType);
export const providerName = (p: ProviderType | string): string => PROVIDER_NAMES[p as ProviderType] ?? String(p);
/** Brand colour for a provider; near-black brands (e.g. Cursor) use a neutral grey so they stay visible on the dark theme. */
export const providerColor = (p: ProviderType | string): string => {
  const hex = LAB_BRAND_PALETTES[p as ProviderType]?.primary;
  if (!hex || !/^#[0-9a-f]{6}$/i.test(hex)) return 'var(--muted)';
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return r + g + b < 150 ? 'var(--muted)' : hex;
};

/** Brand colour for a provider family (e.g. Google, Anthropic, DeepSeek, OpenAI). */
export const familyColor = (family: string): string => {
  const f = family.trim().toLowerCase();
  if (f === 'google') return providerColor('gemini');
  if (f === 'anthropic') return providerColor('claude');
  if (f === 'openai') return providerColor('chatgpt');
  if (f === 'deepseek') return providerColor('deepseek');
  return providerColor(f);
};

/** The window that decides status, and its reset time. */
export function bindingOf(a: Account): { label: string; remaining: number; resetsAt: string | null } | null {
  const b = quotaWindows(a).binding;
  return b ? { label: b.bucket.label, remaining: Math.round(b.remaining), resetsAt: b.bucket.resetsAt } : null;
}

/** One plain sentence explaining an account's status. */
export function reasonOf(data: PanelData, a: Account): string {
  const st = statusOf(data, a);
  const b = bindingOf(a);
  const lv = levelsOf(data, a);
  const back = b?.resetsAt ? ` Resets in ${untilText(b.resetsAt)}.` : '';
  if (st === 'tos') {
    if (a.readOnly) {
      return 'Account quarantined (403 TOS / disabled notice). Local reporter halted until credentials change.';
    }
    const rawErr = a.latestSnapshot?.errorMessage || a.lastError || '';
    if (isGoogleProvider(a.providerType)) {
      return 'Google 403 TOS notice · Appeal submitted. Polling paused in cooldown to protect account.';
    }
    return rawErr
      ? `${rawErr}. Polling paused to protect account.`
      : 'Provider TOS notice. Polling paused to protect account.';
  }
  if (st === 'quarantined') {
    const rawErr = a.latestSnapshot?.errorMessage || a.lastError || '';
    return rawErr
      ? `Account quarantined (${rawErr}). Polling paused.`
      : 'Account quarantined due to a terminal error. Polling paused.';
  }
  if (st === 'paused') {
    return 'Paused by operator (429 / TOS protection). Alerts muted and upstream checks halted.';
  }
  if (st === 'needs_verification') {
    const rawErr = a.latestSnapshot?.errorMessage || a.lastError || '';
    return rawErr ? `Verification required (${rawErr}).` : 'Account verification required.';
  }
  if (st === 'reauth') {
    return a.readOnly
      ? 'Sign-in expired on host; waiting for user to re-authenticate locally.'
      : 'Session expired — sign in again to resume monitoring.';
  }
  if (st === 'logged_out') {
    return 'Logged out on host (no local credentials present).';
  }
  if (st === 'cooldown') {
    const hold = viewOf(data, a.id)?.manualHold;
    return hold && hold !== 'none'
      ? 'Taken out of rotation by an admin. Not receiving traffic.'
      : 'Taken out of rotation by the routing policy. Not receiving traffic.';
  }
  if (st === 'exhausted' && (a.latestSnapshot?.status === 'rate_limited' || a.lastStatus === 'rate_limited')) {
    return a.readOnly
      ? `The provider rate-limited this local account.${back}`
      : `The provider is rate-limiting this account, so callers may get 429 errors.${back}`;
  }
  if (!b) return 'The provider has not reported any quota for this account yet.';
  if (st === 'exhausted') {
    if (b.remaining <= lv.exhaustedPct) {
      return `${b.label} at ${b.remaining}%, at or below the policy hard stop (${lv.exhaustedPct}%). Callers routed here may get 429 errors.${back}`;
    }
    const v = viewOf(data, a.id);
    const breached = v?.windows?.find((w) => w.currentRemainingPct <= lv.exhaustedPct);
    if (breached) {
      const wBack = breached.resetsAt ? ` Resets in ${untilText(breached.resetsAt)}.` : '';
      return `${breached.label} at ${Math.round(breached.currentRemainingPct)}%, at or below the policy hard stop (${lv.exhaustedPct}%). Callers routed here may get 429 errors.${wBack}`;
    }
    const proj = v?.windows?.find((w) => w.projectedRemainingPct <= lv.exhaustedPct);
    if (proj || (v?.burnRatePerMin ?? 0) > 0) {
      const runway = v?.runwayMinutes ? ` in ~${v.runwayMinutes}m` : ' soon';
      return `High request velocity: projected to reach the hard stop (${lv.exhaustedPct}%)${runway} (${b.label} at ${b.remaining}%). Callers routed here may get 429 errors.${back}`;
    }
    return `Stopped by routing policy to protect quota (${b.label} at ${b.remaining}%). Callers routed here may get 429 errors.${back}`;
  }
  const activeSuffix = a.readOnly && (a.lastActiveAt || a.lastSyncAt)
    ? ` Last active ${agoText(a.lastActiveAt || a.lastSyncAt)}.`
    : '';
  const hasElapsedReset = Boolean(
    a.readOnly &&
    a.latestSnapshot?.buckets.some((bk) => bk.resetsAt && new Date(bk.resetsAt).getTime() <= Date.now())
  );
  if (hasElapsedReset) {
    return `Idle · quota reset passed (${b.label} projected at 100%).${activeSuffix}`;
  }
  if (a.readOnly && b) {
    return `Local push (${b.label} at ${b.remaining}%).${back}${activeSuffix}`;
  }
  return `Lowest quota: ${b.label} at ${b.remaining}%.`;
}

/* ---------------- formatting ---------------- */

export function agoText(iso: string | null | undefined): string {
  if (!iso) return 'unknown';
  const sec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (isNaN(sec)) return 'unknown';
  if (sec < 60) return 'just now';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return d > 0 ? `${d}d ${h}h ago` : h > 0 ? `${h}h ${m}m ago` : `${m}m ago`;
}

export function untilText(iso: string | null | undefined): string {
  if (!iso) return 'unknown';
  const sec = Math.floor((new Date(iso).getTime() - Date.now()) / 1000);
  if (isNaN(sec)) return 'unknown';
  if (sec <= 0) return 'now';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
}

export const fmtNum = (n: number): string => Math.round(n).toLocaleString();
export const fmtCompact = (n: number): string =>
  n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(Math.round(n));
export const fmtSpend = (n: number): string => `$${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/* ---------------- small components ---------------- */

export const STATUS_COLOR: Record<AccountStatus, string> = {
  healthy: 'var(--ok)',
  exhausted: 'var(--bad)',
  cooldown: 'var(--cool)',
  paused: 'var(--cool)',
  reauth: 'var(--warn)',
  needs_verification: 'var(--warn)',
  logged_out: 'var(--muted)',
  tos: 'var(--tos)',
  quarantined: 'var(--tos)',
};

export const READONLY_TOOLTIP =
  'Host-pushed local CLI account: snapshots come from the Linux host hook, and Pause / Cooldown controls steer /api/quota eligibility.';

export const IDLE_READING_NOTE =
  'Older readings are normal when idle — active OAuth sessions have full quota and the same models as last check.';

export type LockKind = 'needs_verification' | 'quarantined' | 'reauth';

export function lockKindOf(st: AccountStatus): LockKind | null {
  if (st === 'needs_verification') return 'needs_verification';
  if (st === 'quarantined' || st === 'tos') return 'quarantined';
  if (st === 'reauth') return 'reauth';
  return null;
}

export interface LockGuidance {
  kind: LockKind;
  title: string;
  bannerClass: 'd-banner-warn' | 'd-banner-tos';
  summary: string;
  steps: string[];
}

/** Plain per-lock-kind recovery steps for locked accounts. Returns null for non-locked statuses. */
export function lockStepsOf(st: AccountStatus, a: Account): LockGuidance | null {
  const kind = lockKindOf(st);
  if (!kind) return null;
  const email = a.email || a.name;
  const host = a.linuxHost || 'the pool host';
  const linuxUser = a.linuxUser || 'the local user';
  const checkStep = a.readOnly
    ? `Click the button below to ask ${host} to run one fresh check and clear this flag.`
    : 'Click the button below to run one fresh check of this account and clear this flag.';

  if (kind === 'needs_verification') {
    return {
      kind,
      title: 'Verification Required',
      bannerClass: 'd-banner-warn',
      summary:
        'The provider paused this account until you complete verification. FQD will not route work here until a fresh check succeeds.',
      steps: [
        `Open the provider app signed in as ${email} and complete the verification prompt (emailed or stored links often expire).`,
        'Send one quick message in the app to confirm chat responds normally.',
        checkStep,
      ],
    };
  }

  if (kind === 'quarantined') {
    return {
      kind,
      title: 'Account Quarantined (Restricted)',
      bannerClass: 'd-banner-tos',
      summary:
        'The provider returned a restriction notice. FQD stopped routing and automated checks to protect the account.',
      steps: [
        `Check ${email} for any provider appeal or restriction notice, and complete the appeal if required.`,
        'Confirm in the official app that the account is active again (do not run automated retries while restricted).',
        a.readOnly
          ? `Once confirmed working, click the button below to ask ${host} for one fresh check to clear the quarantine.`
          : 'Once confirmed working, click the button below to run one fresh check to clear the quarantine.',
      ],
    };
  }

  return {
    kind,
    title: 'Re-authentication Required',
    bannerClass: 'd-banner-warn',
    summary: 'The OAuth session expired or was revoked. FQD cannot sign in for you.',
    steps: [
      a.readOnly
        ? `Sign in again on ${host} as ${linuxUser} (re-run the CLI login or re-open the CLI session).`
        : 'Reconnect or sign in again for this account with the provider.',
      'Verify the login succeeded.',
      a.readOnly
        ? `Click the button below to ask ${host} to run one fresh check and return this account to the pool.`
        : 'Click the button below to run one fresh check and return this account to the pool.',
    ],
  };
}

/** Most recent snapshot/sync/active timestamp for an account, across every provider. */
export function updatedAtOf(a: Account): string | null {
  return a.latestSnapshot?.fetchedAt || a.lastSyncAt || a.lastActiveAt || null;
}

/** Neutral tooltip text for an account's last-updated timestamp (no stale/unverified warning). */
export function updatedTooltipOf(a: Account, iso: string | null = updatedAtOf(a)): string {
  if (!iso) return `No reading recorded yet. ${IDLE_READING_NOTE}`;
  const d = new Date(iso);
  const abs = Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  return `Last updated ${abs} · ${IDLE_READING_NOTE}`;
}

/** Active-session state and concise tooltip for the "In use" indicator. */
export function activeSessionOf(a: Account): { inUse: boolean; tooltip: string | null } {
  const s = a.activeSession;
  if (!s) return { inUse: false, tooltip: null };
  const started = s.startedAt ? agoText(s.startedAt) : null;
  if (s.label === 'CLIProxy' && typeof s.count === 'number') {
    return {
      inUse: true,
      tooltip: `Active proxy traffic · ${s.count} ${s.count === 1 ? 'request' : 'requests'} in last 5m`,
    };
  }
  const where = s.host ? ` on ${s.host}` : s.label ? ` · ${s.label}` : '';
  const since = started && started !== 'unknown' ? ` · started ${started}` : '';
  return {
    inUse: true,
    tooltip: `Active session${where}${since}`,
  };
}

/** Concise tooltip explaining an account's status badge, active session, and badge colours. */
export function statusTooltipOf(data: PanelData, a: Account): string {
  const st = statusOf(data, a);
  const b = bindingOf(a);
  const sess = activeSessionOf(a);
  const colorGuide = 'Colours: bright green = active in-use session, green = healthy, amber = tight/attention, red = exhausted/restricted, blue = cooldown/paused.';
  let detail: string;
  switch (st) {
    case 'healthy':
      detail = b ? `Available in rotation (${b.label} at ${b.remaining}%)` : 'Available in rotation';
      break;
    case 'exhausted':
      detail = b?.resetsAt
        ? `Not in rotation: ${b.label} at ${b.remaining}% (resets in ${untilText(b.resetsAt)})`
        : 'Not in rotation: quota exhausted or rate-limited';
      break;
    case 'cooldown': {
      const hold = viewOf(data, a.id)?.manualHold;
      detail = hold && hold !== 'none'
        ? `Not in rotation: manual ${hold} hold active`
        : 'Not in rotation: cooldown active';
      break;
    }
    case 'paused':
      detail = 'Not in rotation: paused by operator';
      break;
    case 'needs_verification':
      detail = 'Not in rotation: verification required — click to open steps and request one check';
      break;
    case 'quarantined':
    case 'tos':
      detail = 'Not in rotation: quarantined / restricted — click to open recovery steps and check once';
      break;
    case 'reauth':
      detail = 'Not in rotation: sign-in expired — click to open re-auth steps and check once';
      break;
    case 'logged_out':
      detail = 'Not in rotation: logged out on host (no local credentials)';
      break;
  }
  const reason = st !== 'healthy' ? ` ${reasonOf(data, a)}` : '';
  const activePart = sess.inUse && sess.tooltip ? `${sess.tooltip}. ` : '';
  return `${activePart}${detail}.${reason} ${colorGuide}`;
}

export const Badge: React.FC<{ status: AccountStatus | 'tight'; title?: string; inUse?: boolean }> = ({ status, title, inUse }) => (
  <span className={`badge b-${status}${inUse && status === 'healthy' ? ' b-badge-inuse' : ''}${title ? ' badge-tip' : ''}`} title={title}>
    {status === 'tight' ? 'Tight' : ACCOUNT_STATUS_LABEL[status]}
  </span>
);

export const Dot: React.FC<{ color: string }> = ({ color }) => <span className="dot" style={{ background: color }} />;

/** Colour of a remaining percentage against the policy levels. */
export function levelColor(v: number | null | undefined, levels: StatusLevels = DEFAULT_STATUS_LEVELS.pro): string {
  if (v === null || v === undefined) return 'var(--muted)';
  return v <= levels.exhaustedPct ? 'var(--bad)' : v <= levels.tightPct ? 'var(--warn)' : 'var(--ok)';
}

export const Meter: React.FC<{ value: number | null | undefined; levels?: StatusLevels }> = ({ value, levels }) => {
  if (value === null || value === undefined) return <span className="muted small">not reported</span>;
  const v = Math.round(value);
  const color = levelColor(v, levels);
  return (
    <div className="meter">
      <div className="track">
        <div className="fill" style={{ width: `${Math.max(v, 2)}%`, background: color }} />
      </div>
      <span className="v" style={{ color }}>{v}%</span>
    </div>
  );
};

/** One labelled bar for a quota window as the provider reports it. */
export const BucketBar: React.FC<{ bucket: QuotaBucket; levels: StatusLevels }> = ({ bucket, levels }) => (
  <div style={{ marginBottom: 10 }}>
    <div className="mlabel">
      <span>{bucket.label}</span>
      <span>{bucket.resetsAt ? `resets in ${untilText(bucket.resetsAt)}` : ''}</span>
    </div>
    <Meter value={bucket.remainingPercent} levels={levels} />
  </div>
);

/** Shows how the user got to a filtered view, with each filter removable. */
export const ContextBar: React.FC<{ from: string | null; chips: Array<[string, string]>; clearKeys: string[] }> = ({ from, chips, clearKeys }) => {
  if (!from && chips.length === 0) return null;
  return (
    <div className="context">
      {from && (
        <>
          <a className="link" href={href(from)}>Back to Overview</a>
          <span className="muted">·</span>
        </>
      )}
      <span className="muted">{chips.length ? 'Showing' : 'All results'}</span>
      {chips.map(([key, label]) => (
        <span className="chip" key={key}>
          {label}
          <button className="chip-x" aria-label={`Remove filter ${label}`} onClick={() => setParams(key === 'sort' ? { sort: null, dir: null } : { [key]: null })}>
            remove
          </button>
        </span>
      ))}
      {chips.length > 0 && (
        <button className="link" onClick={() => setParams(Object.fromEntries(clearKeys.map((k) => [k, null])))}>
          Clear filters
        </button>
      )}
    </div>
  );
};

/* ---------------- line icons ---------------- */

const svg = (path: React.ReactNode, size = 14) => (
  <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {path}
  </svg>
);

export const CloseIcon = () => svg(<path d="M6 6l12 12M18 6L6 18" />);
export const PencilIcon = () => svg(<><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" /></>);
export const NAV_ICONS: Record<string, React.ReactNode> = {
  overview: <><rect x="3" y="3" width="7" height="9" rx="1.5" /><rect x="14" y="3" width="7" height="5" rx="1.5" /><rect x="14" y="12" width="7" height="9" rx="1.5" /><rect x="3" y="16" width="7" height="5" rx="1.5" /></>,
  accounts: <><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M22 21v-2a4 4 0 0 0-3-3.87" /><path d="M16 3.13a4 4 0 0 1 0 7.75" /></>,
  usage: <><path d="M3 3v18h18" /><path d="M7 15l4-4 3 3 5-6" /></>,
  settings: <><circle cx="12" cy="12" r="3" /><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1" /></>,
};
export const NavIcon: React.FC<{ name: string }> = ({ name }) => svg(NAV_ICONS[name], 20);
