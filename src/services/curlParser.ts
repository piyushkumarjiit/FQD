import type { AccountCredentials, ProviderType } from '../models/types';
import { RECIPE_PROVIDERS } from '../models/types';

export type ManualParseResult =
  | { ok: true; credentials: AccountCredentials }
  | { ok: false; error: string };

const RECIPE_PROVIDER_SET = new Set<string>(RECIPE_PROVIDERS);

const URL_EXTRACTION_RULES: ReadonlyArray<RegExp> = [
  /--url\s+(?:'([^']*)'|"([^"]*)")/i,
  /curl(?:\.exe)?\s+(?:'(https?:\/\/[^']*)'|"(https?:\/\/[^"]*)")/i,
  /(?:'(https?:\/\/[^']*)'|"(https?:\/\/[^"]*)")/i,
  /(https?:\/\/[^\s'"]+)/i,
];

function extractBearerToken(headerValue: string | null): string | undefined {
  if (!headerValue) return undefined;
  const bearerMatch = /^bearer\s+(.+)$/i.exec(headerValue.trim());
  return bearerMatch ? bearerMatch[1].trim() : undefined;
}

function isCurlCommand(text: string): boolean {
  return /^curl(\.exe)?\s/i.test(text) || /\s-H\s/.test(text);
}

/** Extracts the value of the first matching `-H` or `--header` flag from a cURL string. */
export const extractDelimitedHeaders = (curlText: string, headerName: string): string | null => {
  const expectedName = headerName.toLowerCase();
  const headerPattern = /(?:-H|--header)\s+(?:'([^']*)'|"([^"]*)")/gi;
  for (const match of curlText.matchAll(headerPattern)) {
    const rawEntry = match[1] ?? match[2] ?? '';
    const colonOffset = rawEntry.indexOf(':');
    if (colonOffset < 0) continue;
    const candidateName = rawEntry.slice(0, colonOffset).trim().toLowerCase();
    if (candidateName === expectedName) {
      return rawEntry.slice(colonOffset + 1).trim();
    }
  }
  return null;
};

/** Extracts the target HTTP(S) URL from a cURL command by flag and quoting precedence. */
export const extractUrl = (curlText: string): string | null => {
  for (const rule of URL_EXTRACTION_RULES) {
    const hit = rule.exec(curlText);
    if (hit) {
      return hit[1] ?? hit[2] ?? null;
    }
  }
  return null;
};

/** Extracts a Cookie header or `-b` / `--cookie` flag value from a cURL command. */
export const extractCookies = (curlText: string): string | null => {
  const headerValue = extractDelimitedHeaders(curlText, 'cookie');
  if (headerValue) return headerValue;

  const flagHit = /(?:-b|--cookie)\s+(?:'([^']*)'|"([^"]*)")/i.exec(curlText);
  return flagHit ? (flagHit[1] ?? flagHit[2] ?? null) : null;
};

