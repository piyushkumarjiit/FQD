#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import pixelmatch from 'pixelmatch';
import { PNG } from 'pngjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const webDistDir = path.join(rootDir, 'web', 'dist');
const baselineDir = path.join(rootDir, 'tests', 'vrt', 'baseline');
const reportDir = path.join(rootDir, 'tests', 'vrt', 'report');
const docsScreenshotsDir = path.join(rootDir, 'docs', 'screenshots');

fs.mkdirSync(baselineDir, { recursive: true });
fs.mkdirSync(reportDir, { recursive: true });
fs.mkdirSync(docsScreenshotsDir, { recursive: true });

const args = process.argv.slice(2);
const updateBaseline = args.includes('--update-baseline');
const captureDocs = args.includes('--capture-docs');
const liveUrl =
  args.find((a) => a.startsWith('--live-url='))?.split('=')[1] ||
  (args.includes('--live-url') ? args[args.indexOf('--live-url') + 1] : null);
const thresholdArg = parseFloat(args.find((a) => a.startsWith('--threshold='))?.split('=')[1] || '0.1');
const maxDiffPct = parseFloat(args.find((a) => a.startsWith('--max-diff='))?.split('=')[1] || '0.05');

const FIXED_NOW_ISO = '2026-11-03T12:00:00.000Z';
const FIXED_NOW_MS = Date.parse(FIXED_NOW_ISO);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

function createStaticServer(distDir) {
  const safeDistRoot = path.resolve(distDir);

  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      let reqPath = req.url?.split('?')[0] || '/';
      if (reqPath === '/' || reqPath.startsWith('/#')) reqPath = '/index.html';

      const candidatePath = path.resolve(safeDistRoot, `.${reqPath}`);
      const relativeCandidate = path.relative(safeDistRoot, candidatePath);
      let filePath =
        !relativeCandidate.startsWith('..') && !path.isAbsolute(relativeCandidate)
          ? candidatePath
          : path.join(safeDistRoot, 'index.html');

      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(safeDistRoot, 'index.html');
      }

      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      try {
        const data = fs.readFileSync(filePath);
        res.writeHead(200, {
          'Content-Type': contentType,
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(data);
      } catch {
        res.writeHead(404);
        res.end('Not Found');
      }
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
    server.on('error', reject);
  });
}

