import { resolve } from 'node:path';
import { createApp, hostnameOf } from './app';
import { DEFAULT_SESSION_DAYS } from './auth';
import {
  allowsWeakSecrets,
  normalizeEnv,
  resolveSessionDays,
  validateConfig,
  validateConfigWarnings,
  validateFatalConfig,
} from './config';
import { Store as SqliteStore } from './store';
import { installServerNetworking } from './net';
import { Tracker as QuotaTracker } from './tracker';
import { CpaTransport } from '../../src/services/cpa/CpaTransport';
import { CpaUsageProvider } from '../../src/services/cpa/CpaUsageProvider';
import { CpaSyncEngine } from './cpaSync';
import { CpaUsageCollector } from './cpaUsageCollector';
import { TelemetryService } from './telemetry';
import { CpaWatermarkService } from './cpaWatermarkService';
import { ResetRecoveryWatcher, type ResetRecoveryConfig } from './resetRecoveryWatcher';
import { CpaPolicyLoader, classifyAccount, canonicalProvider, resolveProviderTierConfig } from './cpaWatermarkPolicy';
import { resolveCpaConfig } from './config';
import { QuotaCache, type AdvisoryCooldown } from './quotaCache';
import { renderMetrics } from './metrics';
// End of server module imports
// Server-only SSRF guard: resolve hostnames and cap outbound response bodies.
installServerNetworking();

// Last line of defence: a rejected promise or a stray throw must be logged, never
// allowed to take the whole panel (and everyone's sessions) offline. Error objects
// carry stack traces and messages only; secrets are never part of them. The exit
// code is still set to 1 so a startup failure (nothing left keeping the event loop
// alive) ends the process with a failure status instead of a clean exit.
process.on('unhandledRejection', (reason) => {
  console.error('unhandledRejection:', reason);
  process.exitCode = 1;
});
process.on('uncaughtException', (err) => {
  console.error('uncaughtException:', err);
  process.exitCode = 1;
});

const normalizedEnv = normalizeEnv(process.env);
for (const [k, v] of Object.entries(normalizedEnv)) {
  if (v !== undefined) process.env[k] = v;
}

const warnings = validateConfigWarnings(process.env);
for (const warning of warnings) console.warn(`[config] warning: ${warning}`);

const errors = validateConfig(process.env);
const fatal = validateFatalConfig(process.env);
if (fatal.length || (errors.length && !allowsWeakSecrets(process.env))) {
  console.error('Refusing to start: the configuration is unsafe.');
  for (const error of errors) console.error(`  - ${error}`);
  console.error('Generate strong values with: openssl rand -hex 32');
  if (fatal.length) {
    console.error('The problems listed above are fatal; ALLOW_WEAK_SECRETS=1 cannot override them.');
  } else {
    console.error('To start anyway, set ALLOW_WEAK_SECRETS=1 (not recommended).');
  }
  process.exit(1);
}
if (errors.length) {
  console.warn('[config] ALLOW_WEAK_SECRETS=1: STARTING WITH UNSAFE SECRETS - anyone who guesses them owns this panel.');
  for (const error of errors) console.warn(`[config] warning: ${error}`);
}

const envStr = (name: string): string => process.env[name] ?? '';
const PORT = Number.parseInt(envStr('PORT'), 10) || 8795;
const ADMIN_PASSWORD = envStr('ADMIN_PASSWORD');
const APP_SECRET = envStr('APP_SECRET');
const API_TOKEN = envStr('API_TOKEN');
const METRICS_TOKEN = process.env.METRICS_TOKEN || '';
const LOCAL_INGEST_TOKEN = process.env.FQD_LOCAL_INGEST_TOKEN || process.env.LOCAL_INGEST_TOKEN || '';
const SESSION_DAYS = resolveSessionDays(process.env, DEFAULT_SESSION_DAYS);
const DATA_DIR = resolve(process.env.DATA_DIR || 'data');
const WEB_DIR = resolve(process.env.WEB_DIR || 'web/dist');
const ALLOWED_HOSTS = (process.env.ALLOWED_HOSTS || '')
  .split(',')
  .map((h) => h.trim().toLowerCase())
  .filter(Boolean);
// Validate configured Host allowlist entries at startup.
for (const host of ALLOWED_HOSTS) {
  if (!hostnameOf(host)) {
    console.error(`Refusing to start: ALLOWED_HOSTS entry ${JSON.stringify(host)} is not a valid hostname.`);
    process.exit(1);
  }
}

