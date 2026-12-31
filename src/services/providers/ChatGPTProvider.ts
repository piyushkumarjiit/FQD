import type { AccountCredentials, QuotaBucket, UsageSnapshot } from '../../models/types';
import { CODEX_USER_AGENT } from '../cpa/clientIdentity';
import { isolatedFetch, readJsonSafe } from '../http';
import {
  CHATGPT_OAUTH,
  chatgptPlanTitle,
  identityFromTokens,
  refreshChatGPTToken,
} from '../oauth/chatgptOAuth';
import { failureSnapshot, makeBucket, needsRefresh } from './common';
import type { ProviderFetchResult, UsageProvider } from './UsageProvider';

const CODEX_HEADERS = {
  'User-Agent': CODEX_USER_AGENT,
  Accept: 'application/json',
  originator: 'codex_cli_rs',
} as const;

function formatWindowLabel(seconds: number | undefined, fallback: string): string {
  if (!seconds) {
    return fallback;
  }
  if (seconds <= 6 * 3600) return `Codex · ${Math.round(seconds / 3600)}h`;
  if (seconds >= 6 * 86400) return 'Codex · Weekly';
  return `Codex · ${Math.round(seconds / 86400)}d`;
}

function resolveResetIso(win: any): string | null {
  const rawReset = win.reset_at ?? win.resets_at;
  if (typeof rawReset === 'number') {
    return new Date(rawReset * 1000).toISOString();
  }
  if (typeof rawReset === 'string') {
    return rawReset;
  }
  if (typeof win.reset_after_seconds === 'number') {
    return new Date(Date.now() + win.reset_after_seconds * 1000).toISOString();
  }
  return null;
}

function toQuotaBucket(id: string, defaultLabel: string, win: any): QuotaBucket | null {
  if (!win) {
    return null;
  }
  const rawPercent = win.used_percent ?? win.usedPercent;
  const utilization = typeof rawPercent === 'number' ? rawPercent : null;
  const windowSec = win.limit_window_seconds;
  const windowType = windowSec && windowSec >= 6 * 86400 ? 'weekly_7d' : 'session_5h';
  return makeBucket(id, formatWindowLabel(windowSec, defaultLabel), windowType, utilization, resolveResetIso(win));
}

/** Parse ChatGPT/Codex usage payloads into normalized quota buckets, plan title, and credit balance. */
export function parseChatGPTUsage(payload: any): { buckets: QuotaBucket[]; plan?: string; credits?: number } {
  const buckets: QuotaBucket[] = [];
  if (!payload) {
    return { buckets };
  }

  const rl = payload.rate_limit ?? payload.rateLimits ?? {};
  const primary = parseWindowSafe('primary', 'Codex · 5h', rl.primary_window || rl.primary);
  const secondary = parseWindowSafe('secondary', 'Codex · Weekly', rl.secondary_window || rl.secondary);
  if (primary) buckets.push(primary);
  if (secondary) buckets.push(secondary);

  const reviewWin = payload.code_review_rate_limit?.primary_window;
  const reviewBucket = parseWindowSafe('code_review', 'Code Review', reviewWin);
  if (reviewBucket) {
    reviewBucket.label = 'Code Review';
    buckets.push(reviewBucket);
  }

  let credits: number | undefined;
  if (payload.credits && typeof payload.credits.balance !== 'undefined' && !payload.credits.unlimited) {
    const numericBalance = Number(payload.credits.balance);
    if (!Number.isNaN(numericBalance)) {
      credits = numericBalance;
    }
  }

  return {
    buckets,
    plan: chatgptPlanTitle(payload.plan_type),
    credits,
  };
}

function parseWindowSafe(id: string, defaultLabel: string, win: any): QuotaBucket | null {
  return toQuotaBucket(id, defaultLabel, win);
}

export class ChatGPTProvider implements UsageProvider {
  readonly id = 'chatgpt';
  readonly type = 'chatgpt' as const;
  readonly name = 'ChatGPT';

  validateCredentials(credentials: AccountCredentials): boolean {
    return Boolean(credentials.accessToken || credentials.cookies);
  }