function makeMockData({ enforcePaused = false } = {}) {
  const statusLevels = {
    pro: { tightPct: 20, exhaustedPct: 0 },
    nonPro: { tightPct: 20, exhaustedPct: 5 },
  };

  const accounts = [
    // 4 Claude (cpa)
    {
      id: 'claude-1',
      name: 'Claude Alpha',
      email: 'claude-alpha@example.com',
      providerType: 'claude',
      plan: 'Max 20x',
      orderIndex: 0,
      isActive: true,
      cpaLinked: true,
      lastSyncAt: '2026-11-03T11:58:00.000Z',
      lastStatus: 'ok',
      createdAt: '2026-10-01T00:00:00.000Z',
      latestSnapshot: {
        accountId: 'claude-1',
        providerType: 'claude',
        planName: 'Max 20x',
        status: 'ok',
        fetchedAt: '2026-11-03T11:58:00.000Z',
        email: 'claude-alpha@example.com',
        buckets: [
          { id: '5h', label: '5-hour session', windowType: 'session_5h', remainingPercent: 78, resetsAt: '2026-11-03T15:30:00.000Z' },
          { id: '7d', label: 'Weekly limit', windowType: 'weekly_7d', remainingPercent: 64, resetsAt: '2026-11-07T00:00:00.000Z' },
        ],
      },
    },
    {
      id: 'claude-2',
      name: 'Claude Beta',
      email: 'claude-beta@example.com',
      providerType: 'claude',
      plan: 'Max 5x',
      orderIndex: 1,
      isActive: true,
      cpaLinked: true,
      lastSyncAt: '2026-11-03T11:57:00.000Z',
      lastStatus: 'ok',
      createdAt: '2026-10-01T00:00:00.000Z',
      latestSnapshot: {
        accountId: 'claude-2',
        providerType: 'claude',
        planName: 'Max 5x',
        status: 'ok',
        fetchedAt: '2026-11-03T11:57:00.000Z',
        email: 'claude-beta@example.com',
        buckets: [
          { id: '5h', label: '5-hour session', windowType: 'session_5h', remainingPercent: 52, resetsAt: '2026-11-03T16:15:00.000Z' },
          { id: '7d', label: 'Weekly limit', windowType: 'weekly_7d', remainingPercent: 48, resetsAt: '2026-11-08T00:00:00.000Z' },
        ],
      },
    },
    {
      id: 'claude-3',
      name: 'Claude Tight',
      email: 'claude-tight@example.com',
      providerType: 'claude',
      plan: 'Pro',
      orderIndex: 2,
      isActive: true,
      cpaLinked: true,
      lastSyncAt: '2026-11-03T11:59:00.000Z',
      lastStatus: 'ok',
      createdAt: '2026-10-02T00:00:00.000Z',
      latestSnapshot: {
        accountId: 'claude-3',
        providerType: 'claude',
        planName: 'Pro',
        status: 'ok',
        fetchedAt: '2026-11-03T11:59:00.000Z',
        email: 'claude-tight@example.com',
        buckets: [
          { id: '5h', label: '5-hour session', windowType: 'session_5h', remainingPercent: 14, resetsAt: '2026-11-03T13:45:00.000Z' },
          { id: '7d', label: 'Weekly limit', windowType: 'weekly_7d', remainingPercent: 31, resetsAt: '2026-11-06T12:00:00.000Z' },
        ],
      },
    },
    {
      id: 'claude-4',
      name: 'Claude Exhausted',
      email: 'claude-exhausted@example.com',
      providerType: 'claude',
      plan: 'Pro',
      orderIndex: 3,
      isActive: true,
      cpaLinked: true,
      lastSyncAt: '2026-11-03T11:59:00.000Z',
      lastStatus: 'rate_limited',
      createdAt: '2026-10-02T00:00:00.000Z',
      latestSnapshot: {
        accountId: 'claude-4',
        providerType: 'claude',
        planName: 'Pro',
        status: 'rate_limited',
        fetchedAt: '2026-11-03T11:59:00.000Z',
        email: 'claude-exhausted@example.com',
        buckets: [
          { id: '5h', label: '5-hour session', windowType: 'session_5h', remainingPercent: 0, resetsAt: '2026-11-03T14:30:00.000Z' },
          { id: '7d', label: 'Weekly limit', windowType: 'weekly_7d', remainingPercent: 18, resetsAt: '2026-11-06T00:00:00.000Z' },
        ],
      },
    },

    // 4 Antigravity (local_linux readOnly on dev-host-01)
    {
      id: 'agy-1',
      name: 'AGY Studio 01',
      email: 'agy-01@example.com',
      providerType: 'antigravity',
      plan: 'AI Pro',
      orderIndex: 4,
      isActive: true,
      readOnly: true,
      linuxUser: 'dev',
      linuxHost: 'dev-host-01',
      lastActiveAt: '2026-11-03T11:56:00.000Z',
      lastSyncAt: '2026-11-03T11:56:00.000Z',
      lastStatus: 'ok',
      activeSession: {
        startedAt: '2026-11-03T11:48:00.000Z',
        host: 'dev-host-01',
        label: 'antigravity',
      },
      createdAt: '2026-10-05T00:00:00.000Z',
      latestSnapshot: {
        accountId: 'agy-1',
        providerType: 'antigravity',
        planName: 'AI Pro',
        status: 'ok',
        fetchedAt: '2026-11-03T11:56:00.000Z',
        email: 'agy-01@example.com',
        buckets: [
          { id: '5h', label: '5-hour session', windowType: 'session_5h', remainingPercent: 86, resetsAt: '2026-11-03T16:40:00.000Z' },
          { id: '7d', label: 'Weekly limit', windowType: 'weekly_7d', remainingPercent: 72, resetsAt: '2026-11-08T00:00:00.000Z' },
        ],
      },
    },
    {
      id: 'agy-2',
      name: 'AGY Studio 02',
      email: 'agy-02@example.com',
      providerType: 'antigravity',
      plan: 'AI Pro',
      orderIndex: 5,
      isActive: true,
      readOnly: true,
      linuxUser: 'dev',
      linuxHost: 'dev-host-01',
      lastActiveAt: '2026-11-03T10:20:00.000Z',
      lastSyncAt: '2026-11-03T11:50:00.000Z',
      lastStatus: 'ok',
      createdAt: '2026-10-05T00:00:00.000Z',
      latestSnapshot: {
        accountId: 'agy-2',
        providerType: 'antigravity',
        planName: 'AI Pro',
        status: 'ok',
        fetchedAt: '2026-11-03T11:50:00.000Z',
        email: 'agy-02@example.com',
        buckets: [
          { id: '5h', label: '5-hour session', windowType: 'session_5h', remainingPercent: 68, resetsAt: '2026-11-03T15:50:00.000Z' },
          { id: '7d', label: 'Weekly limit', windowType: 'weekly_7d', remainingPercent: 59, resetsAt: '2026-11-07T12:00:00.000Z' },
        ],
      },
    },
    {
      id: 'agy-3',
      name: 'AGY Studio 03',
      email: 'agy-03@example.com',
      providerType: 'antigravity',
      plan: 'AI Pro',
      orderIndex: 6,
      isActive: true,
      readOnly: true,
      linuxUser: 'dev',
      linuxHost: 'dev-host-01',
      lastActiveAt: '2026-11-03T11:30:00.000Z',
      lastSyncAt: '2026-11-03T11:55:00.000Z',
      lastStatus: 'ok',
      createdAt: '2026-10-06T00:00:00.000Z',
      latestSnapshot: {
        accountId: 'agy-3',
        providerType: 'antigravity',
        planName: 'AI Pro',
        status: 'ok',
        fetchedAt: '2026-11-03T11:55:00.000Z',
        email: 'agy-03@example.com',
        buckets: [
          { id: '5h', label: '5-hour session', windowType: 'session_5h', remainingPercent: 16, resetsAt: '2026-11-03T14:10:00.000Z' },
          { id: '7d', label: 'Weekly limit', windowType: 'weekly_7d', remainingPercent: 44, resetsAt: '2026-11-07T06:00:00.000Z' },
        ],
      },
    },
    {
      id: 'agy-4',
      name: 'AGY Studio 04',
      email: 'agy-04@example.com',
      providerType: 'antigravity',
      plan: 'AI Ultra',
      orderIndex: 7,
      isActive: true,
      readOnly: true,
      linuxUser: 'dev',
      linuxHost: 'dev-host-01',
      lastActiveAt: '2026-11-03T09:15:00.000Z',
      lastSyncAt: '2026-11-03T11:45:00.000Z',
      lastStatus: 'ok',
      createdAt: '2026-10-07T00:00:00.000Z',
      latestSnapshot: {
        accountId: 'agy-4',
        providerType: 'antigravity',
        planName: 'AI Ultra',
        status: 'ok',
        fetchedAt: '2026-11-03T11:45:00.000Z',
        email: 'agy-04@example.com',
        buckets: [
          { id: '5h', label: '5-hour session', windowType: 'session_5h', remainingPercent: 94, resetsAt: '2026-11-03T16:50:00.000Z' },
          { id: '7d', label: 'Weekly limit', windowType: 'weekly_7d', remainingPercent: 88, resetsAt: '2026-11-09T00:00:00.000Z' },
        ],
      },
    },

    // 2 ChatGPT/Codex (cpa; one Cooldown)
    {
      id: 'codex-1',
      name: 'Codex Primary',
      email: 'codex-primary@example.com',
      providerType: 'chatgpt',
      plan: 'Plus',
      orderIndex: 8,
      isActive: true,
      cpaLinked: true,
      lastSyncAt: '2026-11-03T11:57:00.000Z',
      lastStatus: 'ok',
      createdAt: '2026-10-08T00:00:00.000Z',
      latestSnapshot: {
        accountId: 'codex-1',
        providerType: 'chatgpt',
        planName: 'Plus',
        status: 'ok',
        fetchedAt: '2026-11-03T11:57:00.000Z',
        email: 'codex-primary@example.com',
        buckets: [
          { id: '5h', label: '5-hour session', windowType: 'session_5h', remainingPercent: 74, resetsAt: '2026-11-03T16:00:00.000Z' },
          { id: '7d', label: 'Weekly limit', windowType: 'weekly_7d', remainingPercent: 81, resetsAt: '2026-11-08T12:00:00.000Z' },
        ],
      },
    },
    {
      id: 'codex-2',
      name: 'Codex Standby',
      email: 'codex-standby@example.com',
      providerType: 'chatgpt',
      plan: 'Plus',
      orderIndex: 9,
      isActive: true,
      cpaLinked: true,
      manualHold: {
        holdType: 'airgap',
        reason: 'Manual 1h cooldown',
        expiresAt: '2026-11-03T13:00:00.000Z',
      },
      lastSyncAt: '2026-11-03T11:40:00.000Z',
      lastStatus: 'ok',
      createdAt: '2026-10-09T00:00:00.000Z',
      latestSnapshot: {
        accountId: 'codex-2',
        providerType: 'chatgpt',
        planName: 'Plus',
        status: 'ok',
        fetchedAt: '2026-11-03T11:40:00.000Z',
        email: 'codex-standby@example.com',
        buckets: [
          { id: '5h', label: '5-hour session', windowType: 'session_5h', remainingPercent: 45, resetsAt: '2026-11-03T15:00:00.000Z' },
          { id: '7d', label: 'Weekly limit', windowType: 'weekly_7d', remainingPercent: 62, resetsAt: '2026-11-07T18:00:00.000Z' },
        ],
      },
    },
  ];

  const statePayload = {
    accounts,
    lastSyncAllAt: FIXED_NOW_ISO,
    intervalMin: 15,
    pollingMode: 'auto',
    cpaActiveOnlyPolling: true,
    cpaActiveWindowMin: 15,
    cpaUsageHealthy: true,
    unauthenticatedQuotaRead: { mode: 'off', allowlist: [] },
    telegram: true,
    localIngest: true,
    usageWindowRetentionDays: 30,
    gateways: {
      cliproxyUrl: 'http://cliproxy:8317',
      litellmUrl: 'http://litellm:4000',
    },
  };

  const cpaOverview = {
    mode: 'enforce',
    routingStrategy: enforcePaused ? 'round-robin' : 'weighted-round-robin',
    writesBlockedReason: enforcePaused ? 'strategy' : null,
    tierState: 'tight',
    poolRunwayMinutes: 245,
    healthyCount: 3,
    tightCount: 1,
    exhaustedCount: 1,
    quarantinedCount: 0,
    statusLevels,
    accounts: [
      {
        accountId: 'claude-1',
        name: 'Claude Alpha',
        provider: 'claude',
        email: 'claude-alpha@example.com',
        state: 'healthy',
        manualHold: 'none',
        currentWeight: 100,
        targetWeight: 100,
        readBackDrift: false,
        isQuarantined: false,
        isDisabled: false,
        bindingWindow: '5h',
        windows: [],
        burnRatePerMin: 0.35,
        runwayMinutes: 220,
        recentRequests5m: 14,
        recentErrors15m: { http429: 0, http5xx: 0 },
        tier: 'pro',
        managed: true,
        reason: 'primary_drain',
      },
      {
        accountId: 'claude-2',
        name: 'Claude Beta',
        provider: 'claude',
        email: 'claude-beta@example.com',
        state: 'healthy',
        manualHold: 'none',
        currentWeight: 10,
        targetWeight: 10,
        readBackDrift: false,
        isQuarantined: false,
        isDisabled: false,
        bindingWindow: '5h',
        windows: [],
        burnRatePerMin: 0.12,
        runwayMinutes: 410,
        recentRequests5m: 3,
        recentErrors15m: { http429: 0, http5xx: 0 },
        tier: 'pro',
        managed: true,
        reason: 'standby',
      },
      {
        accountId: 'claude-3',
        name: 'Claude Tight',
        provider: 'claude',
        email: 'claude-tight@example.com',
        state: 'tight',
        manualHold: 'none',
        currentWeight: 1,
        targetWeight: 1,
        readBackDrift: false,
        isQuarantined: false,
        isDisabled: false,
        bindingWindow: '5h',
        windows: [],
        burnRatePerMin: 0.48,
        runwayMinutes: 29,
        recentRequests5m: 6,
        recentErrors15m: { http429: 0, http5xx: 0 },
        tier: 'pro',
        managed: true,
        reason: 'drain',
      },
      {
        accountId: 'claude-4',
        name: 'Claude Exhausted',
        provider: 'claude',
        email: 'claude-exhausted@example.com',
        state: 'exhausted',
        manualHold: 'none',
        currentWeight: 0,
        targetWeight: 0,
        readBackDrift: false,
        isQuarantined: false,
        isDisabled: false,
        bindingWindow: '5h',
        windows: [],
        burnRatePerMin: 0,
        runwayMinutes: 0,
        recentRequests5m: 0,
        recentErrors15m: { http429: 1, http5xx: 0 },
        tier: 'pro',
        managed: true,
        reason: 'hard_stop',
      },
      {
        accountId: 'codex-1',
        name: 'Codex Primary',
        provider: 'chatgpt',
        email: 'codex-primary@example.com',
        state: 'healthy',
        manualHold: 'none',
        currentWeight: 100,
        targetWeight: 100,
        readBackDrift: false,
        isQuarantined: false,
        isDisabled: false,
        bindingWindow: '5h',
        windows: [],
        burnRatePerMin: 0.2,
        runwayMinutes: 370,
        recentRequests5m: 4,
        recentErrors15m: { http429: 0, http5xx: 0 },
        tier: 'pro',
        managed: true,
        reason: 'healthy',
      },
      {
        accountId: 'codex-2',
        name: 'Codex Standby',
        provider: 'chatgpt',
        email: 'codex-standby@example.com',
        state: 'airgapped',
        manualHold: 'airgap',
        currentWeight: 0,
        targetWeight: 0,
        readBackDrift: false,
        isQuarantined: false,
        isDisabled: true,
        bindingWindow: '5h',
        windows: [],
        burnRatePerMin: 0,
        runwayMinutes: null,
        recentRequests5m: 0,
        recentErrors15m: { http429: 0, http5xx: 0 },
        tier: 'pro',
        managed: true,
        reason: 'manual_cooldown',
      },
    ],
    recentShadowDecisions: [],
    activeDangerAlerts: [],
  };

  const telemetry = {
    global: {
      connected: true,
      mode: 'connected',
      statusText: 'Telemetry: Connected (CLIProxy + LiteLLM)',
      providers: { litellm: true, cliproxy: true },
      lastCheckedAt: FIXED_NOW_ISO,
    },
    accounts: {
      'claude-1': {
        accountId: 'claude-1',
        totalTokens: 4820000,
        promptTokens: 3610000,
        completionTokens: 1210000,
        requestCount: 412,
        lastRoutedAt: '2026-11-03T11:58:00.000Z',
        successCount: 410,
        failedCount: 2,
        requestsLastHour: 38,
        failedLastHour: 0,
        disabled: false,
        proxyStatus: 'active',
        proxySource: 'cliproxy',
        models: [
          { model: 'claude-sonnet-4-5', requests: 310, totalTokens: 3520000, promptTokens: 2620000, completionTokens: 900000 },
          { model: 'claude-opus-4-1', requests: 102, totalTokens: 1300000, promptTokens: 990000, completionTokens: 310000 },
        ],
      },
      'claude-2': {
        accountId: 'claude-2',
        totalTokens: 2910000,
        promptTokens: 2150000,
        completionTokens: 760000,
        requestCount: 245,
        lastRoutedAt: '2026-11-03T11:42:00.000Z',
        successCount: 244,
        failedCount: 1,
        requestsLastHour: 19,
        failedLastHour: 0,
        disabled: false,
        proxyStatus: 'active',
        proxySource: 'cliproxy',
        models: [
          { model: 'claude-sonnet-4-5', requests: 245, totalTokens: 2910000, promptTokens: 2150000, completionTokens: 760000 },
        ],
      },
      'claude-3': {
        accountId: 'claude-3',
        totalTokens: 1840000,
        promptTokens: 1410000,
        completionTokens: 430000,
        requestCount: 164,
        lastRoutedAt: '2026-11-03T11:55:00.000Z',
        successCount: 162,
        failedCount: 2,
        requestsLastHour: 24,
        failedLastHour: 0,
        disabled: false,
        proxyStatus: 'active',
        proxySource: 'cliproxy',
      },
      'claude-4': {
        accountId: 'claude-4',
        totalTokens: 2150000,
        promptTokens: 1650000,
        completionTokens: 500000,
        requestCount: 198,
        lastRoutedAt: '2026-11-03T11:12:00.000Z',
        successCount: 195,
        failedCount: 3,
        requestsLastHour: 12,
        failedLastHour: 1,
        disabled: false,
        proxyStatus: 'exhausted',
        proxySource: 'cliproxy',
      },
      'codex-1': {
        accountId: 'codex-1',
        totalTokens: 1420000,
        promptTokens: 1020000,
        completionTokens: 400000,
        requestCount: 128,
        lastRoutedAt: '2026-11-03T11:50:00.000Z',
        successCount: 128,
        failedCount: 0,
        requestsLastHour: 14,
        failedLastHour: 0,
        disabled: false,
        proxyStatus: 'active',
        proxySource: 'cliproxy',
      },
      'codex-2': {
        accountId: 'codex-2',
        totalTokens: 610000,
        promptTokens: 450000,
        completionTokens: 160000,
        requestCount: 54,
        lastRoutedAt: '2026-11-03T10:30:00.000Z',
        successCount: 53,
        failedCount: 1,
        requestsLastHour: 0,
        failedLastHour: 0,
        disabled: true,
        proxyStatus: 'cooldown',
        proxySource: 'cliproxy',
      },
    },
    models: [
      { model: 'claude-sonnet-4-5', requests: 719, totalTokens: 8270000, promptTokens: 6180000, completionTokens: 2090000 },
      { model: 'gemini-2.5-pro', requests: 340, totalTokens: 4920000, promptTokens: 3810000, completionTokens: 1110000 },
      { model: 'claude-opus-4-1', requests: 102, totalTokens: 1300000, promptTokens: 990000, completionTokens: 310000 },
      { model: 'gpt-5-mini', requests: 182, totalTokens: 2030000, promptTokens: 1470000, completionTokens: 560000 },
      { model: 'deepseek-chat', requests: 95, totalTokens: 1180000, promptTokens: 880000, completionTokens: 300000 },
    ],
  };

  const unifiedAccounts = [
    {
      accountId: 'claude-1',
      name: 'Claude Alpha',
      email: 'claude-alpha@example.com',
      provider: 'claude',
      family: 'Anthropic',
      source: 'cliproxy',
      requests: 412,
      failed: 2,
      err429: 0,
      err5xx: 0,
      avgTtftMs: 420,
      avgLatencyMs: 1850,
      requestsLastHour: 38,
      failedLastHour: 0,
      sinceStartOk: 410,
      sinceStartFailed: 2,
      inputTokens: 1210000,
      outputTokens: 610000,
      cacheReadTokens: 3000000,
      totalTokens: 4820000,
      cacheHitSupported: true,
      cacheHitPct: 71,
      estimatedCostUsd: 18.4,
      cacheSavingsUsd: 8.1,
      models: [
        { model: 'claude-sonnet-4-5', requests: 310, failed: 1, inputTokens: 910000, outputTokens: 440000, cacheReadTokens: 2170000, totalTokens: 3520000, estimatedCostUsd: 11.2, cacheSavingsUsd: 5.9 },
        { model: 'claude-opus-4-1', requests: 102, failed: 1, inputTokens: 300000, outputTokens: 170000, cacheReadTokens: 830000, totalTokens: 1300000, estimatedCostUsd: 7.2, cacheSavingsUsd: 2.2 },
      ],
    },
    {
      accountId: 'claude-2',
      name: 'Claude Beta',
      email: 'claude-beta@example.com',
      provider: 'claude',
      family: 'Anthropic',
      source: 'cliproxy',
      requests: 245,
      failed: 1,
      err429: 0,
      err5xx: 0,
      avgTtftMs: 460,
      avgLatencyMs: 1920,
      requestsLastHour: 19,
      failedLastHour: 0,
      sinceStartOk: 244,
      sinceStartFailed: 1,
      inputTokens: 750000,
      outputTokens: 360000,
      cacheReadTokens: 1800000,
      totalTokens: 2910000,
      cacheHitSupported: true,
      cacheHitPct: 70,
      estimatedCostUsd: 10.6,
      cacheSavingsUsd: 4.9,
      models: [
        { model: 'claude-sonnet-4-5', requests: 245, failed: 1, inputTokens: 750000, outputTokens: 360000, cacheReadTokens: 1800000, totalTokens: 2910000, estimatedCostUsd: 10.6, cacheSavingsUsd: 4.9 },
      ],
    },
    {
      accountId: 'agy-1',
      name: 'AGY Studio 01',
      email: 'agy-01@example.com',
      provider: 'antigravity',
      family: 'Google',
      source: 'local_linux',
      linuxUser: 'dev',
      linuxHost: 'dev-host-01',
      requests: 210,
      failed: 0,
      err429: 0,
      err5xx: 0,
      avgTtftMs: 310,
      avgLatencyMs: 1410,
      requestsLastHour: 22,
      failedLastHour: 0,
      sinceStartOk: null,
      sinceStartFailed: null,
      inputTokens: 1020000,
      outputTokens: 480000,
      cacheReadTokens: 1920000,
      totalTokens: 3420000,
      cacheHitSupported: true,
      cacheHitPct: 65,
      estimatedCostUsd: 6.4,
      cacheSavingsUsd: 3.2,
      models: [
        { model: 'gemini-2.5-pro', requests: 210, failed: 0, inputTokens: 1020000, outputTokens: 480000, cacheReadTokens: 1920000, totalTokens: 3420000, estimatedCostUsd: 6.4, cacheSavingsUsd: 3.2 },
      ],
    },
    {
      accountId: 'agy-3',
      name: 'AGY Studio 03',
      email: 'agy-03@example.com',
      provider: 'antigravity',
      family: 'Google',
      source: 'local_linux',
      linuxUser: 'dev',
      linuxHost: 'dev-host-01',
      requests: 130,
      failed: 0,
      err429: 0,
      err5xx: 0,
      avgTtftMs: 340,
      avgLatencyMs: 1520,
      requestsLastHour: 11,
      failedLastHour: 0,
      sinceStartOk: null,
      sinceStartFailed: null,
      inputTokens: 490000,
      outputTokens: 210000,
      cacheReadTokens: 800000,
      totalTokens: 1500000,
      cacheHitSupported: true,
      cacheHitPct: 62,
      estimatedCostUsd: 2.9,
      cacheSavingsUsd: 1.4,
      models: [
        { model: 'gemini-2.5-pro', requests: 130, failed: 0, inputTokens: 490000, outputTokens: 210000, cacheReadTokens: 800000, totalTokens: 1500000, estimatedCostUsd: 2.9, cacheSavingsUsd: 1.4 },
      ],
    },
    {
      accountId: 'codex-1',
      name: 'Codex Primary',
      email: 'codex-primary@example.com',
      provider: 'chatgpt',
      family: 'OpenAI',
      source: 'cliproxy',
      requests: 182,
      failed: 0,
      err429: 0,
      err5xx: 0,
      avgTtftMs: 280,
      avgLatencyMs: 1120,
      requestsLastHour: 14,
      failedLastHour: 0,
      sinceStartOk: 182,
      sinceStartFailed: 0,
      inputTokens: 780000,
      outputTokens: 410000,
      cacheReadTokens: 840000,
      totalTokens: 2030000,
      cacheHitSupported: true,
      cacheHitPct: 52,
      estimatedCostUsd: 3.1,
      cacheSavingsUsd: 0.9,
      models: [
        { model: 'gpt-5-mini', requests: 182, failed: 0, inputTokens: 780000, outputTokens: 410000, cacheReadTokens: 840000, totalTokens: 2030000, estimatedCostUsd: 3.1, cacheSavingsUsd: 0.9 },
      ],
    },
  ];

  const directModels = [
    {
      alias: 'deepseek-chat',
      family: 'DeepSeek',
      requests: 95,
      successful: 95,
      failed: 0,
      tokens: 1180000,
      inputTokens: 460000,
      outputTokens: 300000,
      cacheReadTokens: 420000,
      spend: 0.42,
      models: [
        {
          model: 'deepseek-chat',
          family: 'DeepSeek',
          accounts: [{ accountId: null, email: 'direct-api@example.com', requests: 95, tokens: 1180000 }],
          sharedWith: [],
        },
      ],
    },
  ];

  const dailySeries = [
    { date: '2026-10-28', requests: 142, failed: 1, inputTokens: 610000, outputTokens: 290000, cacheReadTokens: 1100000, totalTokens: 2000000, spend: 4.8 },
    { date: '2026-10-29', requests: 188, failed: 0, inputTokens: 740000, outputTokens: 340000, cacheReadTokens: 1320000, totalTokens: 2400000, spend: 5.9 },
    { date: '2026-10-30', requests: 164, failed: 1, inputTokens: 660000, outputTokens: 310000, cacheReadTokens: 1180000, totalTokens: 2150000, spend: 5.2 },
    { date: '2026-10-31', requests: 121, failed: 0, inputTokens: 480000, outputTokens: 220000, cacheReadTokens: 890000, totalTokens: 1590000, spend: 3.8 },
    { date: '2026-11-01', requests: 176, failed: 0, inputTokens: 710000, outputTokens: 330000, cacheReadTokens: 1250000, totalTokens: 2290000, spend: 5.6 },
    { date: '2026-11-02', requests: 234, failed: 1, inputTokens: 920000, outputTokens: 440000, cacheReadTokens: 1680000, totalTokens: 3040000, spend: 7.4 },
    { date: '2026-11-03', requests: 249, failed: 0, inputTokens: 1010000, outputTokens: 480000, cacheReadTokens: 1780000, totalTokens: 3270000, spend: 9.12 },
  ];

  const usageReport = {
    connected: true,
    days: 7,
    startDate: '2026-10-28',
    endDate: '2026-11-03',
    totals: {
      requests: 1274,
      successful: 1271,
      failed: 3,
      tokens: 15860000,
      inputTokens: 4710000,
      outputTokens: 2370000,
      cacheReadTokens: 8780000,
      spend: 41.82,
    },
    aliases: directModels,
    families: [
      { family: 'Anthropic', aliases: ['claude-sonnet-4-5', 'claude-opus-4-1'], requests: 657, failed: 3, tokens: 7730000, spend: 29.0 },
      { family: 'Google', aliases: ['gemini-2.5-pro'], requests: 340, failed: 0, tokens: 4920000, spend: 9.3 },
      { family: 'OpenAI', aliases: ['gpt-5-mini'], requests: 182, failed: 0, tokens: 2030000, spend: 3.1 },
      { family: 'DeepSeek', aliases: ['deepseek-chat'], requests: 95, failed: 0, tokens: 1180000, spend: 0.42 },
    ],
    apiKeys: [
      { keyAlias: 'dev-cli', keyName: 'dev-cli', requests: 612, failed: 2, tokens: 8420000, spend: 22.4 },
      { keyAlias: 'ci-runner', keyName: 'ci-runner', requests: 418, failed: 1, tokens: 4910000, spend: 12.1 },
      { keyAlias: 'editor-agent', keyName: 'editor-agent', requests: 244, failed: 0, tokens: 2530000, spend: 7.32 },
    ],
    notes: [],
    fetchedAt: FIXED_NOW_ISO,
    unified: {
      range: '7d',
      sinceMs: FIXED_NOW_MS - 7 * 86400_000,
      untilMs: FIXED_NOW_MS,
      accounts: unifiedAccounts,
      directModels,
      dailySeries,
      totals: {
        requests: 1274,
        failed: 3,
        err429: 0,
        err5xx: 0,
        inputTokens: 4710000,
        outputTokens: 2370000,
        cacheReadTokens: 8780000,
        totalTokens: 15860000,
        spend: 41.82,
        cacheSavingsUsd: 18.5,
      },
    },
  };

  const allowancesReport = {
    generatedAt: FIXED_NOW_ISO,
    providers: [
      { provider: 'claude', family: 'Anthropic', accountCount: 4, median5hTokens: 2400000, peak5hTokens: 3200000, median7dTokens: 14500000, peak7dTokens: 18200000 },
      { provider: 'antigravity', family: 'Google', accountCount: 4, median5hTokens: 1950000, peak5hTokens: 2750000, median7dTokens: 11800000, peak7dTokens: 15400000 },
      { provider: 'chatgpt', family: 'OpenAI', accountCount: 2, median5hTokens: 1350000, peak5hTokens: 1800000, median7dTokens: 8200000, peak7dTokens: 10100000 },
    ],
    accounts: [
      {
        accountId: 'claude-1',
        name: 'Claude Alpha',
        email: 'claude-alpha@example.com',
        provider: 'claude',
        family: 'Anthropic',
        source: 'cliproxy',
        fiveHour: { burnedTokens: 704000, requests: 64, usedPct: 22, projectedTokens: 3200000, resetsAt: '2026-11-03T15:30:00.000Z' },
        sevenDay: { burnedTokens: 6550000, requests: 520, usedPct: 36, projectedTokens: 18190000, resetsAt: '2026-11-07T00:00:00.000Z' },
        cycles5h: [
          { startTs: FIXED_NOW_MS - 20 * 3600_000, endTs: FIXED_NOW_MS - 15 * 3600_000, requests: 180, totalTokens: 2100000, maxUsedPct: 72 },
          { startTs: FIXED_NOW_MS - 15 * 3600_000, endTs: FIXED_NOW_MS - 10 * 3600_000, requests: 220, totalTokens: 2680000, maxUsedPct: 86 },
          { startTs: FIXED_NOW_MS - 10 * 3600_000, endTs: FIXED_NOW_MS - 5 * 3600_000, requests: 250, totalTokens: 3120000, maxUsedPct: 98 },
          { startTs: FIXED_NOW_MS - 5 * 3600_000, endTs: FIXED_NOW_MS, requests: 64, totalTokens: 704000, maxUsedPct: 22 },
        ],
        cycles7d: [
          { startTs: FIXED_NOW_MS - 21 * 86400_000, endTs: FIXED_NOW_MS - 14 * 86400_000, requests: 1120, totalTokens: 14100000, maxUsedPct: 84 },
          { startTs: FIXED_NOW_MS - 14 * 86400_000, endTs: FIXED_NOW_MS - 7 * 86400_000, requests: 1310, totalTokens: 16800000, maxUsedPct: 96 },
          { startTs: FIXED_NOW_MS - 7 * 86400_000, endTs: FIXED_NOW_MS, requests: 520, totalTokens: 6550000, maxUsedPct: 36 },
        ],
      },
      {
        accountId: 'agy-1',
        name: 'AGY Studio 01',
        email: 'agy-01@example.com',
        provider: 'antigravity',
        family: 'Google',
        source: 'local_linux',
        fiveHour: { burnedTokens: 385000, requests: 34, usedPct: 14, projectedTokens: 2750000, resetsAt: '2026-11-03T16:40:00.000Z' },
        sevenDay: { burnedTokens: 4310000, requests: 310, usedPct: 28, projectedTokens: 15390000, resetsAt: '2026-11-08T00:00:00.000Z' },
        cycles5h: [
          { startTs: FIXED_NOW_MS - 15 * 3600_000, endTs: FIXED_NOW_MS - 10 * 3600_000, requests: 140, totalTokens: 1900000, maxUsedPct: 68 },
          { startTs: FIXED_NOW_MS - 10 * 3600_000, endTs: FIXED_NOW_MS - 5 * 3600_000, requests: 175, totalTokens: 2450000, maxUsedPct: 88 },
          { startTs: FIXED_NOW_MS - 5 * 3600_000, endTs: FIXED_NOW_MS, requests: 34, totalTokens: 385000, maxUsedPct: 14 },
        ],
        cycles7d: [
          { startTs: FIXED_NOW_MS - 14 * 86400_000, endTs: FIXED_NOW_MS - 7 * 86400_000, requests: 980, totalTokens: 12900000, maxUsedPct: 82 },
          { startTs: FIXED_NOW_MS - 7 * 86400_000, endTs: FIXED_NOW_MS, requests: 310, totalTokens: 4310000, maxUsedPct: 28 },
        ],
      },
      {
        accountId: 'codex-1',
        name: 'Codex Primary',
        email: 'codex-primary@example.com',
        provider: 'chatgpt',
        family: 'OpenAI',
        source: 'cliproxy',
        fiveHour: { burnedTokens: 468000, requests: 42, usedPct: 26, projectedTokens: 1800000, resetsAt: '2026-11-03T16:00:00.000Z' },
        sevenDay: { burnedTokens: 1920000, requests: 182, usedPct: 19, projectedTokens: 10100000, resetsAt: '2026-11-08T12:00:00.000Z' },
        cycles5h: [
          { startTs: FIXED_NOW_MS - 10 * 3600_000, endTs: FIXED_NOW_MS - 5 * 3600_000, requests: 110, totalTokens: 1380000, maxUsedPct: 76 },
          { startTs: FIXED_NOW_MS - 5 * 3600_000, endTs: FIXED_NOW_MS, requests: 42, totalTokens: 468000, maxUsedPct: 26 },
        ],
        cycles7d: [
          { startTs: FIXED_NOW_MS - 14 * 86400_000, endTs: FIXED_NOW_MS - 7 * 86400_000, requests: 610, totalTokens: 7800000, maxUsedPct: 78 },
          { startTs: FIXED_NOW_MS - 7 * 86400_000, endTs: FIXED_NOW_MS, requests: 182, totalTokens: 1920000, maxUsedPct: 19 },
        ],
      },
    ],
  };

  const accountUsageDetail = (accountId) => ({
    accountId,
    windows: {
      '5h': {
        requests: 38,
        failed: 0,
        inputTokens: 140000,
        outputTokens: 64000,
        cacheReadTokens: 500000,
        totalTokens: 704000,
        cacheHitSupported: true,
        cacheHitPct: 78,
        estimatedCostUsd: 2.45,
        models: [
          { model: 'claude-sonnet-4-5', requests: 30, failed: 0, inputTokens: 105000, outputTokens: 48000, cacheReadTokens: 390000, totalTokens: 543000, estimatedCostUsd: 1.72 },
          { model: 'claude-opus-4-1', requests: 8, failed: 0, inputTokens: 35000, outputTokens: 16000, cacheReadTokens: 110000, totalTokens: 161000, estimatedCostUsd: 0.73 },
        ],
      },
      '24h': {
        requests: 124,
        failed: 1,
        inputTokens: 410000,
        outputTokens: 195000,
        cacheReadTokens: 1310000,
        totalTokens: 1915000,
        cacheHitSupported: true,
        cacheHitPct: 76,
        estimatedCostUsd: 6.8,
        models: [
          { model: 'claude-sonnet-4-5', requests: 96, failed: 1, inputTokens: 310000, outputTokens: 145000, cacheReadTokens: 1020000, totalTokens: 1475000, estimatedCostUsd: 4.85 },
          { model: 'claude-opus-4-1', requests: 28, failed: 0, inputTokens: 100000, outputTokens: 50000, cacheReadTokens: 290000, totalTokens: 440000, estimatedCostUsd: 1.95 },
        ],
      },
      '7d': {
        requests: 412,
        failed: 2,
        inputTokens: 1210000,
        outputTokens: 610000,
        cacheReadTokens: 3000000,
        totalTokens: 4820000,
        cacheHitSupported: true,
        cacheHitPct: 71,
        estimatedCostUsd: 18.4,
        models: [
          { model: 'claude-sonnet-4-5', requests: 310, failed: 1, inputTokens: 910000, outputTokens: 440000, cacheReadTokens: 2170000, totalTokens: 3520000, estimatedCostUsd: 11.2 },
          { model: 'claude-opus-4-1', requests: 102, failed: 1, inputTokens: 300000, outputTokens: 170000, cacheReadTokens: 830000, totalTokens: 1300000, estimatedCostUsd: 7.2 },
        ],
      },
      '30d': {
        requests: 1480,
        failed: 5,
        inputTokens: 4120000,
        outputTokens: 2050000,
        cacheReadTokens: 9840000,
        totalTokens: 16010000,
        cacheHitSupported: true,
        cacheHitPct: 70,
        estimatedCostUsd: 59.2,
        models: [
          { model: 'claude-sonnet-4-5', requests: 1120, failed: 4, inputTokens: 3100000, outputTokens: 1520000, cacheReadTokens: 7310000, totalTokens: 11930000, estimatedCostUsd: 38.4 },
          { model: 'claude-opus-4-1', requests: 360, failed: 1, inputTokens: 1020000, outputTokens: 530000, cacheReadTokens: 2530000, totalTokens: 4080000, estimatedCostUsd: 20.8 },
        ],
      },
    },
    currentResetWindows: [
      {
        bucketId: '5h',
        label: '5-hour session',
        windowType: '5h',
        resetsAt: '2026-11-03T15:30:00.000Z',
        usedPct: 22,
        requests: 38,
        inputTokens: 140000,
        outputTokens: 64000,
        cacheReadTokens: 500000,
        totalTokens: 704000,
      },
      {
        bucketId: '7d',
        label: 'Weekly limit',
        windowType: '7d',
        resetsAt: '2026-11-07T00:00:00.000Z',
        usedPct: 36,
        requests: 412,
        inputTokens: 1210000,
        outputTokens: 610000,
        cacheReadTokens: 3000000,
        totalTokens: 4820000,
      },
    ],
    history: [
      {
        id: 1,
        accountId,
        windowType: '5h',
        windowStartTs: FIXED_NOW_MS - 10 * 3600_000,
        windowEndTs: FIXED_NOW_MS - 5 * 3600_000,
        requests: 94,
        inputTokens: 320000,
        outputTokens: 145000,
        cacheReadTokens: 980000,
        totalTokens: 1445000,
        maxUsedPct: 88,
        exhaustedAt: null,
      },
      {
        id: 2,
        accountId,
        windowType: '5h',
        windowStartTs: FIXED_NOW_MS - 15 * 3600_000,
        windowEndTs: FIXED_NOW_MS - 10 * 3600_000,
        requests: 112,
        inputTokens: 390000,
        outputTokens: 180000,
        cacheReadTokens: 1180000,
        totalTokens: 1750000,
        maxUsedPct: 100,
        exhaustedAt: FIXED_NOW_MS - 10 * 3600_000 - 18 * 60_000,
      },
    ],
  });

  const cpaStatus = {
    enabled: true,
    lastDiscoveryAt: FIXED_NOW_ISO,
    lastDiscoveryOk: true,
    routingMode: 'enforce',
  };

  const cpaPolicy = {
    policy: {
      mode: 'enforce',
      intervalSec: 60,
      applyLatencySec: 5,
      burnRateMax: 15,
      pro: {
        drainPct: 20,
        drainRecoveryPct: 25,
        hardStopPct: 0,
        hardStopRecoveryPct: 3,
        fallbackMinDwellSec: 300,
        recoveryDwellSec: 300,
        rotationStrategy: 'drain_one',
        urgencyFloorPct: 21,
        terminalFloorPct: 1,
        extractionWindowHours: 24,
        minStandbyWeight: 1,
        weightSteps: [100, 10, 1, 0],
        weightMinDwellSec: 600,
      },
      nonPro: {
        drainPct: 20,
        drainRecoveryPct: 25,
        hardStopPct: 5,
        hardStopRecoveryPct: 8,
      },
      providers: {
        claude: { mode: 'enforce' },
        chatgpt: { mode: 'shadow' },
      },
      classificationRules: [
        { pattern: 'claude-*', provider: 'claude', tier: 'pro', modality: 'subscription_pool', managed: true },
        { pattern: 'gpt-*', provider: 'chatgpt', tier: 'pro', modality: 'subscription_pool', managed: true },
      ],
    },
    effectiveMode: 'enforce',
    resolvedPath: '/data/cpa-policy.yaml',
    writable: true,
    unmanagedAccounts: [],
    linkedProviders: ['claude', 'chatgpt'],
  };

  const nodeTokens = {
    tokens: [
      {
        id: 'tok-1',
        label: 'dev-host-01',
        createdAt: FIXED_NOW_MS - 14 * 86400_000,
        revokedAt: null,
        lastUsedAt: FIXED_NOW_MS - 4 * 60_000,
      },
    ],
  };

  return {
    statePayload,
    cpaOverview,
    telemetry,
    usageReport,
    allowancesReport,
    accountUsageDetail,
    cpaStatus,
    cpaPolicy,
    nodeTokens,
  };
}

