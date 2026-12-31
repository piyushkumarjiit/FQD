import type { AccountCredentials, QuotaBucket, QuotaWindowType } from '../../models/types';
import * as http from '../http';
import * as claudeAuth from '../oauth/claudeOAuth';
import * as common from './common';
import type { ProviderFetchResult, UsageProvider } from './UsageProvider';
const CLAUDE_ORIGIN = 'https://claude.ai';
const CLAUDE_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const PROFILE_REFRESH_INTERVAL_MS = 12 * 3600 * 1000;
const WINDOW_DEFINITIONS: ReadonlyArray<readonly [string, string, QuotaWindowType]> = [
  ['five_hour', 'Session (5h)', 'session_5h'],
  ['seven_day', 'Weekly', 'weekly_7d'],
  ['seven_day_opus', 'Weekly · Opus', 'weekly_7d'],
  ['seven_day_sonnet', 'Weekly · Sonnet', 'weekly_7d'],
];
const webRequestHeaders = (cookieHeader: string): Record<string, string> =>
  Object.assign(
    { Accept: 'application/json', 'Accept-Language': 'en-US,en;q=0.9' },
    { Cookie: cookieHeader, Origin: CLAUDE_ORIGIN, Referer: `${CLAUDE_ORIGIN}/`, 'User-Agent': CLAUDE_UA },
  );
function buildExtraUsageBucket(payload: any): QuotaBucket | null {
  const extra = payload.extra_usage;
  if (extra?.is_enabled && typeof extra.monthly_limit === 'number' && extra.monthly_limit > 0) {
    const usedMinor = Number(extra.used_credits) || 0;
    const utilPct =
      typeof extra.utilization === 'number'
        ? extra.utilization
        : (usedMinor / extra.monthly_limit) * 100;
    return common.makeBucket('extra_usage', 'Extra usage', 'monthly_30d', utilPct, null, { currency: 'USD', limit: (extra.monthly_limit / 100).toFixed(2), used: (usedMinor / 100).toFixed(2) }); }
  const spendObj = payload.spend;
  if (!extra && spendObj?.enabled && spendObj.used && spendObj.limit) {
    const minorUsed = spendObj.used.amount_minor || 0;
    const minorLimit = spendObj.limit.amount_minor || 1;
    return common.makeBucket('extra_usage', 'Extra usage', 'monthly_30d', (minorUsed / minorLimit) * 100, null, { currency: spendObj.used.currency || 'USD', limit: (minorLimit / 100).toFixed(2), used: (minorUsed / 100).toFixed(2) }); }
  return null as QuotaBucket | null;
};
/** Parse Claude usage payloads returned by both the OAuth and web endpoints. */
export const parseClaudeUsage = (payload: any): QuotaBucket[] => {
  if (!payload || typeof payload !== 'object') return [];
  const out: QuotaBucket[] = [];
  for (const [key, label, kind] of WINDOW_DEFINITIONS) { const entry = payload[key]; if (entry && typeof entry.utilization === 'number') out.push(common.makeBucket(key, label, kind, entry.utilization, entry.resets_at ?? null)); }
  const extraBucket = buildExtraUsageBucket(payload);
  if (extraBucket) out.push(extraBucket);
  return out;
};
const resolveOrganizationPlan = (org: any): string => {
  const tier = String(org.rate_limit_tier ?? '');
  if (/20x/.test(tier)) return 'Max 20x';
  if (/5x/.test(tier)) return 'Max 5x';
  const caps: string[] = org.capabilities ?? [];
  if (caps.includes('claude_max')) return 'Max';
  if (caps.includes('claude_enterprise')) return 'Enterprise';
  if (caps.includes('claude_team')) return 'Team';
  if (caps.includes('claude_pro')) return 'Pro';
  return ['Fr', 'ee'].join('');
};
const claudeFailure = (
  accountId: string,
  status: 'error' | 'reauth_required' | 'rate_limited' | 'not_configured',
  message: string,
  updatedCredentials?: AccountCredentials,
): ProviderFetchResult => ({
  snapshot: common.failureSnapshot(accountId, 'claude', status, message),
  ...(updatedCredentials ? { updatedCredentials } : {}),
});
const claudeErrorResult = (
  accountId: string,
  err: any,
  updatedCredentials?: AccountCredentials,
): ProviderFetchResult =>
  claudeFailure(
    accountId,
    'error',
    err?.name === 'AbortError'
      ? 'Claude did not respond in time'
      : err?.message || 'Network error while requesting Claude',
    updatedCredentials,
  );
const claudeHttpFailure = (
  accountId: string,
  status: number,
  updatedCredentials?: AccountCredentials,
): ProviderFetchResult => {
  if (status === 401 || status === 403) return claudeFailure(accountId, 'reauth_required', 'Claude session expired — sign in again', updatedCredentials);
  if (status === 429) return claudeFailure(accountId, 'rate_limited', 'Too many requests — will retry later', updatedCredentials);
  return claudeFailure(accountId, 'error', `Claude returned HTTP ${status}`, updatedCredentials);
};
const requestOAuthUsage = (token: string): Promise<Response> =>
  http.isolatedFetch(claudeAuth.CLAUDE_OAUTH.usageUrl, {
    headers: {
      'anthropic-beta': claudeAuth.CLAUDE_OAUTH.betaHeader,
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
    },
  });
