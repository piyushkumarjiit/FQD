import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { NATIVE_PROVIDERS, type ProviderType, type QuotaBucket, type QuotaWindowType, RECIPE_PROVIDERS } from '../../src/models/types';
import { makeBucket } from '../../src/services/providers/common';
import { agyFamily } from '../../src/services/providers/antigravityQuota';
import { computeStats, forecastWindow } from '../../src/services/stats';
import {
  AuthConfig,
  clientIp,
  createLoginLimiter,
  createSession,
  DEFAULT_SESSION_DAYS,
  isAuthed,
  isBrowserAuthed,
  parseSessionEpoch,
  safeEqual,
  SESSION_EPOCH_KEY,
  UNSAFE_KEYS,
} from './auth';
import { serveStatic } from './static';
import { Store } from './store';
import { Tracker } from './tracker';
import type { CpaSyncEngine } from './cpaSync';
import type { CpaWatermarkService } from './cpaWatermarkService';
import {
  CpaPolicyLoader,
  classifyAccount,
  canonicalProvider,
  resolveProviderTierConfig,
  DEFAULT_WATERMARK_POLICY,
  effectiveRoutingMode,
  statusLevelsOf,
  type FullWatermarkPolicy,
} from './cpaWatermarkPolicy';
import { validateRoutingConfig, type RoutingConfig } from '../../src/services/cpa/routingPlanner';
import { QuotaCache, QuotaQuery, projectLocalAccount, computeLocalAdvisory } from './quotaCache';
import { renderMetrics } from './metrics';
import { TelemetryService } from './telemetry';
import { sendTelegram } from './notify';

/** Shared so the telemetry TTL cache survives across requests. */
let defaultTelemetry: TelemetryService | undefined;
import {
  type WatermarkFleetOverview,
  type WatermarkAccountView,
  type WatermarkWindowView,
  type WatermarkAccountState,
  type WatermarkTierState,
  type WatermarkMode,
  type ManualHoldType,
  effectiveAccountState,
} from './cpaWatermarkTypes';

export interface AppConfig {
  adminPassword: string;
  appSecret: string;
  apiToken: string;
  metricsToken?: string;
  localIngestToken?: string;
  secureCookies: boolean;
  trustProxy: boolean;
  webDir: string;
  /** Session lifetime in days. Defaults to 30. */
  sessionDays?: number;
  /** Whether the Telegram alert channel is configured. */
  telegram?: boolean;
  /** When set, requests whose Host is not listed are refused with 421. */
  allowedHosts?: string[];
  /** Maximum accepted size of the request line plus headers. Defaults to 8 KiB. */
  maxHeaderSize?: number;
}

export interface AppDeps {
  store: Store;
  tracker: Tracker;
  cpaSync?: CpaSyncEngine;
  cpaRouting?: CpaWatermarkService;
  cpaWatermarkService?: CpaWatermarkService;
  quotaCache?: QuotaCache;
  telemetryService?: TelemetryService;
  /** Active watermark policy (thresholds, tiers, routing mode). Built-in defaults when absent. */
  policyLoader?: CpaPolicyLoader;
  /** Gateway base URLs shown in Settings (credentials and query strings are stripped). */
  gatewayUrls?: { cliproxy?: string; litellm?: string };
}

/** A URL safe to show in the panel: no user info, query or fragment. */
export function displayUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    u.username = '';
    u.password = '';
    u.search = '';
    u.hash = '';
    return u.toString().replace(/\/$/, '');
  } catch {
    return null;
  }
}

/* ---------------- HTTP helpers ---------------- */

/** Body exceeded the read limit; answered with 413. */
export class BodyTooLargeError extends Error {
  constructor() {
    super('Body too large');
    this.name = 'BodyTooLargeError';
  }
}

/** Body was not valid JSON; answered with 400. */
export class InvalidJsonError extends Error {
  constructor() {
    super('Invalid JSON body');
    this.name = 'InvalidJsonError';
  }
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

const MAX_BODY_BYTES = 256 * 1024;

/**
 * Reads a JSON body. An empty body is `{}`; oversized bodies throw
 * `BodyTooLargeError` (413) and malformed JSON throws `InvalidJsonError` (400),
 * both answered by the server-wide catch.
 */
async function readBody(req: IncomingMessage, max = MAX_BODY_BYTES): Promise<any> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > max) {
    req.resume(); // drain what the client is already sending
    throw new BodyTooLargeError();
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) throw new BodyTooLargeError();
    chunks.push(c as Buffer);
  }
  if (!chunks.length) return {};
  try {
    // Drop prototype-pollution keys at every depth
    return JSON.parse(Buffer.concat(chunks).toString('utf8'), (k, v) => (UNSAFE_KEYS.has(k) ? undefined : v));
  } catch {
    throw new InvalidJsonError();
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** True for `application/json`, with or without parameters such as charset. */
function isJsonContentType(value: string | undefined): boolean {
  return (value || '').split(';')[0].trim().toLowerCase() === 'application/json';
}

/**
 * Splits a Host header or allowlist entry into a lowercased hostname and optional
 * port; null when the value cannot be interpreted (for example a bare IPv6 address
 * or a port without a hostname).
 */
function parseHost(value: string): { hostname: string; port: string } | null {
  const host = value.trim().toLowerCase();
  if (!host) return null;
  let hostname: string;
  let rest: string;
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    if (end <= 1) return null;
    hostname = host.slice(1, end);
    rest = host.slice(end + 1);
  } else {
    const colon = host.indexOf(':');
    if (colon === -1) {
      hostname = host;
      rest = '';
    } else {
      hostname = host.slice(0, colon);
      rest = host.slice(colon);
    }
  }
  if (!hostname) return null;
  if (!rest) return { hostname, port: '' };
  if (!rest.startsWith(':') || !/^\d+$/.test(rest.slice(1))) return null;
  return { hostname, port: rest.slice(1) };
}

/** Hostname from a Host header or allowlist entry, without port or IPv6 brackets. */
export function hostnameOf(value: string): string | null {
  return parseHost(value)?.hostname ?? null;
}

/**
 * Same-origin test for the Origin header against the request Host header. Both
 * sides are compared as hostname plus port, with an omitted port standing for the
 * scheme's default so a port-forwarding proxy does not break same-origin calls.
 */