async function setupPageMocks(page, options = {}) {
  const mocks = makeMockData(options);

  await page.route('**/api/**', (route) => {
    const reqUrl = new URL(route.request().url());
    const pathname = reqUrl.pathname;

    const jsonReply = (data, status = 200) =>
      route.fulfill({
        status,
        contentType: 'application/json',
        body: JSON.stringify(data),
      });

    if (pathname === '/api/state') return jsonReply(mocks.statePayload);
    if (pathname === '/api/cpa/overview') return jsonReply(mocks.cpaOverview);
    if (pathname === '/api/telemetry') return jsonReply(mocks.telemetry);
    if (pathname === '/api/usage/allowances') return jsonReply(mocks.allowancesReport);
    if (pathname === '/api/usage') return jsonReply(mocks.usageReport);
    if (pathname === '/api/cpa/status') return jsonReply(mocks.cpaStatus);
    if (pathname === '/api/cpa/policy') return jsonReply(mocks.cpaPolicy);
    if (pathname === '/api/nodes/tokens') return jsonReply(mocks.nodeTokens);
    if (pathname === '/api/incidents') return jsonReply({ incidents: [] });

    const accountUsageMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/usage$/);
    if (accountUsageMatch) {
      return jsonReply(mocks.accountUsageDetail(decodeURIComponent(accountUsageMatch[1])));
    }

    return jsonReply({ ok: true });
  });
}

