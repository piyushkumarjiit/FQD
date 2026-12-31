import type { Forecast, StatPoint, UsageStats } from '../../src/services/stats'; // stats types
import type { AccountEntity, AlertLogEntry, ProviderType } from '../../src/models/types';
import type { TelemetryResponse } from '../../src/services/telemetryService';
import type { UsageReport } from '../../src/services/liteLlmUsage';
import type {
  WatermarkFleetOverview,
  WatermarkAccountState,
  ManualHoldType,
} from '../../server/src/cpaWatermarkTypes';
/** An account as the panel receives it; cpaLinked marks accounts that come from CLIProxy. */
export type Account = AccountEntity & {
  cpaLinked?: boolean;
};
export interface UnifiedModelRow {
  model: string;
  requests: number;
  failed: number;
  err429?: number;
  err5xx?: number;
  avgTtftMs?: number | null;
  avgLatencyMs?: number | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  estimatedCostUsd: number | null;
  cacheSavingsUsd?: number;
}

export interface UnifiedAccountRow {
  accountId: string;
  name: string;
  email: string | null;
  provider: string;
  family: string;
  source: 'cliproxy' | 'local_linux';
  linuxUser?: string | null;
  linuxHost?: string | null;
  requests: number;
  failed: number;
  err429?: number;
  err5xx?: number;
  avgTtftMs?: number | null;
  avgLatencyMs?: number | null;
  requestsLastHour: number;
  failedLastHour: number;
  sinceStartOk: number | null;
  sinceStartFailed: number | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  cacheHitSupported?: boolean;
  cacheHitPct?: number | null;
  estimatedCostUsd: number | null;
  cacheSavingsUsd?: number;
  models: UnifiedModelRow[];
}

export interface UnifiedDailyPoint {
  date: string;
  requests: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  spend: number;
}

export interface UnifiedUsage {
  range: '5h' | '24h' | '7d' | '30d';
  sinceMs: number;
  untilMs: number;
  accounts: UnifiedAccountRow[];
  directModels: UsageReport['aliases'];
  dailySeries?: UnifiedDailyPoint[];
  totals: {
    requests: number;
    failed: number;
    err429?: number;
    err5xx?: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    totalTokens: number;
    spend: number;
    cacheSavingsUsd?: number;
  };
}

export interface AccountUsageSpan {
  requests: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  cacheHitSupported?: boolean;
  cacheHitPct?: number | null;
  estimatedCostUsd: number | null;
  models: UnifiedModelRow[];
}

export interface AccountUsageDetail {
  accountId: string;
  windows: Record<'5h' | '24h' | '7d' | '30d', AccountUsageSpan>;
  currentResetWindows: Array<{
    bucketId: string;
    label: string;
    windowType: '5h' | '7d';
    resetsAt: string | null;
    usedPct: number | null;
    requests: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    totalTokens: number;
  }>;
  history: Array<{
    id?: number;
    accountId: string;
    windowType: string;
    windowStartTs: number;
    windowEndTs: number;
    requests: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    totalTokens: number;
    maxUsedPct: number | null;
    exhaustedAt: number | null;
  }>;
}

export interface AllowanceCyclePoint {
  startTs: number;
  endTs: number;
  requests: number;
  totalTokens: number;
  maxUsedPct: number | null;
}

export interface AllowanceWindowMetric {
  burnedTokens: number;
  requests: number;
  usedPct: number | null;
  projectedTokens: number | null;
  resetsAt: string | null;
}

export interface AllowanceAccountRow {
  accountId: string;
  name: string;
  email: string | null;
  provider: string;
  family: string;
  source: 'local_linux' | 'cliproxy' | 'native';
  fiveHour: AllowanceWindowMetric;
  sevenDay: AllowanceWindowMetric;
  cycles5h: AllowanceCyclePoint[];
  cycles7d: AllowanceCyclePoint[];
}

export interface AllowanceProviderRow {
  provider: string;
  family: string;
  accountCount: number;
  median5hTokens: number;
  peak5hTokens: number;
  median7dTokens: number;
  peak7dTokens: number;
}

export interface AllowancesReport {
  generatedAt: string;
  providers: AllowanceProviderRow[];
  accounts: AllowanceAccountRow[];
}

