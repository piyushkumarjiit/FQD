import type { AccountCredentials, QuotaBucket, UsageSnapshot } from '../../models/types';
import { isolatedFetch, readJsonSafe, readTextSafe } from '../http';
import { CLAUDE_OAUTH, fetchClaudeProfile, refreshClaudeToken } from '../oauth/claudeOAuth';
import { failureSnapshot, makeBucket, needsRefresh } from './common';
import type { ProviderFetchResult, UsageProvider } from './UsageProvider';

const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Accept: 'application/json',
  'Accept-Language': 'en-US,en;q=0.9',
  Origin: 'https://claude.ai',
  Referer: 'https://claude.ai/',
} as const;

const PROFILE_TTL_MS = 12 * 3600 * 1000;

/** Parse Claude usage payloads returned by both the OAuth and web endpoints. */
export function parseClaudeUsage(payload: any): QuotaBucket[] {
  if (!payload || typeof payload !== 'object') {
    return [];
  }

  const buckets: QuotaBucket[] = [];
  const windowSpecs: Array<[string, string, 'session_5h' | 'weekly_7d']> = [
    ['five_hour', 'Session (5h)', 'session_5h'],
    ['seven_day', 'Weekly', 'weekly_7d'],
    ['seven_day_opus', 'Weekly · Opus', 'weekly_7d'],
    ['seven_day_sonnet', 'Weekly · Sonnet', 'weekly_7d'],
  ];

  for (const [field, label, windowType] of windowSpecs) {
    const win = payload[field];
    if (win && typeof win.utilization === 'number') {
      buckets.push(makeBucket(field, label, windowType, win.utilization, win.resets_at ?? null));
    }
  }

  const extra = payload.extra_usage;
  if (extra?.is_enabled && typeof extra.monthly_limit === 'number' && extra.monthly_limit > 0) {
    const usedCents = Number(extra.used_credits) || 0;
    const pct =
      typeof extra.utilization === 'number' ? extra.utilization : (usedCents / extra.monthly_limit) * 100;
    buckets.push(
      makeBucket('extra_usage', 'Extra usage', 'monthly_30d', pct, null, {
        used: (usedCents / 100).toFixed(2),
        limit: (extra.monthly_limit / 100).toFixed(2),
        currency: 'USD',
      })
    );
    return buckets;
  }

  const spend = payload.spend;
  if (!extra && spend?.enabled && spend.used && spend.limit) {
    const usedMinor = spend.used.amount_minor || 0;
    const limitMinor = spend.limit.amount_minor || 1;
    buckets.push(
      makeBucket('extra_usage', 'Extra usage', 'monthly_30d', (usedMinor / limitMinor) * 100, null, {
        used: (usedMinor / 100).toFixed(2),
        limit: (limitMinor / 100).toFixed(2),
        currency: spend.used.currency || 'USD',
      })
    );
  }

  return buckets;
}

function inferWebPlan(org: any): string {
  const caps: string[] = org.capabilities ?? [];
  let plan = 'Free';
  if (caps.includes('claude_max')) plan = 'Max';
  else if (caps.includes('claude_enterprise')) plan = 'Enterprise';
  else if (caps.includes('claude_team')) plan = 'Team';
  else if (caps.includes('claude_pro')) plan = 'Pro';

  const tier = String(org.rate_limit_tier ?? '');
  if (/20x/.test(tier)) return 'Max 20x';
  if (/5x/.test(tier)) return 'Max 5x';
  return plan;
}

export class ClaudeProvider implements UsageProvider {
  readonly id = 'claude';
  readonly type = 'claude' as const;
  readonly name = 'Claude';

  validateCredentials(credentials: AccountCredentials): boolean {
    if (credentials.authType === 'oauth') {
      return Boolean(credentials.accessToken);
    }
    return Boolean(credentials.sessionKey || credentials.cookies?.includes('sessionKey='));
  }

  async fetchUsage(accountId: string, credentials: AccountCredentials): Promise<ProviderFetchResult> {
    if (!this.validateCredentials(credentials)) {
      const hasLegacy = credentials.webSessionActive || credentials.cookies;
      return {
        snapshot: failureSnapshot(
          accountId,
          'claude',
          hasLegacy ? 'reauth_required' : 'not_configured',
          hasLegacy
            ? 'Legacy connection does not support background refresh — reconnect the account'
            : 'Account not connected'
        ),
      };
    }

    try {
      if (credentials.authType === 'oauth') {
        return await this.fetchWithOAuth(accountId, credentials);
      }
      return await this.fetchWithCookies(accountId, credentials);
    } catch (err: any) {
      const aborted = err?.name === 'AbortError';
      return {
        snapshot: failureSnapshot(
          accountId,
          'claude',
          'error',
          aborted ? 'Claude did not respond in time' : err?.message || 'Network error while requesting Claude'
        ),
      };
    }
  }