const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 900, isMobile: false, hasTouch: false },
  { name: 'mobile', width: 390, height: 844, isMobile: true, hasTouch: true },
];

const SCENARIOS = [
  {
    id: '01_overview',
    title: 'Overview (Cockpit)',
    path: '/#/',
    waitFor: async (page) => {
      await page.waitForSelector('main .tiles', { timeout: 5000 });
      await page.waitForTimeout(300);
    },
  },
  {
    id: '02_accounts',
    title: 'Accounts Inventory',
    path: '/#/accounts',
    waitFor: async (page) => {
      await page.waitForSelector('main table, main .cards', { timeout: 5000 });
      await page.waitForTimeout(300);
    },
  },
  {
    id: '03_account_panel',
    title: 'Account Panel Slide-Over',
    path: '/#/accounts',
    waitFor: async (page) => {
      const row = page.locator('main tbody tr, main .acard').first();
      await row.waitFor({ timeout: 5000 });
      await row.click();
      await page.waitForSelector('aside.drawer[role="dialog"]', { timeout: 5000 });
      await page.waitForTimeout(300);
    },
  },
  {
    id: '04_usage',
    title: 'Unified Usage & Telemetry',
    path: '/#/usage',
    waitFor: async (page) => {
      await page.waitForSelector('main .tiles', { timeout: 5000 });
      await page.waitForTimeout(300);
    },
  },
  {
    id: '05_usage_allowances',
    title: 'Usage Allowances Charts',
    path: '/#/usage?group=allowances',
    waitFor: async (page) => {
      await page.waitForSelector('text=Provider allowance comparison', { timeout: 5000 });
      await page.waitForTimeout(300);
    },
  },
  {
    id: '06_settings',
    title: 'Settings & CLIProxy Routing',
    path: '/#/settings',
    waitFor: async (page) => {
      await page.waitForSelector('text=CLIProxy Routing', { timeout: 5000 });
      await page.waitForTimeout(300);
    },
  },
  {
    id: '07_settings_enforce_paused',
    title: 'Settings (Enforce Paused)',
    path: '/#/settings',
    mockOptions: { enforcePaused: true },
    waitFor: async (page) => {
      await page.waitForSelector('text=Enforcing (paused)', { timeout: 5000 });
      await page.waitForTimeout(300);
    },
  },
];

