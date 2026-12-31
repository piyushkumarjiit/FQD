// Shared HTTP utilities for provider requests.
// Requests explicitly set `credentials: 'omit'` so no ambient cookie jar leaks
// credentials across accounts.
function isPrivateIPv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b, c] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return (
    // 0.0.0.0/8, RFC 1918, loopback, CGNAT, link-local
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    // 198.18.0.0/15 benchmarking, 192.0.0.0/24 IETF protocol assignments
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 192 && b === 0 && c === 0) ||
    // Documentation ranges: TEST-NET-1/2/3
    (a === 192 && b === 0 && c === 2) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    // 224.0.0.0/4 multicast, 240.0.0.0/4 reserved (includes 255.255.255.255)
    (a >= 224 && a <= 239) ||
    a >= 240
  );
}

function isIPv4Literal(host: string): boolean {
  return /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/** Expands an IPv6 literal (lowercase, brackets stripped) to eight 16-bit groups. */
function parseIPv6Groups(host: string): number[] | null {
  let h = host;
  if (h.includes('.')) {
    const idx = h.lastIndexOf(':');
    if (idx < 0) return null;
    const parts = h.slice(idx + 1).split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    h = `${h.slice(0, idx + 1)}${((parts[0] << 8) | parts[1]).toString(16)}:${(
      (parts[2] << 8) |
      parts[3]
    ).toString(16)}`;
  }
  const halves = h.split('::');
  if (halves.length > 2) return null;
  const toGroups = (part: string): number[] | null => {
    if (!part) return [];
    const groups: number[] = [];
    for (const group of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
      groups.push(parseInt(group, 16));
    }
    return groups;
  };
  const head = toGroups(halves[0]);
  const tail = halves.length === 2 ? toGroups(halves[1]) : [];
  if (!head || !tail) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const missing = 8 - head.length - tail.length;
  if (missing < 0) return null;
  return [...head, ...new Array(missing).fill(0), ...tail];
}

/** IPv6 literal check; the input is already lowercased and stripped of brackets. */
function isBlockedIPv6(host: string): boolean {
  const groups = parseIPv6Groups(host);
  if (!groups) {
    return /^f[cd]/.test(host) || /^fe[89ab]/.test(host) || /^ff/.test(host);
  }
  const embeddedIPv4 = (hi: number, lo: number) =>
    isPrivateIPv4(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`);
  if (groups.every((g) => g === 0)) return true; // unspecified
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true; // loopback
  if ((groups[0] & 0xfe00) === 0xfc00) return true; // unique-local fc00::/7
  if ((groups[0] & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((groups[0] & 0xff00) === 0xff00) return true; // multicast ff00::/8
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true; // documentation 2001:db8::/32
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) return true; // IPv4-mapped
  if (
    groups[0] === 0x0064 &&
    groups[1] === 0xff9b &&
    groups.slice(2, 6).every((g) => g === 0)
  ) {
    return embeddedIPv4(groups[6], groups[7]); // NAT64 64:ff9b::/96
  }
  if (groups[0] === 0x2002) return embeddedIPv4(groups[1], groups[2]); // 6to4 2002::/16
  return false;
}

/**
 * True for an address that must never be connected to: private, loopback,
 * link-local, multicast, documentation or otherwise reserved. Accepts a bare
 * IPv4/IPv6 literal, with or without brackets.
 */
export function isBlockedAddress(address: string): boolean {
  const host = address.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isPrivateIPv4(host)) return true;
  if (host.includes(':')) return isBlockedIPv6(host);
  return false;
}

/**
 * SSRF guard: only https, and never localhost, loopback, link-local, private
 * (RFC 1918) or otherwise reserved addresses. Single-label hostnames are
 * refused so an internal short name cannot be reached. Throws on anything
 * unsafe; returns the parsed URL.
 */
export function assertSafeUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('Invalid URL');
  }
  if (u.protocol !== 'https:') throw new Error('Only https URLs are allowed');
  if (u.username || u.password) throw new Error('URL must not contain credentials');
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('Host is not allowed');
  }
  // A single-label name has no public suffix to anchor it to the internet.
  if (!host.includes('.') && !host.includes(':') && !isIPv4Literal(host)) {
    throw new Error('Host must be a fully qualified domain name');
  }
  if (isBlockedAddress(host)) throw new Error('Private addresses are not allowed');
  return u;
}

/**
 * Optional DNS resolver, installed by the server at startup. Mobile and the
 * extension leave it unset, so they connect to whatever the platform resolves.
 */
export type HostResolver = (hostname: string) => Promise<string[]>;
let hostResolver: HostResolver | null = null;

export function setHostResolver(fn: HostResolver | null): void {
  hostResolver = fn;
}

/**
 * Refuses a URL whose hostname resolves to any blocked address. IP literals are
 * already covered by `assertSafeUrl`. Residual risk: the name is resolved once
 * here and again when the socket connects, so DNS rebinding between the two is
 * not detected; closing that would need a custom connection agent.
 */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('Request timed out'));
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

async function assertHostResolvesSafe(u: URL, signal: AbortSignal): Promise<void> {
  if (!hostResolver) return;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isIPv4Literal(host) || host.includes(':')) return;
  let addresses: string[];
  try {
    addresses = await abortable(hostResolver(host), signal);
  } catch {
    throw new Error(signal.aborted ? 'Request timed out' : 'Host could not be resolved');
  }
  if (!addresses.length) throw new Error('Host could not be resolved');
  for (const address of addresses) {
    if (isBlockedAddress(address)) throw new Error('Host resolves to a private address');
  }
}

/** Response bodies above this many bytes are refused (server installs 1 MB). */
let maxResponseBytes: number | null = null;

export function setMaxResponseBytes(bytes: number | null): void {
  maxResponseBytes = bytes;
}

/** Response body exceeded the installed limit. */
export class ResponseTooLargeError extends Error {
  constructor(limit: number) {
    super(`Response exceeded the ${limit} byte limit`);
    this.name = 'ResponseTooLargeError';
  }
}

/** Reads a response body as text, refusing anything above the installed limit. */
export async function readTextSafe(resp: Response): Promise<string> {
  const limit = maxResponseBytes;
  if (limit === null || !resp.body) return resp.text();
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        try {
          await reader.cancel();
        } catch {
          // already closed
        }
        throw new ResponseTooLargeError(limit);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 3;

const CREDENTIAL_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization', 'host']);

/** Copies headers, dropping credentials that must not cross origins. */
function withoutCredentialHeaders(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  const keep = (key: string, value: string) => {
    if (!CREDENTIAL_HEADERS.has(key.toLowerCase())) out[key] = value;
  };
  if (!headers) return out;
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    headers.forEach((value, key) => keep(key, value));
  } else if (Array.isArray(headers)) {
    for (const [key, value] of headers) keep(key, value);
  } else {
    for (const [key, value] of Object.entries(headers)) keep(key, String(value));
  }
  return out;
}

/**
 * Fetches a URL after passing it through the SSRF guard. Redirects are followed
 * manually, at most three hops, and every Location is re-checked against the
 * same guard before it is fetched. Only GET and HEAD are followed.
 */
export type IsolatedFetchInit = RequestInit & { timeoutMs?: number };

async function drainBodySilently(resp: Response): Promise<void> {
  try {
    await resp.body?.cancel();
  } catch {
    // Stream may already be closed or locked.
  }
}

function attachRedirectedFlag(resp: Response): void {
  try {
    Object.defineProperty(resp, 'redirected', { value: true, configurable: true });
  } catch {
    // Non-configurable Response objects can ignore this informational marker.
  }
}

function resolveNextHop(resp: Response, currentUrl: URL, method: string, redirectsUsed: number): URL {
  if (method !== 'GET' && method !== 'HEAD') {
    throw new Error('Redirects are not followed for this request method');
  }
  if (redirectsUsed >= MAX_REDIRECTS) {
    throw new Error('Too many redirects');
  }
  const locationHeader = resp.headers.get('location');
  if (!locationHeader) {
    throw new Error('Redirect without a Location header');
  }
  let resolved: URL;
  try {
    resolved = new URL(locationHeader, currentUrl);
  } catch {
    throw new Error('Invalid redirect URL');
  }
  return assertSafeUrl(resolved.toString());
}

async function withTimeoutSignal<T>(timeoutMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const abortCtrl = new AbortController();
  const timeoutHandle = setTimeout(() => abortCtrl.abort(), timeoutMs);
  return run(abortCtrl.signal).finally(() => clearTimeout(timeoutHandle));
}

export async function isolatedFetch(url: string, init: IsolatedFetchInit = {}): Promise<Response> {
  const { timeoutMs = 15_000, ...requestInit } = init;
  const method = (requestInit.method || 'GET').toUpperCase();
  return withTimeoutSignal(timeoutMs, async (signal) => {
    let targetUrl = assertSafeUrl(url);
    let activeHeaders = requestInit.headers;
    let redirectsFollowed = 0;

    while (true) {
      await assertHostResolvesSafe(targetUrl, signal);
      const response = await fetch(targetUrl.toString(), {
        ...requestInit,
        headers: activeHeaders,
        credentials: 'omit',
        redirect: 'manual',
        signal,
      });

      if (!REDIRECT_STATUSES.has(response.status)) {
        if (redirectsFollowed > 0) attachRedirectedFlag(response);
        return response;
      }

      await drainBodySilently(response);
      const nextUrl = resolveNextHop(response, targetUrl, method, redirectsFollowed);
      if (nextUrl.origin !== targetUrl.origin) {
        activeHeaders = withoutCredentialHeaders(activeHeaders);
      }
      targetUrl = nextUrl;
      redirectsFollowed += 1;
    }
  });
};
const tryParseJson = (raw: string): any => { try { return JSON.parse(raw); } catch { return undefined; } };
export const readJsonSafe = (resp: Response): Promise<any> =>
  readTextSafe(resp).then(
    (payloadText) => (payloadText ? (tryParseJson(payloadText) ?? null) : null),
    (err) => {
      if (err instanceof ResponseTooLargeError) throw err;
      return null;
    }
  );
const decodeBase64UrlSegment = (segment: string): string => {
  if (typeof Buffer !== 'undefined') return Buffer.from(segment, 'base64url').toString('utf8');
  const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), '=');
  const octets = Uint8Array.from(atob(padded), (ch) => ch.charCodeAt(0));
  return new TextDecoder().decode(octets);
};
export const decodeJwtPayload = (token: string | undefined | null): Record<string, any> | null => {
  if (typeof token !== 'string' || !token) return null;
  const [, payloadSegment] = token.split('.');
  if (!payloadSegment) return null;
  try {
    const decoded = tryParseJson(decodeBase64UrlSegment(payloadSegment));
    return decoded && typeof decoded === 'object' ? (decoded as Record<string, any>) : null;
  } catch {
    return null;
  }
};
