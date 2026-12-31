import type { AccountCredentials } from '../../models/types';
import { decodeJwtPayload, isolatedFetch, readJsonSafe } from '../http';

/** Public PKCE OAuth configuration matching the Codex CLI client for ChatGPT accounts. */
export const CHATGPT_OAUTH = {
  clientId: 'app_EMoamEEZ73f0CkXaXp7hrann',
  authorizeUrl: 'https://auth.openai.com/oauth/authorize',
  tokenUrl: 'https://auth.openai.com/oauth/token',
  redirectUri: 'http://localhost:1455/auth/callback',
  scope: 'openid profile email offline_access',
  usageUrl: 'https://chatgpt.com/backend-api/wham/usage',
} as const;

export type ChatGPTIdentity = {
  email?: string;
  accountId?: string;
  plan?: string;
};

const PLAN_LABELS: Record<string, string> = {
  free: 'Free',
  plus: 'Plus',
  pro: 'Pro',
  team: 'Team',
  business: 'Business',
  enterprise: 'Enterprise',
  edu: 'Edu',
};

/** Build the PKCE authorization URL for ChatGPT/Codex OAuth. */
export function buildChatGPTAuthorizeUrl(codeChallenge: string, state: string): string {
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
}

/** Return true if the URL is the local Codex OAuth callback endpoint. */
export function isChatGPTCallbackUrl(candidateUrl: string): boolean {
  return /^https?:\/\/(localhost|127\.0\.0\.1):1455\/auth\/callback/i.test(candidateUrl);
}

/** Normalize a raw ChatGPT plan identifier into a display title. */
export function chatgptPlanTitle(rawPlan: string | undefined | null): string | undefined {
  if (!rawPlan) {
    return undefined;
  }
  const normalized = String(rawPlan)
    .toLowerCase()
    .replace(/^chatgpt/, '')
    .replace(/plan$/, '');
  return PLAN_LABELS[normalized] ?? rawPlan.charAt(0).toUpperCase() + rawPlan.slice(1);
}

/** Extract email, ChatGPT account ID, and plan title from OpenAI JWTs. */
export function identityFromTokens(idToken?: string, accessToken?: string): ChatGPTIdentity {
  const idClaims = decodeJwtPayload(idToken) ?? {};
  const accessClaims = decodeJwtPayload(accessToken) ?? {};
  const authClaims =
    idClaims['https://api.openai.com/auth'] ?? accessClaims['https://api.openai.com/auth'] ?? {};
  const profileClaims = accessClaims['https://api.openai.com/profile'] ?? {};

  return {
    email: idClaims.email || profileClaims.email,
    accountId: authClaims.chatgpt_account_id,
    plan: chatgptPlanTitle(authClaims.chatgpt_plan_type),
  };
}

function buildChatGPTCredentials(tokenPayload: any, prior?: AccountCredentials): AccountCredentials {
  const accessToken: string = tokenPayload.access_token;
  const idToken: string | undefined = tokenPayload.id_token || prior?.idToken;
  const identity = identityFromTokens(idToken, accessToken);

  const jwtExpSec = decodeJwtPayload(accessToken)?.exp;
  const expiresAt = tokenPayload.expires_in
    ? Date.now() + Number(tokenPayload.expires_in) * 1000
    : jwtExpSec
      ? jwtExpSec * 1000
      : Date.now() + 3600 * 1000;

  return {
    ...prior,
    authType: 'oauth',
    accessToken,
    refreshToken: tokenPayload.refresh_token || prior?.refreshToken,
    idToken,
    expiresAt,
    email: identity.email || prior?.email,
    orgId: identity.accountId || prior?.orgId,
    webSessionActive: undefined,
    cookies: undefined,
  };
}

/** Exchange an OpenAI authorization code and PKCE verifier for ChatGPT OAuth credentials. */
export async function exchangeChatGPTCode(code: string, codeVerifier: string): Promise<AccountCredentials> {
  const formBody = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: CHATGPT_OAUTH.redirectUri,
    client_id: CHATGPT_OAUTH.clientId,
    code_verifier: codeVerifier,
  });

  const response = await isolatedFetch(CHATGPT_OAUTH.tokenUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: formBody.toString(),
  });
  const json = await readJsonSafe(response);
  if (!response.ok || !json?.access_token) {
    throw new Error(json?.error_description || json?.error?.message || `HTTP ${response.status}`);
  }
  return buildChatGPTCredentials(json);
}

/** Refresh ChatGPT OAuth credentials using the stored refresh token. */
export async function refreshChatGPTToken(creds: AccountCredentials): Promise<AccountCredentials> {
  if (!creds.refreshToken) throw new Error('No refresh token');

  const response = await isolatedFetch(CHATGPT_OAUTH.tokenUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      client_id: CHATGPT_OAUTH.clientId,
      grant_type: 'refresh_token',
      refresh_token: creds.refreshToken,
      scope: 'openid profile email',
    }),
  });
  const json = await readJsonSafe(response);
  if (!response.ok || !json?.access_token) {
    const err: any = new Error(json?.error_description || json?.error?.message || `HTTP ${response.status}`);
    err.status = response.status;
    throw err;
  }
  return buildChatGPTCredentials(json, creds);
}