export class ApiError extends Error { // HTTP error wrapper
    readonly status: number;
    constructor(status: number, message: string) {
        super(message);
        this.name = 'ApiError';
        this.status = status;
    }
} // end ApiError
async function call<T>(path: string, init: RequestInit = {}): Promise<T> { // JSON fetch helper
    const headers: HeadersInit = {
        'Content-Type': 'application/json',
        ...init.headers,
    };
    const response = await fetch(path, {
        ...init,
        credentials: 'same-origin',
        headers,
    });
    let payload: Record<string, unknown> | null = null;
    try {
        payload = (await response.json()) as Record<string, unknown>;
    } catch {
        payload = null;
    }
    if (!response.ok) {
        if (response.status === 401) {
            window.dispatchEvent(new Event('alt:unauthorized'));
        }
        const errMsg = typeof payload?.error === 'string' ? payload.error : `HTTP ${response.status}`;
        throw new ApiError(response.status, errMsg);
    }
    return payload as T;
} // end call
function json(body: unknown): string {
    return JSON.stringify(body);
} // end json
export const api = { // Panel API client
    login: (password: string) =>
        call<{ ok: true }>('/api/login', { method: 'POST', body: json({ password }) }),
    logout: () => call('/api/logout', { method: 'POST' }),
    state: () =>
    call<{
      accounts: Array<Account & { manualHold?: { holdType: ManualHoldType; reason: string | null; expiresAt: string | null } | null }>;
      lastSyncAllAt: string | null;
      intervalMin: number;
      pollingMode?: 'auto' | 'manual';
      cpaActiveOnlyPolling?: boolean;
      cpaActiveWindowMin?: number;
      cpaUsageHealthy?: boolean;
      unauthenticatedQuotaRead?: { mode: 'off' | 'allowlist'; allowlist: string[] };
      telegram: boolean;
      localIngest?: boolean;
      usageWindowRetentionDays?: number;
      gateways?: { cliproxyUrl: string | null; litellmUrl: string | null };
    }>('/api/state'),
  refreshAll: () =>
    call('/api/refresh', { method: 'POST' }),
  refresh: (id: string) => call<{ account: Account; skipped?: boolean; reason?: string }>(`/api/accounts/${encodeURIComponent(id)}/refresh`, { method: 'POST' }),
  checkOnce: (id: string) =>
    call<{
      ok: true;
      mode: 'queued' | 'direct';
      account?: Account;
      request: {
        requestId: string;
        status: 'pending' | 'running' | 'cleared' | 'still_locked' | 'failed';
        requestedAt: string;
        completedAt?: string | null;
        outcome?: string | null;
        cooldownUntil?: string | null;
      };
    }>(`/api/accounts/${encodeURIComponent(id)}/check-once`, { method: 'POST' }),
  rename: (id: string, name: string) => call(`/api/accounts/${encodeURIComponent(id)}`, { method: 'PATCH', body: json({ name }) }),
  setActive: (id: string, isActive: boolean) => call(`/api/accounts/${encodeURIComponent(id)}`, { method: 'PATCH', body: json({ isActive }) }),
  remove: (id: string) => call(`/api/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  reorder: (ids: string[]) =>
    call('/api/accounts/reorder', { method: 'POST', body: json({ ids }) }),
  oauthStart: (
    provider: ProviderType,
    accountId?: string,
  ) =>
    call<{ authorizeUrl: string; state: string }>('/api/oauth/start', {
      method: 'POST',
      body: json({ provider, accountId }),
    }),
  oauthFinish: (
    state: string,
    input: string,
  ) =>
    call<{ ok: true; account: Account }>('/api/oauth/finish', {
      method: 'POST',
      body: json({ state, input }),
    }),
  manual: (
    provider: ProviderType,
    input: string,
    accountId?: string,
  ) =>
    call<{ ok: true; account: Account }>('/api/accounts/manual', {
      method: 'POST',
      body: json({ provider, input, accountId }),
    }),
  history: (days: number, accountId?: string) => {
    const query = accountId ? `days=${days}&accountId=${accountId}` : `days=${days}`;
    return call<{ points: StatPoint[] }>(`/api/history?${query}`);
  },
  stats: (days: number) => {
    const tz = encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone);
    return call<{ stats: UsageStats; forecasts: Record<string, Forecast> }>(
      `/api/stats?days=${days}&tz=${tz}`,
    );
  },
  alerts: () =>
    call<{ alerts: AlertLogEntry[] }>('/api/alerts'),
  clearAlerts: () =>
    call('/api/alerts', { method: 'DELETE' }),
  setInterval: (intervalMin: number) =>
    call('/api/settings', { method: 'PUT', body: json({ intervalMin }) }),
  updateSettings: (patch: {
    pollingMode?: 'auto' | 'manual';
    intervalMin?: number;
    cpaActiveOnlyPolling?: boolean;
    cpaActiveWindowMin?: number;
    unauthenticatedQuotaRead?: { mode: 'off' | 'allowlist'; allowlist: string[] };
  }) => call('/api/settings', { method: 'PUT', body: json(patch) }),
  nodeTokens: () =>
    call<{ tokens: Array<{ id: string; label: string; createdAt: number; revokedAt: number | null; lastUsedAt: number | null }> }>(
      '/api/nodes/tokens'
    ),
  createNodeToken: (label: string) =>
    call<{ token: string; record: { id: string; label: string; createdAt: number; revokedAt: number | null; lastUsedAt: number | null } }>(
      '/api/nodes/tokens',
      { method: 'POST', body: json({ label }) }
    ),
  revokeNodeToken: (id: string) => call<{ ok: true }>(`/api/nodes/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  setUsageWindowRetentionDays: (usageWindowRetentionDays: number) =>
    call('/api/settings', { method: 'PUT', body: json({ usageWindowRetentionDays }) }),
  setRoutingMode: (routingMode: 'shadow' | 'enforce' | 'off') =>
    call<{ ok: true; routingMode: string }>('/api/settings', { method: 'PUT', body: json({ routingMode }) }),
  telemetry: () => call<TelemetryResponse>('/api/telemetry'),
  usage: (range: string | number) => {
    const q = typeof range === 'number' ? `days=${range}` : `range=${encodeURIComponent(range)}`;
    return call<UsageReport & { unified?: UnifiedUsage }>(`/api/usage?${q}`);
  },
  usageAllowances: () => call<AllowancesReport>('/api/usage/allowances'),
  accountUsage: (id: string) => call<AccountUsageDetail>(`/api/accounts/${encodeURIComponent(id)}/usage`),
  incidents: (accountId: string, limit = 10) =>
    call<{
      incidents: Array<{
        id: number;
        accountId: string;
        accountName: string | null;
        provider: string | null;
        kind: string;
        reason: string | null;
        actionUrl: string | null;
        credMtimeMs: number | null;
        startedAt: string;
        clearedAt: string | null;
        clearedReason: string | null;
      }>;
    }>(`/api/incidents?accountId=${encodeURIComponent(accountId)}&limit=${encodeURIComponent(String(limit))}`),
  cpaStatus: () => call<{ enabled: boolean; lastDiscoveryAt: number | string | null; lastDiscoveryOk: boolean; routingMode?: string }>('/api/cpa/status'),
  cpaPolicy: () =>
    call<{
      policy: {
        mode: 'off' | 'shadow' | 'enforce';
        intervalSec: number;
        applyLatencySec: number;
        burnRateMax: number;
        pro: {
          drainPct: number;
          drainRecoveryPct: number;
          hardStopPct: number;
          hardStopRecoveryPct: number;
          fallbackMinDwellSec: number;
          recoveryDwellSec: number;
          rotationStrategy: 'balanced' | 'burn_urgency' | 'drain_one';
          urgencyFloorPct: number;
          terminalFloorPct: number;
          extractionWindowHours: number;
          minStandbyWeight: number;
          weightSteps: number[];
          weightMinDwellSec: number;
        };
        nonPro: {
          drainPct: number;
          drainRecoveryPct: number;
          hardStopPct: number;
          hardStopRecoveryPct: number;
        };
        providers?: Record<
          string,
          {
            mode?: 'off' | 'shadow' | 'enforce';
            pro?: Partial<{
              drainPct: number;
              drainRecoveryPct: number;
              hardStopPct: number;
              hardStopRecoveryPct: number;
              fallbackMinDwellSec: number;
              recoveryDwellSec: number;
              rotationStrategy: 'balanced' | 'burn_urgency' | 'drain_one';
              urgencyFloorPct: number;
              terminalFloorPct: number;
              extractionWindowHours: number;
              minStandbyWeight: number;
              weightSteps: number[];
              weightMinDwellSec: number;
            }>;
          }
        >;
        classificationRules: Array<{
          pattern: string;
          provider: string;
          tier: 'pro' | 'non_pro';
          modality: 'subscription_pool' | 'budgeted_allowance' | 'direct_api';
          managed: boolean;
        }>;
      };
      effectiveMode: 'off' | 'shadow' | 'enforce';
      resolvedPath: string | null;
      writable: boolean;
      unmanagedAccounts: Array<{ accountId: string; name: string; cpaName: string }>;
      linkedProviders?: string[];
    }>('/api/cpa/policy'),
  updateCpaPolicy: (patch: Record<string, unknown>) =>
    call<{ ok: true; policy: any; effectiveMode: 'off' | 'shadow' | 'enforce'; path: string }>('/api/cpa/policy', {
      method: 'PUT',
      body: json(patch),
    }),
  cpaRemanage: (accountId?: string) =>
    call<{ ok: true; managedCount: number; accounts: string[] }>('/api/cpa/manage', {
      method: 'POST',
      body: json(accountId ? { accountId } : {}),
    }),
  telegramTest: () => call<{ ok: true }>('/api/telegram/test', { method: 'POST' }),
  cpaOverview: () => call<WatermarkFleetOverview>('/api/cpa/overview'),
  cpaHold: (req: { accountId: string; hold: ManualHoldType; reason?: string; ttlSeconds?: number; ttl?: number; actor?: string }) =>
    call<{
      ok: true;
      accountId: string;
      hold: ManualHoldType;
      reason?: string;
      actor?: string;
      ttlSeconds?: number;
      expiresAt?: number;
      effectiveState: WatermarkAccountState;
    }>('/api/cpa/hold', { method: 'POST', body: json(req) }),
}; // end api

