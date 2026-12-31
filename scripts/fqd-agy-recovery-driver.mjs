#!/usr/bin/env node
/**
 * Host recovery driver for blocked Antigravity pool accounts.
 * Runs as `fqd-worker` via fqd-agy-recovery.timer; owns recovery.json.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import { homedir, hostname } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import * as tls from 'node:tls';
import { pathToFileURL } from 'node:url';

const DEFAULT_POOL_CONF = '/etc/fqd/agy-users.conf';
const DEFAULT_AGY_STATE_DIR = '/var/lib/fqd/agy';
const DEFAULT_RECOVERY_PATH = join(DEFAULT_AGY_STATE_DIR, 'recovery.json');
const DEFAULT_REPORTER_PATH = '/usr/local/bin/fqd-quota-reporter.mjs';
const BLOCK_STATUSES = new Set(['needs_verification', 'quarantined', 'reauth_required']);
const SEVEN_DAYS_MS = 7 * 86400_000;
const ONE_DAY_MS = 86400_000;
const LINUX_USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const HOST_LABEL_RE = /^[a-zA-Z0-9._-]{1,253}$/;
const BLOCKED_METADATA_HOSTS = new Set(['169.254.169.254', 'metadata.google.internal', '100.100.100.200']);

function getAllowedConfigRoots() {
  return [resolve(homedir(), '.config'), '/etc/fqd'];
}

function getAllowedCaRoots() {
  return [resolve(homedir(), '.config'), '/etc/fqd', '/etc/ssl', '/etc/pki', '/usr/local/share/ca-certificates'];
}

function isPathInsideRoots(targetPath, allowedRoots) {
  return allowedRoots.some((root) => {
    const base = resolve(root);
    return targetPath === base || targetPath.startsWith(`${base}${sep}`);
  });
}

function resolveSafePath(rawPath, allowedRoots) {
  if (typeof rawPath !== 'string') return null;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0') || !isAbsolute(trimmed)) return null;
  const resolved = resolve(trimmed);
  if (!isPathInsideRoots(resolved, allowedRoots)) return null;
  try {
    const real = realpathSync(resolved);
    if (!isPathInsideRoots(real, allowedRoots)) return null;
    if (!statSync(real).isFile()) return null;
    return real;
  } catch {
    return null;
  }
}

function validateBaseUrl(rawUrl, fallback = 'http://127.0.0.1:8795') {
  const candidate = typeof rawUrl === 'string' && rawUrl.trim() ? rawUrl.trim() : fallback;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error('Invalid FQD baseUrl');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Unsupported FQD baseUrl protocol');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('FQD baseUrl must not contain credentials, query, or fragment');
  }
  const host = parsed.hostname.toLowerCase();
  if (!(/^[a-z0-9.-]{1,253}$/.test(host) || /^\[[0-9a-f:]+\]$/.test(host)) || BLOCKED_METADATA_HOSTS.has(host)) {
    throw new Error('Disallowed FQD baseUrl hostname');
  }
  return parsed.toString().replace(/\/+$/, '');
}

function validateAgyPath(rawPath, label, fallback) {
  if (rawPath === undefined || rawPath === null) return fallback;
  if (typeof rawPath !== 'string') {
    throw Object.assign(new Error(`Invalid ${label}`), { code: 'EINVAL' });
  }
  const trimmed = rawPath.trim();
  if (!trimmed) return fallback;
  if (trimmed.includes('\0') || !isAbsolute(trimmed)) {
    throw Object.assign(new Error(`Invalid ${label}: ${rawPath}`), { code: 'EINVAL' });
  }
  const resolved = resolve(trimmed);
  if (resolved === '/') {
    throw Object.assign(new Error(`Invalid ${label}: /`), { code: 'EINVAL' });
  }
  return resolved;
}

function validateHostLabel(rawLabel, fallback = hostname()) {
  if (typeof rawLabel === 'string') {
    const trimmed = rawLabel.trim();
    if (HOST_LABEL_RE.test(trimmed)) return trimmed;
  }
  return HOST_LABEL_RE.test(fallback) ? fallback : 'localhost';
}

function extractPemCertificates(pemText) {
  if (typeof pemText !== 'string') return undefined;
  const blocks = pemText.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
  return blocks && blocks.length > 0 ? blocks.join('\n') : undefined;
}

function parseEnvFile(filePath, out, allowedRoots) {
  const safePath = resolveSafePath(filePath, allowedRoots);
  if (!safePath) return;
  try {
    const lines = readFileSync(safePath, 'utf8').split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const k = line.slice(0, eq).trim();
      let v = line.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      if (k) out.set(k, v);
    }
  } catch {}
}

function loadDriverConfig({
  lockConfPath = '/etc/fqd/agy-lock.conf',
  systemEnvPath = '/etc/fqd/reporter.env',
  systemCaPath = '/etc/fqd/caddy-root.crt',
} = {}) {
  const home = homedir();
  const configRoots = getAllowedConfigRoots();
  const caRoots = getAllowedCaRoots();
  const cfg = new Map();

  parseEnvFile(lockConfPath, cfg, configRoots);
  parseEnvFile(systemEnvPath, cfg, configRoots);
  parseEnvFile(join(home, '.config', 'fqd', 'ingest.env'), cfg, configRoots);

  const safeJsonPath = resolveSafePath(join(home, '.config', 'fqd', 'reporter.json'), configRoots);
  if (safeJsonPath) {
    try {
      const parsed = JSON.parse(readFileSync(safeJsonPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (v !== undefined && v !== null) cfg.set(k, String(v));
        }
      }
    } catch {}
  }

  for (const k of [
    'FQD_URL',
    'FQD_HOST_LABEL',
    'LINUX_HOST',
    'FQD_CA_CERT',
    'NODE_EXTRA_CA_CERTS',
    'FQD_AGY_STATE_DIR',
    'FQD_AGY_USERS_FILE',
  ]) {
    if (process.env[k]) cfg.set(k, process.env[k]);
  }

  let rawUrl = (cfg.get('FQD_URL') || 'http://127.0.0.1:8795').trim().replace(/\/+$/, '');
  rawUrl = rawUrl.replace(/\/api\/local\/(quota|usage)$/i, '');

  const rawCaPath = (cfg.get('FQD_CA_CERT') || cfg.get('NODE_EXTRA_CA_CERTS') || '').trim();
  let safeCaPath = rawCaPath ? resolveSafePath(rawCaPath, caRoots) : null;
  if (!safeCaPath && !rawCaPath) {
    for (const candidate of [join(home, '.config', 'fqd', 'caddy-root.crt'), systemCaPath]) {
      safeCaPath = resolveSafePath(candidate, caRoots);
      if (safeCaPath) break;
    }
  }

  return {
    baseUrl: validateBaseUrl(rawUrl, 'http://127.0.0.1:8795'),
    hostLabel: validateHostLabel(cfg.get('FQD_HOST_LABEL') || cfg.get('LINUX_HOST') || ''),
    caCertPath: safeCaPath || '',
    agyStateDir: validateAgyPath(cfg.get('FQD_AGY_STATE_DIR'), 'FQD_AGY_STATE_DIR', DEFAULT_AGY_STATE_DIR),
    agyUsersFile: validateAgyPath(cfg.get('FQD_AGY_USERS_FILE'), 'FQD_AGY_USERS_FILE', DEFAULT_POOL_CONF),
  };
}

function readPoolUsers(confPath = DEFAULT_POOL_CONF) {
  if (!existsSync(confPath)) return [];
  return readFileSync(confPath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.replace(/#.*/, '').trim())
    .filter((u) => LINUX_USER_RE.test(u));
}

