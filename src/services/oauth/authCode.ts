export type ParsedAuthCode = { code: string; state?: string };

function extractCodeFromCallbackUrl(rawUrl: string): ParsedAuthCode | null {
  const queryStart = rawUrl.indexOf('?');
  if (queryStart === -1) return null;
  const hashStart = rawUrl.indexOf('#', queryStart);
  const querySlice =
    hashStart === -1 ? rawUrl.slice(queryStart + 1) : rawUrl.slice(queryStart + 1, hashStart);
  const params = new URLSearchParams(querySlice);
  const code = params.get('code');
  if (!code) return null;
  const state = params.get('state');
  return state !== null ? { code, state } : { code, state: undefined };
}

/**
 * Parse an OAuth authorization code (and optional state) from either
 * a full callback URL or a pasted `code#state` string.
 */
export const parseAuthCode = (rawInput: string): ParsedAuthCode | null => {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) {
    const fromUrl = extractCodeFromCallbackUrl(trimmed);
    if (fromUrl) return fromUrl;
    if (trimmed.includes('?')) return null;
  }
  const sep = trimmed.indexOf('#');
  const code = sep === -1 ? trimmed : trimmed.slice(0, sep);
  const state = sep === -1 ? undefined : trimmed.slice(sep + 1);
  return !code || /\s/.test(code) ? null : { code, state };
};