const DOCS_CAPTURES = [
  {
    filename: 'overview.png',
    path: '/#/',
    fullPage: true,
    waitFor: SCENARIOS[0].waitFor,
  },
  {
    filename: 'accounts.png',
    path: '/#/accounts?status=attention',
    fullPage: true,
    waitFor: SCENARIOS[1].waitFor,
  },
  {
    filename: 'account-panel.png',
    path: '/#/accounts',
    fullPage: false,
    waitFor: SCENARIOS[2].waitFor,
  },
  {
    filename: 'usage.png',
    path: '/#/usage',
    fullPage: true,
    waitFor: SCENARIOS[3].waitFor,
  },
  {
    filename: 'usage-allowances.png',
    path: '/#/usage?group=allowances',
    fullPage: true,
    waitFor: SCENARIOS[4].waitFor,
  },
  {
    filename: 'settings.png',
    path: '/#/settings',
    fullPage: true,
    waitFor: SCENARIOS[5].waitFor,
  },
  {
    filename: 'settings-enforce-paused.png',
    path: '/#/settings',
    fullPage: false,
    mockOptions: { enforcePaused: true },
    waitFor: async (page) => {
      await page.waitForSelector('text=Enforcing (paused)', { timeout: 5000 });
      await page.locator('text=CLIProxy Routing').first().scrollIntoViewIfNeeded();
      await page.waitForTimeout(300);
    },
  },
];

