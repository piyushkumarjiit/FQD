import { createHash, randomBytes } from 'node:crypto';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import {
  NATIVE_PROVIDERS,
  type AvailableModelInfo,
  type ProviderType,
  type QuotaBucket,
  type QuotaWindowType,
  RECIPE_PROVIDERS,
  sanitizeActionUrl,
} from '../../src/models/types';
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
  isIpInAllowlist,
  isJsonSameOriginPost,
  parseSessionEpoch,
  safeEqual,
  SESSION_EPOCH_KEY,
  UNSAFE_KEYS,
} from './auth';
import { serveStatic } from './static';
import { Store } from './store';
import { Tracker } from './tracker';
import type { CpaSyncEngine } from './cpaSync';
import type { CpaUsageCollector } from './cpaUsageCollector';
import type { CpaWatermarkService } from './cpaWatermarkService';
import { circuitBreakers } from './cpaTripwireEngine';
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
import {
  QuotaCache,
  QuotaQuery,
  type AdvisoryCooldown,
  type QuotaAccountItem,
  projectLocalAccount,
  computeLocalAdvisory,
  recommendQuotaAccount,
} from './quotaCache';
import { renderMetrics } from './metrics';
import { TelemetryService } from './telemetry';
import { ModelPricingService, computeCacheSavingsUsd, computeEstimatedCostUsd } from './modelPricing';
import { accountFamily, modelFamily, modelKey } from '../../src/services/liteLlmUsage';
import { sendTelegram } from './notify';

/** Shared so the telemetry TTL cache survives across requests. */
let defaultTelemetry: TelemetryService | undefined;
const pricingByStore = new WeakMap<Store, ModelPricingService>();
function getPricingService(store: Store): ModelPricingService {
  let svc = pricingByStore.get(store);
  if (!svc) {
    svc = new ModelPricingService(store);
    pricingByStore.set(store, svc);
  }
  return svc;
}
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
  /** Minimum cooldown between one-shot recovery checks for the same account (ms). Defaults to 60_000. */
  checkOnceCooldownMs?: number;
}

const DEFAULT_CHECK_ONCE_COOLDOWN_MS = 60_000;
const PENDING_CHECK_STALE_MS = 10 * 60_000;
const ACTIVE_SESSION_WINDOW_MS = 5 * 60_000;
const LOCAL_SESSION_HEARTBEAT_TTL_MS = 15 * 60_000;

interface LocalSessionState {
  startedAt: string;
  expiresAt: number;
  endedAt?: number;
  host?: string;
  label?: string;
}
const activeLocalSessionsByStore = new WeakMap<Store, Map<string, LocalSessionState>>();
function getActiveLocalSessions(store: Store): Map<string, LocalSessionState> {
  let map = activeLocalSessionsByStore.get(store);
  if (!map) {
    map = new Map();
    activeLocalSessionsByStore.set(store, map);
  }
  return map;
}

const checkStreamSubscribersByStore = new WeakMap<Store, Map<string, Set<ServerResponse>>>();
function getCheckStreamSubscribers(store: Store): Map<string, Set<ServerResponse>> {
  let map = checkStreamSubscribersByStore.get(store);
  if (!map) {
    map = new Map();
    checkStreamSubscribersByStore.set(store, map);
  }
  return map;
}

function listPendingCheckRequestsForHost(store: Store, hostFilter: string, nowMs: number = Date.now()) {
  const pending = store.listRecoveryCheckRequests('pending');
  const LOCK_STATUSES = new Set(['needs_verification', 'quarantined', 'reauth_required']);
  const items: Array<{
    requestId: string;
    accountId: string;
    linuxUser: string | null;
    linuxHost: string | null;
    provider: string;
    priorStatus: string;
    requestedAt: string;
  }> = [];
  for (const r of pending) {
    if (nowMs - r.requestedAt >= PENDING_CHECK_STALE_MS) continue;
    const acc = store.getAccount(r.accountId);
    if (!acc || !acc.readOnly) continue;
    const snapStatus = acc.latestSnapshot?.status;
    const isLocked =
      LOCK_STATUSES.has(acc.lastStatus) ||
      (snapStatus != null && LOCK_STATUSES.has(snapStatus));
    if (!isLocked) continue;
    if (hostFilter && acc.linuxHost !== hostFilter) continue;
    items.push({
      requestId: r.requestId,
      accountId: r.accountId,
      linuxUser: acc.linuxUser ?? null,
      linuxHost: acc.linuxHost ?? null,
      provider: acc.providerType,
      priorStatus: r.priorStatus ?? acc.lastStatus,
      requestedAt: new Date(r.requestedAt).toISOString(),
    });
  }
  return items;
}

function formatSseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function broadcastCheckOnceEvent(
  store: Store,
  linuxHost: string | undefined,
  payload: {
    requestId: string;
    accountId: string;
    linuxUser: string | null;
    linuxHost: string | null;
    provider: string;
    priorStatus: string;
    requestedAt: string;
  }
): void {
  if (!linuxHost) return;
  const subs = getCheckStreamSubscribers(store).get(linuxHost);
  if (!subs || subs.size === 0) return;
  const frame = formatSseEvent('check-once', payload);
  for (const res of subs) {
    if (res.writableEnded || res.destroyed) {
      subs.delete(res);
      continue;
    }
    try {
      res.write(frame);
    } catch {
      subs.delete(res);
    }
  }
}

function closeAllCheckStreams(store: Store): void {
  const byHost = checkStreamSubscribersByStore.get(store);
  if (!byHost) return;
  for (const subs of byHost.values()) {
    for (const res of subs) {
      try {
        if (!res.writableEnded && !res.destroyed) res.end();
      } catch {}
    }
    subs.clear();
  }
  byHost.clear();
}

export interface AppDeps {
  store: Store;
  tracker: Tracker;
  cpaSync?: CpaSyncEngine;
  cpaRouting?: CpaWatermarkService;
  cpaWatermarkService?: CpaWatermarkService;
  quotaCache?: QuotaCache;
  advisoryCooldowns?: Map<string, AdvisoryCooldown>;
  cpaUsage?: CpaUsageCollector;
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
  localIngestLimiter: ReturnType<typeof createLoginLimiter>,
  nodeAuthLimiter: ReturnType<typeof createLoginLimiter>,
  advisoryCooldowns: Map<string, AdvisoryCooldown>,
  reportErrorAlertDedup: Map<string, number>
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

  const hashNodeToken = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');

  const authorizeNodeOrReadRequest = async (opts: {
    allowIpAllowlist: boolean;
    requireJsonSameOriginOnAllowlist?: boolean;
  }): Promise<boolean> => {
    const ip = clientIp(req, config.trustProxy);
    const authHeader = req.headers.authorization || '';
    const bearerMatch = /^Bearer\s+(\S+)$/i.exec(authHeader);
    if (bearerMatch) {
      if (nodeAuthLimiter.tooManyAttempts(ip)) {
        send(res, 429, { error: 'Too many attempts, please wait 15 minutes' });
        return false;
      }
      const token = bearerMatch[1];
      if (config.localIngestToken && safeEqual(token, config.localIngestToken)) {
        nodeAuthLimiter.reset(ip);
        return true;
      }
      const nodeTok = store.findActiveNodeTokenByHash(hashNodeToken(token));
      if (nodeTok) {
        nodeAuthLimiter.reset(ip);
        store.touchNodeToken(nodeTok.id);
        return true;
      }
      if (isAuthed(req, auth)) {
        nodeAuthLimiter.reset(ip);
        return true;
      }
      const failures = nodeAuthLimiter.recordFailure(ip);
      await sleep(nodeAuthLimiter.delayMs(failures));
      send(res, 401, { error: 'unauthorized' });
      return false;
    }

    if (isAuthed(req, auth)) {
      return true;
    }

    if (opts.allowIpAllowlist) {
      const allowCfg = store.getUnauthenticatedQuotaRead();
      if (allowCfg.mode === 'allowlist' && isIpInAllowlist(ip, allowCfg.allowlist)) {
        if (opts.requireJsonSameOriginOnAllowlist && !isJsonSameOriginPost(req)) {
          send(res, 403, { error: 'Content-Type application/json and same-origin required' });
          return false;
        }
        return true;
      }
    }

    send(res, 401, { error: 'unauthorized' });
    return false;
  };

  if (path === '/api/local/check-requests' && method === 'GET') {
    const ok = await authorizeNodeOrReadRequest({ allowIpAllowlist: false });
    if (!ok) return;
    const hostFilter = (url.searchParams.get('linuxHost') || '').trim();
    const items = listPendingCheckRequestsForHost(store, hostFilter);
    return send(res, 200, { ok: true, requests: items });
  }

