/**
 * Parse an OAuth authorization code (and optional state) from either
 * a full callback URL or a pasted `code#state` string.
 */
export function parseAuthCode(rawInput: string): { code: string; state?: string } | null {
  const input = rawInput.trim();
  if (input.length === 0) {
    return null;
  }

  if (/^https?:\/\//i.test(input)) {
    const queryIdx = input.indexOf('?');
    if (queryIdx !== -1) {
      const fragmentIdx = input.indexOf('#', queryIdx);
      const rawQuery = fragmentIdx === -1 ? input.slice(queryIdx + 1) : input.slice(queryIdx + 1, fragmentIdx);
      const queryParams = new URLSearchParams(rawQuery);
      const authCode = queryParams.get('code');
      if (!authCode) {
        return null;
      }
      const authState = queryParams.get('state');
      return {
        code: authCode,
        state: authState ?? undefined,
      };
    }
  }

  const hashPos = input.indexOf('#');
  const authCode = hashPos === -1 ? input : input.slice(0, hashPos);
  const authState = hashPos === -1 ? undefined : input.slice(hashPos + 1);
  if (authCode.length === 0 || /\s/.test(authCode)) {
    return null;
  }
  return {
    code: authCode,
    state: authState,
  };
}
