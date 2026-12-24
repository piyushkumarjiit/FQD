export type ProviderType =
  | 'claude'
  | 'chatgpt'
  | 'gemini'
  | 'antigravity'
  | 'deepseek'
  | 'qwen'
  | 'mistral'
  | 'groq'
  | 'cursor'
  | 'copilot'
  | 'perplexity'
  | 'grok'
  | 'poe'
  | 'custom';

/** The providers that have a dedicated adapter (not the generic recipe engine). */
export const NATIVE_PROVIDERS: ProviderType[] = ['claude', 'chatgpt', 'gemini', 'antigravity'];

/** Providers driven by the generic recipe engine (src/services/providers/recipe.ts). */
export const RECIPE_PROVIDERS: ProviderType[] = [
  'cursor',
  'copilot',
  'perplexity',
  'grok',
  'mistral',
  'deepseek',
  'qwen',
  'groq',
  'poe',
];

export type QuotaWindowType = 'session_5h' | 'weekly_7d' | 'monthly_30d' | 'sliding_window' | 'balance';

export type LimitSeverity = 'normal' | 'warning' | 'critical' | 'exhausted' | 'unavailable';

export type SyncStatus =
  | 'ok'
  | 'error'
  | 'reauth_required'
  | 'needs_verification'
  | 'rate_limited'
  | 'not_configured'
  | 'quarantined'
  | 'paused';

export interface QuotaBucket {
  id: string;
  label: string;
  windowType: QuotaWindowType;
  utilizationPercent: number | null; // 0-100 or null if unavailable
  remainingPercent: number | null;   // 100 - utilizationPercent
  resetsAt: string | null;          // ISO 8601 string
  resetSecondsRemaining?: number;
  isExhausted: boolean;
  severity: LimitSeverity;
  details?: Record<string, any>;
}

export interface BalanceCredits {
  balance: number;
  currency: string;
  expiresAt?: string;
}

export interface SubscriptionInfo {
  planTitle: string;
  isActive: boolean;
  willRenew?: boolean;
  expiresAt?: string;
}

export interface AvailableModelInfo {
  id: string;
  displayName: string;
  family: string;
  remainingPct: number | null;
  resetsAt: string | null;
}

export interface UsageSnapshot {
  accountId: string;
  providerType: ProviderType;
  planName: string;
  status: SyncStatus;
  errorMessage?: string;
  fetchedAt: string; // ISO 8601
  buckets: QuotaBucket[];
  availableModels?: AvailableModelInfo[];
  credits?: BalanceCredits;
  subscription?: SubscriptionInfo;
  /** Identity of the logged-in account (used to keep accounts apart). */
  email?: string;
  /** Allowlisted HTTPS verify/appeal URL when status is a block status. */
  actionUrl?: string | null;
  /** True when the numbers come from the previous successful sync (temporary failure). */
  isStale?: boolean;
}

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

export interface AccountEntity {
  id: string;
  name: string;
  providerType: ProviderType;
  plan: string;
  /** Email of the real provider account bound to this slot. */
  email?: string;
  orderIndex: number;
  isActive: boolean;
  /** True for external push-only accounts (e.g., local_linux) that FQD cannot throttle or reconnect. */
  readOnly?: boolean;
  /** Linux username for local_linux push accounts. */
  linuxUser?: string;
  /** Hostname or FQD_HOST_LABEL for local_linux push accounts. */
  linuxHost?: string;
  /** ISO 8601 timestamp of last active CLI usage report. */
  lastActiveAt?: string;
  lastSyncAt?: string;
  lastStatus: SyncStatus | 'idle';
  lastError?: string;
  latestSnapshot?: UsageSnapshot;
  /** Latest one-shot recovery check state for locked accounts (populated on /api/state). */
  pendingRecoveryCheck?: PendingRecoveryCheck | null;
  /** Whether a one-shot check-once consumer is registered for this account's host (populated on /api/state). */
  checkOnceCapable?: boolean;
  /** Active in-flight session indicator (populated on /api/state). */
  activeSession?: ActiveSessionInfo | null;
  createdAt: string;
}

export type AuthType = 'oauth' | 'cookie' | 'token' | 'cpa' | 'local_linux';