function sameOrigin(origin: string, hostHeader: string): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  const protocol = url.protocol.toLowerCase();
  if (protocol !== 'http:' && protocol !== 'https:') return false;
  const parts = parseHost(hostHeader);
  if (!parts) return false;
  const originHostname = url.hostname.replace(/^\[|\]$/g, '');
  if (parts.hostname !== originHostname) return false;
  const originPort = url.port || (protocol === 'https:' ? '443' : '80');
  const hostPort = parts.port || (protocol === 'https:' ? '443' : '80');
  return hostPort === originPort;
}

const ALL_PROVIDERS: ProviderType[] = [...NATIVE_PROVIDERS, ...RECIPE_PROVIDERS, 'custom'];

/** Current session epoch, read from the settings table (absent means 0). */
function readSessionEpoch(store: Store): number {
  return parseSessionEpoch(store.getSetting(SESSION_EPOCH_KEY));
}

/** Ends every previously issued session by moving the epoch forward. */
function bumpSessionEpoch(store: Store): number {
  const next = readSessionEpoch(store) + 1;
  store.setSetting(SESSION_EPOCH_KEY, String(next));
  return next;
}

function clearedSessionCookie(config: AppConfig): string {
  return [
    'alt_session=',
    'Path=/',
    'HttpOnly',
    ...(config.secureCookies ? ['Secure'] : []),
    'SameSite=Lax',
    'Max-Age=0',
  ].join('; ');
}

/* ---------------- Routes ---------------- */