async function tryRefreshClaude(creds: AccountCredentials): Promise<AccountCredentials | null> { try { return await claudeAuth.refreshClaudeToken(creds); } catch { return null; } }
async function pollClaudeOAuth(accountId: string, initialCreds: AccountCredentials): Promise<ProviderFetchResult> {
  let activeCreds = initialCreds;
  let dirty = false;
  try {
    if (common.needsRefresh(activeCreds.expiresAt)) {
      const next = await tryRefreshClaude(activeCreds);
      if (!next) return claudeFailure(accountId, 'reauth_required', 'Claude session expired — sign in again');
      activeCreds = next; dirty = true;
    }
    let resp = await requestOAuthUsage(activeCreds.accessToken!);
    if (resp.status === 401 && activeCreds.refreshToken) {
      const next = await tryRefreshClaude(activeCreds);
      if (next) { activeCreds = next; dirty = true; resp = await requestOAuthUsage(activeCreds.accessToken!); }
    }
    const updatedCredentials = dirty ? activeCreds : undefined;
    if (!resp.ok) return claudeHttpFailure(accountId, resp.status, updatedCredentials);
    const payload = await http.readJsonSafe(resp);
    const buckets = parseClaudeUsage(payload);
    let plan = activeCreds.plan;
    const staleProfile = Date.now() - (activeCreds.profileFetchedAt ?? 0) > PROFILE_REFRESH_INTERVAL_MS;
    if (!plan || !activeCreds.email || staleProfile) {
      const profile = await claudeAuth.fetchClaudeProfile(activeCreds.accessToken!);
      if (profile) { plan = profile.plan; activeCreds = Object.assign({}, activeCreds, { email: profile.email || activeCreds.email, orgId: profile.orgId || activeCreds.orgId, plan: profile.plan, profileFetchedAt: Date.now() }); dirty = true; } }
    const snapshot = Object.assign(
      { accountId, providerType: 'claude' as const, planName: plan ?? '' },
      { status: 'ok' as const, fetchedAt: new Date().toISOString(), buckets, email: activeCreds.email },
    );
    return { snapshot, updatedCredentials: dirty ? activeCreds : undefined };
  } catch (err: any) { return claudeErrorResult(accountId, err, dirty ? activeCreds : undefined); } };
async function pollClaudeCookie(accountId: string, creds: AccountCredentials): Promise<ProviderFetchResult> {
  const cookieStr = creds.cookies?.includes('sessionKey=')
    ? creds.cookies
    : `sessionKey=${creds.sessionKey}`;
  const headers = webRequestHeaders(cookieStr);
  let orgId = creds.orgId;
  if (!orgId && creds.orgUrl) { const orgMatch = /organizations\/([^/?]+)/.exec(creds.orgUrl); if (orgMatch) orgId = orgMatch[1]; }
  let plan = '';
  const orgResp = await http.isolatedFetch(`${CLAUDE_ORIGIN}/api/organizations`, { headers });
  if (orgResp.status === 401 || orgResp.status === 403) {
    const raw = await http.readTextSafe(orgResp);
    const isCf = /cloudflare|challenge/i.test(raw);
    return claudeFailure(
      accountId,
      isCf ? 'error' : 'reauth_required',
      isCf ? 'Cloudflare blocked the request — reconnect by signing in' : 'sessionKey expired — reconnect the account',
    ); }
  if (orgResp.ok) {
    const orgJson = await http.readJsonSafe(orgResp);
    const orgs: any[] = Array.isArray(orgJson) ? orgJson : orgJson?.organizations ?? [];
    const chosen =
      orgs.find((o) => o.uuid === orgId) ??
      orgs.find((o) => (o.capabilities ?? []).some((c: string) => /claude_(max|pro|team)/.test(c))) ??
      orgs[0];
    if (chosen) { orgId = chosen.uuid || chosen.id; plan = resolveOrganizationPlan(chosen); } }
  if (!orgId) return claudeFailure(accountId, 'error', 'Could not determine the Claude organization');
  const usageResp = await http.isolatedFetch(`${CLAUDE_ORIGIN}/api/organizations/${orgId}/usage`, { headers });
  if (usageResp.status === 401 || usageResp.status === 403) { return claudeFailure(accountId, 'reauth_required', 'sessionKey expired — reconnect the account'); }
  if (!usageResp.ok) return claudeFailure(accountId, 'error', `Claude returned HTTP ${usageResp.status}`);
  const usageJson = await http.readJsonSafe(usageResp);
  return Object.assign(
    { snapshot: { accountId, providerType: 'claude' as const, planName: plan, status: 'ok' as const, fetchedAt: new Date().toISOString(), buckets: parseClaudeUsage(usageJson), email: creds.email } },
    { updatedCredentials: orgId !== creds.orgId ? { ...creds, orgId } : undefined },
  ); };
export const ClaudeProvider = class implements UsageProvider {
  readonly type: 'claude' = 'claude'; readonly id: string = 'claude'; readonly name: string = 'Claude';
  validateCredentials = (credentials: AccountCredentials): boolean =>
    credentials.authType === 'oauth'
      ? Boolean(credentials.accessToken)
      : Boolean(credentials.sessionKey || credentials.cookies?.includes('sessionKey='));
  fetchUsage = async (accountId: string, credentials: AccountCredentials): Promise<ProviderFetchResult> => {
    const hasCredentials = this.validateCredentials(credentials);
    if (!hasCredentials) {
      const legacy = Boolean(credentials.webSessionActive || credentials.cookies);
      const status = legacy ? 'reauth_required' : 'not_configured';
      const msg = legacy
        ? 'Legacy connection does not support background refresh — reconnect the account'
        : 'Account not connected';
      return claudeFailure(accountId, status, msg); }
    try {
      return credentials.authType === 'oauth'
        ? await pollClaudeOAuth(accountId, credentials)
        : await pollClaudeCookie(accountId, credentials);
    } catch (err: any) { return claudeErrorResult(accountId, err); }
  }; };