  if (path === '/api/local/check-requests/stream' && method === 'GET') {
    const ok = await authorizeNodeOrReadRequest({ allowIpAllowlist: false });
    if (!ok) return;
    const linuxHost = (url.searchParams.get('linuxHost') || '').trim();
    if (!/^[a-zA-Z0-9._-]{1,128}$/.test(linuxHost)) {
      return send(res, 400, { error: 'Invalid linuxHost' });
    }

    req.socket?.setTimeout(0);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    store.setLocalHostCapability(linuxHost, true);
    const byHost = getCheckStreamSubscribers(store);
    let subs = byHost.get(linuxHost);
    if (!subs) {
      subs = new Set();
      byHost.set(linuxHost, subs);
    }
    subs.add(res);

    res.write(formatSseEvent('ready', { linuxHost }));
    for (const item of listPendingCheckRequestsForHost(store, linuxHost)) {
      res.write(formatSseEvent('check-once', item));
    }

    const keepalive = setInterval(() => {
      if (res.writableEnded || res.destroyed) return;
      try {
        res.write(': keepalive\n\n');
      } catch {}
    }, 25_000);
    keepalive.unref();

    const cleanup = () => {
      clearInterval(keepalive);
      const hostSubs = byHost.get(linuxHost);
      if (hostSubs) {
        hostSubs.delete(res);
        if (hostSubs.size === 0) byHost.delete(linuxHost);
      }
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    return;
  }

  if (path === '/api/local/capabilities' && method === 'POST') {
    const ok = await authorizeNodeOrReadRequest({ allowIpAllowlist: false });
    if (!ok) return;

    const body = await readBody(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return send(res, 400, { error: 'Request body must be a JSON object' });
    }
    const linuxHost = typeof body.linuxHost === 'string' ? body.linuxHost.trim() : '';
    if (!/^[a-zA-Z0-9._-]{1,128}$/.test(linuxHost)) {
      return send(res, 400, { error: 'Invalid linuxHost' });
    }
    if (typeof body.checkOnce !== 'boolean') {
      return send(res, 400, { error: 'checkOnce must be a boolean' });
    }
    store.setLocalHostCapability(linuxHost, body.checkOnce);
    return send(res, 200, { ok: true, linuxHost, checkOnce: body.checkOnce });
  }

  if ((path === '/api/local/quota' || path === '/api/local/usage') && method === 'POST') {
    const ok = await authorizeNodeOrReadRequest({ allowIpAllowlist: false });
    if (!ok) return;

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
      const pollingMode = tracker.isPollingPaused?.() ? ('manual' as const) : ('auto' as const);
      const netDebounceSec = Math.max(300, Math.min(3600, tracker.intervalMin() * 60));
      const localDebounceSec = 60;
      if (!acc) {
        return {
          paused: false,
          holdExpiresAt: null as string | null,
          status: 'not_configured',
          reason: null as string | null,
          actionUrl: null as string | null,
          resetsAt: null as string | null,
          guidance: 'normal' as const,
          guidanceReason: null as string | null,
          pollingMode,
          netDebounceSec,
          localDebounceSec,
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
      const activeHold = store.getManualHold(acc.id, now);
      const holdExpiresAt = activeHold?.expiresAt ? new Date(activeHold.expiresAt).toISOString() : null;
      const status = activeHold
        ? activeHold.holdType === 'quarantine'
          ? 'quarantined'
          : 'paused'
        : proj.status;
      const paused = !acc.isActive || Boolean(activeHold);
      const reason = activeHold
        ? activeHold.reason || `Manual ${activeHold.holdType} in FQD`
        : !acc.isActive
          ? 'Paused in FQD'
          : status === 'ok'
            ? null
            : proj.error;
      const adv = computeLocalAdvisory(
        { isActive: !paused, providerType: acc.providerType, status, snapshot: proj.snapshot },
        activePolicy(),
        now
      );
      return {
        paused,
        holdExpiresAt,
        status,
        reason,
        actionUrl: proj.snapshot?.actionUrl ?? null,
        resetsAt,
        guidance: adv.guidance,
        guidanceReason: adv.guidanceReason,
        pollingMode,
        netDebounceSec,
        localDebounceSec,
      };
    };

    const updateLocalSession = (accId: string, host: string) => {
      const sessions = getActiveLocalSessions(store);
      if (body.sessionActive === true) {
        const prev = sessions.get(accId);
        const nowMs = Date.now();
        const label =
          typeof body.sessionLabel === 'string' && body.sessionLabel.trim()
            ? body.sessionLabel.trim().slice(0, 120)
            : prev?.label;
        sessions.set(accId, {
          startedAt: prev && !prev.endedAt && prev.expiresAt > nowMs ? prev.startedAt : new Date(nowMs).toISOString(),
          expiresAt: nowMs + LOCAL_SESSION_HEARTBEAT_TTL_MS,
          host,
          label,
        });
      } else if (body.sessionActive === false) {
        const nowMs = Date.now();
        sessions.set(accId, {
          startedAt: new Date(nowMs).toISOString(),
          expiresAt: nowMs + ACTIVE_SESSION_WINDOW_MS,
          endedAt: nowMs,
          host,
        });
      }
    };

    if (path === '/api/local/usage') {
      const inserted = ingestUsageEvents(body.events ?? body.usageEvents);
      updateLocalSession(accountId, linuxHost);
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
      const reason =
        typeof item.reason === 'string' && item.reason.trim()
          ? item.reason.trim().slice(0, 200)
          : undefined;
      const details =
        providerType === 'antigravity'
          ? {
              family:
                typeof item.family === 'string' && allowedAgyFamilies.has(item.family.toLowerCase())
                  ? item.family.toLowerCase()
                  : agyFamily(label, id),
              ...(reason ? { reason } : {}),
            }
          : reason
            ? { reason }
            : undefined;
      buckets.push(makeBucket(id, label, windowType, usedPct, resetsAt, details));
    }

    const rawModels = Array.isArray(body.availableModels) ? body.availableModels : [];
    const availableModels: AvailableModelInfo[] = [];
    for (const m of rawModels.slice(0, 50)) {
      if (typeof m === 'string') {
        const id = m.trim().slice(0, 80);
        if (!id) continue;
        availableModels.push({
          id,
          displayName: id,
          family: agyFamily(id, id),
          remainingPct: null,
          resetsAt: null,
        });
        continue;
      }
      if (!m || typeof m !== 'object') continue;
      const id = typeof m.id === 'string' ? m.id.trim().slice(0, 80) : '';
      if (!id) continue;
      const displayName = typeof m.displayName === 'string' && m.displayName.trim() ? m.displayName.trim().slice(0, 80) : id;
      const family = typeof m.family === 'string' && m.family.trim() ? m.family.trim().slice(0, 32) : agyFamily(displayName, id);
      const remainingPct =
        typeof m.remainingPct === 'number' && Number.isFinite(m.remainingPct)
          ? Math.max(0, Math.min(100, Math.round(m.remainingPct * 100) / 100))
          : null;
      let resetsAt: string | null = null;
      if (typeof m.resetsAt === 'string' && m.resetsAt.trim()) {
        const d = new Date(m.resetsAt);
        if (!Number.isNaN(d.getTime())) resetsAt = d.toISOString();
      }
      availableModels.push({ id, displayName, family, remainingPct, resetsAt });
    }

    const rawStatus = typeof body.status === 'string' ? body.status.trim() : '';
    const allowedStatuses = new Set([
      'ok',
      'reauth_required',
      'needs_verification',
      'rate_limited',
      'error',
      'not_configured',
      'logged_out',
      'quarantined',
    ]);
    if (rawStatus !== '' && !allowedStatuses.has(rawStatus)) {
      return send(res, 400, { error: 'Unsupported status' });
    }
    const mappedStatus = rawStatus === '' ? 'ok' : rawStatus === 'logged_out' ? 'not_configured' : rawStatus;
    const actionUrl = sanitizeActionUrl(body.actionUrl);
    const recoveryProbe = body.recoveryProbe === true;
    const source = typeof body.source === 'string' ? body.source.trim().slice(0, 64) : undefined;
    const credMtimeMs =
      typeof body.credMtimeMs === 'number' && Number.isFinite(body.credMtimeMs) && body.credMtimeMs > 0
        ? Math.trunc(body.credMtimeMs)
        : undefined;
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
      recoveryProbe,
      source,
      credMtimeMs,
      snapshot: {
        accountId,
        providerType,
        planName: plan,
        status: mappedStatus as any,
        errorMessage,
        ...(actionUrl ? { actionUrl } : {}),
        fetchedAt: activeAt,
        buckets,
        ...(availableModels.length > 0 ? { availableModels } : {}),
        email,
      },
    });
    const insertedUsage = ingestUsageEvents(body.usageEvents);
    updateLocalSession(account.id, linuxHost);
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

  const parseQuotaQuery = (): { q?: QuotaQuery; error?: string } => {
    const q: QuotaQuery = {};
    const provs = url.searchParams.getAll('provider');
    if (provs.length > 0) {
      const normalizedProvs: string[] = [];
      const allowed = new Set(['claude', 'chatgpt', 'gemini', 'antigravity']);
      for (const rawP of provs) {
        const lower = rawP.toLowerCase();
        const mapped = lower === 'codex' ? 'chatgpt' : lower === 'agy' ? 'antigravity' : lower;
        if (!allowed.has(mapped)) {
          return { error: `Invalid provider: ${rawP}. Must be claude, chatgpt/codex, gemini, or antigravity/agy.` };
        }
        normalizedProvs.push(mapped);
      }
      q.provider = normalizedProvs;
    }
    const src = url.searchParams.get('source');
    if (src) {
      if (src !== 'cpa' && src !== 'native' && src !== 'local_linux' && src !== 'all') {
        return { error: `Invalid source: ${src}. Must be cpa, native, local_linux, or all.` };
      }
      q.source = src;
    }
    const accountParam = url.searchParams.get('account');
    if (accountParam) q.account = accountParam;
    const emailParam = url.searchParams.get('email');
    if (emailParam) q.email = emailParam;
    const linuxUserParams = url.searchParams
      .getAll('linuxUser')
      .flatMap((s) => s.split(','))
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (linuxUserParams.length > 0) q.linuxUser = linuxUserParams;
    const excludeLinuxUserParams = url.searchParams
      .getAll('excludeLinuxUser')
      .flatMap((s) => s.split(','))
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (excludeLinuxUserParams.length > 0) q.excludeLinuxUser = excludeLinuxUserParams;
    const linuxHostParam = url.searchParams.get('linuxHost');
    if (linuxHostParam) q.linuxHost = linuxHostParam;
    const modelParam = url.searchParams.get('model');
    if (modelParam) q.model = modelParam;
    const minRemParam = url.searchParams.get('minRemainingPct');
    if (minRemParam !== null && minRemParam !== '') {
      const n = Number(minRemParam);
      if (!Number.isFinite(n) || n < 0 || n > 100) {
        return { error: 'Invalid minRemainingPct. Must be a number between 0 and 100.' };
      }
      q.minRemainingPct = n;
    }
    const maxAgeParam = url.searchParams.get('maxAgeSeconds');
    if (maxAgeParam !== null && maxAgeParam !== '') {
      const n = Number(maxAgeParam);
      if (!Number.isInteger(n) || n < 0) {
        return { error: 'Invalid maxAgeSeconds. Must be a non-negative integer.' };
      }
      q.maxAgeSeconds = n;
    }
    return { q };
  };

  const attachCurrentWindowUsage = <T extends QuotaAccountItem>(item: T): T => {
    const acc = store.getAccount(item.id);
    if (!acc) return item;
    const now = Date.now();
    const relevant = item.modelWindows?.length ? item.modelWindows : item.windows;
    const w5h = relevant.find((w) => w.type === 'session_5h' || w.id.endsWith('_5h') || w.id === 'five_hour');
    const w7d = relevant.find((w) => w.type === 'weekly_7d' || w.id.endsWith('_weekly') || w.id.startsWith('seven_day'));
    const fiveHourSince = w5h?.resetsAt ? Date.parse(w5h.resetsAt) - 5 * 3600_000 : now - 5 * 3600_000;
    const sevenDaySince = w7d?.resetsAt ? Date.parse(w7d.resetsAt) - 7 * 86_400_000 : now - 7 * 86_400_000;
    const t5h = store.accountUsageTotals(acc, Number.isFinite(fiveHourSince) ? fiveHourSince : now - 5 * 3600_000, now);
    const t7d = store.accountUsageTotals(acc, Number.isFinite(sevenDaySince) ? sevenDaySince : now - 7 * 86_400_000, now);
    return {
      ...item,
      currentWindowUsage: {
        fiveHour: { requests: t5h.requests, totalTokens: t5h.totalTokens },
        sevenDay: { requests: t7d.requests, totalTokens: t7d.totalTokens },
      },
    };
  };

  const attachTargetMeta = <T extends QuotaAccountItem>(item: T) => ({
    ...attachCurrentWindowUsage(item),
    target: {
      accountId: item.id,
      source: item.source,
      provider: item.provider,
      email: item.email,
      linuxUser: item.linuxUser ?? null,
      linuxHost: item.linuxHost ?? null,
      ...(item.source === 'cpa' && deps.gatewayUrls?.cliproxy
        ? { cpaGatewayUrl: displayUrl(deps.gatewayUrls.cliproxy) }
        : {}),
    },
  });

  if (path === '/api/quota' && method === 'GET') {
    const ok = await authorizeNodeOrReadRequest({ allowIpAllowlist: true });
    if (!ok) return;
    const { q, error } = parseQuotaQuery();
    if (error || !q) return send(res, 400, { error: error || 'Invalid query' });

    const cache = quotaCache ?? new QuotaCache(() => store.listAccounts(), () => ({ openIncidents: store.listOpenIncidents() }));
    const { view, etag } = cache.get(q);

    const clientETag = req.headers['if-none-match'];
    if (clientETag && clientETag === etag) {
      res.writeHead(304, { 'ETag': etag, 'Cache-Control': 'private, max-age=15' });
      res.end();
      return;
    }

    const enrichedView = {
      ...view,
      accounts: view.accounts.map(attachCurrentWindowUsage),
    };
    return send(res, 200, enrichedView, { 'ETag': etag, 'Cache-Control': 'private, max-age=15' });
  }

  if (path === '/api/quota/providers' && method === 'GET') {
    const ok = await authorizeNodeOrReadRequest({ allowIpAllowlist: true });
    if (!ok) return;
    const { q, error } = parseQuotaQuery();
    if (error || !q) return send(res, 400, { error: error || 'Invalid query' });
    if (q.minRemainingPct !== undefined) {
      return send(res, 400, { error: 'minRemainingPct is not supported on /api/quota/providers.' });
    }

    const cache = quotaCache ?? new QuotaCache(() => store.listAccounts(), () => ({ openIncidents: store.listOpenIncidents() }));
    const { view, etag } = cache.get(q);

    const clientETag = req.headers['if-none-match'];
    if (clientETag && clientETag === etag) {
      res.writeHead(304, { 'ETag': etag, 'Cache-Control': 'private, max-age=15' });
      res.end();
      return;
    }

    return send(
      res,
      200,
      {
        version: 1,
        generatedAt: view.generatedAt,
        providers: view.providers ?? [],
      },
      { 'ETag': etag, 'Cache-Control': 'private, max-age=15' }
    );
  }

  if (path === '/api/quota/recommend' && method === 'GET') {
    const ok = await authorizeNodeOrReadRequest({ allowIpAllowlist: true });
    if (!ok) return;
    const { q, error } = parseQuotaQuery();
    if (error || !q) return send(res, 400, { error: error || 'Invalid query' });

    const limitRaw = url.searchParams.get('limit');
    let limit = 1;
    if (limitRaw !== null && limitRaw !== '') {
      const parsed = Number(limitRaw);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 20) {
        return send(res, 400, { error: 'Invalid limit. Must be an integer between 1 and 20.' });
      }
      limit = parsed;
    }

    const cache = quotaCache ?? new QuotaCache(() => store.listAccounts(), () => ({ openIncidents: store.listOpenIncidents() }));
    const { view } = cache.getView();
    const { recommended, candidates } = recommendQuotaAccount(view, q);
    const topCandidates = candidates.slice(0, limit).map(attachTargetMeta);
    return send(res, 200, {
      recommended: recommended ? topCandidates[0] ?? attachTargetMeta(recommended) : null,
      candidates: topCandidates,
      candidatesCount: candidates.length,
    });
  }

