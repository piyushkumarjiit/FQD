export type ProviderType = 'claude' | 'chatgpt' | 'gemini'
  | 'antigravity'
  | 'deepseek'
  | 'qwen'
  | 'mistral'
  | 'groq'
  | 'cursor' | 'copilot' | 'perplexity' | 'grok' | 'poe' | 'custom';
/** Providers implemented by a dedicated adapter rather than the generic recipe engine. */
export const NATIVE_PROVIDERS: ProviderType[] = ['claude', 'chatgpt', 'gemini', 'antigravity'];
export const RECIPE_PROVIDERS: ProviderType[] = ['cursor', 'copilot', 'perplexity', 'grok', 'mistral', 'deepseek', 'qwen', 'groq', 'poe'];
// Classification of a provider quota reset window.
export type QuotaWindowType =
  | 'session_5h'
  | 'weekly_7d'
  | 'monthly_30d'
  | 'sliding_window'
  | 'balance';
// Threshold-based severity state for a quota bucket.
export type LimitSeverity =
  | 'normal'
  | 'warning'
  | 'critical'
  | 'exhausted'
  | 'unavailable';
export type SyncStatus =
  | 'ok'
  | 'error'
  | 'reauth_required'
  | 'needs_verification'
  | 'rate_limited'
  | 'not_configured'
  | 'quarantined'
  | 'paused';
// Single quota window measurement within a provider usage snapshot.
export type QuotaBucket = {
  id: string; // stable bucket identifier
  label: string; // human-readable window name
  windowType: QuotaWindowType; // window classification
  utilizationPercent: number | null; // 0-100 or null when unavailable
  remainingPercent: number | null; // 100 - utilizationPercent or null
  resetsAt: string | null; // ISO 8601 reset timestamp
  resetSecondsRemaining?: number; // seconds until reset
  isExhausted: boolean; // true when utilization >= 100
  severity: LimitSeverity; // computed threshold severity
  details?: Record<string, any>; // optional provider-specific metadata
};
// Prepaid credit balance reported by a provider.
export type BalanceCredits = {
  balance: number; // numeric balance amount
  currency: string; // ISO currency code
  expiresAt?: string; // optional ISO 8601 expiration
};
// Plan subscription metadata for an account.
export type SubscriptionInfo = {
  planTitle: string; // display plan name
  isActive: boolean; // whether subscription is currently active
  willRenew?: boolean; // auto-renewal flag
  expiresAt?: string; // optional ISO 8601 end date
};
export interface AvailableModelInfo {
  id: string;
  displayName: string;
  family: string;
  remainingPct: number | null;
  resetsAt: string | null;
}
// Normalized usage and status snapshot returned by a provider sync.
export type UsageSnapshot = {
  accountId: string; // owning account id
  providerType: ProviderType; // provider adapter type
  planName: string; // resolved subscription/plan label
  status: SyncStatus; // sync outcome status
  errorMessage?: string; // optional failure message
  fetchedAt: string; // ISO 8601 collection timestamp
  buckets: QuotaBucket[]; // quota windows in this snapshot
  availableModels?: AvailableModelInfo[];
  credits?: BalanceCredits; // optional prepaid credits
  subscription?: SubscriptionInfo; // optional subscription details
  email?: string; // logged-in account email
  /** Allowlisted HTTPS verify/appeal URL when status is a block status. */
  actionUrl?: string | null;
  isStale?: boolean; // true when carried over from an earlier successful sync
};
const ALLOWED_ACTION_URL_HOSTS = new Set(['accounts.google.com', 'support.google.com', 'goo.gle']);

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

export interface PendingRecoveryCheck {
  requestId: string;
  status: 'pending' | 'running' | 'cleared' | 'still_locked' | 'failed';
  requestedAt: string;
  completedAt?: string | null;
  outcome?: string | null;
  cooldownUntil?: string | null;
}

export interface ActiveSessionInfo {
  startedAt: string;
  host?: string;
  label?: string;
  count?: number;
}