  private async fetchWithOAuth(
    accountId: string,
    original: AccountCredentials
  ): Promise<ProviderFetchResult> {
    let creds = original;
    let mutated = false;

    try {
      if (needsRefresh(creds.expiresAt)) {
      try {
        creds = await refreshClaudeToken(creds);
        mutated = true;
      } catch {
        return {
          snapshot: failureSnapshot(
            accountId,
            'claude',
            'reauth_required',
            'Claude session expired — sign in again'
          ),
        };
      }
    }

    const requestUsage = (token: string) =>
      isolatedFetch(CLAUDE_OAUTH.usageUrl, {
        headers: {
          Authorization: `Bearer ${token}`,
          'anthropic-beta': CLAUDE_OAUTH.betaHeader,
          Accept: 'application/json',
        },
      });

    let response = await requestUsage(creds.accessToken!);

    if (response.status === 401 && creds.refreshToken) {
      let refreshed = false;
      try {
        creds = await refreshClaudeToken(creds);
        mutated = true;
        refreshed = true;
      } catch {
        // Handled by the 401/403 branch below
      }
      if (refreshed) {
        response = await requestUsage(creds.accessToken!);
      }
    }

    const updatedCredentials = mutated ? creds : undefined;

    if (response.status === 401 || response.status === 403) {
      return {
        snapshot: failureSnapshot(accountId, 'claude', 'reauth_required', 'Claude session expired — sign in again'),
        updatedCredentials,
      };
    }
    if (response.status === 429) {
      return {
        snapshot: failureSnapshot(accountId, 'claude', 'rate_limited', 'Too many requests — will retry later'),
        updatedCredentials,
      };
    }
    if (!response.ok) {
      return {
        snapshot: failureSnapshot(accountId, 'claude', 'error', `Claude returned HTTP ${response.status}`),
        updatedCredentials,
      };
    }

    const usagePayload = await readJsonSafe(response);
    const buckets = parseClaudeUsage(usagePayload);

    let plan = creds.plan;
    const profileStale = Date.now() - (creds.profileFetchedAt ?? 0) > PROFILE_TTL_MS;
    if (!plan || !creds.email || profileStale) {
      const profile = await fetchClaudeProfile(creds.accessToken!);
      if (profile) {
        plan = profile.plan;
        creds = {
          ...creds,
          email: profile.email || creds.email,
          orgId: profile.orgId || creds.orgId,
          plan,
          profileFetchedAt: Date.now(),
        };
        mutated = true;
      }
    }

      return {
        snapshot: {
          accountId,
          providerType: 'claude',
          planName: plan ?? '',
          status: 'ok',
          fetchedAt: new Date().toISOString(),
          buckets,
          email: creds.email,
        },
        updatedCredentials: mutated ? creds : undefined,
      };
    } catch (err: any) {
      const aborted = err?.name === 'AbortError';
      return {
        snapshot: failureSnapshot(
          accountId,
          'claude',
          'error',
          aborted ? 'Claude did not respond in time' : err?.message || 'Network error while requesting Claude'
        ),
        updatedCredentials: mutated ? creds : undefined,
      };
    }
  }

  private async fetchWithCookies(
    accountId: string,
    credentials: AccountCredentials
  ): Promise<ProviderFetchResult> {
    const cookieHeader = credentials.cookies?.includes('sessionKey=')
      ? credentials.cookies
      : `sessionKey=${credentials.sessionKey}`;
    const headers = { ...BROWSER_HEADERS, Cookie: cookieHeader };

    let orgId = credentials.orgId;
    if (!orgId && credentials.orgUrl) {
      const match = /organizations\/([^/?]+)/.exec(credentials.orgUrl);
      if (match) {
        orgId = match[1];
      }
    }

    let plan = '';
    const orgResponse = await isolatedFetch('https://claude.ai/api/organizations', { headers });
    if (orgResponse.status === 401 || orgResponse.status === 403) {
      const text = await readTextSafe(orgResponse);
      const cf = /cloudflare|challenge/i.test(text);
      return {
        snapshot: failureSnapshot(
          accountId,
          'claude',
          cf ? 'error' : 'reauth_required',
          cf ? 'Cloudflare blocked the request — reconnect by signing in' : 'sessionKey expired — reconnect the account'
        ),
      };
    }

    if (orgResponse.ok) {
      const orgData = await readJsonSafe(orgResponse);
      const orgList: any[] = Array.isArray(orgData) ? orgData : orgData?.organizations ?? [];
      const selected =
        orgList.find((o) => o.uuid === orgId) ??
        orgList.find((o) => (o.capabilities ?? []).some((c: string) => /claude_(max|pro|team)/.test(c))) ??
        orgList[0];
      if (selected) {
        orgId = selected.uuid || selected.id;
        plan = inferWebPlan(selected);
      }
    }

    if (!orgId) {
      return {
        snapshot: failureSnapshot(accountId, 'claude', 'error', 'Could not determine the Claude organization'),
      };
    }

    const usageResponse = await isolatedFetch(`https://claude.ai/api/organizations/${orgId}/usage`, { headers });
    if (usageResponse.status === 401 || usageResponse.status === 403) {
      return {
        snapshot: failureSnapshot(accountId, 'claude', 'reauth_required', 'sessionKey expired — reconnect the account'),
      };
    }
    if (!usageResponse.ok) {
      return {
        snapshot: failureSnapshot(accountId, 'claude', 'error', `Claude returned HTTP ${usageResponse.status}`),
      };
    }

    const usagePayload = await readJsonSafe(usageResponse);
    return {
      snapshot: {
        accountId,
        providerType: 'claude',
        planName: plan,
        status: 'ok',
        fetchedAt: new Date().toISOString(),
        buckets: parseClaudeUsage(usagePayload),
        email: credentials.email,
      },
      updatedCredentials: orgId !== credentials.orgId ? { ...credentials, orgId } : undefined,
    };
  }
}