  if (path === '/api/quota/report-error' && method === 'POST') {
    const ok = await authorizeNodeOrReadRequest({ allowIpAllowlist: true, requireJsonSameOriginOnAllowlist: true });
    if (!ok) return;

    const body = await readBody(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return send(res, 400, { error: 'Request body must be a JSON object' });
    }
    const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : '';
    if (!accountId) return send(res, 400, { error: 'accountId is required' });
    const account = store.getAccount(accountId);
    if (!account) return send(res, 404, { error: 'Account not found' });

    const statusCode = Number(body.statusCode);
    if (![401, 403, 429, 500, 502, 503].includes(statusCode)) {
      return send(res, 400, { error: 'statusCode must be one of 401, 403, 429, 500, 502, 503' });
    }
    const defaultTtl = statusCode === 403 ? 600 : statusCode >= 500 ? 120 : 300;
    const rawTtl = body.ttlSeconds !== undefined ? Number(body.ttlSeconds) : defaultTtl;
    const ttlSeconds = Number.isFinite(rawTtl) ? Math.max(30, Math.min(900, Math.round(rawTtl))) : defaultTtl;
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 200) : `Reported HTTP ${statusCode}`;

    const now = Date.now();
    const untilMs = now + ttlSeconds * 1000;
    const existing = advisoryCooldowns.get(accountId);
    if (!existing || untilMs > existing.untilMs) {
      advisoryCooldowns.set(accountId, { untilMs, statusCode, reason });
    }

    if (statusCode === 429 || statusCode >= 500) {
      circuitBreakers.recordError(accountId, statusCode === 429 ? '429' : '5xx', reason);
    }

    const dedupKey = `${accountId}:${statusCode}`;
    const lastAlertAt = reportErrorAlertDedup.get(dedupKey) || 0;
    if (now - lastAlertAt > 15 * 60_000) {
      reportErrorAlertDedup.set(dedupKey, now);
      if (reportErrorAlertDedup.size > 500) {
        const firstKey = reportErrorAlertDedup.keys().next().value;
        if (firstKey) reportErrorAlertDedup.delete(firstKey);
      }
      store.logAlert(
        accountId,
        statusCode === 401 || statusCode === 403 ? 'reauth' : 'exhausted',
        `Node reported HTTP ${statusCode}`,
        reason
      );
    }