const store = new SqliteStore(DATA_DIR, 'tracker.db', APP_SECRET);
const tracker = new QuotaTracker(store);
const cpaConfig = resolveCpaConfig(process.env);
let cpaSync: CpaSyncEngine | undefined;
let cpaUsage: CpaUsageCollector | undefined;
let cpaRouting: CpaWatermarkService | undefined;
let cpaWatermarkService: CpaWatermarkService | undefined;
let resetRecoveryWatcher: ResetRecoveryWatcher | undefined;
// The watermark policy drives routing, account status, bar colours and alerts, with or
// without CLIProxy. Load it once at startup and hot-reload it when the file changes.
const cpaPolicyLoader = new CpaPolicyLoader({
  onPolicyChange: () => quotaCache?.invalidateImmediate(),
  onError: (err) => console.warn(`[policy] ${err.message}; using the safe shadow defaults`),
});
cpaPolicyLoader.loadPolicy();
const savedModeOverride = store.getRoutingModeOverride();
if (savedModeOverride) {
  cpaPolicyLoader.setModeOverride(savedModeOverride);
}
cpaPolicyLoader.startWatcher();
console.log(
  `[policy] ${cpaPolicyLoader.getResolvedPath() ?? 'no policy file found, using built-in defaults'} (mode ${cpaPolicyLoader.getPolicy().mode})`
);
tracker.setStatusLevels((accountId) => {
  const policy = cpaPolicyLoader.getPolicy();
  const account = store.getAccount(accountId);
  const cls = classifyAccount(store.getCpaLink(accountId)?.cpaName ?? account?.name ?? '', policy.classificationRules);
  const provKey =
    canonicalProvider(cls.provider !== 'auto' ? cls.provider : null) ??
    canonicalProvider(account?.providerType);
  if (cls.tier === 'non_pro') {
    const np = resolveProviderTierConfig(policy, provKey, 'non_pro');
    return { tightPct: np.drainPct, exhaustedPct: np.hardStopPct };
  }
  const p = resolveProviderTierConfig(policy, provKey, 'pro');
  return { tightPct: p.drainPct, exhaustedPct: p.hardStopPct };
});

if (cpaConfig) {
  const cpaTransport = new CpaTransport({
    baseUrl: cpaConfig.baseUrl,
    managementKey: cpaConfig.managementKey,
    timeoutMs: cpaConfig.timeoutMs,
  });
  const cpaUsageProvider = new CpaUsageProvider(cpaTransport);
  cpaUsage = new CpaUsageCollector(store, cpaTransport);
  tracker.setCpaProvider(cpaUsageProvider);

  cpaWatermarkService = new CpaWatermarkService({
    store,
    transport: cpaTransport,
    policyLoader: cpaPolicyLoader,
    watermarkStore: store.watermarkStore,
    tracker,
  });
  tracker.setSuppressTightAlert((accountId) => cpaWatermarkService?.isExtractionActive(accountId) ?? false);
  cpaRouting = cpaWatermarkService;
  cpaWatermarkService.migrateRoutingProvenance();

  cpaSync = new CpaSyncEngine(
    store,
    tracker,
    cpaTransport,
    {
      syncIntervalSec: cpaConfig.pollIntervalSec,
    },
    cpaWatermarkService
  );

  const watcherConfig: Partial<ResetRecoveryConfig> = {};
  if (process.env.RESET_RECOVERY_TICK_SEC) {
    const v = Number(process.env.RESET_RECOVERY_TICK_SEC);
    if (Number.isFinite(v) && v > 0) watcherConfig.tickSec = v;
  }
  if (process.env.RESET_RECOVERY_MIN_POLL_GAP_SEC) {
    const v = Number(process.env.RESET_RECOVERY_MIN_POLL_GAP_SEC);
    if (Number.isFinite(v) && v >= 0) watcherConfig.minPollGapSec = v;
  }
  if (process.env.RESET_RECOVERY_RETRY_LADDER_SEC) {
    const parts = process.env.RESET_RECOVERY_RETRY_LADDER_SEC
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (parts.length > 0) watcherConfig.retryLadderSec = parts;
  }
  if (process.env.RESET_RECOVERY_CLOCK_SKEW_SEC) {
    const v = Number(process.env.RESET_RECOVERY_CLOCK_SKEW_SEC);
    if (Number.isFinite(v) && v >= 0) watcherConfig.clockSkewBufferSec = v;
  }

  resetRecoveryWatcher = new ResetRecoveryWatcher(
    {
      store,
      tracker,
      policyLoader: cpaPolicyLoader,
    },
    watcherConfig
  );
}