function loadRecoveryState(recoveryPath) {
  const clean = Object.create(null);
  try {
    if (!existsSync(recoveryPath)) return clean;
    const parsed = JSON.parse(readFileSync(recoveryPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return clean;
    for (const [k, v] of Object.entries(parsed)) {
      if (LINUX_USER_RE.test(k) && v && typeof v === 'object' && !Array.isArray(v)) {
        clean[k] = v;
      }
    }
    return clean;
  } catch {
    return clean;
  }
}

function saveRecoveryState(recoveryPath, state) {
  mkdirSync(dirname(recoveryPath), { recursive: true });
  const tmp = `${recoveryPath}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o644 });
  renameSync(tmp, recoveryPath);
}

function jitteredMs(baseSec) {
  const jitter = 0.85 + Math.random() * 0.3;
  return Math.round(baseSec * 1000 * jitter);
}

function readUserOauthMtimeMs(linuxUser, execSyncFn = execFileSync) {
  try {
    const passwdLine = String(execSyncFn('getent', ['passwd', linuxUser], { encoding: 'utf8', timeout: 2000 })).trim();
    const homeDir = passwdLine.split(':')[5];
    if (!homeDir || !homeDir.startsWith('/')) return null;
    const tokenPath = join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    const secStr = String(
      execSyncFn('sudo', ['-n', '-u', linuxUser, '/usr/bin/env', 'stat', '-c', '%Y', tokenPath], {
        encoding: 'utf8',
        timeout: 2000,
      })
    ).trim();
    const sec = Number(secStr);
    return Number.isFinite(sec) && sec > 0 ? Math.trunc(sec) * 1000 : null;
  } catch {
    return null;
  }
}

function fetchQuotaSnapshot(cfg) {
  const baseUrl = validateBaseUrl(cfg?.baseUrl);
  const hostLabel = validateHostLabel(cfg?.hostLabel);
  const parsedBase = new URL(baseUrl);
  const isHttps = parsedBase.protocol === 'https:';
  const mod = isHttps ? https : http;
  const params = new URLSearchParams({
    provider: 'antigravity',
    source: 'local_linux',
    linuxHost: hostLabel,
  });
  const safeCaPath = cfg?.caCertPath ? resolveSafePath(cfg.caCertPath, getAllowedCaRoots()) : null;
  const caPem = isHttps && safeCaPath ? extractPemCertificates(readFileSync(safeCaPath, 'utf8')) : undefined;
  const agent = caPem ? new https.Agent({ secureContext: tls.createSecureContext({ ca: caPem }) }) : undefined;
  const basePath = parsedBase.pathname.replace(/\/+$/, '');
  const reqOptions = {
    protocol: parsedBase.protocol,
    hostname: parsedBase.hostname,
    port: parsedBase.port ? Number(parsedBase.port) : isHttps ? 443 : 80,
    path: `${basePath}/api/quota?${params.toString()}`,
    method: 'GET',
    timeout: 5000,
    ...(agent ? { agent } : {}),
  };
  return new Promise((resolvePromise, rejectPromise) => {
    const req = mod.request(
      reqOptions,
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode !== 200) {
            return rejectPromise(new Error(`GET /api/quota HTTP ${res.statusCode}`));
          }
          try {
            resolvePromise(JSON.parse(text));
          } catch (err) {
            rejectPromise(err);
          }
        });
      }
    );
    req.on('error', rejectPromise);
    req.on('timeout', () => req.destroy(new Error('GET /api/quota timeout')));
    req.end();
  });
}

function invokeRecoverProbe(user, priorStatus, reporterPath = DEFAULT_REPORTER_PATH) {
  const res = spawnSync(
    'sudo',
    [
      '-n',
      '-u',
      user,
      '-H',
      '/usr/bin/env',
      'node',
      reporterPath,
      '--provider',
      'antigravity',
      '--recover-blocked',
      '--prior-status',
      priorStatus,
    ],
    { encoding: 'utf8', timeout: 210_000 }
  );
  if (res.error) return { code: 20, stderr: res.error.message };
  return { code: res.status ?? 1, stderr: res.stderr || '' };
}

async function runRecoveryTick({
  poolConfPath,
  recoveryPath,
  reporterPath = DEFAULT_REPORTER_PATH,
  now = Date.now(),
  fetchQuotaFn,
  execSyncFn = execFileSync,
  probeFn = (user, priorStatus) => invokeRecoverProbe(user, priorStatus, reporterPath),
  jitterFn = jitteredMs,
  logFn = console.log,
  cfg = loadDriverConfig(),
} = {}) {
  const effectivePoolConfPath = poolConfPath || cfg.agyUsersFile || DEFAULT_POOL_CONF;
  const effectiveRecoveryPath =
    recoveryPath || join(cfg.agyStateDir || DEFAULT_AGY_STATE_DIR, 'recovery.json');
  const users = readPoolUsers(effectivePoolConfPath);
  if (users.length === 0) return { probedUser: null, code: null };

  const quotaView = fetchQuotaFn ? await fetchQuotaFn(cfg) : await fetchQuotaSnapshot(cfg);
  const accounts = Array.isArray(quotaView?.accounts) ? quotaView.accounts : [];
  const stateMap = new Map(Object.entries(loadRecoveryState(effectiveRecoveryPath)));
  const eligible = [];

  for (const user of users) {
    const account = accounts.find((a) => String(a.linuxUser || '').toLowerCase() === user.toLowerCase());
    if (!account) continue;

    const status = String(account.status || '');
    const entry = stateMap.get(user);

    if (!BLOCK_STATUSES.has(status)) {
      if (entry) {
        entry.exhausted7d = false;
        entry.lastClearedAt = entry.lastClearedAt || now;
        if (now - entry.lastClearedAt > ONE_DAY_MS) {
          stateMap.delete(user);
        }
      }
      continue;
    }

    if (account.isActive === false || account.status === 'paused' || account.hold != null) {
      continue;
    }

    let cur = entry;
    if (!cur) {
      cur = {
        attempts: 0,
        firstBlockedAt: now,
        lastProbeAt: 0,
        nextProbeAt: 0,
        lastClearedAt: 0,
        exhausted7d: false,
      };
      stateMap.set(user, cur);
    } else if (cur.lastClearedAt > 0) {
      // Re-blocked within 24h flap window: keep attempts for flap damping, reset block start
      cur.firstBlockedAt = now;
      cur.lastClearedAt = 0;
      cur.exhausted7d = false;
    } else if (!cur.firstBlockedAt) {
      cur.firstBlockedAt = now;
    }

    if (status === 'needs_verification') {
      if (cur.exhausted7d === true || now < (cur.nextProbeAt || 0)) continue;
      if (cur.firstBlockedAt > 0 && now - cur.firstBlockedAt > SEVEN_DAYS_MS) {
        cur.exhausted7d = true;
        logFn(`recovery probe stopped after 7d for ${user}; interactive agy session will re-arm`);
        continue;
      }
      eligible.push({ user, status, lastProbeAt: cur.lastProbeAt || 0 });
    } else if (status === 'reauth_required') {
      if (now < (cur.nextProbeAt || 0)) continue;
      const currentMtimeMs = readUserOauthMtimeMs(user, execSyncFn);
      if (
        typeof currentMtimeMs === 'number' &&
        currentMtimeMs > 0 &&
        typeof account.incidentCredMtimeMs === 'number' &&
        account.incidentCredMtimeMs > 0 &&
        currentMtimeMs !== account.incidentCredMtimeMs
      ) {
        eligible.push({ user, status, lastProbeAt: cur.lastProbeAt || 0 });
      }
    }
  }

  if (eligible.length === 0) {
    saveRecoveryState(effectiveRecoveryPath, Object.fromEntries(stateMap));
    return { probedUser: null, code: null };
  }

  eligible.sort((a, b) => a.lastProbeAt - b.lastProbeAt);
  const chosen = eligible[0];
  const { code, stderr } = probeFn(chosen.user, chosen.status);
  const cur = stateMap.get(chosen.user);

  if (code === 0) {
    cur.exhausted7d = false;
    cur.lastClearedAt = now;
    cur.lastProbeAt = now;
  } else if (code === 10 || code === 11) {
    cur.attempts = (cur.attempts || 0) + 1;
    cur.lastProbeAt = now;
    const backoffSec = Math.min(1800 * 2 ** (cur.attempts - 1), 7200);
    cur.nextProbeAt = now + jitterFn(backoffSec);
  } else if (code === 20) {
    logFn(`recovery probe skipped for ${chosen.user} (exit 20); will retry next tick`);
  } else {
    logFn(`recovery probe unexpected exit ${code} for ${chosen.user}: ${stderr || ''}`.trim());
  }

  saveRecoveryState(effectiveRecoveryPath, Object.fromEntries(stateMap));
  return { probedUser: chosen.user, code };
}

export { invokeRecoverProbe, loadDriverConfig, loadRecoveryState, readUserOauthMtimeMs, runRecoveryTick, saveRecoveryState };

const isMainModule =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMainModule) {
  runRecoveryTick().catch((err) => {
    console.error(`[fqd-agy-recovery-driver] ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