  async fetchUsage(accountId: string, credentials: AccountCredentials): Promise<ProviderFetchResult> {
    if (!this.validateCredentials(credentials)) {
      return {
        snapshot: failureSnapshot(accountId, 'chatgpt', 'not_configured', 'Account not connected'),
      };
    }

    let creds = credentials;
    let mutated = false;

    try {
      if (creds.authType === 'oauth' && needsRefresh(creds.expiresAt)) {
        try {
          creds = await refreshChatGPTToken(creds);
          mutated = true;
        } catch {
          return {
            snapshot: failureSnapshot(accountId, 'chatgpt', 'reauth_required', 'ChatGPT session expired — sign in again'),
          };
        }
      }

      if (!creds.accessToken && creds.cookies) {
        const sessionResp = await isolatedFetch('https://chatgpt.com/api/auth/session', {
          headers: { ...CODEX_HEADERS, Cookie: creds.cookies },
        });
        const sessionJson = sessionResp.ok ? await readJsonSafe(sessionResp) : null;
        if (!sessionJson?.accessToken) {
          return {
            snapshot: failureSnapshot(
              accountId,
              'chatgpt',
              'reauth_required',
              'ChatGPT cookies are outdated — reconnect the account'
            ),
          };
        }
        creds = { ...creds, accessToken: sessionJson.accessToken };
      }

      if (!creds.orgId || !creds.email) {
        const identity = identityFromTokens(creds.idToken, creds.accessToken);
        if ((identity.accountId && !creds.orgId) || (identity.email && !creds.email)) {
          creds = {
            ...creds,
            orgId: creds.orgId || identity.accountId,
            email: creds.email || identity.email,
          };
          mutated = true;
        }
      }

      const requestUsage = (token: string) => {
        const headers: Record<string, string> = { ...CODEX_HEADERS, Authorization: `Bearer ${token}` };
        if (creds.orgId) {
          headers['ChatGPT-Account-Id'] = creds.orgId;
        }
        return isolatedFetch(CHATGPT_OAUTH.usageUrl, { headers });
      };

      let response = await requestUsage(creds.accessToken!);
      if (response.status === 401 && creds.authType === 'oauth' && creds.refreshToken) {
        try {
          creds = await refreshChatGPTToken(creds);
          mutated = true;
          response = await requestUsage(creds.accessToken!);
        } catch {
          // Handled by the 401/403 branch below
        }
      }

      const updatedCredentials = mutated ? creds : undefined;

      if (response.status === 401 || response.status === 403) {
        return {
          snapshot: failureSnapshot(accountId, 'chatgpt', 'reauth_required', 'ChatGPT session expired — sign in again'),
          updatedCredentials,
        };
      }
      if (response.status === 429) {
        return {
          snapshot: failureSnapshot(accountId, 'chatgpt', 'rate_limited', 'Too many requests — will retry later'),
          updatedCredentials,
        };
      }
      if (!response.ok) {
        return {
          snapshot: failureSnapshot(accountId, 'chatgpt', 'error', `ChatGPT returned HTTP ${response.status}`),
          updatedCredentials,
        };
      }

      const payload = await readJsonSafe(response);
      const parsed = parseChatGPTUsage(payload);
      const identity = identityFromTokens(creds.idToken, creds.accessToken);
      const plan = parsed.plan || identity.plan || '';

      const snapshot: UsageSnapshot = {
        accountId,
        providerType: 'chatgpt',
        planName: plan,
        status: 'ok',
        fetchedAt: new Date().toISOString(),
        buckets: parsed.buckets,
        email: creds.email,
        credits:
          typeof parsed.credits === 'number' ? { balance: parsed.credits, currency: 'credits' } : undefined,
        subscription: plan ? { planTitle: plan, isActive: plan !== 'Free' } : undefined,
      };

      // In cookie-only mode, do not persist the ephemeral accessToken fetched from /api/auth/session
      if (credentials.authType !== 'oauth' && !credentials.accessToken) {
        const { accessToken: _ephemeral, ...rest } = creds;
        return { snapshot, updatedCredentials: mutated ? rest : undefined };
      }

      return { snapshot, updatedCredentials };
    } catch (err: any) {
      return {
        snapshot: failureSnapshot(
          accountId,
          'chatgpt',
          'error',
          err?.name === 'AbortError' ? 'ChatGPT did not respond in time' : err?.message || 'Connection to ChatGPT failed'
        ),
        updatedCredentials: mutated ? creds : undefined,
      };
    }
  }
}
