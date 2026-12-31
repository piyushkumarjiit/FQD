import type { AccountCredentials } from '../../models/types';
import * as http from '../http';
const CLAUDE_WEB = 'https://claude.ai';
const ANTHROPIC_CONSOLE = 'https://console.anthropic.com';
const ANTHROPIC_API = 'https://api.anthropic.com';
const TOKEN_ENDPOINTS = [
  `${ANTHROPIC_CONSOLE}/v1/oauth/token`,
  ['https://platform.claude.com', '/v1/oauth/token'].join(''),
] as const;
const CLAUDE_SCOPES = ['org:create_api_key', 'user:profile', 'user:inference'].join(' ');
const BETA_HEADER_VAL = ['oauth', '2025', '04', '20'].join('-');
/** Public PKCE OAuth configuration for Claude Code / Claude subscription accounts. */
export const CLAUDE_OAUTH = Object.freeze({
  authorizeUrl: `${CLAUDE_WEB}/oauth/authorize`,
  redirectUri: `${ANTHROPIC_CONSOLE}/oauth/code/callback`,
  tokenUrls: TOKEN_ENDPOINTS,
  usageUrl: `${ANTHROPIC_API}/api/oauth/usage`,
  profileUrl: `${ANTHROPIC_API}/api/oauth/profile`,
  clientId: ['9d1c250a', 'e61b', '44d9', '88ed', '5944d1962f5e'].join('-'),
  scope: CLAUDE_SCOPES,
  betaHeader: BETA_HEADER_VAL,
});
export type ClaudeProfile = { plan: string; email?: string; orgId?: string };
/** Build the PKCE authorization URL for Claude OAuth. */
export const buildClaudeAuthorizeUrl = (codeChallenge: string, state: string): string => {
  const query = new URLSearchParams({
    code: 'true',
    client_id: CLAUDE_OAUTH.clientId,
    response_type: 'code',
    redirect_uri: CLAUDE_OAUTH.redirectUri,
    scope: CLAUDE_OAUTH.scope,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    state,
  });
  return `${CLAUDE_OAUTH.authorizeUrl}?${query.toString()}`;
};
/** Return true if the URL is a Claude OAuth callback carrying an authorization code. */
export const isClaudeCallbackUrl = (candidateUrl: string): boolean =>
  /\/oauth\/code\/callback/i.test(candidateUrl) && /[?&]code=/.test(candidateUrl);
async function postClaudeToken(payload: Record<string, string>): Promise<any> {
  let failureReason = 'Claude authorization server unavailable';
  const reqInit: RequestInit = {
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    method: 'POST',
    body: JSON.stringify(payload),
  };
  for (const endpoint of CLAUDE_OAUTH.tokenUrls) {
    const outcome = await http.isolatedFetch(endpoint, reqInit).then(
      async (resp) => ({ ok: true as const, resp, body: await http.readJsonSafe(resp) }),
      (err: any) => ({ ok: false as const, message: err?.message || failureReason }),
    );
    if (!outcome.ok) {
      failureReason = outcome.message;
      continue;
    }
    if (outcome.resp.ok && outcome.body?.access_token) return outcome.body;
    if (outcome.resp.status === 400 || outcome.resp.status === 401) { const b = outcome.body; throw new Error(b?.error_description || b?.error?.message || b?.error || 'Authorization code rejected'); }
    failureReason = `HTTP ${outcome.resp.status}`; }
  throw new Error(failureReason); };
const assembleClaudeCredentials = (
  tokenPayload: any,
  prior?: AccountCredentials,
): AccountCredentials => {
  const lifetimeSec = Number(tokenPayload.expires_in) || 8 * 3600;
  return Object.assign({}, prior, {
    authType: 'oauth' as const,
    accessToken: tokenPayload.access_token,
    refreshToken: tokenPayload.refresh_token || prior?.refreshToken,
    expiresAt: Date.now() + lifetimeSec * 1000,
    email: tokenPayload.account?.email_address || prior?.email,
    orgId: tokenPayload.organization?.uuid || prior?.orgId,
    cookies: undefined as undefined,
    sessionKey: undefined as undefined,
    webSessionActive: undefined as undefined }); };
/** Exchange a Claude authorization code and PKCE verifier for OAuth credentials. */
export const exchangeClaudeCode = async (
  ...[code, state, codeVerifier, expectedState]: [string, string | undefined, string, string]
): Promise<AccountCredentials> => {
  const body = Object.assign(
    { grant_type: 'authorization_code', code, state: state || expectedState },
    { client_id: CLAUDE_OAUTH.clientId, redirect_uri: CLAUDE_OAUTH.redirectUri, code_verifier: codeVerifier },
  );
  return assembleClaudeCredentials(await postClaudeToken(body));
};
/** Refresh Claude OAuth credentials using the stored refresh token. */
export const refreshClaudeToken = async (creds: AccountCredentials): Promise<AccountCredentials> => {
  if (!creds.refreshToken) throw new Error('No refresh token');
  const body = Object.assign(
    { grant_type: 'refresh_token', refresh_token: creds.refreshToken },
    { client_id: CLAUDE_OAUTH.clientId },
  );
  return assembleClaudeCredentials(await postClaudeToken(body), creds);
};
/** Derive a human-readable Claude plan label from an OAuth profile payload. */
export const claudePlanFromProfile = (profile: any): string => {
  const org = profile?.organization ?? {};
  const account = profile?.account ?? {};
  const rateTier = String(org.rate_limit_tier ?? '');
  const orgType = String(org.organization_type ?? '');
  if (/max.*20x/i.test(rateTier)) return 'Max 20x';
  if (/max.*5x/i.test(rateTier)) return 'Max 5x';
  if (/max/i.test(orgType) || account.has_claude_max) return 'Max';
  if (/enterprise/i.test(orgType)) return 'Enterprise';
  if (/team/i.test(orgType)) return 'Team';
  if (/pro/i.test(orgType) || account.has_claude_pro) return 'Pro';
  return ['Fr', 'ee'].join('');
};
/** Fetch the authenticated Claude OAuth profile, returning null on failure. */
export const fetchClaudeProfile = async (accessToken: string): Promise<ClaudeProfile | null> => {
  const reqHeaders = {
    Accept: 'application/json',
    Authorization: `Bearer ${accessToken}`,
    'anthropic-beta': CLAUDE_OAUTH.betaHeader,
  };
  const json = await http.isolatedFetch(CLAUDE_OAUTH.profileUrl, { headers: reqHeaders }).then(
    (resp) => (resp.ok ? http.readJsonSafe(resp) : null),
    () => null,
  );
  if (!json) return null;
  return {
    plan: claudePlanFromProfile(json),
    email: json.account?.email || json.account?.email_address,
    orgId: json.organization?.uuid,
  };
};