/** Normalizes Windows cmd (`^`) and POSIX (`\`) line continuations and cmd caret escapes. */
export const normalizeCurl = (text: string): string =>
  text
    .replace(/[\^\\]\r?\n/g, ' ')
    .replace(/\^(["^%&])/g, '$1');

/** Parses a raw cURL command into provider-specific `AccountCredentials`. */
export const parseCurlForProvider = (rawCurlText: string, providerType: ProviderType): AccountCredentials => {
  const normalized = normalizeCurl(rawCurlText);
  const targetUrl = extractUrl(normalized);
  const cookieHeader = extractCookies(normalized) || undefined;
  const bearerToken = extractBearerToken(extractDelimitedHeaders(normalized, 'authorization'));

  const result: AccountCredentials = {
    cookies: cookieHeader,
    accessToken: bearerToken,
  };

  switch (providerType) {
    case 'claude': {
      if (targetUrl) {
        result.orgUrl = targetUrl;
        const orgHit = /organizations\/([^/]+)/.exec(targetUrl);
        if (orgHit) result.orgId = orgHit[1];
      }
      if (cookieHeader) {
        const keyHit = /sessionKey=([^;]+)/.exec(cookieHeader);
        if (keyHit) result.sessionKey = keyHit[1].trim();
      }
      break;
    }
    case 'chatgpt': {
      const accountHeader = extractDelimitedHeaders(normalized, 'chatgpt-account-id');
      if (accountHeader) result.orgId = accountHeader;
      if (targetUrl) {
        const accountParam = /account_id=([^&'"]+)/.exec(targetUrl);
        if (accountParam) result.orgId = accountParam[1];
      }
      break;
    }
    case 'gemini': {
      const blParam = /bl=([^&'"]+)/.exec(normalized);
      if (blParam) result.bl = decodeURIComponent(blParam[1]);

      const sidParam = /f\.sid=([^&'"]+)/.exec(normalized);
      if (sidParam) result.sid = decodeURIComponent(sidParam[1]);

      const atParam = /(?:[?&]at=|at=)([^&'"\s]+)/.exec(normalized);
      if (atParam) result.atToken = decodeURIComponent(atParam[1]);
      break;
    }
    default:
      break;
  }

  return result;
};

function parseClaudeManual(text: string): ManualParseResult {
  if (isCurlCommand(text)) {
    const parsed = parseCurlForProvider(text, 'claude');
    if (!parsed.sessionKey) {
      return { ok: false, error: 'No sessionKey cookie in cURL' };
    }
    return { ok: true, credentials: { ...parsed, authType: 'cookie' } };
  }
  const cookieMatch = /sessionKey=([^;\s]+)/.exec(text);
  const sessionKey = cookieMatch ? cookieMatch[1] : /^sk-ant-[\w-]+$/.test(text) ? text : null;
  if (!sessionKey) {
    return { ok: false, error: 'Expected a sessionKey (sk-ant-sid…) or cURL' };
  }
  return { ok: true, credentials: { authType: 'cookie', sessionKey } };
}

function parseChatgptManual(text: string): ManualParseResult {
  if (isCurlCommand(text)) {
    const parsed = parseCurlForProvider(text, 'chatgpt');
    if (!parsed.accessToken && !parsed.cookies) {
      return { ok: false, error: 'No Authorization or cookie in cURL' };
    }
    if (parsed.cookies?.includes('next-auth.session-token')) {
      const { accessToken: _dropped, ...cookieOnly } = parsed;
      return { ok: true, credentials: { ...cookieOnly, authType: 'cookie' } };
    }
    return {
      ok: true,
      credentials: { ...parsed, authType: parsed.accessToken ? 'token' : 'cookie' },
    };
  }
  const stripped = text.replace(/^bearer\s+/i, '');
  if (/^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(stripped)) {
    return { ok: true, credentials: { authType: 'token', accessToken: stripped } };
  }
  if (text.includes('=')) {
    return { ok: true, credentials: { authType: 'cookie', cookies: text } };
  }
  return { ok: false, error: 'Expected an access token (eyJ…), cookie, or cURL' };
}

function parseGeminiManual(text: string): ManualParseResult {
  if (isCurlCommand(text)) {
    const parsed = parseCurlForProvider(text, 'gemini');
    if (!parsed.cookies?.includes('PSID')) {
      return { ok: false, error: 'No __Secure-1PSID cookie in cURL' };
    }
    return { ok: true, credentials: { ...parsed, authType: 'cookie' } };
  }
  if (text.includes('PSID')) {
    return { ok: true, credentials: { authType: 'cookie', cookies: text } };
  }
  return { ok: false, error: 'Expected Google cookies (__Secure-1PSID…) or cURL' };
}

function parseCustomManual(text: string): ManualParseResult {
  if (!isCurlCommand(text)) {
    return { ok: false, error: 'Paste the cURL of the request that returns your limits' };
  }
  const targetUrl = extractUrl(text);
  if (!targetUrl) {
    return { ok: false, error: 'No URL found in cURL' };
  }
  const cookieHeader = extractCookies(text) || undefined;
  const bearerToken = extractBearerToken(extractDelimitedHeaders(text, 'authorization'));
  if (!cookieHeader && !bearerToken) {
    return { ok: false, error: 'No cookie or Authorization in cURL' };
  }

  const isPost = /-X\s+POST|--data|--data-raw|-d\s/i.test(text);
  const bodyHit = /(?:--data-raw|--data|-d)\s+(?:'([^']*)'|"([^"]*)")/.exec(text);
  const requestBody = bodyHit ? (bodyHit[1] ?? bodyHit[2]) : undefined;

  return {
    ok: true,
    credentials: {
      authType: bearerToken ? 'token' : 'cookie',
      cookies: cookieHeader,
      accessToken: bearerToken,
      recipe: {
        title: 'Custom',
        usageUrl: targetUrl,
        method: isPost ? 'POST' : 'GET',
        body: requestBody,
        auth: bearerToken ? 'bearer' : 'cookie',
        windows: [],
        needsVerification: true,
      },
    },
  };
}

function parseRecipeManual(text: string): ManualParseResult {
  let cookieHeader: string | undefined;
  let bearerToken: string | undefined;

  if (isCurlCommand(text)) {
    cookieHeader = extractCookies(text) || undefined;
    bearerToken = extractBearerToken(extractDelimitedHeaders(text, 'authorization'));
  } else if (/^(bearer\s+)?(eyJ|gho_|ghu_|github_pat_)[\w.\-]+$/i.test(text)) {
    bearerToken = text.replace(/^bearer\s+/i, '');
  } else if (text.includes('=')) {
    cookieHeader = text;
  }

  if (!cookieHeader && !bearerToken) {
    return {
      ok: false,
      error: 'Paste the cURL for this service (Network → Copy as cURL), a cookie, or a token',
    };
  }

  return {
    ok: true,
    credentials: {
      authType: bearerToken ? 'token' : 'cookie',
      cookies: cookieHeader,
      accessToken: bearerToken,
    },
  };
}

/** Parses pasted manual connection input (cURL, raw cookie, sessionKey, token, or Antigravity JSON/token). */
export const parseManualInput = (input: string, providerType: ProviderType): ManualParseResult => {
  const text = input.trim();
  if (!text) return { ok: false, error: 'Field is empty' };

  if (providerType === 'claude') return parseClaudeManual(text);
  if (providerType === 'chatgpt') return parseChatgptManual(text);
  if (providerType === 'gemini') return parseGeminiManual(text);

  if (providerType === 'antigravity') {
    if (text.length > 16384) {
      return { ok: false, error: 'Manual input too large' };
    }
    let refreshToken: string | undefined;
    let accessToken: string | undefined;
    let expiresAt: number | undefined;

    if (text.startsWith('{')) {
      let json: any;
      try {
        json = JSON.parse(text);
      } catch {
        return { ok: false, error: 'Invalid JSON' };
      }
      refreshToken = json.refresh_token ?? json.refreshToken;
      accessToken = json.access_token ?? json.accessToken;
      if (typeof json.expiry_date === 'number') {
        expiresAt = json.expiry_date;
      }
    } else {
      const mRefresh = /1\/\/[A-Za-z0-9_\-]{20,}/.exec(text);
      if (mRefresh) {
        refreshToken = mRefresh[0];
      } else if (/^ya29\.[A-Za-z0-9_\-\.]{20,}$/.test(text)) {
        accessToken = text;
      }
    }

    if (!refreshToken && !accessToken) {
      return {
        ok: false,
        error: 'Paste a Google refresh token (starts with 1//) or the JSON that contains one.',
      };
    }

    if (accessToken && !refreshToken && expiresAt === undefined) {
      expiresAt = Date.now() + 50 * 60 * 1000;
    }

    return {
      ok: true,
      credentials: {
        authType: 'oauth',
        refreshToken,
        accessToken,
        expiresAt,
      },
    };
  }

  if (providerType === 'custom') return parseCustomManual(text);
  if (RECIPE_PROVIDER_SET.has(providerType)) return parseRecipeManual(text);

  return { ok: false, error: 'Unknown service' };
};