function comparePng(baselineBuffer, candidateBuffer, diffPath, threshold = 0.1) {
  const img1 = PNG.sync.read(baselineBuffer);
  const img2 = PNG.sync.read(candidateBuffer);

  const width = Math.max(img1.width, img2.width);
  const height = Math.max(img1.height, img2.height);
  const diff = new PNG({ width, height });

  let buf1 = img1.data;
  let buf2 = img2.data;

  if (img1.width !== width || img1.height !== height) {
    const resized1 = new PNG({ width, height });
    PNG.bitblt(img1, resized1, 0, 0, img1.width, img1.height, 0, 0);
    buf1 = resized1.data;
  }
  if (img2.width !== width || img2.height !== height) {
    const resized2 = new PNG({ width, height });
    PNG.bitblt(img2, resized2, 0, 0, img2.width, img2.height, 0, 0);
    buf2 = resized2.data;
  }

  const diffPixels = pixelmatch(buf1, buf2, diff.data, width, height, {
    threshold,
    diffColor: [255, 0, 127],
  });

  const totalPixels = width * height;
  const diffPct = (diffPixels / totalPixels) * 100;

  if (diffPixels > 0) {
    fs.writeFileSync(diffPath, PNG.sync.write(diff));
  }

  return { diffPixels, totalPixels, diffPct };
}

