import type { AccountCredentials } from '../../models/types';
import { isolatedFetch, readJsonSafe } from '../http';

/** Public PKCE OAuth configuration for Claude Code / Claude subscription accounts. */
export const CLAUDE_OAUTH = {
  clientId: '9d1c250a-e61b-44d9-88ed-5944d1962f5e',
  authorizeUrl: 'https://claude.ai/oauth/authorize',
  redirectUri: 'https://console.anthropic.com/oauth/code/callback',
  tokenUrls: [
    'https://console.anthropic.com/v1/oauth/token',
    'https://platform.claude.com/v1/oauth/token',
  ],
  scope: 'org:create_api_key user:profile user:inference',
  usageUrl: 'https://api.anthropic.com/api/oauth/usage',
  profileUrl: 'https://api.anthropic.com/api/oauth/profile',
  betaHeader: 'oauth-2025-04-20',
} as const;

export type ClaudeProfile = {
  email?: string;
  plan: string;
  orgId?: string;
};

/** Build the PKCE authorization URL for Claude OAuth. */
export function buildClaudeAuthorizeUrl(codeChallenge: string, state: string): string {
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
}

/** Return true if the URL is a Claude OAuth callback carrying an authorization code. */
export function isClaudeCallbackUrl(candidateUrl: string): boolean {
  return /\/oauth\/code\/callback/i.test(candidateUrl) && /[?&]code=/.test(candidateUrl);
}

async function postClaudeToken(payload: Record<string, string>): Promise<any> {
  let lastError = 'Claude authorization server unavailable';

  for (const tokenEndpoint of CLAUDE_OAUTH.tokenUrls) {
    try {
      const response = await isolatedFetch(tokenEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(payload),
      });
      const json = await readJsonSafe(response);
      if (response.ok && json?.access_token) {
        return json;
      }
      if (response.status === 400 || response.status === 401) {
        throw new Error(
          json?.error_description || json?.error?.message || json?.error || 'Authorization code rejected'
        );
      }
      lastError = `HTTP ${response.status}`;
    } catch (err: any) {
      if (err?.message && !/network|abort/i.test(err.message)) {
        throw err;
      }
      lastError = err?.message || lastError;
    }
  }

  throw new Error(lastError);
}

function buildClaudeCredentials(tokenPayload: any, prior?: AccountCredentials): AccountCredentials {
  const lifetimeSec = Number(tokenPayload.expires_in) || 8 * 3600;
  return {
    ...prior,
    authType: 'oauth',
    accessToken: tokenPayload.access_token,
    refreshToken: tokenPayload.refresh_token || prior?.refreshToken,
    expiresAt: Date.now() + lifetimeSec * 1000,
    email: tokenPayload.account?.email_address || prior?.email,
    orgId: tokenPayload.organization?.uuid || prior?.orgId,
    webSessionActive: undefined,
    cookies: undefined,
    sessionKey: undefined,
  };
}

/** Exchange a Claude authorization code and PKCE verifier for OAuth credentials. */
export async function exchangeClaudeCode(
  code: string,
  state: string | undefined,
  codeVerifier: string,
  expectedState: string
): Promise<AccountCredentials> {
  const tokenPayload = await postClaudeToken({
    grant_type: 'authorization_code',
    code,
    state: state || expectedState,
    client_id: CLAUDE_OAUTH.clientId,
    redirect_uri: CLAUDE_OAUTH.redirectUri,
    code_verifier: codeVerifier,
  });
  return buildClaudeCredentials(tokenPayload);
}

/** Refresh Claude OAuth credentials using the stored refresh token. */
export async function refreshClaudeToken(creds: AccountCredentials): Promise<AccountCredentials> {
  if (!creds.refreshToken) throw new Error('No refresh token');
  const tokenPayload = await postClaudeToken({
    grant_type: 'refresh_token',
    refresh_token: creds.refreshToken,
    client_id: CLAUDE_OAUTH.clientId,
  });
  return buildClaudeCredentials(tokenPayload, creds);
}

/** Derive a human-readable Claude plan label from an OAuth profile payload. */
export function claudePlanFromProfile(profile: any): string {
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
  return 'Free';
}

/** Fetch the authenticated Claude OAuth profile, returning null on failure. */
export async function fetchClaudeProfile(accessToken: string): Promise<ClaudeProfile | null> {
  try {
    const response = await isolatedFetch(CLAUDE_OAUTH.profileUrl, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'anthropic-beta': CLAUDE_OAUTH.betaHeader,
        Accept: 'application/json',
      },
    });
    if (!response.ok) {
      return null;
    }
    const json = await readJsonSafe(response);
    if (!json) {
      return null;
    }
    return {
      email: json.account?.email || json.account?.email_address,
      plan: claudePlanFromProfile(json),
      orgId: json.organization?.uuid,
    };
  } catch {
    return null;
  }
}
