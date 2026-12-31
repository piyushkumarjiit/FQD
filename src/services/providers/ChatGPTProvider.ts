import type { AccountCredentials, QuotaBucket, UsageSnapshot } from '../../models/types';
import { CODEX_USER_AGENT } from '../cpa/clientIdentity';
import * as http from '../http';
import * as chatgptAuth from '../oauth/chatgptOAuth';
import * as common from './common';
import type { ProviderFetchResult, UsageProvider } from './UsageProvider';
const CHATGPT_SESSION_URL = 'https://chatgpt.com/api/auth/session';
const baseCodexHeaders = (): Record<string, string> =>
  Object.assign({ Accept: 'application/json' }, { 'User-Agent': CODEX_USER_AGENT, originator: 'codex_cli_rs' });
const formatCodexWindowTitle = (seconds: number | undefined, fallback: string): string => {
  if (!seconds) return fallback;
  if (seconds <= 6 * 3600) return `Codex · ${Math.round(seconds / 3600)}h`;
  return seconds >= 6 * 86400 ? 'Codex · Weekly' : `Codex · ${Math.round(seconds / 86400)}d`;
};
const parseWindowReset = (win: any): string | null => {
  const raw = win.reset_at ?? win.resets_at;
  if (typeof raw === 'number') return new Date(raw * 1000).toISOString();
  if (typeof raw === 'string') return raw;
  return typeof win.reset_after_seconds === 'number'
    ? new Date(Date.now() + win.reset_after_seconds * 1000).toISOString()
    : null;
};
const buildCodexBucket = (id: string, fallbackTitle: string, win: any): QuotaBucket | null => {
  if (!win) return null;
  const pct = win.used_percent ?? win.usedPercent;
  const utilization = typeof pct === 'number' ? pct : null;
  const windowSec = win.limit_window_seconds;
  const kind = windowSec && windowSec >= 6 * 86400 ? 'weekly_7d' : 'session_5h';
  return common.makeBucket(
    id,
    formatCodexWindowTitle(windowSec, fallbackTitle),
    kind,
    utilization,
    parseWindowReset(win),
  );
};
/** Parse ChatGPT/Codex usage payloads into normalized quota buckets, plan title, and credit balance. */
export const parseChatGPTUsage = (
  payload: any,
): { buckets: QuotaBucket[]; plan?: string; credits?: number } => {
  const out: QuotaBucket[] = [];
  if (!payload) return { buckets: out };
  const limits = payload.rate_limit ?? payload.rateLimits ?? {};
  for (const [id, title, win] of [
    ['primary', 'Codex · 5h', limits.primary_window || limits.primary],
    ['secondary', 'Codex · Weekly', limits.secondary_window || limits.secondary],
  ] as const) { const b = buildCodexBucket(id, title, win); if (b) out.push(b); }
  const reviewWin = payload.code_review_rate_limit?.primary_window;
  const reviewBucket = buildCodexBucket('code_review', 'Code Review', reviewWin);
  if (reviewBucket) out.push(Object.assign({}, reviewBucket, { label: 'Code Review' }));
  let parsedCredits: number | undefined;
  if (payload.credits && payload.credits.balance !== undefined && !payload.credits.unlimited) { const num = Number(payload.credits.balance); if (!Number.isNaN(num)) parsedCredits = num; }
  return { buckets: out, plan: chatgptAuth.chatgptPlanTitle(payload.plan_type), credits: parsedCredits }; };