if (cpaUsage) {
  tracker.setCpaUsageCollector(cpaUsage);
}
const advisoryCooldowns = new Map<string, AdvisoryCooldown>();

const quotaCache = new QuotaCache(
  () => store.listAccounts(),
  () => ({
    intervalSec: tracker.isPollingPaused() ? 0 : tracker.intervalMin() * 60,
    policy: cpaPolicyLoader.getPolicy(),
    cpaStatus: cpaSync ? cpaSync.status() : null,
    cpaLinks: store.listCpaLinks(),
    manualHolds: store.listActiveManualHolds(),
    advisoryCooldowns,
    idleSkipConfirmedAt: tracker.getIdleSkipConfirmedAt(),
    cpaRouting: cpaWatermarkService
      ? cpaWatermarkService.getRoutingContext()
      : {
          config: store.getCpaRoutingConfig(),
          plans: cpaRouting ? cpaRouting.lastPlans() : [],
        },
    getHistory: (accountId: string) => store.history(Date.now() - 24 * 3600 * 1000, accountId),
    openIncidents: store.listOpenIncidents(),
  }),
  renderMetrics
);

// Invalidate quota cache after tracker sync and per-account sync
tracker.onSyncAll(() => {
  quotaCache.invalidate();
});
tracker.onSynced(() => {
  quotaCache.invalidate();
});

// Invalidate quota cache after discovery pass
if (cpaSync) {
  cpaSync.onDiscoveryComplete(() => {
    quotaCache.invalidate();
  });
}

const server = createApp(
  {
    adminPassword: ADMIN_PASSWORD,
    appSecret: APP_SECRET,
    apiToken: API_TOKEN,
    metricsToken: METRICS_TOKEN,
    localIngestToken: LOCAL_INGEST_TOKEN,
    secureCookies: true,
    trustProxy: process.env.TRUST_PROXY === '1',
    webDir: WEB_DIR,
    sessionDays: SESSION_DAYS,
    telegram: Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID),
    allowedHosts: ALLOWED_HOSTS,
    maxHeaderSize: 8192,
  },
  {
    store,
    tracker,
    cpaSync,
    cpaRouting,
    cpaWatermarkService,
    quotaCache,
    advisoryCooldowns,
    cpaUsage,
    telemetryService: new TelemetryService({ usageSummary: (since) => store.cpaUsageSummary(since) }),
    policyLoader: cpaPolicyLoader,
    gatewayUrls: { cliproxy: cpaConfig?.baseUrl, litellm: process.env.LITELLM_URL },
  }
);
// Apply strict HTTP socket and header timeouts below.
// Explicit resource bounds: slow/malicious clients cannot hold sockets or headers forever.
server.headersTimeout = 15000;
server.requestTimeout = 30000;
server.keepAliveTimeout = 5000;
server.maxHeadersCount = 50;
server.maxRequestsPerSocket = 1000;
server.maxConnections = 200;

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, shutting down`);
  const hard = setTimeout(() => {
    console.error('shutdown timed out after 10s, exiting');
    process.exit(1);
  }, 10000);
  hard.unref();
  tracker.stop();
  cpaPolicyLoader.stopWatcher();
  if (cpaSync) cpaSync.stop();
  if (resetRecoveryWatcher) resetRecoveryWatcher.stop();
  if (cpaUsage) cpaUsage.stop();
  server.close(() => {
    try {
      store.checkpoint();
      store.close();
    } catch (e) {
      console.error('shutdown: closing the database failed:', e);
    }
    clearTimeout(hard);
    process.exit(0);
  });
  // Keep-alive sockets would otherwise hold `close` open until they time out.
  server.closeIdleConnections();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

const listenHost = process.env.HOST || '127.0.0.1';
function onServerListening(): void {
  console.log(`FQD server on :${PORT} (data: ${DATA_DIR}, web: ${WEB_DIR})`);
  const startables: Array<{ start(): void }> = [tracker];
  if (cpaSync) startables.push(cpaSync);
  if (resetRecoveryWatcher) startables.push(resetRecoveryWatcher);
  if (cpaUsage) startables.push(cpaUsage);
  for (const svc of startables) svc.start();
}
server.listen(PORT, listenHost, onServerListening);