    quotaCache?.invalidateImmediate();
    return send(res, 200, {
      ok: true,
      advisory: true,
      accountId,
      statusCode,
      until: new Date(advisoryCooldowns.get(accountId)!.untilMs).toISOString(),
    });
  }

  if (path === '/api/incidents' && method === 'GET') {
    const ok = await authorizeNodeOrReadRequest({ allowIpAllowlist: true });
    if (!ok) return;
    const accountId = url.searchParams.get('accountId')?.trim() || undefined;
    const rawLimit = url.searchParams.get('limit');
    const limit = rawLimit !== null ? Math.max(1, Math.min(200, Number(rawLimit) || 50)) : 50;
    const openOnly = url.searchParams.get('openOnly') === 'true';
    return send(res, 200, { incidents: store.listIncidents({ accountId, limit, openOnly }) });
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
    const nowMs = Date.now();
    const cooldownMs = Math.max(1_000, config.checkOnceCooldownMs ?? DEFAULT_CHECK_ONCE_COOLDOWN_MS);
    const activeHolds = store.listActiveManualHolds();
    const holdsByAcc = new Map(
      activeHolds.map((h) => [
        h.accountId,
        {
          holdType: h.holdType,
          reason: h.reason ?? null,
          expiresAt: h.expiresAt != null ? new Date(h.expiresAt).toISOString() : null,
        },
      ])
    );
    const checkReqsByAcc = new Map(
      store.listRecoveryCheckRequests().map((r) => [r.accountId, r])
    );
    const checkOnceCapableHosts = store.listLocalCheckOnceCapableHosts();
    const activeCheckStreams = getCheckStreamSubscribers(store);
    const recentSinceMs = nowMs - ACTIVE_SESSION_WINDOW_MS;
    const recentCpa = store.getRecentActiveCpaSummary(recentSinceMs);
    const recentLocal = store.getRecentActiveLocalSummary(recentSinceMs);
    const localSessions = getActiveLocalSessions(store);
    for (const [k, v] of localSessions) {
      if (v.expiresAt <= nowMs) localSessions.delete(k);
    }

    return send(res, 200, {
      // Credentials are never part of the account object. cpaLinked tells the panel which
      // accounts come from CLIProxy (cooldown applies) and which were added directly
      // (reconnect and delete apply).
      accounts: store.listAccounts().map((a) => {
        const cpaLinked = store.getCpaLink(a.id)?.state === 'linked';
        const rec = checkReqsByAcc.get(a.id);
        let pendingRecoveryCheck = null;
        if (rec) {
          const isStalePending =
            (rec.status === 'pending' || rec.status === 'running') &&
            nowMs - rec.requestedAt > PENDING_CHECK_STALE_MS;
          const isRecentOutcome =
            rec.completedAt != null && nowMs - rec.completedAt <= 15 * 60_000;
          if ((!isStalePending && (rec.status === 'pending' || rec.status === 'running')) || isRecentOutcome) {
            const cdUntil = rec.requestedAt + cooldownMs;
            pendingRecoveryCheck = {
              requestId: rec.requestId,
              status: rec.status,
              requestedAt: new Date(rec.requestedAt).toISOString(),
              completedAt: rec.completedAt != null ? new Date(rec.completedAt).toISOString() : null,
              outcome: rec.outcome,
              cooldownUntil: cdUntil > nowMs ? new Date(cdUntil).toISOString() : null,
            };
          }
        }

        let activeSession = null;
        const explicitLocal = localSessions.get(a.id);
        if (explicitLocal && !explicitLocal.endedAt && explicitLocal.expiresAt > nowMs) {
          activeSession = {
            startedAt: explicitLocal.startedAt,
            host: explicitLocal.host ?? a.linuxHost,
            label: explicitLocal.label,
          };
        } else if (a.readOnly) {
          const loc = recentLocal.get(a.id);
          const endedAt = explicitLocal?.endedAt ?? 0;
          if (loc && loc.count > 0 && loc.lastTs > endedAt) {
            activeSession = {
              startedAt: new Date(loc.firstTs).toISOString(),
              host: a.linuxHost,
              count: loc.count,
            };
          }
        } else if (cpaLinked && a.email) {
          const cpa = recentCpa.get(a.email.toLowerCase());
          if (cpa && cpa.count > 0) {
            activeSession = {
              startedAt: new Date(cpa.firstTs).toISOString(),
              label: 'CLIProxy',
              count: cpa.count,
            };
          }
        }

        return {
          ...a,
          cpaLinked,
          manualHold: holdsByAcc.get(a.id) ?? null,
          pendingRecoveryCheck,
          checkOnceCapable: a.readOnly
            ? Boolean(
                a.providerType === 'antigravity' &&
                a.linuxHost &&
                (checkOnceCapableHosts.has(a.linuxHost) || activeCheckStreams.has(a.linuxHost))
              )
            : true,
          activeSession,
        };
      }),
      lastSyncAllAt: tracker.lastSyncAllAt,
      intervalMin: tracker.intervalMin(),
      pollingMode: tracker.isPollingPaused?.() ? 'manual' : 'auto',
      cpaActiveOnlyPolling: store.getCpaActiveOnlyPolling(),
      cpaActiveWindowMin: store.getCpaActiveWindowMin(),
      cpaUsageHealthy: deps.cpaUsage ? deps.cpaUsage.isHealthy() : false,
      unauthenticatedQuotaRead: store.getUnauthenticatedQuotaRead(),
      telegram: Boolean(config.telegram),
      localIngest: Boolean(config.localIngestToken),
      usageWindowRetentionDays: store.getUsageWindowRetentionDays(),
      cpaRouting: store.getCpaRoutingConfig(),
      gateways: {
        cliproxyUrl: displayUrl(deps.gatewayUrls?.cliproxy),
        litellmUrl: displayUrl(deps.gatewayUrls?.litellm),
      },
    });
  }

  if (path === '/api/nodes/tokens' && method === 'GET') {
    return send(res, 200, { tokens: store.listNodeTokens() });
  }

  if (path === '/api/nodes/tokens' && method === 'POST') {
    const body = await readBody(req);
    const label = typeof body?.label === 'string' ? body.label.trim().slice(0, 64) : '';
    if (!label) {
      return send(res, 400, { error: 'label is required (1-64 chars)' });
    }
    const id = randomBytes(8).toString('hex');
    const plainToken = `fqd_node_${randomBytes(24).toString('base64url')}`;
    const tokenHash = hashNodeToken(plainToken);
    const record = store.createNodeToken(id, label, tokenHash);
    return send(res, 201, { token: plainToken, record });
  }

  const nodeTokenMatch = /^\/api\/nodes\/tokens\/([^/]+)$/.exec(path);
  if (nodeTokenMatch && method === 'DELETE') {
    const id = decodeURIComponent(nodeTokenMatch[1]);
    const revoked = store.revokeNodeToken(id);
    if (!revoked) return send(res, 404, { error: 'Token not found or already revoked' });
    return send(res, 200, { ok: true });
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

  const accHoldMatch = /^\/api\/accounts\/([^/]+)\/hold$/.exec(path);
  if ((path === '/api/cpa/hold' || accHoldMatch) && method === 'POST') {
    const body = await readBody(req);
    let accountId = typeof body.accountId === 'string' ? body.accountId.trim() : '';
    if (accHoldMatch) {
      let pathId = accHoldMatch[1];
      try {
        pathId = decodeURIComponent(pathId);
      } catch {
        return send(res, 400, { error: 'bad account id' });
      }
      if (accountId && accountId !== pathId) {
        return send(res, 400, { error: 'body.accountId does not match path id' });
      }
      accountId = pathId;
    }
    if (!accountId) {
      return send(res, 400, { error: 'accountId is required' });
    }

    const account = store.getAccount(accountId);
    if (!account) {
      return send(res, 404, { error: 'Account not found' });
    }

    const hold = body.hold as ManualHoldType;
    if (hold !== 'none' && hold !== 'quarantine' && hold !== 'airgap') {
      return send(res, 400, { error: 'hold must be one of "none", "quarantine", "airgap"' });
    }

    const reason = typeof body.reason === 'string' ? body.reason.slice(0, 200) : undefined;
    const actor = typeof body.actor === 'string' ? body.actor : 'operator';
    const rawTtl = typeof body.ttlSeconds === 'number'
      ? body.ttlSeconds
      : typeof body.ttl === 'number'
      ? body.ttl
      : 86400;
    if (!Number.isFinite(rawTtl)) {
      return send(res, 400, { error: 'ttlSeconds must be a finite number' });
    }
    const ttlSeconds = Math.max(60, Math.min(30 * 86400, Math.round(rawTtl)));

    let result: { hold: any; effectiveState: string };
    const isCpa = Boolean(store.getCpaLink(accountId));
    if (cpaWatermarkService && isCpa) {
      result = await cpaWatermarkService.setManualHold(accountId, hold, reason, ttlSeconds);
    } else {
      const now = Date.now();
      const expiresAt = hold === 'none' ? null : now + ttlSeconds * 1000;
      store.setManualHold(accountId, hold, reason, expiresAt, now);

      if ((hold === 'airgap' || hold === 'quarantine') && isCpa) {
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

    quotaCache?.invalidateImmediate();

    return send(res, 200, {
      ok: true,
      accountId,
      hold: result.hold.holdType || result.hold.hold || hold,
      reason: result.hold.reason ?? reason,
      actor,
      ttlSeconds,
      expiresAt: result.hold.expiresAt != null ? new Date(result.hold.expiresAt).toISOString() : null,
      effectiveState: result.effectiveState,
    });
  }

  if (path === '/api/cpa/audit' && method === 'GET') {
    const history = store.watermarkStore.getHistory(50);
    return send(res, 200, { history });
  }

  if (path === '/api/cpa/policy' && method === 'GET') {
    const loader = deps.policyLoader ?? cpaWatermarkService?.getPolicyLoader();
    const rawPolicy = loader ? loader.getRawPolicy() : activePolicy();
    const effective = activePolicy();
    const links = store.listCpaLinks().filter((l) => l.state === 'linked');
    const unmanagedAccounts: Array<{ accountId: string; name: string; cpaName: string }> = [];
    const linkedProviderSet = new Set<string>();
    for (const link of links) {
      const acc = store.getAccount(link.accountId);
      if (!acc || !acc.isActive) continue;
      const cls = classifyAccount(link.cpaName, effective.classificationRules);
      const canon =
        canonicalProvider(cls.provider !== 'auto' ? cls.provider : null) ??
        canonicalProvider(acc.providerType);
      if (canon) linkedProviderSet.add(canon);
      let routing: Record<string, unknown> = {};
      if (link.routingJson) {
        try {
          routing = JSON.parse(link.routingJson);
        } catch {}
      }
      if (routing.managed === false) {
        unmanagedAccounts.push({ accountId: acc.id, name: acc.name, cpaName: link.cpaName });
      }
    }
    return send(res, 200, {
      policy: rawPolicy,
      effectiveMode: effective.mode,
      resolvedPath: loader?.getResolvedPath() ?? null,
      writable: Boolean(loader?.getWritablePath()),
      unmanagedAccounts,
      linkedProviders: Array.from(linkedProviderSet),
    });
  }

  if (path === '/api/cpa/policy' && method === 'PUT') {
    const loader = deps.policyLoader ?? cpaWatermarkService?.getPolicyLoader();
    if (!loader) {
      return send(res, 503, { error: 'Policy loader is not available' });
    }
    const body = await readBody(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return send(res, 400, { error: 'Request body must be a JSON object' });
    }
    const base = loader.getRawPolicy();
    const merged: Record<string, unknown> = {
      ...base,
      ...(body.mode !== undefined ? { mode: body.mode } : {}),
      ...(body.intervalSec !== undefined ? { intervalSec: body.intervalSec } : {}),
      ...(body.applyLatencySec !== undefined ? { applyLatencySec: body.applyLatencySec } : {}),
      ...(body.burnRateMax !== undefined ? { burnRateMax: body.burnRateMax } : {}),
      ...(body.pro && typeof body.pro === 'object' ? { pro: { ...base.pro, ...body.pro } } : {}),
      ...(body.nonPro && typeof body.nonPro === 'object' ? { nonPro: { ...base.nonPro, ...body.nonPro } } : {}),
      ...(body.providers && typeof body.providers === 'object' ? { providers: body.providers } : {}),
      ...(Array.isArray(body.classificationRules) ? { classificationRules: body.classificationRules } : {}),
    };
    // Guard against overly aggressive polling intervals from UI edits.
    const intervalNum = Number(merged.intervalSec);
    if (!Number.isFinite(intervalNum) || intervalNum < 30 || intervalNum > 3600) {
      return send(res, 400, { error: 'intervalSec must be between 30 and 3600 seconds' });
    }
    const result = loader.savePolicy(merged);
    if (!result.ok) {
      return send(res, 400, { error: result.errors[0] || 'Invalid policy', errors: result.errors });
    }
    quotaCache?.invalidateImmediate();
    return send(res, 200, {
      ok: true,
      policy: loader.getRawPolicy(),
      effectiveMode: result.policy.mode,
      path: result.path,
    });
  }

  if (path === '/api/cpa/manage' && method === 'POST') {
    const body = await readBody(req);
    const accountId =
      body && typeof body === 'object' && typeof body.accountId === 'string' && body.accountId.trim()
        ? body.accountId.trim()
        : undefined;
    let updated: string[] = [];
    if (cpaWatermarkService) {
      updated = await cpaWatermarkService.remanageAccounts(accountId);
    } else {
      const links = store.listCpaLinks().filter((l) => l.state === 'linked');
      for (const link of accountId ? links.filter((l) => l.accountId === accountId) : links) {
        let routing: Record<string, unknown> = {};
        if (link.routingJson) {
          try {
            routing = JSON.parse(link.routingJson);
          } catch {}
        }
        if (!accountId && routing.managed !== false) continue;
        routing.managed = true;
        if (routing.applied == null) routing.applied = 1;
        store.updateCpaLinkRouting(link.accountId, routing);
        updated.push(link.accountId);
      }
    }
    quotaCache?.invalidateImmediate();
    return send(res, 200, { ok: true, managedCount: updated.length, accounts: updated });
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
    const allAccounts = store.listAccounts();
    const idByEmail = new Map<string, string>();
    const accountsByEmail = new Map<string, typeof allAccounts>();
    for (const a of allAccounts) {
      if (!a.readOnly && a.email) {
        const em = a.email.toLowerCase();
        if (!idByEmail.has(em)) idByEmail.set(em, a.id);
        const list = accountsByEmail.get(em) ?? [];
        list.push(a);
        accountsByEmail.set(em, list);
      }
    }
    const resolveCpaAccount = (email: string, model: string) => {
      const list = accountsByEmail.get(email.toLowerCase());
      if (!list?.length) return undefined;
      if (list.length === 1) return list[0];
      const fam = modelFamily(model);
      return list.find((a) => accountFamily(a.providerType) === fam) ?? list[0];
    };

    const rangeParam = url.searchParams.get('range');
    const daysParam = Number(url.searchParams.get('days')) || 1;
    const rangeKey: '5h' | '24h' | '7d' | '30d' =
      rangeParam === '5h' || rangeParam === '24h' || rangeParam === '7d' || rangeParam === '30d'
        ? rangeParam
        : daysParam >= 30
          ? '30d'
          : daysParam >= 7
            ? '7d'
            : '24h';
    const rangeMs =
      rangeKey === '5h'
        ? 5 * 3600_000
        : rangeKey === '24h'
          ? 86_400_000
          : rangeKey === '7d'
            ? 7 * 86_400_000
            : 30 * 86_400_000;
    const days = rangeKey === '30d' ? 30 : rangeKey === '7d' ? 7 : 1;
    const now = Date.now();
    const sinceMs = now - rangeMs;

    const rates = await getPricingService(store).ensureRates();
    const baseUsage = await service.usage(days, idByEmail);

    // Persist LiteLLM daily alias snapshot to SQLite when connected (single source of truth)
    if (baseUsage.connected && baseUsage.aliases.length > 0 && rangeKey === '24h') {
      const syncRows = baseUsage.aliases.map((al) => ({
        date: baseUsage.endDate,
        kind: 'alias' as const,
        name: al.alias,
        model: al.models[0]?.model || '',
        family: al.family,
        requests: al.requests,
        failed: al.failed,
        tokens: al.tokens,
        cacheReadTokens: 0,
        spend: al.spend,
        updatedAt: now,
      }));
      store.upsertLiteLlmDailyUsage(syncRows);
    }

    const rawLocal = store.localUsageSummary(sinceMs, now);
    const localUsage = rawLocal.map((r) => {
      const est = computeEstimatedCostUsd(r, rates);
      return { ...r, estimatedCostUsd: est ?? 0, estimatedCostKnown: est !== null };
    });

    // Also include live telemetry for CLIProxy last-hour & since-proxy-start counters
    const teleAccounts = allAccounts.map((a) => ({
      id: a.id,
      email: a.email,
      readOnly: a.readOnly,
      providerType: a.providerType,
    }));
    const telemetry = await service.getTelemetry(teleAccounts, rangeMs);

    // Build unified per-account rows across CLIProxy (cpa_usage) + Local Linux (local_usage)
    type UnifiedModelRow = {
      model: string;
      requests: number;
      failed: number;
      err429?: number;
      err5xx?: number;
      avgTtftMs?: number | null;
      avgLatencyMs?: number | null;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      totalTokens: number;
      estimatedCostUsd: number | null;
      cacheSavingsUsd?: number;
    };
    type UnifiedAccountRow = {
      accountId: string;
      name: string;
      email: string | null;
      provider: string;
      family: string;
      source: 'cliproxy' | 'local_linux';
      linuxUser: string | null;
      linuxHost: string | null;
      requests: number;
      failed: number;
      err429: number;
      err5xx: number;
      avgTtftMs: number | null;
      avgLatencyMs: number | null;
      requestsLastHour: number;
      failedLastHour: number;
      sinceStartOk: number | null;
      sinceStartFailed: number | null;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      totalTokens: number;
      cacheHitSupported: boolean;
      cacheHitPct: number | null;
      estimatedCostUsd: number | null;
      cacheSavingsUsd: number;
      models: UnifiedModelRow[];
    };

    const unifiedMap = new Map<string, UnifiedAccountRow>();
    const latAggMap = new Map<string, { ttftSum: number; ttftCnt: number; latSum: number; latCnt: number }>();
    const servedModelKeys = new Set<string>();

    const addAccountModel = (
      accId: string,
      meta: {
        name: string;
        email: string | null;
        provider: string;
        family: string;
        source: 'cliproxy' | 'local_linux';
        linuxUser?: string | null;
        linuxHost?: string | null;
      },
      m: UnifiedModelRow,
      lat?: { ttftMs: number | null; ttftCount: number; latMs: number | null; latCount: number }
    ) => {
      servedModelKeys.add(modelKey(m.model));
      let entry = unifiedMap.get(accId);
      if (!entry) {
        const t = telemetry.accounts[accId];
        entry = {
          accountId: accId,
          name: meta.name,
          email: meta.email,
          provider: meta.provider,
          family: meta.family,
          source: meta.source,
          linuxUser: meta.linuxUser ?? null,
          linuxHost: meta.linuxHost ?? null,
          requests: 0,
          failed: 0,
          err429: 0,
          err5xx: 0,
          avgTtftMs: null,
          avgLatencyMs: null,
          requestsLastHour: t?.requestsLastHour ?? 0,
          failedLastHour: t?.failedLastHour ?? 0,
          sinceStartOk: meta.source === 'cliproxy' && t ? (t.successCount ?? 0) : null,
          sinceStartFailed: meta.source === 'cliproxy' && t ? (t.failedCount ?? 0) : null,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          totalTokens: 0,
          cacheHitSupported: meta.source === 'local_linux',
          cacheHitPct: null,
          estimatedCostUsd: null,
          cacheSavingsUsd: 0,
          models: [],
        };
        unifiedMap.set(accId, entry);
      }
      entry.requests += m.requests;
      entry.failed += m.failed;
      entry.err429 += m.err429 ?? 0;
      entry.err5xx += m.err5xx ?? 0;
      entry.inputTokens += m.inputTokens;
      entry.outputTokens += m.outputTokens;
      entry.cacheReadTokens += m.cacheReadTokens;
      entry.totalTokens += m.totalTokens;
      entry.cacheSavingsUsd += m.cacheSavingsUsd ?? 0;
      if (lat) {
        const la = latAggMap.get(accId) ?? { ttftSum: 0, ttftCnt: 0, latSum: 0, latCnt: 0 };
        if (lat.ttftMs !== null && lat.ttftCount > 0) {
          la.ttftSum += lat.ttftMs * lat.ttftCount;
          la.ttftCnt += lat.ttftCount;
        }
        if (lat.latMs !== null && lat.latCount > 0) {
          la.latSum += lat.latMs * lat.latCount;
          la.latCnt += lat.latCount;
        }
        latAggMap.set(accId, la);
        entry.avgTtftMs = la.ttftCnt > 0 ? Math.round(la.ttftSum / la.ttftCnt) : null;
        entry.avgLatencyMs = la.latCnt > 0 ? Math.round(la.latSum / la.latCnt) : null;
      }
      if (m.estimatedCostUsd !== null) {
        entry.estimatedCostUsd = (entry.estimatedCostUsd ?? 0) + m.estimatedCostUsd;
      }
      if (meta.source === 'cliproxy' && (m.cacheReadTokens > 0 || m.totalTokens <= m.inputTokens + m.outputTokens)) {
        entry.cacheHitSupported = true;
      }
      entry.models.push(m);
    };

    for (const c of store.cpaUsageSummary(sinceMs, now)) {
      const acc = resolveCpaAccount(c.email, c.model);
      const accId = acc?.id ?? `cpa-email:${c.email.toLowerCase()}`;
      const prov = acc?.providerType ?? (modelFamily(c.model).toLowerCase() === 'anthropic' ? 'claude' : modelFamily(c.model).toLowerCase() === 'openai' ? 'chatgpt' : 'gemini');
      const est = computeEstimatedCostUsd(
        { model: c.model, inputTokens: c.inputTokens, outputTokens: c.outputTokens, cacheReadTokens: c.cacheReadTokens },
        rates
      );
      const savings = computeCacheSavingsUsd({ model: c.model, cacheReadTokens: c.cacheReadTokens }, rates);
      addAccountModel(
        accId,
        {
          name: acc?.name ?? c.email,
          email: acc?.email ?? c.email,
          provider: prov,
          family: acc ? accountFamily(acc.providerType) : modelFamily(c.model),
          source: 'cliproxy',
        },
        {
          model: c.model,
          requests: c.requests,
          failed: c.failed,
          err429: c.err429,
          err5xx: c.err5xx,
          avgTtftMs: c.avgTtftMs,
          avgLatencyMs: c.avgLatencyMs,
          inputTokens: c.inputTokens,
          outputTokens: c.outputTokens,
          cacheReadTokens: c.cacheReadTokens,
          totalTokens: c.totalTokens,
          estimatedCostUsd: est,
          cacheSavingsUsd: savings,
        },
        { ttftMs: c.avgTtftMs, ttftCount: c.ttftCount, latMs: c.avgLatencyMs, latCount: c.latencyCount }
      );
      const entry = unifiedMap.get(accId);
      if (entry && (c.cacheReadTokens > 0 || c.cacheCreationTokens > 0)) {
        entry.cacheHitSupported = true;
      }
    }

    for (const r of rawLocal) {
      const acc = allAccounts.find((a) => a.id === r.accountId);
      const est = computeEstimatedCostUsd(r, rates);
      const savings = computeCacheSavingsUsd(r, rates);
      addAccountModel(
        r.accountId,
        {
          name: acc?.name ?? `${r.linuxUser}@${r.linuxHost}`,
          email: acc?.email ?? null,
          provider: r.provider,
          family: accountFamily(r.provider),
          source: 'local_linux',
          linuxUser: r.linuxUser,
          linuxHost: r.linuxHost,
        },
        {
          model: r.model,
          requests: r.requests,
          failed: 0,
          inputTokens: r.inputTokens,
          outputTokens: r.outputTokens,
          cacheReadTokens: r.cacheReadTokens,
          totalTokens: r.totalTokens,
          estimatedCostUsd: est,
          cacheSavingsUsd: savings,
        }
      );
    }

    // Include CLIProxy accounts that have proxy counters even if 0 requests in this range
    for (const acc of allAccounts) {
      if (acc.readOnly || unifiedMap.has(acc.id)) continue;
      const t = telemetry.accounts[acc.id];
      if (!t) continue;
      unifiedMap.set(acc.id, {
        accountId: acc.id,
        name: acc.name,
        email: acc.email ?? null,
        provider: acc.providerType,
        family: accountFamily(acc.providerType),
        source: 'cliproxy',
        linuxUser: null,
        linuxHost: null,
        requests: 0,
        failed: 0,
        err429: 0,
        err5xx: 0,
        avgTtftMs: null,
        avgLatencyMs: null,
        requestsLastHour: t.requestsLastHour ?? 0,
        failedLastHour: t.failedLastHour ?? 0,
        sinceStartOk: t.successCount ?? 0,
        sinceStartFailed: t.failedCount ?? 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 0,
        cacheHitSupported: false,
        cacheHitPct: null,
        estimatedCostUsd: null,
        cacheSavingsUsd: 0,
        models: [],
      });
    }

    const unifiedAccounts = [...unifiedMap.values()].sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests);
    for (const u of unifiedAccounts) {
      u.models.sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests);
      if (u.cacheHitSupported && u.inputTokens + u.cacheReadTokens > 0) {
        u.cacheHitPct = Math.round((u.cacheReadTokens / (u.inputTokens + u.cacheReadTokens)) * 100);
      }
    }

    // Direct-only LiteLLM aliases (not routed through CLIProxy/local, so zero double-counting)
    const directModels = baseUsage.aliases.filter((al) => {
      if (al.models.length === 0) return !servedModelKeys.has(modelKey(al.alias));
      return !al.models.some((m) => servedModelKeys.has(modelKey(m.model)));
    });

    // Deduplicated UTC daily series built from the same 3 sources (cpa_usage + local_usage + directModels)
    type DailySeriesPoint = {
      date: string;
      requests: number;
      failed: number;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      totalTokens: number;
      spend: number;
    };
    const dailyMap = new Map<string, DailySeriesPoint>();
    const dayBucket = (date: string): DailySeriesPoint =>
      dailyMap.get(date) ??
      dailyMap
        .set(date, {
          date,
          requests: 0,
          failed: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          totalTokens: 0,
          spend: 0,
        })
        .get(date)!;

    for (const d of store.localUsageDailySeries(sinceMs, now)) {
      const b = dayBucket(d.date);
      b.requests += d.requests;
      b.inputTokens += d.inputTokens;
      b.outputTokens += d.outputTokens;
      b.cacheReadTokens += d.cacheReadTokens;
      b.totalTokens += d.totalTokens;
      b.spend += d.estimatedCostUsd;
    }
    for (const d of store.cpaUsageDailySeries(sinceMs, now)) {
      const b = dayBucket(d.date);
      b.requests += d.requests;
      b.failed += d.failed;
      b.inputTokens += d.inputTokens;
      b.outputTokens += d.outputTokens;
      b.cacheReadTokens += d.cacheReadTokens;
      b.totalTokens += d.totalTokens;
    }
    for (const dm of directModels) {
      for (const d of baseUsage.dailyByAlias?.[dm.alias] ?? []) {
        const b = dayBucket(d.date);
        b.requests += d.requests;
        b.failed += d.failed;
        b.inputTokens += d.inputTokens;
        b.outputTokens += d.outputTokens;
        b.cacheReadTokens += d.cacheReadTokens;
        b.totalTokens += d.tokens;
        b.spend += d.spend;
      }
    }
    const dailySeries = [...dailyMap.values()].sort((a, b) => a.date.localeCompare(b.date));

    const unifiedTotals = {
      requests: unifiedAccounts.reduce((s, a) => s + a.requests, 0) + directModels.reduce((s, d) => s + d.requests, 0),
      failed: unifiedAccounts.reduce((s, a) => s + a.failed, 0) + directModels.reduce((s, d) => s + d.failed, 0),
      err429: unifiedAccounts.reduce((s, a) => s + a.err429, 0),
      err5xx: unifiedAccounts.reduce((s, a) => s + a.err5xx, 0),
      inputTokens: unifiedAccounts.reduce((s, a) => s + a.inputTokens, 0) + directModels.reduce((s, d) => s + (d.inputTokens ?? 0), 0),
      outputTokens: unifiedAccounts.reduce((s, a) => s + a.outputTokens, 0) + directModels.reduce((s, d) => s + (d.outputTokens ?? 0), 0),
      cacheReadTokens: unifiedAccounts.reduce((s, a) => s + a.cacheReadTokens, 0) + directModels.reduce((s, d) => s + (d.cacheReadTokens ?? 0), 0),
      totalTokens: unifiedAccounts.reduce((s, a) => s + a.totalTokens, 0) + directModels.reduce((s, d) => s + d.tokens, 0),
      spend:
        unifiedAccounts.reduce((s, a) => s + (a.estimatedCostUsd ?? 0), 0) +
        directModels.reduce((s, d) => s + d.spend, 0),
      cacheSavingsUsd:
        unifiedAccounts.reduce((s, a) => s + a.cacheSavingsUsd, 0) +
        directModels.reduce((s, d) => s + (d.cacheSavingsUsd ?? 0), 0),
    };

    return send(res, 200, {
      ...baseUsage,
      localUsage,
      unified: {
        range: rangeKey,
        sinceMs,
        untilMs: now,
        accounts: unifiedAccounts,
        directModels,
        dailySeries,
        totals: unifiedTotals,
      },
    });
  }

  if (path === '/api/usage/allowances' && method === 'GET') {
    const now = Date.now();
    const fiveH = 5 * 3600_000;
    const sevenD = 7 * 86_400_000;
    const hist30d = now - 30 * 86_400_000;
    const allAccounts = store.listAccounts();

    const accountRows = allAccounts
      .map((acc) => {
        const source: 'local_linux' | 'cliproxy' | 'native' = acc.readOnly
          ? 'local_linux'
          : store.getCpaLink(acc.id)?.state === 'linked'
            ? 'cliproxy'
            : 'native';

        const buckets = acc.latestSnapshot?.buckets ?? [];
        const b5 = buckets.find((b) => b.windowType === 'session_5h');
        const b7 = buckets.find((b) => b.windowType === 'weekly_7d');

        const reset5 = b5?.resetsAt ? Date.parse(b5.resetsAt) : NaN;
        const since5 = Number.isFinite(reset5) && reset5 > now ? reset5 - fiveH : now - fiveH;
        const t5 = store.accountUsageTotals(acc, since5, now);
        const used5 = b5?.utilizationPercent ?? null;
        const proj5 = used5 !== null && used5 >= 10 && t5.totalTokens > 0 ? Math.round(t5.totalTokens / (used5 / 100)) : null;

        const reset7 = b7?.resetsAt ? Date.parse(b7.resetsAt) : NaN;
        const since7 = Number.isFinite(reset7) && reset7 > now ? reset7 - sevenD : now - sevenD;
        const t7 = store.accountUsageTotals(acc, since7, now);
        const used7 = b7?.utilizationPercent ?? null;
        const proj7 = used7 !== null && used7 >= 10 && t7.totalTokens > 0 ? Math.round(t7.totalTokens / (used7 / 100)) : null;

        // Combine archived window history with raw 30d period buckets so charts have immediate data
        const archived = store.listWindowHistory(acc.id, 60);
        const mergeCycles = (wType: '5h' | '7d', dur: number, since: number, limit: number) => {
          const byEnd = new Map<number, { startTs: number; endTs: number; requests: number; totalTokens: number; maxUsedPct: number | null }>();
          for (const h of archived) {
            if (h.windowType !== wType) continue;
            byEnd.set(h.windowEndTs, {
              startTs: h.windowStartTs,
              endTs: h.windowEndTs,
              requests: h.requests,
              totalTokens: h.totalTokens,
              maxUsedPct: h.maxUsedPct,
            });
          }
          for (const b of store.usageBucketsByPeriod(acc, dur, since, now)) {
            if (b.totalTokens <= 0 && b.requests <= 0) continue;
            // Avoid duplicating an archived cycle whose endTs is within half a period
            const hasNearby = [...byEnd.keys()].some((k) => Math.abs(k - b.bucketEndTs) < dur * 0.5);
            if (!hasNearby) {
              byEnd.set(b.bucketEndTs, {
                startTs: b.bucketStartTs,
                endTs: b.bucketEndTs,
                requests: b.requests,
                totalTokens: b.totalTokens,
                maxUsedPct: null,
              });
            }
          }
          return [...byEnd.values()].sort((a, b) => a.endTs - b.endTs).slice(-limit);
        };

        const cycles5h = mergeCycles('5h', fiveH, now - 7 * 86_400_000, 14);
        const cycles7d = mergeCycles('7d', sevenD, hist30d, 12);

        return {
          accountId: acc.id,
          name: acc.name,
          email: acc.email ?? null,
          provider: acc.providerType,
          family: accountFamily(acc.providerType),
          source,
          fiveHour: {
            burnedTokens: t5.totalTokens,
            requests: t5.requests,
            usedPct: used5,
            projectedTokens: proj5,
            resetsAt: b5?.resetsAt ?? null,
          },
          sevenDay: {
            burnedTokens: t7.totalTokens,
            requests: t7.requests,
            usedPct: used7,
            projectedTokens: proj7,
            resetsAt: b7?.resetsAt ?? null,
          },
          cycles5h,
          cycles7d,
        };
      })
      .filter((a) => a.fiveHour.burnedTokens > 0 || a.sevenDay.burnedTokens > 0 || a.cycles7d.length > 0 || a.cycles5h.length > 0);

    // Provider-level aggregation
    const provMap = new Map<string, typeof accountRows>();
    for (const a of accountRows) {
      const list = provMap.get(a.provider) ?? [];
      list.push(a);
      provMap.set(a.provider, list);
    }
    const median = (vals: number[]) => {
      if (!vals.length) return 0;
      const s = [...vals].sort((x, y) => x - y);
      const mid = Math.floor(s.length / 2);
      return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
    };
    const providers = [...provMap.entries()].map(([provider, list]) => {
      const vals5 = list.map((a) => a.fiveHour.projectedTokens ?? a.fiveHour.burnedTokens).filter((v) => v > 0);
      const vals7 = list.map((a) => a.sevenDay.projectedTokens ?? a.sevenDay.burnedTokens).filter((v) => v > 0);
      const peaks5 = list.flatMap((a) => [a.fiveHour.burnedTokens, ...a.cycles5h.map((c) => c.totalTokens)]).filter((v) => v > 0);
      const peaks7 = list.flatMap((a) => [a.sevenDay.burnedTokens, ...a.cycles7d.map((c) => c.totalTokens)]).filter((v) => v > 0);
      return {
        provider,
        family: accountFamily(provider),
        accountCount: list.length,
        median5hTokens: median(vals5),
        peak5hTokens: peaks5.length ? Math.max(...peaks5) : 0,
        median7dTokens: median(vals7),
        peak7dTokens: peaks7.length ? Math.max(...peaks7) : 0,
      };
    });

    return send(res, 200, { generatedAt: new Date(now).toISOString(), providers, accounts: accountRows });
  }

  if (path === '/api/telemetry' && method === 'GET') {
    const service = deps.telemetryService ?? (defaultTelemetry ??= new TelemetryService());
    const allAccounts = store.listAccounts();
    const accounts = allAccounts.map((a) => ({
      id: a.id,
      email: a.email,
      readOnly: a.readOnly,
      providerType: a.providerType,
    }));
    const telemetry = await service.getTelemetry(accounts);
    const since24h = Date.now() - 86400 * 1000;
    const rates = await getPricingService(store).ensureRates();
    const localRows = store.localUsageSummary(since24h).map((r) => ({
      ...r,
      estimatedCostUsd: computeEstimatedCostUsd(r, rates) ?? 0,
    }));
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

  const accUsageMatch = /^\/api\/accounts\/([^/]+)\/usage$/.exec(path);
  if (accUsageMatch && method === 'GET') {
    const id = decodeURIComponent(accUsageMatch[1]);
    const acc = store.getAccount(id);
    if (!acc) return send(res, 404, { error: 'not found' });
    const now = Date.now();
    const rates = await getPricingService(store).ensureRates();
    const priceModels = <T extends { model: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; estimatedCostUsd: number }>(
      rows: T[]
    ) =>
      rows.map((m) => ({
        ...m,
        estimatedCostUsd: computeEstimatedCostUsd(m, rates),
      }));

    const buildSpan = (ms: number) => {
      const t = store.accountUsageTotals(acc, now - ms, now);
      const models = priceModels(t.models);
      const pricedSum = models.reduce((s, m) => s + (m.estimatedCostUsd ?? 0), 0);
      const hasAnyPriced = models.some((m) => m.estimatedCostUsd !== null);
      const cacheHitSupported = Boolean(acc.readOnly) || t.cacheReadTokens > 0 || t.totalTokens <= t.inputTokens + t.outputTokens;
      const cacheHitPct =
        cacheHitSupported && t.inputTokens + t.cacheReadTokens > 0
          ? Math.round((t.cacheReadTokens / (t.inputTokens + t.cacheReadTokens)) * 100)
          : null;
      return { ...t, cacheHitSupported, cacheHitPct, estimatedCostUsd: hasAnyPriced ? pricedSum : null, models };
    };

    const currentResetWindows = (acc.latestSnapshot?.buckets ?? [])
      .filter((b) => b.windowType === 'session_5h' || b.windowType === 'weekly_7d')
      .map((b) => {
        const durMs = b.windowType === 'session_5h' ? 5 * 3600_000 : 7 * 86_400_000;
        const resetMs = b.resetsAt ? Date.parse(b.resetsAt) : NaN;
        const sinceMs = Number.isFinite(resetMs) ? resetMs - durMs : now - durMs;
        const t = store.accountUsageTotals(acc, sinceMs, now);
        return {
          bucketId: b.id,
          label: b.label,
          windowType: b.windowType === 'session_5h' ? '5h' : '7d',
          resetsAt: b.resetsAt,
          usedPct: b.utilizationPercent,
          requests: t.requests,
          inputTokens: t.inputTokens,
          outputTokens: t.outputTokens,
          cacheReadTokens: t.cacheReadTokens,
          totalTokens: t.totalTokens,
        };
      });

    return send(res, 200, {
      accountId: acc.id,
      windows: {
        '5h': buildSpan(5 * 3600_000),
        '24h': buildSpan(86_400_000),
        '7d': buildSpan(7 * 86_400_000),
        '30d': buildSpan(30 * 86_400_000),
      },
      currentResetWindows,
      history: store.listWindowHistory(acc.id, 40),
    });
  }

  if (path === '/api/settings' && method === 'PUT') {
    const body = await readBody(req);
    let pollingChanged = false;
    if (typeof body.usageWindowRetentionDays === 'number') {
      const days = Number(body.usageWindowRetentionDays);
      if (!Number.isFinite(days) || days < 7 || days > 3650) {
        return send(res, 400, { error: 'usageWindowRetentionDays must be between 7 and 3650' });
      }
      store.setUsageWindowRetentionDays(days);
      store.pruneAllUsageData(30);
    }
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
    if (typeof body.cpaActiveOnlyPolling === 'boolean') {
      store.setCpaActiveOnlyPolling(body.cpaActiveOnlyPolling);
    }
    if (typeof body.cpaActiveWindowMin === 'number' && Number.isFinite(body.cpaActiveWindowMin)) {
      store.setCpaActiveWindowMin(body.cpaActiveWindowMin);
    }
    if (body.unauthenticatedQuotaRead !== undefined) {
      try {
        const rawU = body.unauthenticatedQuotaRead;
        if (!rawU || typeof rawU !== 'object' || Array.isArray(rawU)) {
          return send(res, 400, { error: 'unauthenticatedQuotaRead must be an object' });
        }
        const mode = rawU.mode === 'allowlist' ? 'allowlist' : rawU.mode === 'off' ? 'off' : null;
        if (!mode) {
          return send(res, 400, { error: 'unauthenticatedQuotaRead.mode must be "off" or "allowlist"' });
        }
        const allowlist = Array.isArray(rawU.allowlist) ? rawU.allowlist : [];
        store.setUnauthenticatedQuotaRead({ mode, allowlist });
      } catch (err) {
        return send(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
    }
    return send(res, 200, {
      ok: true,
      intervalMin: tracker.intervalMin(),
      pollingMode: tracker.isPollingPaused?.() ? 'manual' : 'auto',
      cpaActiveOnlyPolling: store.getCpaActiveOnlyPolling(),
      cpaActiveWindowMin: store.getCpaActiveWindowMin(),
      unauthenticatedQuotaRead: store.getUnauthenticatedQuotaRead(),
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

  const m = /^\/api\/accounts\/([^/]+?)(\/refresh|\/check-once)?$/.exec(path);
  if (m) {
    let id = m[1];
    try {
      id = decodeURIComponent(id);
    } catch {
      return send(res, 400, { error: 'bad account id' });
    }
    const account = store.getAccount(id);
    if (!account) return send(res, 404, { error: 'not found' });
    if (m[2] === '/check-once' && method === 'POST') {
      const LOCK_STATUSES = new Set(['needs_verification', 'quarantined', 'reauth_required']);
      const creds = store.getCredentials(id);
      const snapStatus = account.latestSnapshot?.status;
      const isLocked =
        LOCK_STATUSES.has(account.lastStatus) ||
        (snapStatus != null && LOCK_STATUSES.has(snapStatus)) ||
        Boolean(creds?.quarantined);
      if (!isLocked) {
        return send(res, 400, { error: 'Account is not locked; check-once is only available for locked accounts.' });
      }

      const nowMs = Date.now();
      const cooldownMs = Math.max(1_000, config.checkOnceCooldownMs ?? DEFAULT_CHECK_ONCE_COOLDOWN_MS);
      const existingReq = store.getRecoveryCheckRequest(id);
      if (existingReq) {
        const isInFlight =
          (existingReq.status === 'pending' || existingReq.status === 'running') &&
          nowMs - existingReq.requestedAt < PENDING_CHECK_STALE_MS;
        if (isInFlight) {
          const retryAfterSec = Math.max(
            1,
            Math.ceil((existingReq.requestedAt + cooldownMs - nowMs) / 1000)
          );
          return send(
            res,
            409,
            {
              error: 'A one-shot recovery check is already pending for this account.',
              retryAfterSec,
              request: {
                requestId: existingReq.requestId,
                status: existingReq.status,
                requestedAt: new Date(existingReq.requestedAt).toISOString(),
              },
            },
            { 'Retry-After': String(retryAfterSec) }
          );
        }
        const elapsed = nowMs - existingReq.requestedAt;
        if (elapsed < cooldownMs) {
          const retryAfterSec = Math.max(1, Math.ceil((cooldownMs - elapsed) / 1000));
          const cooldownUntil = new Date(existingReq.requestedAt + cooldownMs).toISOString();
          return send(
            res,
            429,
            {
              error: `Please wait ${retryAfterSec}s before requesting another check for this account.`,
              retryAfterSec,
              cooldownUntil,
            },
            { 'Retry-After': String(retryAfterSec) }
          );
        }
      }

      const requestId = randomBytes(8).toString('hex');
      const priorStatus = LOCK_STATUSES.has(account.lastStatus)
        ? account.lastStatus
        : snapStatus && LOCK_STATUSES.has(snapStatus)
          ? snapStatus
          : 'quarantined';
      const cooldownUntil = new Date(nowMs + cooldownMs).toISOString();

      if (account.readOnly) {
        store.upsertRecoveryCheckRequest({
          accountId: id,
          requestId,
          status: 'pending',
          requestedAt: nowMs,
          completedAt: null,
          outcome: null,
          priorStatus,
        });
        const requestedAtIso = new Date(nowMs).toISOString();
        broadcastCheckOnceEvent(store, account.linuxHost, {
          requestId,
          accountId: id,
          linuxUser: account.linuxUser ?? null,
          linuxHost: account.linuxHost ?? null,
          provider: account.providerType,
          priorStatus,
          requestedAt: requestedAtIso,
        });
        return send(res, 200, {
          ok: true,
          mode: 'queued',
          request: {
            requestId,
            status: 'pending',
            requestedAt: requestedAtIso,
            cooldownUntil,
          },
        });
      }

      store.upsertRecoveryCheckRequest({
        accountId: id,
        requestId,
        status: 'running',
        requestedAt: nowMs,
        completedAt: null,
        outcome: null,
        priorStatus,
      });

      try {
        await tracker.sync(id, { recoveryProbe: true });
        if (cpaWatermarkService && store.getCpaLink(id)?.state === 'linked') {
          await cpaWatermarkService.run().catch((err) => {
            console.error('[check-once] cpaWatermarkService.run failed:', err);
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Recovery check failed';
        store.markRecoveryCheckCompleted(id, 'failed', msg, Date.now());
        quotaCache?.invalidateImmediate();
        return send(res, 200, {
          ok: true,
          mode: 'direct',
          account: store.getAccount(id),
          request: {
            requestId,
            status: 'failed',
            requestedAt: new Date(nowMs).toISOString(),
            completedAt: new Date().toISOString(),
            outcome: msg,
            cooldownUntil,
          },
        });
      }

      quotaCache?.invalidateImmediate();
      const updatedAcc = store.getAccount(id);
      const updatedCreds = store.getCredentials(id);
      const stillBlocked = Boolean(
        updatedAcc &&
          (LOCK_STATUSES.has(updatedAcc.lastStatus) ||
            (updatedAcc.latestSnapshot?.status && LOCK_STATUSES.has(updatedAcc.latestSnapshot.status)) ||
            updatedCreds?.quarantined)
      );
      const probeOk = updatedAcc?.lastStatus === 'ok' && !stillBlocked;
      const finalStatus = stillBlocked ? 'still_locked' : probeOk ? 'cleared' : 'failed';
      const outcome = stillBlocked
        ? updatedAcc?.latestSnapshot?.errorMessage || updatedAcc?.lastError || 'Account is still locked.'
        : probeOk
          ? 'Fresh check succeeded; lock cleared.'
          : updatedAcc?.latestSnapshot?.errorMessage || updatedAcc?.lastError || 'Recovery check did not succeed.';
      const completedAt = Date.now();
      store.markRecoveryCheckCompleted(id, finalStatus, outcome, completedAt);
      return send(res, 200, {
        ok: true,
        mode: 'direct',
        account: updatedAcc,
        request: {
          requestId,
          status: finalStatus,
          requestedAt: new Date(nowMs).toISOString(),
          completedAt: new Date(completedAt).toISOString(),
          outcome,
          cooldownUntil,
        },
      });
    }
    if (m[2] === '/refresh' && method === 'POST') {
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
  const nodeAuthLimiter = createLoginLimiter({ maxGlobal: Number.MAX_SAFE_INTEGER });
  const advisoryCooldowns = deps.advisoryCooldowns ?? new Map<string, AdvisoryCooldown>();
  const reportErrorAlertDedup = new Map<string, number>();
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
        await handleApi(
          req,
          res,
          url,
          config,
          auth,
          deps,
          limiter,
          bearerLimiter,
          localIngestLimiter,
          nodeAuthLimiter,
          advisoryCooldowns,
          reportErrorAlertDedup
        );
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

  server.on('close', () => {
    closeAllCheckStreams(deps.store);
  });

  // Node's own parser rejects unparsable request lines/headers before the handler;
  // answer those clients explicitly instead of leaving the socket hanging.
  server.on('clientError', (_err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    else socket.destroy();
  });

  return server;
}