const chatgptFailure = (
  accountId: string,
  status: 'error' | 'reauth_required' | 'rate_limited' | 'not_configured',
  message: string,
  updatedCredentials?: AccountCredentials,
): ProviderFetchResult => ({
  snapshot: common.failureSnapshot(accountId, 'chatgpt', status, message),
  ...(updatedCredentials ? { updatedCredentials } : {}),
});
const chatgptHttpFailure = (
  accountId: string,
  status: number,
  updatedCredentials?: AccountCredentials,
): ProviderFetchResult => {
  if (status === 401 || status === 403) { return chatgptFailure(accountId, 'reauth_required', 'ChatGPT session expired — sign in again', updatedCredentials); }
  if (status === 429) { return chatgptFailure(accountId, 'rate_limited', 'Too many requests — will retry later', updatedCredentials); }
  return chatgptFailure(accountId, 'error', `ChatGPT returned HTTP ${status}`, updatedCredentials);
};
const redactEphemeralToken = (
  initial: AccountCredentials,
  current: AccountCredentials,
  dirty: boolean,
): AccountCredentials | undefined => {
  if (!dirty) return undefined;
  if (initial.authType !== 'oauth' && !initial.accessToken) { const { accessToken: _ephemeral, ...rest } = current; return rest; }
  return current;
};
async function tryRefreshChatGPT(creds: AccountCredentials): Promise<AccountCredentials | null> { try { return await chatgptAuth.refreshChatGPTToken(creds); } catch { return null; } }
const requestCodexUsage = (token: string, orgId?: string): Promise<Response> => {
  const headers: Record<string, string> = { ...baseCodexHeaders(), Authorization: `Bearer ${token}` };
  if (orgId) headers['ChatGPT-Account-Id'] = orgId;
  return http.isolatedFetch(chatgptAuth.CHATGPT_OAUTH.usageUrl, { headers });
};
export const ChatGPTProvider = class implements UsageProvider {
  readonly type: 'chatgpt' = 'chatgpt'; readonly id: string = 'chatgpt'; readonly name: string = 'ChatGPT';
  validateCredentials = (credentials: AccountCredentials): boolean =>
    Boolean(credentials.accessToken || credentials.cookies);
  fetchUsage = async (accountId: string, credentials: AccountCredentials): Promise<ProviderFetchResult> => {
    if (!this.validateCredentials(credentials)) return chatgptFailure(accountId, 'not_configured', 'Account not connected');
    let activeCreds = credentials; let dirty = false;
    return (async (): Promise<ProviderFetchResult> => {
      if (activeCreds.authType === 'oauth' && common.needsRefresh(activeCreds.expiresAt)) {
        const next = await tryRefreshChatGPT(activeCreds);
        if (!next) return chatgptFailure(accountId, 'reauth_required', 'ChatGPT session expired — sign in again');
        activeCreds = next; dirty = true; }
      if (!activeCreds.accessToken && activeCreds.cookies) {
        const sessionReq: RequestInit = { headers: { ...baseCodexHeaders(), Cookie: activeCreds.cookies } };
        const sessionResp = await http.isolatedFetch(CHATGPT_SESSION_URL, sessionReq);
        const sessionData = sessionResp.ok ? await http.readJsonSafe(sessionResp) : null;
        if (!sessionData?.accessToken) return chatgptFailure(accountId, 'reauth_required', 'ChatGPT cookies are outdated — reconnect the account');
        activeCreds = { ...activeCreds, accessToken: sessionData.accessToken }; }
      if (!activeCreds.orgId || !activeCreds.email) {
        const identity = chatgptAuth.identityFromTokens(activeCreds.idToken, activeCreds.accessToken);
        if ((identity.accountId && !activeCreds.orgId) || (identity.email && !activeCreds.email)) {
          activeCreds = Object.assign({}, activeCreds, { orgId: activeCreds.orgId || identity.accountId, email: activeCreds.email || identity.email });
          dirty = true; } }
      let resp = await requestCodexUsage(activeCreds.accessToken!, activeCreds.orgId);
      if (resp.status === 401 && activeCreds.authType === 'oauth' && activeCreds.refreshToken) {
        const next = await tryRefreshChatGPT(activeCreds);
        if (next) { activeCreds = next; dirty = true; resp = await requestCodexUsage(activeCreds.accessToken!, activeCreds.orgId); } }
      const updatedCredentials = redactEphemeralToken(credentials, activeCreds, dirty);
      if (!resp.ok) return chatgptHttpFailure(accountId, resp.status, updatedCredentials);
      const payload = await http.readJsonSafe(resp);
      const parsed = parseChatGPTUsage(payload);
      const identity = chatgptAuth.identityFromTokens(activeCreds.idToken, activeCreds.accessToken);
      const resolvedPlan = parsed.plan || identity.plan || '';
      const snapshot: UsageSnapshot = Object.assign(
        { accountId, providerType: 'chatgpt' as const, planName: resolvedPlan },
        { status: 'ok' as const, fetchedAt: new Date().toISOString(), buckets: parsed.buckets },
        {
          email: activeCreds.email,
          credits:
            typeof parsed.credits === 'number' ? { balance: parsed.credits, currency: 'credits' } : undefined,
          subscription: resolvedPlan ? { planTitle: resolvedPlan, isActive: resolvedPlan !== 'Free' } : undefined,
        },
      );
      return { snapshot, updatedCredentials };
    })().catch((err: any) => {
      const msg =
        err?.name === 'AbortError'
          ? 'ChatGPT did not respond in time'
          : err?.message || 'Connection to ChatGPT failed';
      return chatgptFailure(accountId, 'error', msg, redactEphemeralToken(credentials, activeCreds, dirty));
    }); }; };