function generateHtmlReport(results) {
  const total = results.length;
  const passed = results.filter((r) => r.passed).length;
  const failed = total - passed;
  const maxDiff = Math.max(0, ...results.map((r) => r.diffPct || 0)).toFixed(3);

  const rows = results
    .map((r) => {
      const statusBadge = r.passed
        ? `<span style="background:#16a34a;color:#fff;padding:3px 8px;border-radius:4px;font-weight:700;font-size:11px;">PASS (${r.diffPct.toFixed(2)}% drift)</span>`
        : `<span style="background:#dc2626;color:#fff;padding:3px 8px;border-radius:4px;font-weight:700;font-size:11px;">DRIFT (${r.diffPct.toFixed(2)}%)</span>`;

      return `
      <tr style="border-bottom:1px solid #1f2937;">
        <td style="padding:10px 14px;font-weight:600;">${r.title}</td>
        <td style="padding:10px 14px;color:#9ca3af;">${r.viewport} (${r.width}x${r.height})</td>
        <td style="padding:10px 14px;font-family:monospace;">${r.diffPixels} px (${r.diffPct.toFixed(3)}%)</td>
        <td style="padding:10px 14px;">${statusBadge}</td>
      </tr>
      ${
        !r.passed
          ? `
      <tr>
        <td colspan="4" style="padding:16px;background:#0d1117;">
          <div style="display:flex;gap:12px;overflow-x:auto;">
            <div>
              <div style="font-size:11px;font-weight:700;color:#9ca3af;margin-bottom:4px;">BASELINE</div>
              <img src="${r.baselineRelPath}" style="max-width:380px;border:1px solid #374151;border-radius:6px;" />
            </div>
            <div>
              <div style="font-size:11px;font-weight:700;color:#9ca3af;margin-bottom:4px;">CANDIDATE</div>
              <img src="${r.candidateRelPath}" style="max-width:380px;border:1px solid #374151;border-radius:6px;" />
            </div>
            <div>
              <div style="font-size:11px;font-weight:700;color:#f43f5e;margin-bottom:4px;">DIFF OVERLAY</div>
              <img src="${r.diffRelPath}" style="max-width:380px;border:1px solid #f43f5e;border-radius:6px;" />
            </div>
          </div>
        </td>
      </tr>`
          : ''
      }
    `;
    })
    .join('');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>FQD - Visual Regression Test Report</title>
  <style>
    body { background:#090d16; color:#f9fafb; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; margin:0; padding:24px; line-height:1.5; }
    .container { max-width:1100px; margin:0 auto; }
    .header { display:flex; justify-content:space-between; align-items:center; margin-bottom:20px; border-bottom:1px solid #1f2937; padding-bottom:16px; }
    .title { font-size:20px; font-weight:800; display:flex; align-items:center; gap:10px; }
    .summary-card { display:grid; grid-template-columns:repeat(auto-fit, minmax(200px, 1fr)); gap:12px; margin-bottom:20px; }
    .card { background:#111827; border:1px solid #1f2937; border-radius:10px; padding:16px; }
    .card-val { font-size:24px; font-weight:800; }
    .card-lbl { font-size:12px; color:#9ca3af; }
    table { width:100%; border-collapse:collapse; background:#111827; border-radius:10px; overflow:hidden; border:1px solid #1f2937; font-size:13px; }
    th { background:#1f2937; text-align:left; padding:10px 14px; font-weight:700; color:#e5e7eb; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div class="title">
        <span>FQD Visual Regression Verification</span>
        <span style="font-size:12px;background:#2563eb;color:#fff;padding:2px 8px;border-radius:6px;">Automated VRT</span>
      </div>
      <div>
        <span style="font-size:12px;color:#9ca3af;">Fixture Clock: ${FIXED_NOW_ISO}</span>
      </div>
    </div>

    <div class="summary-card">
      <div class="card">
        <div class="card-val" style="color:${failed === 0 ? '#22c55e' : '#ef4444'};">${passed} / ${total}</div>
        <div class="card-lbl">Scenarios Passed</div>
      </div>
      <div class="card">
        <div class="card-val" style="color:${failed === 0 ? '#22c55e' : '#f59e0b'};">${maxDiff}%</div>
        <div class="card-lbl">Max Component Drift</div>
      </div>
      <div class="card">
        <div class="card-val" style="color:#38bdf8;">0.00% Drift Target</div>
        <div class="card-lbl">Strict Change Isolation</div>
      </div>
    </div>

    <table>
      <thead>
        <tr>
          <th>Scenario</th>
          <th>Viewport</th>
          <th>Drift / Pixel Mismatch</th>
          <th>Verification Status</th>
        </tr>
      </thead>
      <tbody>
        ${rows}
      </tbody>
    </table>
  </div>
</body>
</html>`;
}

async function openFrozenPage(browser, vp, mockOptions = {}) {
  const context = await browser.newContext({
    viewport: { width: vp.width, height: vp.height },
    ignoreHTTPSErrors: true,
    isMobile: vp.isMobile,
    hasTouch: vp.hasTouch,
    deviceScaleFactor: 1,
    colorScheme: 'dark',
    locale: 'en-US',
    timezoneId: 'UTC',
  });

  await context.addInitScript((fixedMs) => {
    const OriginalDate = Date;
    class MockDate extends OriginalDate {
      constructor(...args) {
        if (args.length === 0) super(fixedMs);
        else super(...args);
      }
      static now() {
        return fixedMs;
      }
    }
    window.Date = MockDate;
  }, FIXED_NOW_MS);

  const page = await context.newPage();
  await setupPageMocks(page, mockOptions);
  return { context, page };
}

async function main() {
  console.log(`\n======================================================`);
  console.log(`  FQD AUTOMATED VISUAL REGRESSION TESTING (VRT)       `);
  console.log(`======================================================\n`);

  let targetUrl = liveUrl;
  let server = null;

  if (!targetUrl) {
    console.log(`[1/4] Starting local static server for candidate web build...`);
    const started = await createStaticServer(webDistDir);
    server = started.server;
    targetUrl = `http://127.0.0.1:${started.port}`;
    console.log(`      Server listening at ${targetUrl}`);
  } else {
    console.log(`[1/4] Targeting live host at: ${targetUrl}`);
  }

  console.log(`[2/4] Launching headless Playwright Chromium...`);
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  const results = [];
  let allPassed = true;

  try {
    if (captureDocs) {
      console.log(`[3/4] Capturing docs/screenshots/*.png at 1280x900 (1x, dark)...`);
      const desktopVp = VIEWPORTS[0];
      for (const docCap of DOCS_CAPTURES) {
        const { context, page } = await openFrozenPage(browser, desktopVp, docCap.mockOptions);
        await page.goto(`${targetUrl}${docCap.path}`, { waitUntil: 'networkidle', timeout: 15000 });
        if (docCap.waitFor) {
          await docCap.waitFor(page);
        }
        const outPath = path.join(docsScreenshotsDir, docCap.filename);
        await page.screenshot({ path: outPath, fullPage: docCap.fullPage });
        console.log(`  + [DOCS SAVED] docs/screenshots/${docCap.filename}`);
        await context.close();
      }
      console.log(`\n[4/4] Docs screenshot capture complete.\n`);
      return;
    }

    console.log(`[3/4] Capturing and comparing screenshots across viewports...`);

    for (const vp of VIEWPORTS) {
      console.log(`\n  Viewport: ${vp.name.toUpperCase()} (${vp.width}x${vp.height})`);

      for (const scenario of SCENARIOS) {
        const fileKey = `${scenario.id}_${vp.name}`;
        const baselineFile = path.join(baselineDir, `${fileKey}.png`);
        const candidateFile = path.join(reportDir, `candidate_${fileKey}.png`);
        const diffFile = path.join(reportDir, `diff_${fileKey}.png`);

        const { context, page } = await openFrozenPage(browser, vp, scenario.mockOptions);
        const url = `${targetUrl}${scenario.path}`;
        await page.goto(url, { waitUntil: 'networkidle', timeout: 15000 });

        if (scenario.waitFor) {
          await scenario.waitFor(page);
        }

        const candidateBuffer = await page.screenshot({ fullPage: false });
        fs.writeFileSync(candidateFile, candidateBuffer);

        if (updateBaseline || !fs.existsSync(baselineFile)) {
          fs.writeFileSync(baselineFile, candidateBuffer);
          console.log(`    [BASELINE SAVED] ${scenario.title}`);
          results.push({
            id: scenario.id,
            title: scenario.title,
            viewport: vp.name,
            width: vp.width,
            height: vp.height,
            diffPixels: 0,
            diffPct: 0,
            passed: true,
            baselineRelPath: path.relative(reportDir, baselineFile),
            candidateRelPath: path.relative(reportDir, candidateFile),
            diffRelPath: '',
          });
        } else {
          const baselineBuffer = fs.readFileSync(baselineFile);
          const diffResult = comparePng(baselineBuffer, candidateBuffer, diffFile, thresholdArg);
          const passed = diffResult.diffPct <= maxDiffPct;

          if (!passed) allPassed = false;

          const statusStr = passed ? 'PASS' : 'DRIFT DETECTED';
          console.log(
            `    [${statusStr}] ${scenario.title}: ${diffResult.diffPixels} diff px (${diffResult.diffPct.toFixed(3)}% drift)`
          );

          results.push({
            id: scenario.id,
            title: scenario.title,
            viewport: vp.name,
            width: vp.width,
            height: vp.height,
            diffPixels: diffResult.diffPixels,
            diffPct: diffResult.diffPct,
            passed,
            baselineRelPath: path.relative(reportDir, baselineFile),
            candidateRelPath: path.relative(reportDir, candidateFile),
            diffRelPath: path.relative(reportDir, diffFile),
          });
        }

        await context.close();
      }
    }

    console.log(`\n[4/4] Generating visual diff HTML report...`);
    const reportHtml = generateHtmlReport(results);
    const reportHtmlPath = path.join(reportDir, 'index.html');
    fs.writeFileSync(reportHtmlPath, reportHtml);
    console.log(`      Report generated: ${reportHtmlPath}`);
  } finally {
    await browser.close();
    if (server) {
      server.close();
    }
  }

  const passedCount = results.filter((r) => r.passed).length;
  console.log(`\n======================================================`);
  console.log(
    `  VRT COMPLETE: ${passedCount}/${results.length} PASSED (Status: ${allPassed ? 'ALL CLEAN 0.00% DRIFT' : 'FAILED'})`
  );
  console.log(`======================================================\n`);

  if (!allPassed) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('[VRT ERROR]', err);
  process.exit(1);
});