export interface AccountCredentials {
  /**
   * oauth       – per-account OAuth tokens (Claude Code / Codex login), fully isolated, auto-refreshed.
   * cookie      – raw browser cookies imported via cURL / sessionKey.
   * token       – bare bearer access token (ChatGPT), no refresh.
   * cpa         – CLIProxyAPI-held credentials, token never stored or refreshed by tracker.
   * local_linux – event-driven push from local/remote Linux CLI hooks; never polled by FQD.
   */
  authType?: AuthType;
  /** Linux username for local_linux accounts. */
  linuxUser?: string;
  /** Hostname or label for local_linux accounts. */
  linuxHost?: string;
  /** ISO 8601 timestamp of last active CLI usage report. */
  lastActiveAt?: string;
  accessToken?: string;
  refreshToken?: string;
  idToken?: string;
  /** Access token expiry, epoch ms. */
  expiresAt?: number;
  email?: string;
  /** Cached plan title and when the profile was last fetched (epoch ms). */
  plan?: string;
  profileFetchedAt?: number;
  /** Antigravity: Cloud Code project id resolved via loadCodeAssist (cached). */
  projectId?: string;

  /** CPA (CLIProxyAPI) integration fields (§3.1) */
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

  cookies?: string;
  sessionKey?: string;
  orgId?: string;
  orgUrl?: string;
  atToken?: string;
  bl?: string;
  sid?: string;
  apiKey?: string;
  /** Legacy flag from the old in-app browser login; such sessions must be reconnected. */
  webSessionActive?: boolean;
  /** For 'custom' accounts: the user-defined recipe describing the usage endpoint. */
  recipe?: ProviderRecipe;
}

/** How to read a reset timestamp out of the API response. */
export type ResetFormat = 'iso' | 'unix_s' | 'unix_ms' | 'seconds_from_now' | 'ms_from_now';

/** Describes one limit window within a recipe-driven provider's response. */
export interface WindowMapping {
  id: string;
  label: string;
  windowType: QuotaWindowType;
  /** JSON path to a percentage already in 0-100 (or 0-1 with percentScale: 1). */
  usedPercentPath?: string;
  /** Or: remaining count + total, to derive the percentage. */
  remainingPath?: string;
  usedPath?: string;
  limitPath?: string;
  /** 1 means the source value is a 0..1 fraction; 100 means it is already 0..100. */
  percentScale?: 1 | 100;
  /** When true the mapped value is "remaining %" rather than "used %". */
  valueIsRemaining?: boolean;
  resetPath?: string;
  resetFormat?: ResetFormat;
  /** Optional money/credit details for display. */
  unit?: string;
}

/**
 * A declarative description of how to read usage from one service.
 * Built-in recipes live in services/providers/recipes.ts; 'custom' accounts
 * carry their own recipe in credentials.recipe.
 */
export interface ProviderRecipe {
  /** Shown in the UI for custom accounts. */
  title?: string;
  usageUrl: string;
  method?: 'GET' | 'POST';
  body?: string;
  /** How stored credentials authenticate the request. */
  auth: 'cookie' | 'bearer';
  extraHeaders?: Record<string, string>;
  planPath?: string;
  emailPath?: string;
  windows: WindowMapping[];
  /** true until the endpoint has been confirmed against a real account's cURL. */
  needsVerification?: boolean;
}

export interface NotificationSettings {
  accountId: string;
  notifyAt20: boolean;
  notifyAt10: boolean;
  notifyAt0: boolean;
  notifyOnRestore: boolean;
  notifyOnReauth: boolean;
  isArmed20: boolean;
  isArmed10: boolean;
  isArmed0: boolean;
}

export interface UsageHistoryPoint {
  id: number;
  accountId: string;
  primaryUtilization: number | null;
  secondaryUtilization: number | null;
  fetchedAt: string;
}

/** Live status of a coding agent (Claude Code / Codex) running on a machine. */
export type AgentStatus = 'working' | 'waiting' | 'done' | 'idle';

export type AgentSource = 'claude' | 'codex' | 'other';

export interface AgentSession {
  id: string;
  source: AgentSource;
  /** Short project / folder name. */
  project: string;
  cwd?: string;
  /** Optional human label: first prompt, git branch, or window name. */
  title?: string;
  status: AgentStatus;
  /** Last assistant message text (trimmed). */
  lastMessage?: string;
  model?: string;
  startedAt: string;
  updatedAt: string;
}

export type AlertKind = 'low20' | 'low10' | 'exhausted' | 'restored' | 'reauth';

export interface AlertLogEntry {
  id: number;
  accountId: string;
  kind: AlertKind;
  title: string;
  body: string;
  createdAt: string;
}