// Persisted account record with its latest sync state.
export type AccountEntity = {
  id: string; // unique account id
  name: string; // user-facing display name
  providerType: ProviderType; // provider type
  plan: string; // cached plan label
  email?: string; // bound provider email
  orderIndex: number; // display sort order
  isActive: boolean; // whether polling is enabled
  /** True for external push-only accounts (e.g., local_linux) that FQD cannot throttle or reconnect. */
  readOnly?: boolean;
  /** Linux username for local_linux push accounts. */
  linuxUser?: string;
  /** Hostname or FQD_HOST_LABEL for local_linux push accounts. */
  linuxHost?: string;
  /** ISO 8601 timestamp of last active CLI usage report. */
  lastActiveAt?: string;
  lastSyncAt?: string; // ISO 8601 timestamp of last sync attempt
  lastStatus: SyncStatus | 'idle'; // most recent sync status
  lastError?: string; // most recent error message
  latestSnapshot?: UsageSnapshot; // most recent snapshot
  /** Latest one-shot recovery check state for locked accounts (populated on /api/state). */
  pendingRecoveryCheck?: PendingRecoveryCheck | null;
  /** Whether a one-shot check-once consumer is registered for this account's host (populated on /api/state). */
  checkOnceCapable?: boolean;
  /** Active in-flight session indicator (populated on /api/state). */
  activeSession?: ActiveSessionInfo | null;
  createdAt: string; // ISO 8601 creation timestamp
};
// Authentication mechanism used by an account slot.
export type AuthType = 'oauth' | 'cookie' | 'token' | 'cpa' | 'local_linux';
// Encrypted per-account credentials and provider metadata.
export type AccountCredentials = {
  /*
   * oauth       – per-account OAuth tokens (Claude Code / Codex login), fully isolated, auto-refreshed.
   * cookie      – raw browser cookies imported via cURL / sessionKey.
   * token       – bare bearer access token (ChatGPT), no refresh.
   * cpa         – CLIProxyAPI-held credentials, token never stored or refreshed by tracker.
   * local_linux – event-driven push from local/remote Linux CLI hooks; never polled by FQD.
  */
  authType?: AuthType; // credential authentication mechanism
  /** Linux username for local_linux accounts. */
  linuxUser?: string;
  /** Hostname or label for local_linux accounts. */
  linuxHost?: string;
  /** ISO 8601 timestamp of last active CLI usage report. */
  lastActiveAt?: string;
  accessToken?: string; // OAuth/bearer access token
  refreshToken?: string; // OAuth refresh token
  idToken?: string; // OIDC ID token
  expiresAt?: number; // access token expiration (epoch ms)
  email?: string; // authenticated account email
  plan?: string; // cached subscription plan title
  profileFetchedAt?: number; // profile fetch timestamp (epoch ms)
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

  cookies?: string; // raw Cookie header string
  sessionKey?: string; // Claude sessionKey cookie value
  orgId?: string; // provider organization/account id
  orgUrl?: string; // provider organization URL
  atToken?: string; // Gemini batchexecute XSRF token
  bl?: string; // Gemini build label parameter
  sid?: string; // Gemini session id parameter
  apiKey?: string; // optional API key
  webSessionActive?: boolean; // obsolete embedded-browser session flag
  recipe?: ProviderRecipe; // custom endpoint recipe for `custom` accounts
};
// Timestamp encoding format for a recipe window reset field.
export type ResetFormat =
  | 'iso'
  | 'unix_s'
  | 'unix_ms'
  | 'seconds_from_now'
  | 'ms_from_now';
// Extraction rule for a single quota window in a provider recipe response.
export type WindowMapping = {
  id: string; // window identifier
  label: string; // window display label
  windowType: QuotaWindowType; // window classification
  usedPercentPath?: string; // JSON path to 0-100 (or 0-1 with percentScale=1)
  remainingPath?: string; // JSON path to remaining count
  usedPath?: string; // JSON path to used count
  limitPath?: string; // JSON path to total limit
  percentScale?: 1 | 100; // 1 for 0..1 fraction, 100 for 0..100
  valueIsRemaining?: boolean; // true if value represents remaining %
  resetPath?: string; // JSON path to reset timestamp
  resetFormat?: ResetFormat; // encoding of reset timestamp
  unit?: string; // optional display unit
};
// Declarative HTTP endpoint specification for fetching quota usage.
export type ProviderRecipe = {
  title?: string; // display title for custom recipe
  usageUrl: string; // target HTTPS endpoint URL
  method?: 'GET' | 'POST'; // HTTP method
  body?: string; // optional request body
  auth: 'cookie' | 'bearer'; // credential injection mode
  extraHeaders?: Record<string, string>; // additional request headers
  planPath?: string; // JSON path to plan title
  emailPath?: string; // JSON path to account email
  windows: WindowMapping[]; // mapped quota windows
  needsVerification?: boolean; // true until verified against live traffic
};
// Per-account alert thresholds and hysteresis arming flags.
export type NotificationSettings = {
  accountId: string; // owning account id
  notifyAt20: boolean; // alert at <=20% remaining
  notifyAt10: boolean; // alert at <=10% remaining
  notifyAt0: boolean; // alert at 0% remaining
  notifyOnRestore: boolean; // alert when quota recovers
  notifyOnReauth: boolean; // alert when re-auth is required
  isArmed20: boolean; // hysteresis arm flag for 20%
  isArmed10: boolean; // hysteresis arm flag for 10%
  isArmed0: boolean; // hysteresis arm flag for 0%
};
// Persisted historical utilization sample for an account.
export type UsageHistoryPoint = {
  id: number; // row id
  accountId: string; // owning account id
  primaryUtilization: number | null; // primary window % used
  secondaryUtilization: number | null; // secondary window % used
  fetchedAt: string; // ISO 8601 sample timestamp
};
// Category of emitted alert log entries.
export type AlertKind =
  | 'low20'
  | 'low10'
  | 'exhausted'
  | 'restored'
  | 'reauth';
// Recorded alert notification entry.
export type AlertLogEntry = {
  id: number; // row id
  accountId: string; // owning account id
  kind: AlertKind; // alert category
  title: string; // alert heading
  body: string; // alert message body
  createdAt: string; // ISO 8601 creation timestamp
};
