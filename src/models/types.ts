/*
 * Copyright (c) Caldvik LLC.
 * Shared domain types for FQD providers, quota snapshots, accounts, recipes, and alerts.
 */
const PROVIDER_LIST = [
  'claude', 'chatgpt', 'gemini', 'antigravity',
  'deepseek', 'qwen', 'mistral', 'groq',
  'cursor', 'copilot', 'perplexity', 'grok', 'poe', 'custom',
] as const;
export type ProviderType = (typeof PROVIDER_LIST)[number];
/** Providers implemented by a dedicated adapter rather than the generic recipe engine. */
export const NATIVE_PROVIDERS: ProviderType[] = ['claude', 'chatgpt', 'antigravity'];
export type AuthType = 'oauth' | 'cookie' | 'token' | 'cpa' | 'local_linux';
export type SyncStatus =
  | 'ok'
  | 'error'
  | 'reauth_required'
  | 'needs_verification'
  | 'rate_limited'
  | 'not_configured'
  | 'quarantined'
  | 'paused';
export type QuotaWindowType =
  | 'session_5h'
  | 'weekly_7d'
  | 'monthly_30d'
  | 'sliding_window'
  | 'balance';
export type LimitSeverity =
  | 'normal'
  | 'warning'
  | 'critical'
  | 'exhausted'
  | 'unavailable';
export type QuotaBucket = {
  id: string; label: string;
  windowType: QuotaWindowType; severity: LimitSeverity;
  isExhausted: boolean;
  utilizationPercent: number | null;
  remainingPercent: number | null;
  resetsAt: string | null;
  resetSecondsRemaining?: number;
  details?: Record<string, any>; // optional breakdown
};
export type BalanceCredits = {
  balance: number;
  currency: string;
  expiresAt?: string | undefined;
};
export type SubscriptionInfo = { planTitle: string; isActive: boolean; willRenew?: boolean; expiresAt?: string };
export type AvailableModelInfo = {
  id: string;
  displayName: string;
  family: string;
  remainingPct: number | null;
  resetsAt: string | null;
};
export type UsageSnapshot = {
  accountId: string; providerType: ProviderType;
  status: SyncStatus; fetchedAt: string;
  planName: string; buckets: QuotaBucket[];
  availableModels?: AvailableModelInfo[];
  credits?: BalanceCredits | undefined;
  subscription?: SubscriptionInfo | undefined;
  email?: string | undefined;
  errorMessage?: string;
  /** Allowlisted HTTPS verify/appeal URL when status is a block status. */
  actionUrl?: string | null;
  isStale?: boolean | undefined;
};
const ALLOWED_ACTION_URL_HOSTS = new Set([
  'accounts.google.com',
  'support.google.com',
  'goo.gle',
]);
/** Validates and normalizes an external verify/appeal URL to an allowlisted HTTPS Google host. */
export function sanitizeActionUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return undefined;
  if (/[\x00-\x1F\x7F]/.test(trimmed)) return undefined;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:') return undefined;
    const host = u.hostname.toLowerCase();
    if (!ALLOWED_ACTION_URL_HOSTS.has(host) && !host.endsWith('.google.com')) {
      return undefined;
    }
    return trimmed;
  } catch {
    return undefined;
  }
}
export type PendingRecoveryCheck = {
  requestId: string;
  status: 'pending' | 'running' | 'cleared' | 'still_locked' | 'failed';
  requestedAt: string;
  completedAt?: string | null;
  outcome?: string | null;
  cooldownUntil?: string | null;
};
export type ActiveSessionInfo = {
  startedAt: string;
  host?: string;
  label?: string;
  count?: number;
};
export type AccountEntity = {
  id: string; providerType: ProviderType;
  name: string; plan: string;
  orderIndex: number; isActive: boolean; email?: string;
  lastStatus: SyncStatus | 'idle';
  lastSyncAt?: string;
  lastError?: string;
  latestSnapshot?: UsageSnapshot;
  createdAt: string;
  /** True for external push-only accounts (e.g., local_linux) that FQD cannot throttle or reconnect. */
  readOnly?: boolean;
  /** Linux username for local_linux push accounts. */
  linuxUser?: string;
  /** Hostname or FQD_HOST_LABEL for local_linux push accounts. */
  linuxHost?: string;
  /** ISO 8601 timestamp of last active CLI usage report. */
  lastActiveAt?: string;
  /** Latest one-shot recovery check state for locked accounts (populated on /api/state). */
  pendingRecoveryCheck?: PendingRecoveryCheck | null;
  /** Whether a one-shot check-once consumer is registered for this account's host (populated on /api/state). */
  checkOnceCapable?: boolean;
  /** Active in-flight session indicator (populated on /api/state). */
  activeSession?: ActiveSessionInfo | null;
};
export type AccountCredentials = {
  email?: string;
  authType?: AuthType;
  plan?: string;
  profileFetchedAt?: number;
  accessToken?: string;
  refreshToken?: string;
  idToken?: string;
  expiresAt?: number;
  apiKey?: string;
  cookies?: string;
  sessionKey?: string;
  orgId?: string;
  orgUrl?: string;
  webSessionActive?: boolean;
  /** Linux username for local_linux accounts. */
  linuxUser?: string;
  /** Hostname or label for local_linux accounts. */
  linuxHost?: string;
  /** ISO 8601 timestamp of last active CLI usage report. */
  lastActiveAt?: string;
  /** Antigravity: Cloud Code project id resolved via loadCodeAssist (cached). */
  projectId?: string;
  /** CLIProxyAPI (CPA) integration fields (§3.1) */
  cpaAuthIndex?: string;
  cpaName?: string;
  cpaProvider?: 'claude' | 'codex' | 'antigravity' | string;
  cpaProjectId?: string;
  cpaAccountId?: string;
  cpaStatus?: string;
  cpaUnavailable?: boolean;
  cpaRequiresSignIn?: boolean;
  cpaStatusMessage?: string;
  cpaSignals?: Record<string, string>;
  cpaObservedAt?: string;
  cpaQuota?: { observed_at?: string; signals?: Record<string, string> };
  /** Terminal error quarantine flags (§2.3 / B3) */
  quarantined?: boolean;
  quarantinedAt?: string;
  quarantineReason?: string;
  cpaRisk?: 'ok' | 'flagged' | 'suspended';
};
export type NotificationSettings = { accountId: string; isArmed20: boolean; isArmed10: boolean; isArmed0: boolean; notifyAt20: boolean; notifyAt10: boolean; notifyAt0: boolean; notifyOnRestore: boolean; notifyOnReauth: boolean };
export type UsageHistoryPoint = {
  id: number; accountId: string;
  primaryUtilization: number | null; secondaryUtilization: number | null; fetchedAt: string;
};
const ALERT_KINDS = ['low20', 'low10', 'exhausted', 'restored', 'reauth'] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];
export type AlertLogEntry = {
  id: number; accountId: string;
  kind: AlertKind; title: string; body: string; createdAt: string;
};