async function handleApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  config: AppConfig,
  auth: AuthConfig,
  deps: AppDeps,
  limiter: ReturnType<typeof createLoginLimiter>,
  bearerLimiter: ReturnType<typeof createLoginLimiter>,
  localIngestLimiter: ReturnType<typeof createLoginLimiter>
) {
  const { store, tracker, cpaSync, cpaRouting, quotaCache } = deps;
  const cpaWatermarkService: CpaWatermarkService | undefined =
    deps.cpaWatermarkService ??
    (cpaRouting && typeof (cpaRouting as any).getFleetOverview === 'function'
      ? (cpaRouting as CpaWatermarkService)
      : undefined);
  const path = url.pathname;
  const method = req.method || 'GET';
  const activePolicy = (): FullWatermarkPolicy =>
    deps.policyLoader?.getPolicy() ??
    cpaWatermarkService?.getPolicyLoader().getPolicy() ??
    { ...structuredClone(DEFAULT_WATERMARK_POLICY), mode: effectiveRoutingMode(DEFAULT_WATERMARK_POLICY.mode) };
  /** Tight / exhausted levels for one account, by its policy tier. */
  const levelsFor = (accountId: string, fallbackName: string) => {
    const policy = activePolicy();
    const account = store.getAccount(accountId);
    const cls = classifyAccount(store.getCpaLink(accountId)?.cpaName ?? fallbackName, policy.classificationRules);
    const provKey =
      canonicalProvider(cls.provider !== 'auto' ? cls.provider : null) ??
      canonicalProvider(account?.providerType);
    const levels =
      cls.tier === 'non_pro'
        ? resolveProviderTierConfig(policy, provKey, 'non_pro')
        : resolveProviderTierConfig(policy, provKey, 'pro');
    return { cls, levels };
  };

  if (path === '/api/health') return send(res, 200, { ok: true });

  if (path === '/api/login' && method === 'POST') {
    const ip = clientIp(req, config.trustProxy);
    // Deliberate tradeoff: once the global ceiling is reached every login is refused
    // for up to the window, even with the correct password, so rotated addresses
    // cannot keep guessing. Restarting the process clears the in-memory counters.
    if (limiter.tooManyAttempts(ip) || limiter.globalExceeded()) {
      return send(res, 429, { error: 'Too many attempts, please wait 15 minutes' });
    }
    const { password } = await readBody(req);
    if (limiter.tooManyAttempts(ip) || limiter.globalExceeded()) {
      return send(res, 429, { error: 'Too many attempts, please wait 15 minutes' });
    }
    if (typeof password !== 'string' || !safeEqual(password, config.adminPassword)) {
      // Only failures count toward the throttle; back off exponentially (never log the password).
      const failures = limiter.recordFailure(ip);
      const ipForLog = ip.replace(/[\r\n]/g, '');
      console.log(`login_failed ip=${ipForLog} ts=${Math.floor(Date.now() / 1000)}`);
      await sleep(limiter.delayMs(failures));
      return send(res, 401, { error: 'Incorrect password' });
    }
    limiter.reset(ip);
    const cookie = [
      `alt_session=${createSession(auth.appSecret, auth.sessionEpoch())}`,
      'Path=/',
      'HttpOnly',
      ...(config.secureCookies ? ['Secure'] : []),
      'SameSite=Lax',
      `Max-Age=${auth.sessionDays * 86400}`,
    ].join('; ');
    return send(res, 200, { ok: true }, { 'Set-Cookie': cookie });
  }

  if ((path === '/api/local/quota' || path === '/api/local/usage') && method === 'POST') {
    const authHeader = req.headers.authorization || '';
    const bearerMatch = /^Bearer\s+(\S+)$/i.exec(authHeader);
    let authorized = false;
    if (bearerMatch) {
      const ip = clientIp(req, config.trustProxy);
      if (localIngestLimiter.tooManyAttempts(ip) || localIngestLimiter.globalExceeded()) {
        return send(res, 429, { error: 'Too many attempts, please wait 15 minutes' });
      }
      const token = bearerMatch[1];
      if (config.localIngestToken && safeEqual(token, config.localIngestToken)) {
        authorized = true;
      } else if (isAuthed(req, auth)) {
        authorized = true;
      } else {
        const failures = localIngestLimiter.recordFailure(ip);
        await sleep(localIngestLimiter.delayMs(failures));
        return send(res, 401, { error: 'unauthorized' });
      }
    } else if (isAuthed(req, auth)) {
      authorized = true;
    }
    if (!authorized) {
      return send(res, 401, { error: 'unauthorized' });
    }

    const body = await readBody(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return send(res, 400, { error: 'Request body must be a JSON object' });
    }
    const linuxUser = typeof body.linuxUser === 'string' ? body.linuxUser.trim() : '';
    if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(linuxUser)) {
      return send(res, 400, { error: 'Invalid linuxUser' });
    }
    const linuxHost = typeof body.linuxHost === 'string' ? body.linuxHost.trim() : '';
    if (!/^[a-zA-Z0-9._-]{1,128}$/.test(linuxHost)) {
      return send(res, 400, { error: 'Invalid linuxHost' });
    }
    const rawProvider = typeof body.provider === 'string' ? body.provider.trim().toLowerCase() : '';
    const providerType: ProviderType | null =
      rawProvider === 'claude'
        ? 'claude'
        : rawProvider === 'gemini'
          ? 'gemini'
          : rawProvider === 'antigravity' || rawProvider === 'agy'
            ? 'antigravity'
            : rawProvider === 'chatgpt' || rawProvider === 'codex'
              ? 'chatgpt'
              : null;
    if (!providerType) {
      return send(res, 400, { error: 'Invalid provider; must be claude, gemini, antigravity/agy, or codex/chatgpt' });
    }

    const accountId = `local:${linuxHost}:${linuxUser}:${providerType}`;
    const existingAcc = store.getAccount(accountId);
    if (!existingAcc) {
      const localCount = store.listAccounts().filter((a) => a.readOnly || a.id.startsWith('local:')).length;
      if (localCount >= 500) {
        return send(res, 429, { error: 'Maximum local account limit (500) reached' });
      }
    }
    const emailFromBody = typeof body.email === 'string' ? body.email.trim().slice(0, 160) : undefined;
    const usageEmail = emailFromBody || existingAcc?.email;
    const ingestUsageEvents = (rawEvents: unknown): number => {
      if (!Array.isArray(rawEvents) || rawEvents.length === 0) return 0;
      const rows = [];
      for (const ev of rawEvents.slice(0, 100)) {
        if (!ev || typeof ev !== 'object') continue;
        const reqId = typeof (ev as any).requestId === 'string' ? (ev as any).requestId.trim().slice(0, 160) : '';
        const model = typeof (ev as any).model === 'string' ? (ev as any).model.trim().slice(0, 120) : '';
        if (!reqId || !model) continue;
        const tsRaw = Number((ev as any).ts);
        const ts = Number.isFinite(tsRaw) && tsRaw > 0 && tsRaw <= Date.now() + 300_000 ? Math.floor(tsRaw) : Date.now();
        const inputTokens = Math.max(0, Math.floor(Number((ev as any).inputTokens) || 0));
        const outputTokens = Math.max(0, Math.floor(Number((ev as any).outputTokens) || 0));
        const cacheReadTokens = Math.max(0, Math.floor(Number((ev as any).cacheReadTokens) || 0));
        const totalTokens = Math.max(
          inputTokens + outputTokens,
          Math.floor(Number((ev as any).totalTokens) || inputTokens + outputTokens + cacheReadTokens)
        );
        const estimatedCostUsd = Math.max(0, Number((ev as any).estimatedCostUsd) || 0);
        const evEmail = typeof (ev as any).email === 'string' ? (ev as any).email.trim().slice(0, 160) : usageEmail;
        rows.push({
          requestId: `${accountId}:${reqId}`,
          ts,
          accountId,
          linuxUser,
          linuxHost,
          provider: providerType,
          email: evEmail,
          model,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          totalTokens,
          estimatedCostUsd,
        });
      }
      return store.recordLocalUsage(rows);
    };

    const summarizeLocalState = (acc: ReturnType<Store['getAccount']>) => {
      if (!acc) {
        return {
          paused: false,
          status: 'not_configured',
          reason: null as string | null,
          resetsAt: null as string | null,
          guidance: 'normal' as const,
          guidanceReason: null as string | null,
        };
      }
      const now = Date.now();
      const proj = projectLocalAccount(acc, now);
      const buckets = proj.snapshot?.buckets || [];
      const futureResets = buckets
        .map((b) => (b.resetsAt ? new Date(b.resetsAt).getTime() : NaN))
        .filter((ms) => !Number.isNaN(ms) && ms > now);
      const earliestResetMs = futureResets.length ? Math.min(...futureResets) : null;
      const resetsAt = earliestResetMs ? new Date(earliestResetMs).toISOString() : null;
      const status = proj.status;
      const reason = !acc.isActive
        ? 'Paused in FQD'
        : status === 'ok'
          ? null
          : proj.error;
      const adv = computeLocalAdvisory(
        { isActive: acc.isActive, providerType: acc.providerType, status, snapshot: proj.snapshot },
        activePolicy(),
        now
      );
      return {
        paused: !acc.isActive,
        status,
        reason,
        resetsAt,
        guidance: adv.guidance,
        guidanceReason: adv.guidanceReason,
      };
    };

    if (path === '/api/local/usage') {
      const inserted = ingestUsageEvents(body.events ?? body.usageEvents);
      const stateInfo = summarizeLocalState(existingAcc);
      return send(res, 200, { ok: true, accountId, inserted, ...stateInfo });
    }

    const allowedWindowTypes = new Set<QuotaWindowType>([
      'session_5h',
      'weekly_7d',
      'monthly_30d',
      'sliding_window',
      'balance',
    ]);
    const allowedAgyFamilies = new Set(['gemini', '3p', 'argon', 'other']);
    const rawBuckets = Array.isArray(body.buckets) ? body.buckets : [];
    const buckets: QuotaBucket[] = [];
    for (const item of rawBuckets.slice(0, 20)) {
      if (!item || typeof item !== 'object') continue;
      const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 64) : '';
      if (!id) continue;
      const label = typeof item.label === 'string' && item.label.trim() ? item.label.trim().slice(0, 80) : id;
      const windowType: QuotaWindowType = allowedWindowTypes.has(item.windowType)
        ? item.windowType
        : 'session_5h';
      let usedPct: number | null = null;
      if (typeof item.usedPct === 'number' && Number.isFinite(item.usedPct)) {
        usedPct = Math.max(0, Math.min(100, item.usedPct));
      } else if (typeof item.remainingPct === 'number' && Number.isFinite(item.remainingPct)) {
        usedPct = Math.max(0, Math.min(100, 100 - item.remainingPct));
      }
      let resetsAt: string | null = null;
      if (typeof item.resetsAt === 'string' && item.resetsAt.trim()) {
        const d = new Date(item.resetsAt);
        if (!Number.isNaN(d.getTime())) resetsAt = d.toISOString();
      }
      const details =
        providerType === 'antigravity'
          ? {
              family:
                typeof item.family === 'string' && allowedAgyFamilies.has(item.family.toLowerCase())
                  ? item.family.toLowerCase()
                  : agyFamily(label, id),
            }
          : undefined;
      buckets.push(makeBucket(id, label, windowType, usedPct, resetsAt, details));
    }

    const rawStatus = typeof body.status === 'string' ? body.status : 'ok';
    const allowedStatuses = new Set(['ok', 'reauth_required', 'rate_limited', 'error', 'not_configured', 'logged_out', 'quarantined']);
    const mappedStatus =
      rawStatus === 'logged_out'
        ? 'not_configured'
        : allowedStatuses.has(rawStatus)
          ? rawStatus
          : 'ok';
    const email = emailFromBody;
    const plan = typeof body.plan === 'string' ? body.plan.trim().slice(0, 80) : '';
    const name = typeof body.name === 'string' ? body.name.trim().slice(0, 80) : undefined;
    const errorMessage =
      rawStatus === 'logged_out'
        ? 'Logged out'
        : typeof body.errorMessage === 'string'
          ? body.errorMessage.trim().slice(0, 300)
          : undefined;
    const nowMs = Date.now();
    const parsedActiveMs = typeof body.activeAt === 'string' ? new Date(body.activeAt).getTime() : NaN;
    const activeAt =
      !Number.isNaN(parsedActiveMs) && parsedActiveMs <= nowMs + 5 * 60 * 1000
        ? new Date(parsedActiveMs).toISOString()
        : new Date(nowMs).toISOString();

    const account = await tracker.ingestLocalSnapshot({
      linuxUser,
      linuxHost,
      providerType,
      email,
      plan,
      name,
      activeAt,
      snapshot: {
        accountId,
        providerType,
        planName: plan,
        status: mappedStatus as any,
        errorMessage,
        fetchedAt: activeAt,
        buckets,
        email,
      },
    });
    const insertedUsage = ingestUsageEvents(body.usageEvents);
    quotaCache?.invalidateImmediate();
    const stateInfo = summarizeLocalState(account);
    return send(res, 200, {
      ok: true,
      accountId: account.id,
      readOnly: true,
      insertedUsage,
      updatedAt: activeAt,
      ...stateInfo,
    });
  }

  if (/^Bearer\s+/i.test(req.headers.authorization || '')) {
    // Bearer attempts are throttled per address and by the global ceiling, both
    // checked before the token is compared so a tripped limiter never verifies a guess.
    const ip = clientIp(req, config.trustProxy);
    if (bearerLimiter.tooManyAttempts(ip) || bearerLimiter.globalExceeded()) {
      return send(res, 429, { error: 'Too many attempts, please wait 15 minutes' });
    }
    if (!isAuthed(req, auth)) {
      const failures = bearerLimiter.recordFailure(ip);
      await sleep(bearerLimiter.delayMs(failures));
      return send(res, 401, { error: 'unauthorized' });
    }
  } else if (!isAuthed(req, auth)) {
    return send(res, 401, { error: 'unauthorized' });
  }

  if (path === '/api/logout' && method === 'POST') {
    return send(res, 200, { ok: true }, { 'Set-Cookie': clearedSessionCookie(config) });
  }

  if (path === '/api/sessions/revoke-all' && method === 'POST') {
    // Every cookie issued under an older epoch stops verifying at once, including
    // the caller's own; the response also clears it so the browser forgets it.
    bumpSessionEpoch(store);
    return send(res, 200, { ok: true }, { 'Set-Cookie': clearedSessionCookie(config) });
  }

  if (path === '/api/state' && method === 'GET') {
    return send(res, 200, {
      // Credentials are never part of the account object. cpaLinked tells the panel which
      // accounts come from CLIProxy (cooldown applies) and which were added directly
      // (reconnect and delete apply).
      accounts: store.listAccounts().map((a) => ({ ...a, cpaLinked: store.getCpaLink(a.id)?.state === 'linked' })),
      lastSyncAllAt: tracker.lastSyncAllAt,
      intervalMin: tracker.intervalMin(),
      telegram: Boolean(config.telegram),
      localIngest: Boolean(config.localIngestToken),
      cpaRouting: store.getCpaRoutingConfig(),
      gateways: {
        cliproxyUrl: displayUrl(deps.gatewayUrls?.cliproxy),
        litellmUrl: displayUrl(deps.gatewayUrls?.litellm),
      },
    });
  }

  if (path === '/api/quota' && method === 'GET') {
    const q: QuotaQuery = {};
    const provs = url.searchParams.getAll('provider');
    if (provs.length > 0) {
      const allowed = new Set(['claude', 'chatgpt', 'gemini', 'antigravity']);
      for (const p of provs) {
        if (!allowed.has(p.toLowerCase())) {
          return send(res, 400, { error: `Invalid provider: ${p}. Must be claude, chatgpt, gemini, or antigravity.` });
        }
      }
      q.provider = provs;
    }
    const src = url.searchParams.get('source');
    if (src) {
      if (src !== 'cpa' && src !== 'native' && src !== 'local_linux' && src !== 'all') {
        return send(res, 400, { error: `Invalid source: ${src}. Must be cpa, native, local_linux, or all.` });
      }
      q.source = src;
    }

    const cache = quotaCache ?? new QuotaCache(() => store.listAccounts());
    const { view, etag } = cache.get(q);

    const clientETag = req.headers['if-none-match'];
    if (clientETag && clientETag === etag) {
      res.writeHead(304, { 'ETag': etag, 'Cache-Control': 'private, max-age=15' });
      res.end();
      return;
    }

    return send(res, 200, view, { 'ETag': etag, 'Cache-Control': 'private, max-age=15' });
  }

  if (path === '/api/refresh' && method === 'POST') {
    await tracker.syncAll(true);
    return send(res, 200, { ok: true });
  }

  if (path === '/api/cpa/sync' && method === 'POST') {
    if (!cpaSync) {
      return send(res, 404, { error: 'CPA integration not configured' });
    }
    const actions = await cpaSync.runOnce();
    return send(res, 200, { ok: true, actions });
  }

  if (path === '/api/cpa/status' && method === 'GET') {
    if (!cpaSync) {
      return send(res, 200, { enabled: false, lastDiscoveryAt: null, lastDiscoveryOk: false });
    }
    // Report the routing mode the policy engine actually runs with.
    return send(res, 200, { ...cpaSync.status(), routingMode: activePolicy().mode });
  }

  if (path === '/api/cpa/watermarks' && method === 'GET') {
    if (cpaWatermarkService) {
      const overview = await cpaWatermarkService.getFleetOverview();
      return send(res, 200, overview);
    }
    return send(res, 200, {
      mode: 'off',
      routingStrategy: 'none',
      writesBlockedReason: 'not_configured',
      tierState: 'OPEN',
      poolRunwayMinutes: null,
      healthyCount: 0,
      tightCount: 0,
      exhaustedCount: 0,
      quarantinedCount: 0,
      accounts: [],
      recentShadowDecisions: [],
      activeDangerAlerts: [],
    });
  }

  if (path === '/api/cpa/hold' && method === 'POST') {
    const body = await readBody(req);
    const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : '';
    if (!accountId) {
      return send(res, 400, { error: 'accountId is required' });
    }

    const account = store.getAccount(accountId);
    if (!account) {
      return send(res, 404, { error: 'Account not found' });
    }
    if (account.readOnly) {
      return send(res, 400, { error: 'Read-only local account cannot be placed on hold or throttled' });
    }

    const hold = body.hold as ManualHoldType;
    if (hold !== 'none' && hold !== 'quarantine' && hold !== 'airgap') {
      return send(res, 400, { error: 'hold must be one of "none", "quarantine", "airgap"' });
    }

    const reason = typeof body.reason === 'string' ? body.reason : undefined;
    const actor = typeof body.actor === 'string' ? body.actor : 'operator';
    const ttlSeconds = typeof body.ttlSeconds === 'number' && body.ttlSeconds > 0
      ? body.ttlSeconds
      : typeof body.ttl === 'number' && body.ttl > 0
      ? body.ttl
      : 86400;

    let result: { hold: any; effectiveState: string };
    if (cpaWatermarkService) {
      result = await cpaWatermarkService.setManualHold(accountId, hold, reason, ttlSeconds);
    } else {
      const now = Date.now();
      const expiresAt = hold === 'none' ? null : now + ttlSeconds * 1000;
      store.setManualHold(accountId, hold, reason, expiresAt, now);

      // If hold is airgap or quarantine, immediately zero routing weight in store if cpa_link exists
      if (hold === 'airgap' || hold === 'quarantine') {
        const link = store.getCpaLink(accountId);
        if (link && link.routingJson) {
          try {
            const rJson = JSON.parse(link.routingJson);
            rJson.applied = 0;
            rJson.target = 0;
            rJson.reason = hold === 'airgap' ? 'manual_airgap' : 'manual_quarantine';
            store.upsertCpaLink({ ...link, routingJson: JSON.stringify(rJson) });
          } catch {}
        }
      }

      // Determine autoState to compute effectiveState
      let autoState: WatermarkAccountState = 'healthy';
      const buckets = account.latestSnapshot?.buckets || [];
      const lowestRem = buckets.length > 0
        ? Math.min(...buckets.map((b) => b.remainingPercent ?? 100))
        : 100;
      const { levels: holdLevels } = levelsFor(account.id, account.name);
      if (account.latestSnapshot?.status === 'rate_limited' || lowestRem <= holdLevels.hardStopPct) {
        autoState = 'exhausted';
      } else if (lowestRem <= holdLevels.drainPct) {
        autoState = 'tight';
      }
      const effective = effectiveAccountState(hold, autoState);
      result = {
        hold: { accountId, holdType: hold, reason, createdAt: now, expiresAt },
        effectiveState: effective,
      };
    }

    return send(res, 200, {
      ok: true,
      accountId,
      hold: result.hold.holdType || result.hold.hold || hold,
      reason: result.hold.reason ?? reason,
      actor,
      ttlSeconds,
      expiresAt: result.hold.expiresAt,
      effectiveState: result.effectiveState,
    });
  }

  if (path === '/api/cpa/audit' && method === 'GET') {
    const history = store.watermarkStore.getHistory(50);
    return send(res, 200, { history });
  }

  if (path === '/api/cpa/overview' && method === 'GET') {
    if (cpaWatermarkService) {
      const wmOverview = await cpaWatermarkService.getFleetOverview();
      return send(res, 200, wmOverview);
    }

    const rawAccounts = store.listAccounts();
    const activeHolds = store.listManualHolds();
    const holdsMap = new Map(activeHolds.map((h) => [h.accountId, h]));

    let mode: WatermarkMode = 'shadow';
    let routingStrategy = 'wrr';
    let writesBlockedReason: string | null = null;
    let tierState: WatermarkTierState = 'OPEN';
    const recentShadowDecisions: WatermarkFleetOverview['recentShadowDecisions'] = [];

    mode = activePolicy().mode;
    if (cpaRouting && typeof (cpaRouting as any).getPolicyLoader === 'function') {
      const wmService = cpaRouting as CpaWatermarkService;
      const rContext = wmService.getRoutingContext();
      routingStrategy = rContext.config.mode;
    }

    const history = store.watermarkStore.getHistory(30);
    for (const h of history) {
      if (h.eventType === 'tick' || h.eventType.startsWith('shadow_') || h.eventType.startsWith('tripwire_') || h.eventType.startsWith('manual_hold')) {
        try {
          const parsed = JSON.parse(h.summary || '{}');
          if (parsed.accountId) {
            recentShadowDecisions.push({
              at: h.recordedAt,
              accountId: parsed.accountId,
              currentWeight: parsed.currentWeight ?? 100,
              proposedWeight: parsed.proposedWeight ?? 0,
              reason: parsed.reason || h.eventType,
            });
          }
        } catch {}
      }
    }

    const accountViews: WatermarkAccountView[] = [];
    const activeDangerAlerts: string[] = [];

    let totalHeadroomSum = 0;
    let totalBurnRateSum = 0;
    let totalAccountsCount = 0;

    let healthyCount = 0;
    let tightCount = 0;
    let exhaustedCount = 0;
    let quarantinedCount = 0;

    for (const acc of rawAccounts) {
      if (acc.readOnly) continue;
      const link = store.getCpaLink(acc.id);
      let routingState: any = null;
      if (link?.routingJson) {
        try {
          routingState = JSON.parse(link.routingJson);
        } catch {}
      }

      const manualHoldRecord = holdsMap.get(acc.id);
      const manualHold: ManualHoldType = manualHoldRecord ? manualHoldRecord.holdType : 'none';

      const buckets = acc.latestSnapshot?.buckets || [];
      const windowViews: WatermarkWindowView[] = buckets.map((b) => {
        const rem = Math.round(b.remainingPercent ?? 100);
        return {
          key: b.windowType || b.id || 'window',
          label: b.label || b.id || 'Window',
          currentRemainingPct: rem,
          projectedRemainingPct: rem,
          resetsAt: b.resetsAt || null,
          resetSecondsRemaining: b.resetsAt ? Math.max(0, Math.floor((new Date(b.resetsAt).getTime() - Date.now()) / 1000)) : null,
          isBinding: false,
        };
      });

      let bindingWin = windowViews[0];
      for (const w of windowViews) {
        if (!bindingWin || w.currentRemainingPct < bindingWin.currentRemainingPct) {
          bindingWin = w;
        }
      }
      if (bindingWin) {
        bindingWin.isBinding = true;
      }

      const lowestRem = bindingWin ? bindingWin.currentRemainingPct : 100;
      totalHeadroomSum += lowestRem;
      totalAccountsCount++;

      let autoState: WatermarkAccountState = 'healthy';
      const { cls: accCls, levels: accLevels } = levelsFor(acc.id, acc.name);
      if (acc.latestSnapshot?.status === 'rate_limited' || lowestRem <= accLevels.hardStopPct) {
        autoState = 'exhausted';
      } else if (lowestRem <= accLevels.drainPct) {
        autoState = 'tight';
      }

      const effective = effectiveAccountState(manualHold, autoState);

      if (effective === 'healthy' || effective === 'recovering') healthyCount++;
      else if (effective === 'tight' || effective === 'draining' || effective === 'probation') tightCount++;
      else if (effective === 'exhausted') exhaustedCount++;
      else if (effective === 'quarantined' || effective === 'airgapped') quarantinedCount++;

      const currentWeight = routingState?.applied ?? (acc.isActive ? 100 : 0);
      const targetWeight = routingState?.target ?? (effective === 'exhausted' || effective === 'airgapped' || effective === 'quarantined' ? 0 : 100);
      const burnRatePerMin = (acc.latestSnapshot as any)?.burnRatePerMin ?? 0;
      totalBurnRateSum += burnRatePerMin;

      const runwayMinutes = burnRatePerMin > 0 ? Math.round(lowestRem / burnRatePerMin) : null;
      const recent429 = acc.latestSnapshot?.status === 'rate_limited' ? 1 : 0;

      // Invariant checks:
      if ((effective === 'exhausted' || effective === 'quarantined' || effective === 'airgapped' || autoState === 'exhausted') && currentWeight > 0) {
        activeDangerAlerts.push(
          `INVARIANT VIOLATION: Account '${acc.name}' is ${effective} upstream but has active routing weight ${currentWeight} > 0!`
        );
      }
      // Quarantine and airgap both take the account out of CLIProxy (weight 0, disabled).
      if (recent429 > 0 && effective !== 'airgapped' && effective !== 'quarantined') {
        activeDangerAlerts.push(
          `INVARIANT VIOLATION: 429 rate limit strike logged on account '${acc.name}' which is currently ${effective} and still in the pool!`
        );
      }

      accountViews.push({
        accountId: acc.id,
        name: acc.name,
        provider: acc.providerType,
        email: acc.email,
        state: effective,
        manualHold,
        currentWeight,
        targetWeight,
        readBackDrift: Boolean(routingState?.drift),
        isQuarantined: effective === 'quarantined' || effective === 'airgapped',
        isDisabled: !acc.isActive,
        bindingWindow: bindingWin ? bindingWin.key : 'session_5h',
        windows: windowViews,
        burnRatePerMin,
        runwayMinutes,
        recentRequests5m: (acc.latestSnapshot as any)?.recentRequests5m ?? 0,
        recentErrors15m: {
          http429: recent429,
          http5xx: 0,
        },
        tier: accCls.tier,
        managed: accCls.managed,
      });
    }

    const avgHeadroom = totalAccountsCount > 0 ? Math.round(totalHeadroomSum / totalAccountsCount) : 100;
    const poolRunwayMinutes = totalBurnRateSum > 0 ? Math.round(avgHeadroom / totalBurnRateSum) : null;

    if (exhaustedCount >= 3 || (healthyCount === 0 && totalAccountsCount > 0)) {
      tierState = 'CLOSED';
    } else if (tightCount > 0 || exhaustedCount > 0) {
      tierState = 'DEGRADED';
    }

    const overview: WatermarkFleetOverview = {
      mode,
      routingStrategy,
      writesBlockedReason,
      tierState,
      poolRunwayMinutes,
      healthyCount,
      tightCount,
      exhaustedCount,
      quarantinedCount,
      accounts: accountViews,
      recentShadowDecisions,
      activeDangerAlerts,
      statusLevels: statusLevelsOf(activePolicy()),
    };

    return send(res, 200, overview);
  }

  if (path === '/api/usage' && method === 'GET') {
    const service = deps.telemetryService ?? (defaultTelemetry ??= new TelemetryService());
    const idByEmail = new Map<string, string>();
    for (const a of store.listAccounts()) if (!a.readOnly && a.email) idByEmail.set(a.email.toLowerCase(), a.id);
    const days = Number(url.searchParams.get('days')) || 1;
    const sinceMs = Date.now() - Math.max(1, days) * 86400 * 1000;
    const baseUsage = await service.usage(days, idByEmail);
    const localUsage = await service.priceLocalUsage(store.localUsageSummary(sinceMs));
    return send(res, 200, { ...baseUsage, localUsage });
  }

  if (path === '/api/telemetry' && method === 'GET') {
    const service = deps.telemetryService ?? (defaultTelemetry ??= new TelemetryService());
    const allAccounts = store.listAccounts();
    const accounts = allAccounts.map((a) => ({ id: a.id, email: a.email, readOnly: a.readOnly }));
    const telemetry = await service.getTelemetry(accounts);
    const since24h = Date.now() - 86400 * 1000;
    const localRows = await service.priceLocalUsage(store.localUsageSummary(since24h));
    if (localRows.length === 0) return send(res, 200, telemetry);
    const localMap: Record<string, any> = {};
    for (const r of localRows) {
      const cur = localMap[r.accountId] ?? {
        requestsLastHour: 0,
        failedLastHour: 0,
        successCount: 0,
        failedCount: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        models: [] as Array<{ model: string; requests: number; totalTokens: number; estimatedCostUsd: number }>,
      };
      cur.successCount += r.requests;
      cur.totalTokens += r.totalTokens;
      cur.estimatedCostUsd += r.estimatedCostUsd;
      cur.models.push({
        model: r.model,
        requests: r.requests,
        totalTokens: r.totalTokens,
        estimatedCostUsd: r.estimatedCostUsd,
      });
      localMap[r.accountId] = cur;
    }
    return send(res, 200, {
      ...telemetry,
      accounts: { ...telemetry.accounts, ...localMap },
    });
  }

  if (path === '/api/settings' && method === 'PUT') {
    const body = await readBody(req);
    let pollingChanged = false;
    if (typeof body.pollingMode === 'string') {
      if (body.pollingMode === 'manual' || body.pollingMode === 'auto') {
        tracker.setPollingMode(body.pollingMode);
        pollingChanged = true;
      }
    }
    if (typeof body.intervalMin === 'number') {
      tracker.setIntervalMin(body.intervalMin);
      pollingChanged = true;
    }
    if (pollingChanged) {
      quotaCache?.invalidateImmediate();
    }
    let routingConfig: RoutingConfig | undefined;
    if (body.cpaRouting !== undefined) {
      try {
        routingConfig = validateRoutingConfig(body.cpaRouting);
        store.setCpaRoutingConfig(routingConfig);
        store.setRoutingModeOverride(routingConfig.mode);
        deps.policyLoader?.setModeOverride(routingConfig.mode);
        cpaWatermarkService?.getPolicyLoader().setModeOverride(routingConfig.mode);
        quotaCache?.invalidateImmediate();
        if (cpaWatermarkService) {
          await cpaWatermarkService.run().catch((err) => {
            console.error('[settings] cpaWatermarkService.run after cpaRouting update failed:', err);
          });
        }
      } catch (err) {
        return send(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
    }
    if (typeof body.routingMode === 'string') {
      const m = body.routingMode.trim();
      if (m !== 'off' && m !== 'shadow' && m !== 'enforce') {
        return send(res, 400, { error: "routingMode must be 'off', 'shadow', or 'enforce'" });
      }
      store.setRoutingModeOverride(m);
      deps.policyLoader?.setModeOverride(m);
      cpaWatermarkService?.getPolicyLoader().setModeOverride(m);
      const nextCfg = { ...store.getCpaRoutingConfig(), mode: m };
      store.setCpaRoutingConfig(nextCfg);
      routingConfig = nextCfg;
      quotaCache?.invalidateImmediate();
      if (cpaWatermarkService) {
        await cpaWatermarkService.run().catch((err) => {
          console.error('[settings] cpaWatermarkService.run after mode change failed:', err);
        });
      }
    }
    return send(res, 200, {
      ok: true,
      intervalMin: tracker.intervalMin(),
      pollingMode: tracker.isPollingPaused?.() ? 'manual' : 'auto',
      routingMode: activePolicy().mode,
      ...(routingConfig ? { cpaRouting: routingConfig } : {}),
    });
  }

  if (path === '/api/oauth/start' && method === 'POST') {
    const { provider, accountId } = await readBody(req);
    if (accountId && store.getAccount(String(accountId))?.readOnly) {
      return send(res, 400, { error: 'Read-only local account cannot be reconnected' });
    }
    try {
      return send(res, 200, tracker.startOAuth(provider, accountId));
    } catch (e) {
      // Exception text is for the log, not the client.
      console.error('oauth/start failed:', e);
      return send(res, 400, { error: 'Could not start sign-in' });
    }
  }

  if (path === '/api/oauth/finish' && method === 'POST') {
    const { state, input } = await readBody(req);
    const result = await tracker.finishOAuth(String(state || ''), String(input || ''));
    return send(res, result.ok ? 200 : 400, result);
  }

  if (path === '/api/accounts/manual' && method === 'POST') {
    const { provider, input, accountId } = await readBody(req);
    if (accountId && store.getAccount(String(accountId))?.readOnly) {
      return send(res, 400, { error: 'Read-only local account cannot be overwritten' });
    }
    if (!ALL_PROVIDERS.includes(provider)) return send(res, 400, { error: 'Unknown provider' });
    const result = await tracker.connectManual(provider, String(input || ''), accountId);
    return send(res, result.ok ? 200 : 400, result);
  }

  if (path === '/api/accounts/reorder' && method === 'POST') {
    const { ids } = await readBody(req);
    if (Array.isArray(ids)) tracker.reorder(ids.map(String));
    return send(res, 200, { ok: true });
  }

  const m = /^\/api\/accounts\/([^/]+?)(\/refresh)?$/.exec(path);
  if (m) {
    let id = m[1];
    try {
      id = decodeURIComponent(id);
    } catch {
      return send(res, 400, { error: 'bad account id' });
    }
    const account = store.getAccount(id);
    if (!account) return send(res, 404, { error: 'not found' });
    if (m[2] && method === 'POST') {
      if (account.readOnly) {
        return send(res, 400, { error: 'Read-only local account cannot be polled' });
      }
      const creds = store.getCredentials(id);
      if (store.getManualHold(id)) {
        return send(res, 200, { account, skipped: true, reason: 'Refresh skipped: account is under a manual hold' });
      }
      if (creds?.quarantined || account.lastStatus === 'quarantined' || creds?.cpaRisk === 'suspended') {
        return send(res, 200, { account, skipped: true, reason: 'Refresh skipped: account is quarantined' });
      }
      await tracker.sync(id);
      if (cpaWatermarkService && store.getCpaLink(id)?.state === 'linked') {
        await cpaWatermarkService.run().catch((err) => {
          console.error('[refresh] cpaWatermarkService.run after account refresh failed:', err);
        });
      }
      quotaCache?.invalidateImmediate();
      return send(res, 200, { account: store.getAccount(id), skipped: false });
    }
    if (method === 'PATCH') {
      const body = await readBody(req);
      const next = { ...account };
      if (typeof body.name === 'string' && body.name.trim()) next.name = body.name.trim().slice(0, 80);
      if (typeof body.isActive === 'boolean') next.isActive = body.isActive;
      store.upsertAccount(next);
      quotaCache?.invalidateImmediate();
      return send(res, 200, { account: next });
    }
    if (method === 'DELETE') {
      store.deleteAccount(id);
      quotaCache?.invalidateImmediate();
      return send(res, 200, { ok: true });
    }
  }

  if (path === '/api/history' && method === 'GET') {
    const days = Math.min(400, Number(url.searchParams.get('days')) || 7);
    const accountId = url.searchParams.get('accountId') || undefined;
    return send(res, 200, { points: store.history(Date.now() - days * 86400000, accountId) });
  }

  if (path === '/api/stats' && method === 'GET') {
    const days = Math.min(400, Number(url.searchParams.get('days')) || 30);
    let tz = url.searchParams.get('tz') || undefined;
    try {
      if (tz) new Intl.DateTimeFormat('en', { timeZone: tz });
    } catch {
      tz = undefined;
    }
    const accounts = store.listAccounts();
    const points = store.history(Date.now() - days * 86400000);
    const stats = computeStats(points, accounts.map((a) => a.id), { timeZone: tz, days });
    const recent = Date.now() - 3 * 3600000;
    const forecasts: Record<string, ReturnType<typeof forecastWindow>> = {};
    for (const a of accounts) {
      const session = a.latestSnapshot?.buckets.find((b) => b.windowType === 'session_5h');
      forecasts[a.id] = forecastWindow(
        points.filter((p) => p.accountId === a.id && p.t >= recent).map((p) => ({ t: p.t, value: p.session })),
        session?.utilizationPercent ?? null,
        session?.resetsAt ?? null
      );
    }
    return send(res, 200, { stats, forecasts });
  }

  if (path === '/api/alerts' && method === 'GET') return send(res, 200, { alerts: store.alerts(100) });
  if (path === '/api/telegram/test' && method === 'POST') {
    const result = await sendTelegram('FQD test message', 'Telegram alerts are configured correctly.');
    return send(res, result.ok ? 200 : 400, result.ok ? { ok: true } : { error: result.error });
  }
  if (path === '/api/alerts' && method === 'DELETE') {
    store.clearAlerts();
    return send(res, 200, { ok: true });
  }

  return send(res, 404, { error: 'not found' });
}

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  // The web build ships one external stylesheet and no inline <style> blocks;
  // React's inline style attributes are covered by style-src-attr.
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; " +
    "img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; " +
    "form-action 'self'; frame-ancestors 'none'",
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

/**
 * Cross-site request checks for cookie-authenticated, state-changing API calls.
 * Bearer-token callers are not subject to them (browsers never attach the token
 * implicitly), and unauthenticated calls are answered with 401 by the API.
 */
function csrfError(req: IncomingMessage, auth: AuthConfig): { status: number; error: string } | null {
  if (/^Bearer\s+/i.test(req.headers.authorization || '')) return null;
  if (!isBrowserAuthed(req, auth)) return null;
  if (!isJsonContentType(req.headers['content-type'])) {
    return { status: 403, error: 'Content-Type must be application/json' };
  }
  const origin = req.headers.origin;
  if (origin !== undefined) {
    if (!sameOrigin(origin, req.headers.host || '')) {
      return { status: 403, error: 'Cross-origin request refused' };
    }
  }
  return null;
}

/**
 * Builds the HTTP server without side effects: it does not read the environment,
 * start the tracker or listen. The caller owns `listen`.
 */
export function createApp(config: AppConfig, deps: AppDeps) {
  const auth: AuthConfig = {
    appSecret: config.appSecret,
    apiToken: config.apiToken,
    sessionDays: config.sessionDays ?? DEFAULT_SESSION_DAYS,
    sessionEpoch: () => readSessionEpoch(deps.store),
  };
  const limiter = createLoginLimiter();
  const bearerLimiter = createLoginLimiter();
  const localIngestLimiter = createLoginLimiter();
  const allowedHosts = (config.allowedHosts || []).map((entry) => {
    const hostname = hostnameOf(entry);
    if (!hostname) throw new Error(`Invalid ALLOWED_HOSTS entry: ${JSON.stringify(entry)}`);
    return hostname;
  });

  const server = createServer({ maxHeaderSize: config.maxHeaderSize ?? 8192 }, async (req, res) => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    if (config.secureCookies) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    try {
      let url: URL;
      try {
        url = new URL(req.url || '/', 'http://localhost');
      } catch {
        // A malformed request target must never take the process down.
        return send(res, 400, { error: 'bad request' });
      }
      const method = req.method || 'GET';
      const healthProbe = method === 'GET' && url.pathname === '/api/health';
      const requestHost = hostnameOf(req.headers.host || '');
      if (allowedHosts.length && !healthProbe && (!requestHost || !allowedHosts.includes(requestHost))) {
        return send(res, 421, { error: 'misdirected request' });
      }
      if (url.pathname.startsWith('/api/') && method !== 'GET' && method !== 'HEAD') {
        const csrf = csrfError(req, auth);
        if (csrf) return send(res, csrf.status, { error: csrf.error });
      }
      if (url.pathname === '/metrics' && method === 'GET') {
        const effectiveMetricsToken = config.metricsToken || config.apiToken;
        if (!effectiveMetricsToken) {
          return send(res, 404, { error: 'Metrics endpoint not configured' });
        }

      // Strict bearer token authentication: rejects cookie auth
      const authHeader = req.headers.authorization || '';
      const match = /^Bearer\s+(\S+)$/i.exec(authHeader);
      if (!match) {
        return send(res, 401, { error: 'unauthorized' });
      }

      // Bearer attempts throttled per address and global ceiling
      const ip = clientIp(req, config.trustProxy);
      if (bearerLimiter.tooManyAttempts(ip) || bearerLimiter.globalExceeded()) {
        return send(res, 429, { error: 'Too many attempts, please wait 15 minutes' });
      }

      const providedToken = match[1];
      if (!safeEqual(providedToken, effectiveMetricsToken)) {
        const failures = bearerLimiter.recordFailure(ip);
        await sleep(bearerLimiter.delayMs(failures));
        return send(res, 401, { error: 'unauthorized' });
      }

        const cache = deps.quotaCache ?? new QuotaCache(() => deps.store.listAccounts(), undefined, renderMetrics);
        const metricsText = cache.metricsText();
        const etag = cache.getETag();
        const clientETag = req.headers['if-none-match'];
        if (clientETag && clientETag === etag) {
          res.writeHead(304, { 'ETag': etag, 'Cache-Control': 'private, max-age=15' });
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
          'Cache-Control': 'private, max-age=15',
          'ETag': etag,
        });
        res.end(metricsText);
        return;
      }
      if (url.pathname.startsWith('/api/')) {
        await handleApi(req, res, url, config, auth, deps, limiter, bearerLimiter, localIngestLimiter);
      } else {
        serveStatic(req, res, url.pathname, config.webDir);
      }
    } catch (e: any) {
      if (e instanceof BodyTooLargeError) {
        if (!res.headersSent) send(res, 413, { error: 'payload too large' });
        return;
      }
      if (e instanceof InvalidJsonError) {
        if (!res.headersSent) send(res, 400, { error: 'bad request' });
        return;
      }
      console.error(e);
      if (!res.headersSent) send(res, 500, { error: 'internal error' });
    }
  });

  // Node's own parser rejects unparsable request lines/headers before the handler;
  // answer those clients explicitly instead of leaving the socket hanging.
  server.on('clientError', (_err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    else socket.destroy();
  });

  return server;
}
