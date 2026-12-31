import type { AccountCredentials } from '../../models/types';
import * as http from '../http';
const OPENAI_AUTH_HOST = 'https://auth.openai.com';
const CHATGPT_WEB_HOST = 'https://chatgpt.com';
const CALLBACK_URL = ['http://localhost:1455', '/auth/callback'].join('');
const OAUTH_SCOPES = ['openid', 'profile', 'email', 'offline_access'].join(' ');
/** Public PKCE OAuth configuration matching the Codex CLI client for ChatGPT accounts. */
export const CHATGPT_OAUTH = Object.freeze({
  usageUrl: `${CHATGPT_WEB_HOST}/backend-api/wham/usage`,
  authorizeUrl: `${OPENAI_AUTH_HOST}/oauth/authorize`,
  tokenUrl: `${OPENAI_AUTH_HOST}/oauth/token`,
  redirectUri: CALLBACK_URL,
  clientId: ['app', 'EMoamEEZ73f0CkXaXp7hrann'].join('_'),
  scope: OAUTH_SCOPES,
});
export type ChatGPTIdentity = { plan?: string; email?: string; accountId?: string };
const PLAN_TITLE_MAP = new Map<string, string>([
  ['free', 'Free'], ['plus', 'Plus'], ['pro', 'Pro'],
  ['team', 'Team'], ['business', 'Business'], ['enterprise', 'Enterprise'], ['edu', 'Edu'],
]);
/** Build the PKCE authorization URL for ChatGPT/Codex OAuth. */
export const buildChatGPTAuthorizeUrl = (codeChallenge: string, state: string): string => {
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: CHATGPT_OAUTH.clientId,
    redirect_uri: CHATGPT_OAUTH.redirectUri,
    scope: CHATGPT_OAUTH.scope,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    id_token_add_organizations: 'true',
    codex_cli_simplified_flow: 'true',
    state,
    originator: 'codex_cli_rs',
  });
  return `${CHATGPT_OAUTH.authorizeUrl}?${query.toString()}`;
};
/** Return true if the URL is the local Codex OAuth callback endpoint. */
export const isChatGPTCallbackUrl = (candidateUrl: string): boolean =>
  /^https?:\/\/(localhost|127\.0\.0\.1):1455\/auth\/callback/i.test(candidateUrl);
/** Normalize a raw ChatGPT plan identifier into a display title. */
export const chatgptPlanTitle = (rawPlan: string | undefined | null): string | undefined => {
  if (!rawPlan) return undefined;
  const key = String(rawPlan).toLowerCase().replace(/^chatgpt/, '').replace(/plan$/, '');
  return PLAN_TITLE_MAP.get(key) ?? rawPlan.charAt(0).toUpperCase() + rawPlan.slice(1);
};
/** Extract email, ChatGPT account ID, and plan title from OpenAI JWTs. */
export const identityFromTokens = (idToken?: string, accessToken?: string): ChatGPTIdentity => {
  const idClaims = http.decodeJwtPayload(idToken) ?? {};
  const accessClaims = http.decodeJwtPayload(accessToken) ?? {};
  const authClaims =
    idClaims['https://api.openai.com/auth'] ?? accessClaims['https://api.openai.com/auth'] ?? {};
  const profileClaims = accessClaims['https://api.openai.com/profile'] ?? {};
  return Object.assign(
    {},
    { accountId: authClaims.chatgpt_account_id },
    { email: idClaims.email || profileClaims.email },
    { plan: chatgptPlanTitle(authClaims.chatgpt_plan_type) },
  );
};
const assembleChatGPTCredentials = (
  tokenPayload: any,
  prior?: AccountCredentials,
): AccountCredentials => {
  const token: string = tokenPayload.access_token;
  const idJwt: string | undefined = tokenPayload.id_token || prior?.idToken;
  const parsedIdentity = identityFromTokens(idJwt, token);
  const jwtExpSec = http.decodeJwtPayload(token)?.exp;
  const expiryMs = tokenPayload.expires_in
    ? Date.now() + Number(tokenPayload.expires_in) * 1000
    : jwtExpSec
      ? jwtExpSec * 1000
      : Date.now() + 3600 * 1000;
  return Object.assign({}, prior, {
    authType: 'oauth' as const,
    accessToken: token,
    idToken: idJwt,
    refreshToken: tokenPayload.refresh_token || prior?.refreshToken,
    expiresAt: expiryMs,
    email: parsedIdentity.email || prior?.email,
    orgId: parsedIdentity.accountId || prior?.orgId,
    cookies: undefined as undefined,
    webSessionActive: undefined as undefined,
  });
};
const formatTokenError = (json: any, status: number): string =>
  json?.error_description || json?.error?.message || `HTTP ${status}`;
/** Exchange an OpenAI authorization code and PKCE verifier for ChatGPT OAuth credentials. */
export const exchangeChatGPTCode = async (
  code: string,
  codeVerifier: string,
): Promise<AccountCredentials> => {
  const formBody = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: CHATGPT_OAUTH.redirectUri,
    client_id: CHATGPT_OAUTH.clientId,
    code_verifier: codeVerifier,
  });
  const postMethod = 'POST' as const;
  const init: RequestInit = {
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    method: postMethod,
    body: formBody.toString(),
  };
  const resp = await http.isolatedFetch(CHATGPT_OAUTH.tokenUrl, init);
  const json = await http.readJsonSafe(resp);
  if (!resp.ok || !json?.access_token) throw new Error(formatTokenError(json, resp.status));
  return assembleChatGPTCredentials(json);
};
/** Refresh ChatGPT OAuth credentials using the stored refresh token. */
export const refreshChatGPTToken = async (creds: AccountCredentials): Promise<AccountCredentials> => {
  if (!creds.refreshToken) throw new Error('No refresh token');
  const payload = JSON.stringify({ grant_type: 'refresh_token', client_id: CHATGPT_OAUTH.clientId, refresh_token: creds.refreshToken, scope: 'openid profile email' });
  const reqOpts: RequestInit = { headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, method: 'POST' as const, body: payload };
  const resp = await http.isolatedFetch(CHATGPT_OAUTH.tokenUrl, reqOpts);
  const json = await http.readJsonSafe(resp);
  if (!resp.ok || !json?.access_token) {
    const failure: Error & { status?: number } = new Error(formatTokenError(json, resp.status));
    failure.status = resp.status; throw failure; }
  return assembleChatGPTCredentials(json, creds); };
