#!/usr/bin/env node
/**
 * FQD Event-Driven Linux Quota, Usage & Cooldown Marker Reporter
 * (Zero Polling, Fail-Open, Anti-Ban Hardened)
 *
 * Supports: claude, codex, gemini, antigravity (agy)
 */

import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync,
  appendFileSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import { homedir, hostname, tmpdir, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import * as tls from 'node:tls';
import { pathToFileURL } from 'node:url';

const HOME = homedir();
const CACHE_DIR = join(HOME, '.cache');
const LOG_FILE = join(CACHE_DIR, 'fqd-reporter.log');
const TIMEOUT_MS = Number(process.env.FQD_TIMEOUT_MS) || 4000;
const NET_DEBOUNCE_SEC = Number(process.env.FQD_NET_DEBOUNCE_SEC ?? 300);
const LOCAL_DEBOUNCE_SEC = Number(process.env.FQD_LOCAL_DEBOUNCE_SEC ?? 60);
const PAUSED_CHECK_TTL_MS = 15 * 60 * 1000;
const PROFILE_TTL_MS = 12 * 3600 * 1000;
const AGY_BIN = 'agy';
const DEFAULT_AGY_STATE_DIR = '/var/lib/fqd/agy';
const DEFAULT_AGY_USERS_CONF = '/etc/fqd/agy-users.conf';
const DEFAULT_AGY_LOCK_CONF = '/etc/fqd/agy-lock.conf';
const BLOCK_STATUSES = new Set(['needs_verification', 'quarantined', 'reauth_required']);

function validateAgyStateDir(rawDir) {
  if (typeof rawDir !== 'string') {
    throw Object.assign(new Error('Invalid agy stateDir'), { code: 'EINVAL' });
  }
  const trimmed = rawDir.trim();
  if (!trimmed || trimmed.includes('\0') || !isAbsolute(trimmed)) {
    throw Object.assign(new Error(`Invalid agy stateDir: ${rawDir}`), { code: 'EINVAL' });
  }
  const resolved = resolve(trimmed);
  if (resolved === '/') {
    throw Object.assign(new Error('Invalid agy stateDir: /'), { code: 'EINVAL' });
  }
  return resolved;
}

// Resolve a single entry inside an already validated directory and refuse anything that escapes it.
function safeJoin(baseDir, name) {
  const base = resolve(baseDir);
  const target = resolve(base, name);
  if (!target.startsWith(`${base}${sep}`)) {
    throw Object.assign(new Error(`Path escapes ${base}: ${name}`), { code: 'EACCES' });
  }
  return target;
}

function openPoolEntry(dir, name, flags) {
  return openSync(safeJoin(dir, name), flags, 0o600);
}

function resolveAgyStateDir(cfg = loadConfig()) {
  return validateAgyStateDir(cfg.agyStateDir || DEFAULT_AGY_STATE_DIR);
}

function resolveSharedReadingsDir(cfg = loadConfig()) {
  const raw = cfg.sharedReadingsDir;
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0') || !isAbsolute(trimmed)) return '';
  const resolved = resolve(trimmed);
  return resolved === '/' ? '' : resolved;
}

function resolveAgyUsersConf(cfg = loadConfig()) {
  const raw = cfg.agyUsersFile;
  if (typeof raw === 'string' && raw.trim() && !raw.includes('\0') && isAbsolute(raw.trim())) {
    return resolve(raw.trim());
  }
  return DEFAULT_AGY_USERS_CONF;
}

function parseNumericConfig(raw, fallback, { allowZero = true } = {}) {
  if (raw === undefined || raw === null) return fallback;
  const trimmed = String(raw).trim();
  if (!trimmed) return fallback;
  const num = Number(trimmed);
  if (!Number.isFinite(num)) return fallback;
  if (allowZero ? num < 0 : num <= 0) return fallback;
  return num;
}

const AGY_LIVE_TIMEOUT_MS = parseNumericConfig(process.env.FQD_AGY_LIVE_TIMEOUT_MS, 30_000, { allowZero: false });
const AGY_PACING_SEC = parseNumericConfig(process.env.FQD_AGY_PACING_SEC, 60, { allowZero: true });
const AGY_LOCK_WAIT_SEC = parseNumericConfig(process.env.FQD_AGY_LOCK_WAIT_SEC, 75, { allowZero: false });
const AGY_MODELS_TTL_MS = 24 * 3600 * 1000;

const MODEL_PRICING_PER_1M = [
  [/opus/i, { input: 15, output: 75, cacheRead: 1.5 }],
  [/sonnet/i, { input: 3, output: 15, cacheRead: 0.3 }],
  [/haiku/i, { input: 0.8, output: 4, cacheRead: 0.08 }],
  [/gemini-4/i, null], // internal codenames: do not guess USD cost
  [/gemini.*pro/i, { input: 1.25, output: 10, cacheRead: 0.31 }],
  [/gemini.*flash/i, { input: 0.15, output: 0.6, cacheRead: 0.0375 }],
  [/gpt-5|codex/i, { input: 2.5, output: 10, cacheRead: 0.625 }],
  [/o3|o4/i, { input: 2.0, output: 8.0, cacheRead: 0.5 }],
];

function estimateCostUsd(model, inputTokens, outputTokens, cacheReadTokens = 0, cacheCreationTokens = 0) {
  for (const [re, p] of MODEL_PRICING_PER_1M) {
    if (re.test(model || '')) {
      if (!p) return 0;
      return (
        (inputTokens * p.input +
          cacheCreationTokens * p.input * 1.25 +
          outputTokens * p.output +
          cacheReadTokens * p.cacheRead) /
        1_000_000
      );
    }
  }
  return 0;
}

function logError(msg) {
  try {
    mkdirSync(CACHE_DIR, { recursive: true });
    appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${msg}\n`, 'utf8');
  } catch {}
}

function readJsonSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeAtomic(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, filePath);
}

function fileMtimeMs(filePath) {
  try {
    return existsSync(filePath) ? statSync(filePath).mtimeMs : 0;
  } catch {
    return 0;
  }
}

/* ---------------- Config Loading & Internal CA HTTPS ---------------- */

function parseEnvFile(filePath, out) {
  if (!existsSync(filePath)) return;
  try {
    const lines = readFileSync(filePath, 'utf8').split(/\r?\n/);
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
      if (k) out[k] = v;
    }
  } catch {}
}

function loadConfig({
  lockConfPath = DEFAULT_AGY_LOCK_CONF,
  systemEnvPath = '/etc/fqd/reporter.env',
} = {}) {
  const cfg = {};
  parseEnvFile(lockConfPath, cfg);
  parseEnvFile(systemEnvPath, cfg);
  parseEnvFile(join(HOME, '.config', 'fqd', 'ingest.env'), cfg);
  const jsonCfg = readJsonSafe(join(HOME, '.config', 'fqd', 'reporter.json'));
  if (jsonCfg && typeof jsonCfg === 'object') {
    for (const [k, v] of Object.entries(jsonCfg)) {
      if (v !== undefined && v !== null) cfg[k] = String(v);
    }
  }
  for (const k of [
    'FQD_URL',
    'FQD_HOST_LABEL',
    'LINUX_HOST',
    'LOCAL_INGEST_TOKEN',
    'FQD_INGEST_TOKEN',
    'FQD_TOKEN_FILE',
    'FQD_CA_CERT',
    'NODE_EXTRA_CA_CERTS',
    'FQD_AGY_STATE_DIR',
    'FQD_AGY_USERS_FILE',
    'FQD_AGY_SHARED_READINGS_DIR',
    'FQD_AGY_PACING_SEC',
    'FQD_AGY_LOCK_WAIT_SEC',
    'FQD_AGY_LIVE_TIMEOUT_MS',
  ]) {
    if (process.env[k]) cfg[k] = process.env[k];
  }

  let baseUrl = (cfg.FQD_URL || 'http://127.0.0.1:8795').trim().replace(/\/+$/, '');
  baseUrl = baseUrl.replace(/\/api\/local\/(quota|usage)$/i, '');

  let token = (cfg.LOCAL_INGEST_TOKEN || cfg.FQD_INGEST_TOKEN || '').trim();
  if (!token) {
    const tokenFile = cfg.FQD_TOKEN_FILE || '/etc/fqd/reporter.token';
    try {
      if (existsSync(tokenFile)) token = readFileSync(tokenFile, 'utf8').trim();
    } catch {}
  }

  let caCertPath = (cfg.FQD_CA_CERT || cfg.NODE_EXTRA_CA_CERTS || '').trim();
  if (!caCertPath) {
    for (const candidate of [join(HOME, '.config', 'fqd', 'caddy-root.crt'), '/etc/fqd/caddy-root.crt']) {
      if (existsSync(candidate)) {
        caCertPath = candidate;
        break;
      }
    }
  }

  const hostLabel = (cfg.FQD_HOST_LABEL || cfg.LINUX_HOST || '').trim() || hostname();
  const agyStateDir = (cfg.FQD_AGY_STATE_DIR || '').trim();
  const agyUsersFile = (cfg.FQD_AGY_USERS_FILE || '').trim();
  const sharedReadingsDir = (cfg.FQD_AGY_SHARED_READINGS_DIR || '').trim();
  const agyPacingSec = parseNumericConfig(cfg.FQD_AGY_PACING_SEC, AGY_PACING_SEC, { allowZero: true });
  const agyLockWaitSec = parseNumericConfig(cfg.FQD_AGY_LOCK_WAIT_SEC, AGY_LOCK_WAIT_SEC, { allowZero: false });
  const agyLiveTimeoutMs = parseNumericConfig(cfg.FQD_AGY_LIVE_TIMEOUT_MS, AGY_LIVE_TIMEOUT_MS, { allowZero: false });
  return {
    baseUrl,
    token,
    caCertPath,
    hostLabel,
    agyStateDir,
    agyUsersFile,
    sharedReadingsDir,
    agyPacingSec,
    agyLockWaitSec,
    agyLiveTimeoutMs,
  };
}

function fqdPostJson(urlStr, token, payload, caCertPath) {
  return new Promise((resolvePromise, rejectPromise) => {
    const u = new URL(urlStr);
    const body = JSON.stringify(payload);
    const isHttps = u.protocol === 'https:';
    const mod = isHttps ? https : http;
    const options = {
      hostname: u.hostname,
      port: u.port || (isHttps ? 443 : 80),
      path: u.pathname + u.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        Authorization: `Bearer ${token}`,
      },
      timeout: TIMEOUT_MS,
    };
    if (isHttps && caCertPath && existsSync(caCertPath)) {
      try {
        options.ca = [...tls.rootCertificates, readFileSync(caCertPath, 'utf8')];
      } catch {}
    }
    const req = mod.request(options, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {}
        resolvePromise({ status: res.statusCode || 0, ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300, json, text });
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error(`FQD request timed out after ${TIMEOUT_MS}ms`));
    });
    req.on('error', rejectPromise);
    req.write(body);
    req.end();
  });
}

/* ---------------- Lock, State, Backoff & Cooldown Markers ---------------- */

function statePath(provider) {
  return join(CACHE_DIR, `fqd-state-${provider}.json`);
}
function lockPath(provider) {
  return join(CACHE_DIR, `fqd-lock-${provider}`);
}

function acquireLock(provider) {
  mkdirSync(CACHE_DIR, { recursive: true });
  const lp = lockPath(provider);
  const pidStr = String(process.pid);
  const staleMs = provider === 'antigravity' ? 180_000 : 30_000;
  try {
    const fd = openSync(lp, 'wx');
    writeFileSync(fd, pidStr, 'utf8');
    closeSync(fd);
    return () => {
      try {
        if (existsSync(lp) && readFileSync(lp, 'utf8').trim() === pidStr) unlinkSync(lp);
      } catch {}
    };
  } catch {
    try {
      const st = statSync(lp);
      if (Date.now() - st.mtimeMs > staleMs) {
        unlinkSync(lp);
        const fd = openSync(lp, 'wx');
        writeFileSync(fd, pidStr, 'utf8');
        closeSync(fd);
        return () => {
          try {
            if (existsSync(lp) && readFileSync(lp, 'utf8').trim() === pidStr) unlinkSync(lp);
          } catch {}
        };
      }
    } catch {}
    return null;
  }
}

// Files in the shared agy state dir (default /var/lib/fqd/agy, mode 2770, pre-created 0660)
// are shared by every pool Linux user. Open an existing file without following symlinks
// (O_NONBLOCK so a planted FIFO cannot hang us) and require a regular file. Never chmod lock files.
function openSharedPoolFile(filePath, accessMode) {
  const resolvedFile = resolve(filePath);
  const safeDir = validateAgyStateDir(dirname(resolvedFile));
  const name = basename(resolvedFile);
  const flags = accessMode | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;
  let fd;
  try {
    fd = openPoolEntry(safeDir, name, flags);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
    try {
      fd = openPoolEntry(safeDir, name, flags | fsConstants.O_CREAT | fsConstants.O_EXCL);
    } catch (createErr) {
      if (!createErr || createErr.code !== 'EEXIST') throw createErr;
      fd = openPoolEntry(safeDir, name, flags);
    }
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw Object.assign(new Error(`${join(safeDir, name)} is not a regular file`), { code: 'EFTYPE' });
    }
    return fd;
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

// The shared state dir itself must be a real directory (not a symlink), and if any user can write
// to it, it must be sticky so they cannot replace or unlink our lock files.
function assertSafeSharedDir(dir) {
  const st = lstatSync(dir);
  if (!st.isDirectory()) {
    throw Object.assign(new Error(`${dir} is not a directory`), { code: 'ENOTDIR' });
  }
  if ((st.mode & 0o002) !== 0 && (st.mode & 0o1000) === 0) {
    throw Object.assign(new Error(`${dir} is world-writable without the sticky bit`), { code: 'EPERM' });
  }
}

function writeInPlace(filePath, content) {
  const fd = openSharedPoolFile(filePath, fsConstants.O_WRONLY);
  try {
    ftruncateSync(fd, 0);
    writeFileSync(fd, content, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function markLocalFailure(err) {
  const e = err instanceof Error ? err : new Error(String(err));
  e.localFailure = true;
  return e;
}

async function withAgyLiveLock(linuxUser, fn, opts = {}) {
  const cfg = opts.cfg || loadConfig();
  let stateDir;
  try {
    stateDir = validateAgyStateDir(opts.stateDir || resolveAgyStateDir(cfg));
  } catch (err) {
    throw markLocalFailure(err);
  }
  const pacingSec = opts.pacingSec ?? cfg.agyPacingSec;
  const rawWaitSec = opts.waitSec ?? cfg.agyLockWaitSec;
  const waitSec = Number.isFinite(Number(rawWaitSec)) && Number(rawWaitSec) > 0 ? Number(rawWaitSec) : AGY_LOCK_WAIT_SEC;
  const nowSecFn = opts.nowSecFn || (() => Math.floor(Date.now() / 1000));
  const sleepFn = opts.sleepFn || ((ms) => new Promise((r) => setTimeout(r, ms)));

  try {
    mkdirSync(stateDir, { recursive: true });
  } catch {}

  const lockFile = join(stateDir, 'live-query.lock');
  const lastFile = join(stateDir, 'last-live-query');
  let lockFd;
  try {
    assertSafeSharedDir(stateDir);
    lockFd = openSharedPoolFile(lockFile, fsConstants.O_RDWR);
  } catch (err) {
    throw markLocalFailure(err);
  }

  const holder = spawn(
    'flock',
    [
      '-x',
      '-w',
      String(waitSec),
      '/dev/fd/3',
      process.execPath,
      '-e',
      'process.stdout.write("1\\n"); process.stdin.resume(); process.stdin.on("end", () => process.exit(0));',
    ],
    { stdio: ['pipe', 'pipe', 'pipe', lockFd] }
  );

  let stderrBuf = '';
  holder.stderr?.on('data', (chunk) => {
    if (stderrBuf.length < 1024) stderrBuf += chunk.toString('utf8');
  });

  try {
    await new Promise((resolvePromise, rejectPromise) => {
      let settled = false;
      const onData = (chunk) => {
        if (!settled && chunk.toString('utf8').includes('1')) {
          settled = true;
          cleanup();
          resolvePromise();
        }
      };
      const onExit = (code) => {
        if (!settled) {
          settled = true;
          cleanup();
          rejectPromise(new Error(`flock failed (exit ${code}): ${stderrBuf.trim() || 'lock timeout'}`));
        }
      };
      const onErr = (err) => {
        if (!settled) {
          settled = true;
          cleanup();
          rejectPromise(err);
        }
      };
      const cleanup = () => {
        holder.stdout?.off('data', onData);
        holder.off('exit', onExit);
        holder.off('error', onErr);
      };
      holder.stdout?.on('data', onData);
      holder.once('exit', onExit);
      holder.once('error', onErr);
    }).catch((err) => {
      throw markLocalFailure(err);
    });

    let lastTs = '';
    let lastUser = '';
    try {
      const raw = readFileSync(lastFile, { encoding: 'utf8', flag: fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK }).trim();
      const tabIdx = raw.indexOf('\t');
      if (tabIdx >= 0) {
        lastTs = raw.slice(0, tabIdx).trim();
        lastUser = raw.slice(tabIdx + 1).trim();
      }
    } catch {}

    if (lastUser && lastUser !== linuxUser && pacingSec > 0 && /^\d+$/.test(lastTs)) {
      const elapsed = nowSecFn() - Number(lastTs);
      if (elapsed >= 0 && elapsed < pacingSec) {
        await sleepFn((pacingSec - elapsed) * 1000);
      }
    }

    try {
      return await fn();
    } finally {
      try {
        writeInPlace(lastFile, `${nowSecFn()}\t${linuxUser}\n`);
      } catch (err) {
        logError(`Failed to update ${lastFile}: ${err?.message || err}`);
      }
    }
  } finally {
    try {
      holder.stdin?.end();
    } catch {}
    await new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        try {
          holder.kill('SIGKILL');
        } catch {}
        resolvePromise();
      }, 1000);
      holder.once('exit', () => {
        clearTimeout(timer);
        resolvePromise();
      });
    });
    try {
      closeSync(lockFd);
    } catch {}
  }
}

function loadState(provider) {
  return readJsonSafe(statePath(provider)) || {};
}
function saveState(provider, state) {
  try {
    writeAtomic(statePath(provider), JSON.stringify(state));
  } catch {}
}

function syncCooldownMarker(provider, info) {
  const jsonPath = join(CACHE_DIR, `fqd-cooldown-${provider}.json`);
  const txtPath = join(CACHE_DIR, `fqd-cooldown-${provider}.txt`);
  const active = Boolean(info && (info.paused || info.status === 'quarantined' || info.status === 'rate_limited'));
  if (!active) {
    for (const p of [txtPath, jsonPath]) {
      try {
        unlinkSync(p);
      } catch (e) {
        if (e?.code !== 'ENOENT') logError(`cooldown unlink error: ${e.message}`);
      }
    }
    return;
  }
  const payload = {
    accountId: info.accountId || null,
    provider,
    status: info.status || (info.paused ? 'paused' : 'rate_limited'),
    paused: Boolean(info.paused),
    reason: info.reason || null,
    resetsAt: info.resetsAt || null,
    holdExpiresAt: info.holdExpiresAt || null,
    updatedAt: new Date().toISOString(),
  };
  const label = payload.paused ? 'PAUSED' : String(payload.status).toUpperCase();
  const textLine = `${label}: ${payload.reason || 'Account held in FQD'}${payload.resetsAt ? ` (resetsAt: ${payload.resetsAt})` : ''}\n`;
  try {
    writeAtomic(jsonPath, JSON.stringify(payload, null, 2) + '\n');
    writeAtomic(txtPath, textLine);
  } catch {}
}

function clearGuidanceMarker(provider) {
  for (const p of [
    join(CACHE_DIR, `fqd-guidance-${provider}.txt`),
    join(CACHE_DIR, `fqd-guidance-${provider}.json`),
  ]) {
    try {
      unlinkSync(p);
    } catch (e) {
      if (e?.code !== 'ENOENT') logError(`guidance unlink error: ${e.message}`);
    }
  }
}

function syncGuidanceMarker(provider, info) {
  const g = info?.guidance;
  if (!info || info.paused || (g !== 'maximize' && g !== 'conserve')) {
    clearGuidanceMarker(provider);
    return;
  }
  const jsonPath = join(CACHE_DIR, `fqd-guidance-${provider}.json`);
  const txtPath = join(CACHE_DIR, `fqd-guidance-${provider}.txt`);
  const payload = {
    accountId: info.accountId || null,
    provider,
    guidance: g,
    reason: info.guidanceReason || null,
    resetsAt: info.resetsAt || null,
    updatedAt: new Date().toISOString(),
  };
  const tag = g === 'maximize' ? '[FQD MAXIMIZE]' : '[FQD CONSERVE]';
  const textLine = `${tag} ${provider}: ${payload.reason || (g === 'maximize' ? 'Prefer this account' : 'Conserve quota')}\n`;
  try {
    writeAtomic(jsonPath, JSON.stringify(payload, null, 2) + '\n');
    writeAtomic(txtPath, textLine);
  } catch {}
}

function jitteredMs(baseSec) {
  return Math.round(baseSec * 1000 * (0.8 + Math.random() * 0.4));
}

function parseRetryAfterMs(headerVal) {
  if (!headerVal) return 0;
  const sec = Number(headerVal);
  if (Number.isFinite(sec) && sec > 0) return sec * 1000;
  const dateMs = Date.parse(headerVal);
  if (!Number.isNaN(dateMs)) return Math.max(0, dateMs - Date.now());
  return 0;
}

function isTerminalQuarantineText(bodyText) {
  const lower = String(bodyText || '').toLowerCase();
  return (
    lower.includes('tos_violation') ||
    lower.includes('violation of terms of service') ||
    lower.includes('has been disabled') ||
    lower.includes('only authorized for use with claude code')
  );
}

function isInvalidGrantText(bodyText) {
  const lower = String(bodyText || '').toLowerCase();
  return lower.includes('invalid_grant') || lower.includes('invalid grant');
}

function identityHash(email, refreshToken) {
  return createHash('sha256')
    .update(`${String(email || '').toLowerCase()}:${String(refreshToken || '')}`)
    .digest('hex')
    .slice(0, 16);
}

function recordUpstreamError(state, status, bodyText, retryAfterHeader, credMtimeMs, idKey, classifiedStatus, actionUrl) {
  const errs = (state.consecutiveErrors || 0) + 1;
  state.consecutiveErrors = errs;
  if (classifiedStatus === 'needs_verification') {
    state.needsVerificationSince = state.needsVerificationSince || Date.now();
    state.lastActionUrl = actionUrl || state.lastActionUrl || null;
    state.backoffUntil = 0;
    return 'needs_verification';
  }
  if (classifiedStatus === 'quarantined' || (status === 403 && isTerminalQuarantineText(bodyText))) {
    state.quarantinedIdKey = idKey || 'unknown';
    state.haltedCredMtimeMs = credMtimeMs || Date.now();
    state.backoffUntil = 0; // Identity-locked quarantine; no 6h lockout after FQD Resume/identity change
    return 'quarantined';
  }
  if (classifiedStatus === 'reauth_required' || status === 401 || status === 403 || isInvalidGrantText(bodyText)) {
    state.haltedCredMtimeMs = credMtimeMs || Date.now();
    state.backoffUntil = 0; // Recover immediately on re-login (mtime change)
    return 'reauth_required';
  }
  if (classifiedStatus === 'rate_limited' || status === 429) {
    const raMs = parseRetryAfterMs(retryAfterHeader);
    const baseMs = raMs > 0 ? raMs : 900_000;
    state.backoffUntil = Date.now() + Math.min(2 * 3600 * 1000, baseMs * 2 ** Math.min(3, errs - 1));
    return 'rate_limited';
  }
  state.backoffUntil = Date.now() + Math.min(3600 * 1000, 300_000 * 2 ** Math.min(3, errs - 1));
  return 'error';
}

function clearUpstreamErrors(state) {
  state.consecutiveErrors = 0;
  state.backoffUntil = 0;
  state.haltedCredMtimeMs = 0;
  state.quarantinedIdKey = '';
  state.needsVerificationSince = 0;
  state.lastActionUrl = null;
}

function decodeJwtPayload(token) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length < 2) return null;
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

function isExpiryPassed(rawExpiry) {
  if (typeof rawExpiry === 'number') {
    return !Number.isFinite(rawExpiry) || rawExpiry <= 0 || Date.now() >= rawExpiry - 30_000;
  }
  if (typeof rawExpiry === 'string' && rawExpiry.trim()) {
    const ms = Date.parse(rawExpiry);
    return Number.isNaN(ms) || Date.now() >= ms - 30_000;
  }
  return false;
}

/* ---------------- Incremental Byte-Offset Usage Readers (Path B) ---------------- */

function readIncrementalLines(filePath, cursors) {
  let st;
  try {
    st = statSync(filePath);
  } catch {
    return { lines: [], nextOffset: 0 };
  }
  let offset = Number(cursors[filePath]?.offset || 0);
  if (st.size < offset) offset = 0; // handle truncation
  if (st.size === offset) return { lines: [], nextOffset: offset };

  const maxChunk = 512 * 1024;
  if (st.size - offset > maxChunk) offset = st.size - maxChunk;
  const len = st.size - offset;
  const buf = Buffer.allocUnsafe(len);
  const fd = openSync(filePath, 'r');
  try {
    readSync(fd, buf, 0, len, offset);
  } finally {
    closeSync(fd);
  }
  const lastNl = buf.lastIndexOf(0x0a);
  if (lastNl < 0) return { lines: [], nextOffset: offset }; // incomplete line only
  const slice = buf.subarray(0, lastNl + 1).toString('utf8');
  return { lines: slice.split('\n'), nextOffset: offset + lastNl + 1 };
}

function findRecentFiles(rootDir, matchFn, maxAgeMs = 10 * 60 * 1000, maxDepth = 4) {
  if (!existsSync(rootDir)) return [];
  const cutoff = Date.now() - maxAgeMs;
  const out = [];
  const stack = [{ dir: rootDir, depth: 0 }];
  while (stack.length) {
    const { dir, depth } = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = join(dir, ent.name);
      if (ent.isDirectory() && depth < maxDepth) {
        stack.push({ dir: full, depth: depth + 1 });
      } else if (ent.isFile() && matchFn(ent.name)) {
        try {
          const st = statSync(full);
          if (st.mtimeMs >= cutoff) out.push({ path: full, mtimeMs: st.mtimeMs });
        } catch {}
      }
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 10);
}

function pruneCursors(cursors) {
  const entries = Object.entries(cursors || {}).filter(([, v]) => v && Date.now() - (v.seenAt || 0) < 24 * 3600 * 1000);
  entries.sort((a, b) => (b[1].seenAt || 0) - (a[1].seenAt || 0));
  return Object.fromEntries(entries.slice(0, 50));
}

function collectLocalUsage(provider, state, hookCtx) {
  const cursors = { ...(state.fileCursors || {}) };
  const pendingUpdates = {};
  const events = [];

  if (provider === 'antigravity') {
    const files = [];
    if (hookCtx?.transcriptPath && existsSync(hookCtx.transcriptPath)) {
      files.push(hookCtx.transcriptPath);
    } else {
      for (const f of findRecentFiles(join(HOME, '.gemini', 'antigravity-cli', 'brain'), (n) => n === 'transcript.jsonl', 10 * 60 * 1000, 4)) {
        files.push(f.path);
      }
    }
    for (const fp of files) {
      const m = /[\\/]brain[\\/]([^\\/]+)[\\/]/.exec(fp);
      const convId = hookCtx?.conversationId || m?.[1] || 'agy';
      const { lines, nextOffset } = readIncrementalLines(fp, cursors);
      if (nextOffset > (cursors[fp]?.offset || 0) || nextOffset < (cursors[fp]?.offset || 0)) {
        pendingUpdates[fp] = { offset: nextOffset, seenAt: Date.now() };
      }
      for (const line of lines) {
        if (!line.trim() || !line.includes('PLANNER_RESPONSE')) continue;
        let row;
        try {
          row = JSON.parse(line);
        } catch {
          continue;
        }
        if (row?.type !== 'PLANNER_RESPONSE' || row?.status !== 'DONE') continue;
        const inputTokens = Number(row.input_tokens || 0);
        const outputTokens = Number(row.output_tokens || 0);
        const cacheReadTokens = Number(row.cache_read_tokens || 0);
        const totalTokens = inputTokens + outputTokens + cacheReadTokens;
        if (totalTokens <= 0) continue;
        const ts = Date.parse(row.created_at || row.timestamp || '') || Date.now();
        const model = String(row.model || 'antigravity').trim();
        events.push({
          requestId: `${convId}:${row.step_index ?? ts}`,
          ts,
          model,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          totalTokens,
          estimatedCostUsd: estimateCostUsd(model, inputTokens, outputTokens, cacheReadTokens),
        });
      }
    }
  } else if (provider === 'claude') {
    const files = findRecentFiles(join(HOME, '.claude', 'projects'), (n) => n.endsWith('.jsonl'), 10 * 60 * 1000, 3);
    const seenMsgIds = new Set();
    for (const f of files) {
      const { lines, nextOffset } = readIncrementalLines(f.path, cursors);
      if (nextOffset !== (cursors[f.path]?.offset || 0)) {
        pendingUpdates[f.path] = { offset: nextOffset, seenAt: Date.now() };
      }
      for (const line of lines) {
        if (!line.trim() || !line.includes('"usage"')) continue;
        let row;
        try {
          row = JSON.parse(line);
        } catch {
          continue;
        }
        const msg = row?.message;
        const u = msg?.usage;
        if (!u || typeof u !== 'object') continue;
        const msgId = String(msg?.id || row?.uuid || '');
        if (!msgId || seenMsgIds.has(msgId)) continue;
        seenMsgIds.add(msgId);
        const baseIn = Number(u.input_tokens || 0);
        const cacheCreation = Number(u.cache_creation_input_tokens || 0);
        const inputTokens = baseIn + cacheCreation;
        const outputTokens = Number(u.output_tokens || 0);
        const cacheReadTokens = Number(u.cache_read_input_tokens || 0);
        const totalTokens = inputTokens + outputTokens + cacheReadTokens;
        if (totalTokens <= 0) continue;
        const ts = Date.parse(row.timestamp || row.created_at || '') || Date.now();
        const model = String(msg?.model || row?.model || 'claude').trim();
        events.push({
          requestId: msgId,
          ts,
          model,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          totalTokens,
          estimatedCostUsd: estimateCostUsd(model, baseIn, outputTokens, cacheReadTokens, cacheCreation),
        });
      }
    }
  } else if (provider === 'codex') {
    const files = findRecentFiles(join(HOME, '.codex', 'sessions'), (n) => n.startsWith('rollout-') && n.endsWith('.jsonl'), 10 * 60 * 1000, 4);
    for (const f of files) {
      const { lines, nextOffset } = readIncrementalLines(f.path, cursors);
      if (nextOffset !== (cursors[f.path]?.offset || 0)) {
        pendingUpdates[f.path] = { offset: nextOffset, seenAt: Date.now() };
      }
      let latestModel = 'codex';
      for (const line of lines) {
        if (!line.trim()) continue;
        let evt;
        try {
          evt = JSON.parse(line);
        } catch {
          continue;
        }
        if (evt?.payload?.model) latestModel = String(evt.payload.model);
        const tu = evt?.payload?.info?.last_token_usage || evt?.payload?.token_usage;
        if (!tu || typeof tu !== 'object') continue;
        const rawInputTokens = Number(tu.input_tokens || 0);
        const outputTokens = Number(tu.output_tokens || 0);
        const cacheReadTokens = Number(tu.cached_input_tokens || 0);
        const inputTokens = Math.max(0, rawInputTokens - cacheReadTokens);
        const totalTokens = Number(tu.total_tokens || inputTokens + cacheReadTokens + outputTokens);
        if (totalTokens <= 0) continue;
        const ts = Date.parse(evt.timestamp || evt.created_at || '') || Date.now();
        events.push({
          requestId: `${ts}:${totalTokens}`,
          ts,
          model: latestModel,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          totalTokens,
          estimatedCostUsd: estimateCostUsd(latestModel, inputTokens, outputTokens, cacheReadTokens),
        });
      }
    }
  } else if (provider === 'gemini') {
    const files = findRecentFiles(join(HOME, '.gemini', 'tmp'), (n) => n.startsWith('session-') && n.endsWith('.json'), 10 * 60 * 1000, 4);
    const sinceTs = state.lastUsageTs || 0;
    for (const f of files) {
      const sess = readJsonSafe(f.path);
      const messages = Array.isArray(sess?.messages) ? sess.messages : [];
      for (const m of messages) {
        const u = m?.tokens || m?.usageMetadata;
        if (!u || typeof u !== 'object') continue;
        const ts = Date.parse(m?.timestamp || m?.created_at || '') || Date.now();
        if (ts <= sinceTs) continue;
        const model = String(m?.model || 'gemini').trim();
        const rawInputTokens = Number(u.input ?? u.promptTokenCount ?? 0);
        const outputTokens = Number(u.output ?? u.candidatesTokenCount ?? 0);
        const cacheReadTokens = Number(u.cached ?? u.cachedContentTokenCount ?? 0);
        const inputTokens = Math.max(0, rawInputTokens - cacheReadTokens);
        const totalTokens = Number(u.total ?? u.totalTokenCount ?? inputTokens + outputTokens + cacheReadTokens);
        if (totalTokens <= 0) continue;
        events.push({
          requestId: String(m?.id || `${ts}:${totalTokens}`),
          ts,
          model,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          totalTokens,
          estimatedCostUsd: estimateCostUsd(model, inputTokens, outputTokens, cacheReadTokens),
        });
      }
    }
  }

  return { events: events.slice(-100), pendingUpdates };
}

/* ---------------- Credential Inspection & Provider Quota Extractors ---------------- */

function agyChildEnv(homeDir = HOME) {
  return {
    HOME: homeDir,
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    LANG: process.env.LANG || 'C.UTF-8',
    FQD_REPORTER_NO_RECURSE: '1',
  };
}

function resolveAgyBinary(bin = AGY_BIN) {
  if (bin.includes('/')) return bin;
  for (const dir of (process.env.PATH || '/usr/local/bin:/usr/bin:/bin').split(':')) {
    if (!dir) continue;
    const candidate = join(dir, bin);
    if (existsSync(candidate)) return candidate;
  }
  return bin;
}

function getAgyVersion(opts = {}) {
  const cacheDir = opts.cacheDir || CACHE_DIR;
  const agyBin = opts.agyBin || AGY_BIN;
  const cacheFile = join(cacheDir, 'fqd-agy-version.json');
  const resolvedBin = resolveAgyBinary(agyBin);
  let binStat = null;
  try {
    const st = statSync(resolvedBin);
    binStat = { mtimeMs: st.mtimeMs, size: st.size };
  } catch {}

  const cached = readJsonSafe(cacheFile);
  const statMatches = !binStat || (cached?.mtimeMs === binStat.mtimeMs && cached?.size === binStat.size);
  if (cached?.version && statMatches && Date.now() - (cached.fetchedAt || 0) < 24 * 3600 * 1000) {
    return cached.version;
  }
  try {
    const out = execFileSync(agyBin, ['--version'], {
      timeout: 1500,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: agyChildEnv(opts.homeDir || HOME),
      cwd: opts.homeDir || HOME,
    }).trim();
    const ver = out.split(/\s+/)[0] || '1.5.14';
    writeAtomic(
      cacheFile,
      JSON.stringify({
        version: ver,
        ...(binStat ? { mtimeMs: binStat.mtimeMs, size: binStat.size } : {}),
        fetchedAt: Date.now(),
      })
    );
    return ver;
  } catch {
    return cached?.version || '1.5.14';
  }
}

function inspectLocalIdentity(provider, opts = {}) {
  const homeDir = opts.homeDir || HOME;
  if (provider === 'antigravity') {
    const file = join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    const mtime = fileMtimeMs(file);
    const data = mtime ? readJsonSafe(file) : null;
    const tok = data?.token;
    const hasAuth = Boolean(tok?.access_token || tok?.refresh_token);
    const email = data?.id_token_email || undefined;
    const idKey = identityHash(email, tok?.refresh_token);
    return { credFile: file, credMtime: mtime, loggedOut: !hasAuth, email, idKey };
  }
  if (provider === 'claude') {
    const file = join(HOME, '.claude', '.credentials.json');
    const mtime = fileMtimeMs(file);
    const data = mtime ? readJsonSafe(file) : null;
    const oauth = data?.claudeAiOauth;
    const claudeJson = readJsonSafe(join(HOME, '.claude.json'));
    const email = claudeJson?.oauthAccount?.emailAddress || undefined;
    const idKey = identityHash(email, oauth?.refreshToken);
    return { credFile: file, credMtime: mtime, loggedOut: !oauth?.accessToken, accessToken: oauth?.accessToken, expiry: oauth?.expiresAt, plan: oauth?.subscriptionType || '', email, idKey };
  }
  if (provider === 'gemini') {
    const file = join(HOME, '.gemini', 'oauth_creds.json');
    const mtime = fileMtimeMs(file);
    const data = mtime ? readJsonSafe(file) : null;
    const accounts = readJsonSafe(join(HOME, '.gemini', 'google_accounts.json'));
    const email = accounts?.active || undefined;
    const idKey = identityHash(email, data?.refresh_token);
    return { credFile: file, credMtime: mtime, loggedOut: !data?.access_token, accessToken: data?.access_token, expiry: data?.expiry_date, email, idKey };
  }
  // codex
  const file = join(HOME, '.codex', 'auth.json');
  const mtime = fileMtimeMs(file);
  const data = mtime ? readJsonSafe(file) : null;
  const claims = decodeJwtPayload(data?.tokens?.id_token);
  const email = claims?.email || undefined;
  const authClaims = claims?.['https://api.openai.com/auth'] || {};
  const idKey = identityHash(email, data?.tokens?.refresh_token);
  return {
    credFile: file,
    credMtime: mtime,
    loggedOut: !data?.tokens?.access_token,
    accessToken: data?.tokens?.access_token,
    refreshToken: data?.tokens?.refresh_token,
    plan: authClaims.chatgpt_plan_type || '',
    accountId: authClaims.chatgpt_account_id || data?.tokens?.account_id || undefined,
    email,
    idKey,
  };
}

async function extractClaude(idInfo, state, signal) {
  if (isExpiryPassed(idInfo.expiry)) return null;
  const resp = await fetch('https://api.anthropic.com/api/oauth/usage', {
    headers: {
      Authorization: `Bearer ${idInfo.accessToken}`,
      'anthropic-beta': 'oauth-2025-04-20',
      'User-Agent': 'claude-code/2.1.0 (linux; x64)',
      Accept: 'application/json',
    },
    signal,
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    const st = recordUpstreamError(state, resp.status, text, resp.headers.get('retry-after'), idInfo.credMtime, idInfo.idKey);
    return { status: st, email: idInfo.email, plan: idInfo.plan, buckets: [], errorMessage: `HTTP ${resp.status}` };
  }
  clearUpstreamErrors(state);
  const data = await resp.json();
  const buckets = [];
  for (const [key, label, windowType] of [
    ['five_hour', 'Session (5h)', 'session_5h'],
    ['seven_day', 'Weekly', 'weekly_7d'],
    ['seven_day_opus', 'Weekly · Opus', 'weekly_7d'],
    ['seven_day_sonnet', 'Weekly · Sonnet', 'weekly_7d'],
  ]) {
    const w = data?.[key];
    if (w && typeof w.utilization === 'number') {
      buckets.push({ id: key, label, windowType, usedPct: w.utilization, resetsAt: w.resets_at || null });
    }
  }
  return { status: 'ok', email: idInfo.email, plan: idInfo.plan, buckets };
}

function parseCodexWindow(id, fallbackLabel, w) {
  if (!w || typeof w !== 'object') return null;
  const usedPct = typeof w.used_percent === 'number' ? w.used_percent : typeof w.usedPercent === 'number' ? w.usedPercent : null;
  if (usedPct === null) return null;
  let resetsAt = null;
  const rawReset = w.resets_at ?? w.reset_at;
  if (typeof rawReset === 'number') resetsAt = new Date(rawReset * 1000).toISOString();
  else if (typeof rawReset === 'string') resetsAt = rawReset;
  const mins = w.window_minutes ?? (w.limit_window_seconds ? w.limit_window_seconds / 60 : undefined);
  const windowType = mins && mins >= 6 * 24 * 60 ? 'weekly_7d' : 'session_5h';
  return { id, label: windowType === 'weekly_7d' ? 'Codex · Weekly' : fallbackLabel, windowType, usedPct, resetsAt };
}

async function extractCodex(idInfo, state, signal, force, allowNetworkFallback = true) {
  const recent = findRecentFiles(join(HOME, '.codex', 'sessions'), (n) => n.startsWith('rollout-') && n.endsWith('.jsonl'), 30 * 86400 * 1000, 4);
  if (recent.length) {
    try {
      const st = statSync(recent[0].path);
      const start = Math.max(0, st.size - 262_144);
      const len = st.size - start;
      const buf = Buffer.allocUnsafe(len);
      const fd = openSync(recent[0].path, 'r');
      try {
        readSync(fd, buf, 0, len, start);
      } finally {
        closeSync(fd);
      }
      const lines = buf.toString('utf8').split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes('rate_limits')) continue;
        try {
          const evt = JSON.parse(lines[i]);
          const rl = evt?.payload?.rate_limits || evt?.rate_limits;
          if (rl) {
            const b = [];
            const p = parseCodexWindow('primary', 'Codex · 5h', rl.primary || rl.primary_window);
            const s = parseCodexWindow('secondary', 'Codex · Weekly', rl.secondary || rl.secondary_window);
            if (p) b.push(p);
            if (s) b.push(s);
            if (b.length > 0) return { status: 'ok', email: idInfo.email, plan: idInfo.plan, buckets: b };
          }
        } catch {}
      }
      // If a rollout file exists but last 256KB had no rate_limits, avoid unnecessary wham/usage probe
      return null;
    } catch {
      if (!allowNetworkFallback) return null;
    }
  }

  if (!allowNetworkFallback) return null;
  const accessClaims = decodeJwtPayload(idInfo.accessToken);
  if (accessClaims?.exp && isExpiryPassed(accessClaims.exp * 1000)) return null;
  const effectiveNetDebounce = state.remoteNetDebounceSec || NET_DEBOUNCE_SEC;
  if (!force && state.lastNetAttemptAt && Date.now() < state.lastNetAttemptAt + jitteredMs(effectiveNetDebounce)) return null;

  state.lastNetAttemptAt = Date.now();
  const headers = {
    Authorization: `Bearer ${idInfo.accessToken}`,
    'User-Agent': 'codex_cli_rs/0.1.0 (terminal)',
    Accept: 'application/json',
    originator: 'codex_cli_rs',
  };
  if (idInfo.accountId) headers['ChatGPT-Account-Id'] = idInfo.accountId;

  const resp = await fetch('https://chatgpt.com/backend-api/wham/usage', { headers, signal });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    const st = recordUpstreamError(state, resp.status, text, resp.headers.get('retry-after'), idInfo.credMtime, idInfo.idKey);
    return { status: st, email: idInfo.email, plan: idInfo.plan, buckets: [], errorMessage: `HTTP ${resp.status}` };
  }
  clearUpstreamErrors(state);
  const body = await resp.json();
  const rl = body?.rate_limit || body?.rateLimits || {};
  const buckets = [];
  const p = parseCodexWindow('primary', 'Codex · 5h', rl.primary_window || rl.primary);
  const s = parseCodexWindow('secondary', 'Codex · Weekly', rl.secondary_window || rl.secondary);
  if (p) buckets.push(p);
  if (s) buckets.push(s);
  return { status: 'ok', email: idInfo.email, plan: body?.plan_type || idInfo.plan, buckets };
}

function parseAgyUsageOutput(rawOutput) {
  const buckets = [];
  const seen = new Set();
  const lines = String(rawOutput || '').replace(/\r/g, '').split('\n');

  for (const line of lines) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;

    const group = parts[0].trim();
    const label = parts[1].trim();
    const pctRaw = parts[2].trim();
    const resetRaw = (parts[3] || '').trim();
    if (!group || !label) continue;

    const groupLower = group.toLowerCase();
    let family = 'other';
    let slug = '';
    if (groupLower.includes('argon')) {
      family = 'argon';
    } else if (groupLower.includes('gemini')) {
      family = 'gemini';
    } else if (
      groupLower.includes('3p') ||
      groupLower.includes('claude') ||
      groupLower.includes('gpt') ||
      groupLower.includes('third')
    ) {
      family = '3p';
    } else {
      slug = groupLower.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'unknown';
    }

    const labelLower = label.toLowerCase();
    const is5h = /(^|[-_ ])(5h|5-hour|five[ _-]*hour)/.test(labelLower);
    const isWeekly = !is5h && /weekly|7d|7-day|week/.test(labelLower);
    const windowType = is5h ? 'session_5h' : isWeekly ? 'weekly_7d' : 'sliding_window';
    const suffix = is5h ? '5h' : isWeekly ? 'weekly' : 'quota';
    const id = family === 'other' ? `other_${slug}_${suffix}` : `${family}_${suffix}`;
    if (seen.has(id)) continue;
    seen.add(id);

    let remainingPct = null;
    let usedPct = null;
    let reason;
    const m = pctRaw.match(/^\s*(\d+(?:\.\d+)?)\s*%?\s*$/);
    if (m) {
      const val = Number(m[1]);
      if (Number.isFinite(val) && val >= 0 && val <= 100) {
        remainingPct = Math.round(val * 100) / 100;
        usedPct = Math.max(0, Math.min(100, Math.round((100 - val) * 100) / 100));
      } else {
        reason = pctRaw || 'quota info unavailable';
      }
    } else {
      reason = pctRaw || 'quota info unavailable';
    }

    if (remainingPct === null) {
      logError(`antigravity: unknown pct for ${id}: ${reason}`);
    }

    let resetsAt = null;
    if (resetRaw) {
      const parsed = Date.parse(resetRaw);
      if (Number.isFinite(parsed)) resetsAt = new Date(parsed).toISOString();
    }

    buckets.push({
      id,
      label: `${family === 'other' ? slug : family} ${suffix}`,
      family,
      windowType,
      usedPct,
      remainingPct,
      resetsAt,
      ...(reason ? { reason } : {}),
    });
  }
  return buckets;
}

function parseAgyModelsOutput(rawOutput) {
  const models = [];
  const seen = new Set();
  const lines = String(rawOutput || '').replace(/\r/g, '').split('\n');
  for (const line of lines) {
    if (!line.trim()) continue;
    const cols = line.split('\t');
    const id = (cols.length >= 2 ? cols[0] : line).trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]+$/.test(id)) continue;
    if (/^(error|warning|notice|fetching)$/i.test(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    models.push(id);
  }
  return models;
}

const ALLOWED_ACTION_URL_HOSTS = new Set(['accounts.google.com', 'support.google.com', 'goo.gle']);

function isAllowlistedGoogleUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return ALLOWED_ACTION_URL_HOSTS.has(host) || host.endsWith('.google.com');
  } catch {
    return false;
  }
}

function extractActionUrl(text) {
  const matches = String(text || '').match(/https:\/\/[^\s)"'<>\x00-\x1F\x7F]+/g);
  if (!matches) return null;
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;:!?]+$/, '');
    if (cleaned.length <= 512 && isAllowlistedGoogleUrl(cleaned)) {
      return cleaned;
    }
  }
  return null;
}

const AGY_ANCHOR_RE =
  /^\s*(?:[⎿│└✗✘•>*-]\s*)*(Error:|error:|Eligibility check failed|antigravity (?:exited|reported error)|rpc error: code =|\[agy\])/;
const AGY_PROMPT_FOOTER_RE = /^\s*\? for shortcuts/;
const AGY_CHROME_RE = /⚠\s*(?:Eligibility Check|Account (?:Suspended|Disabled)|Sign[- ]in Required)\s*$/;
const TIER_A_TRANSIENT_RE =
  /(?<!:)\b50[234]\b|temporarily unavailable|deadline exceeded|econnreset|etimedout/i;
const TIER_A_EXPLICIT_OVERRIDE_RE =
  /\bVALIDATION_REQUIRED\b|verify\s+your\s+account\s+to\s+continue|please\s+verify\s+your\s+account|\bTOS_VIOLATION\b|\bWORKSPACE_TOS_VIOLATION\b|account\s+(?:has\s+been\s+|is\s+|was\s+)?(?:disabled|suspended|banned)|invalid_grant|run\s+\/logout\s+to\s+sign\s+in\s+again/i;

function hasAgyBlockIndicator(text) {
  return /eligibility check failed|verify\s+your\s+account|\bVALIDATION_REQUIRED\b|\bTOS_VIOLATION\b|\bWORKSPACE_TOS_VIOLATION\b|(?:this|your current)\s+account\s+is\s+not\s+eligible\s+for\s+antigravity|\bINELIGIBLE_ACCOUNT\b|account\s+(?:has\s+been\s+|is\s+|was\s+)?(?:disabled|suspended|banned)/i.test(
    String(text || '')
  );
}

function classifyTierABlock(block, allowIneligibleProse) {
  const actionUrl = extractActionUrl(block);
  if (TIER_A_TRANSIENT_RE.test(block) && !TIER_A_EXPLICIT_OVERRIDE_RE.test(block)) {
    return { status: 'error', httpCode: 500, kind: 'error', actionUrl: null };
  }
  if (/\bVALIDATION_REQUIRED\b|verify\s+your\s+account\s+to\s+continue|please\s+verify\s+your\s+account|verification_url/i.test(block)) {
    return { status: 'needs_verification', httpCode: 403, kind: 'needs_verification', actionUrl };
  }
  if (/\bTOS_VIOLATION\b|\bWORKSPACE_TOS_VIOLATION\b|account\s+(?:has\s+been\s+|is\s+|was\s+)?(?:disabled|suspended|banned)/i.test(block)) {
    return { status: 'quarantined', httpCode: 403, kind: 'tos_suspended', actionUrl };
  }
  if (
    /\bINELIGIBLE_ACCOUNT\b|\bUNSUPPORTED_LOCATION\b|\bRESTRICTED_AGE\b|\bRESTRICTED_DASHER_USER\b/i.test(block) ||
    (allowIneligibleProse && /(?:this|your current)\s+account\s+is\s+not\s+eligible\s+for\s+antigravity/i.test(block))
  ) {
    return { status: 'quarantined', httpCode: 403, kind: 'ineligible', actionUrl };
  }
  if (/invalid_grant|run\s+\/logout\s+to\s+sign\s+in\s+again|not\s+logged\s+in/i.test(block)) {
    return { status: 'reauth_required', httpCode: 401, kind: 'auth_revoked', actionUrl };
  }
  return { status: 'error', httpCode: 500, kind: 'error', actionUrl: null };
}

function classifyAgyExitTail(text, { interactive = false } = {}) {
  const raw = String(text || '');
  if (!raw.trim()) return { status: 'error', httpCode: 500, kind: 'error', actionUrl: null };

  if (interactive) {
    const lines = raw.split(/\r?\n/);
    // Only agy's own startup region counts: after its first prompt-box footer and before
    // the footer is redrawn for the first submitted turn. Without a footer, the header must
    // be the first non-blank line; any text before it is worker output quoting the refusal.
    const startupFooter = lines.findIndex((l) => AGY_PROMPT_FOOTER_RE.test(l));
    let startupBegin;
    let startupEnd;
    if (startupFooter >= 0) {
      startupBegin = startupFooter + 1;
      startupEnd = lines.findIndex((l, idx) => idx > startupFooter && AGY_PROMPT_FOOTER_RE.test(l));
      if (startupEnd < 0) startupEnd = lines.length;
    } else {
      startupBegin = lines.findIndex((l) => l.trim());
      startupEnd = startupBegin + 1;
    }
    const anchorLimit = startupFooter >= 0 ? startupEnd - 1 : lines.length - 1;
    for (let i = startupBegin; i < startupEnd; i++) {
      if (!AGY_CHROME_RE.test(lines[i])) continue;
      for (let j = i + 1; j <= Math.min(anchorLimit, i + 3); j++) {
        if (!AGY_ANCHOR_RE.test(lines[j])) continue;
        const unwrapped = lines.slice(j, Math.min(lines.length, j + 12)).join(' ').replace(/\s+/g, ' ').trim();
        const res = classifyTierABlock(unwrapped, true);
        if (res.status !== 'error') return { ...res, reason: unwrapped.slice(0, 300) };
      }
    }
    return { status: 'error', httpCode: 500, kind: 'error', actionUrl: null };
  }

  const tailLines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-5);

  const matched = [];
  let lastMatchedIdx = -1;
  for (let i = 0; i < tailLines.length; i++) {
    const line = tailLines[i];
    if (AGY_ANCHOR_RE.test(line)) {
      matched.push(line);
      lastMatchedIdx = i;
    } else if (lastMatchedIdx === i - 1 && extractActionUrl(line)) {
      matched.push(line);
      lastMatchedIdx = i;
    }
  }
  if (matched.length === 0 || lastMatchedIdx !== tailLines.length - 1) {
    return { status: 'error', httpCode: 500, kind: 'error', actionUrl: null };
  }
  const block = matched.join(' ');
  const res = classifyTierABlock(block, false);
  return res.status === 'error' ? res : { ...res, reason: block.replace(/\s+/g, ' ').trim().slice(0, 300) };
}

function classifyAgyCliError(msg) {
  const raw = String(msg || '');
  const text = raw.replace(/\s+/g, ' ').trim();
  const actionUrl = extractActionUrl(raw);
  if (/\bVALIDATION_REQUIRED\b|verify\s+your\s+account\s+to\s+continue|please\s+verify\s+your\s+account|verification_url/i.test(text)) {
    return { status: 'needs_verification', httpCode: 403, kind: 'needs_verification', actionUrl };
  }
  if (/\bTOS_VIOLATION\b|\bWORKSPACE_TOS_VIOLATION\b|terms of service|appeal_url|account\s+(?:has\s+been\s+|is\s+|was\s+)?(?:disabled|suspended|banned)/i.test(text)) {
    return { status: 'quarantined', httpCode: 403, kind: 'tos_suspended', actionUrl };
  }
  if (/(?<!:)\b429\b|NON_RETRYABLE_QUOTA_EXCEEDED|rate.?limit|too many requests|resource.?exhausted|quota.?exceeded|individual quota reached/i.test(text)) {
    return { status: 'rate_limited', httpCode: 429, kind: 'rate_limited', actionUrl: null };
  }
  if (
    /\bPERMISSION_DENIED\b|(?<!:)\b403\b|forbidden|\bINELIGIBLE_ACCOUNT\b|\bUNSUPPORTED_LOCATION\b|\bRESTRICTED_AGE\b|\bRESTRICTED_DASHER_USER\b|(?:this|your current)\s+account\s+is\s+not\s+eligible\s+for\s+antigravity/i.test(
      text
    )
  ) {
    return { status: 'quarantined', httpCode: 403, kind: 'ineligible', actionUrl };
  }
  if (/(?<!:)\b401\b|invalid_grant|invalid_scope|\bUNAUTHENTICATED\b|run\s+\/logout\s+to\s+sign\s+in\s+again|reauth|not logged in|login required/i.test(text)) {
    return { status: 'reauth_required', httpCode: 401, kind: 'auth_revoked', actionUrl };
  }
  return { status: 'error', httpCode: 500, kind: 'error', actionUrl: null };
}

function readFreshPoolState(linuxUser, debounceSec, sharedReadingsDir = resolveSharedReadingsDir(), nowSec = Math.floor(Date.now() / 1000)) {
  if (!sharedReadingsDir) return null;
  const stateFile = join(sharedReadingsDir, `${linuxUser}.state.json`);
  const data = readJsonSafe(stateFile);
  const gem = data?.quota?.['Gemini Models'];
  if (!gem || typeof gem.checked_at !== 'number') return null;
  if (nowSec - gem.checked_at >= debounceSec) return null;

  const buckets = [];
  const toIso = (raw) => {
    if (!raw || typeof raw !== 'string') return null;
    const ms = Date.parse(raw.trim());
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  };
  if (typeof gem.weekly_pct === 'number' && Number.isFinite(gem.weekly_pct) && gem.weekly_pct >= 0 && gem.weekly_pct <= 100) {
    const remainingPct = Math.round(gem.weekly_pct * 100) / 100;
    buckets.push({
      id: 'gemini_weekly',
      label: 'gemini weekly',
      family: 'gemini',
      windowType: 'weekly_7d',
      usedPct: Math.max(0, Math.min(100, Math.round((100 - remainingPct) * 100) / 100)),
      remainingPct,
      resetsAt: toIso(gem.weekly_reset),
    });
  }
  if (typeof gem.five_hour_pct === 'number' && Number.isFinite(gem.five_hour_pct) && gem.five_hour_pct >= 0 && gem.five_hour_pct <= 100) {
    const remainingPct = Math.round(gem.five_hour_pct * 100) / 100;
    buckets.push({
      id: 'gemini_5h',
      label: 'gemini 5h',
      family: 'gemini',
      windowType: 'session_5h',
      usedPct: Math.max(0, Math.min(100, Math.round((100 - remainingPct) * 100) / 100)),
      remainingPct,
      resetsAt: toIso(gem.five_hour_reset),
    });
  }
  if (buckets.length === 0) return null;
  return { buckets, checkedAt: gem.checked_at };
}

function execAgyCli(args, opts = {}) {
  if (typeof opts.execAgy === 'function') {
    return opts.execAgy(args, opts);
  }
  const agyBin = opts.agyBin || AGY_BIN;
  const homeDir = opts.homeDir || HOME;
  const timeoutMs = opts.timeoutMs || loadConfig().agyLiveTimeoutMs || AGY_LIVE_TIMEOUT_MS;
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      agyBin,
      args,
      {
        cwd: homeDir,
        env: agyChildEnv(homeDir),
        timeout: timeoutMs,
        encoding: 'utf8',
        maxBuffer: 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = [stderr, stdout, err.message].filter((s) => typeof s === 'string' && s.trim()).join(' | ');
          const wrapped = new Error(detail || `agy ${args.join(' ')} failed`);
          wrapped.code = err.code;
          wrapped.killed = err.killed;
          if (typeof err.code === 'string') wrapped.localFailure = true;
          return rejectPromise(wrapped);
        }
        resolvePromise({ stdout: stdout || '', stderr: stderr || '' });
      }
    );
  });
}

async function getAgyModels(linuxUser, opts = {}) {
  const sharedReadingsDir = opts.sharedReadingsDir ?? resolveSharedReadingsDir();
  const cacheDir = opts.cacheDir || CACHE_DIR;
  const nowMs = opts.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);

  if (sharedReadingsDir) {
    const poolModelsFile = join(sharedReadingsDir, `${linuxUser}.models.json`);
    const poolModels = readJsonSafe(poolModelsFile);
    if (
      poolModels &&
      typeof poolModels.fetched_at === 'number' &&
      nowSec - poolModels.fetched_at < AGY_MODELS_TTL_MS / 1000 &&
      Array.isArray(poolModels.models) &&
      poolModels.models.length > 0
    ) {
      return poolModels.models;
    }
  }

  const localCacheFile = join(cacheDir, 'fqd-agy-models.json');
  const cached = readJsonSafe(localCacheFile);
  if (
    cached &&
    typeof cached.fetchedAt === 'number' &&
    nowMs - cached.fetchedAt < AGY_MODELS_TTL_MS &&
    Array.isArray(cached.models) &&
    cached.models.length > 0
  ) {
    return cached.models;
  }

  try {
    const runModels = () => execAgyCli(['models'], opts);
    const { stdout } = opts.withLock
      ? await opts.withLock(linuxUser, runModels, opts)
      : await withAgyLiveLock(linuxUser, runModels, opts);
    const models = parseAgyModelsOutput(stdout);
    if (models.length > 0) {
      try {
        writeAtomic(localCacheFile, JSON.stringify({ fetchedAt: nowMs, models }));
      } catch {}
      return models;
    }
  } catch (err) {
    logError(`antigravity: agy models failed: ${err?.message || err}`);
  }
  return Array.isArray(cached?.models) ? cached.models : [];
}

function carriedForwardBuckets(cacheDir, email, poolBuckets) {
  const cached = readJsonSafe(join(cacheDir, 'fqd-last-quota-raw-antigravity.json'));
  if (!cached || typeof cached.rawUsage !== 'string') return [];
  if (cached.email && email && String(cached.email).toLowerCase() !== String(email).toLowerCase()) return [];
  const poolIds = new Set(poolBuckets.map((b) => b.id));
  return parseAgyUsageOutput(cached.rawUsage)
    .filter((b) => b.family !== 'gemini' && !poolIds.has(b.id))
    .map((b) =>
      b.windowType === 'session_5h' && !b.resetsAt
        ? { ...b, usedPct: null, remainingPct: null, reason: 'cached 5h reading without reset time' }
        : b
    );
}

async function extractAntigravityCli(idInfo, state, linuxUser, debounceSec, opts = {}) {
  const sharedReadingsDir = opts.sharedReadingsDir ?? resolveSharedReadingsDir();
  const cacheDir = opts.cacheDir || CACHE_DIR;
  const lockFn = opts.withLock || withAgyLiveLock;

  // Dedupe: if an external tool (configured via FQD_AGY_SHARED_READINGS_DIR) already queried this user within the debounce window, ingest its state.json
  if (!opts.skipPoolCache && sharedReadingsDir) {
    const poolFresh = readFreshPoolState(linuxUser, debounceSec, sharedReadingsDir);
    if (poolFresh) {
      clearUpstreamErrors(state);
      const availableModels = await getAgyModels(linuxUser, { ...opts, sharedReadingsDir });
      return {
        status: 'ok',
        source: 'pool_cache',
        email: idInfo.email,
        plan: '',
        buckets: [...poolFresh.buckets, ...carriedForwardBuckets(cacheDir, idInfo.email, poolFresh.buckets)],
        availableModels,
        activeAt: new Date(poolFresh.checkedAt * 1000).toISOString(),
      };
    }
  }

  let rawUsage = '';
  try {
    const { stdout } = await lockFn(linuxUser, () => execAgyCli(['-p', '/usage'], opts), opts);
    rawUsage = stdout;
  } catch (err) {
    const msg = err?.message || String(err);
    if (err?.localFailure) {
      logError(`antigravity: agy -p /usage skipped (local failure): ${msg}`);
      return null;
    }
    const classified = classifyAgyCliError(msg);
    const mapped = recordUpstreamError(
      state,
      classified.httpCode,
      msg,
      null,
      idInfo.credMtime,
      idInfo.idKey,
      classified.status,
      classified.actionUrl
    );
    logError(`antigravity: agy -p /usage failed (${mapped}): ${msg}`);
    return {
      status: mapped === 'error' ? classified.status : mapped,
      email: idInfo.email,
      plan: '',
      buckets: [],
      errorMessage: msg.slice(0, 300),
      rawErrorText: msg,
      ...(classified.actionUrl ? { actionUrl: classified.actionUrl } : {}),
    };
  }

  if (hasAgyBlockIndicator(rawUsage)) {
    const classified = classifyAgyCliError(rawUsage);
    const mapped = recordUpstreamError(
      state,
      classified.httpCode,
      rawUsage,
      null,
      idInfo.credMtime,
      idInfo.idKey,
      classified.status,
      classified.actionUrl
    );
    logError(`antigravity: agy -p /usage reported block (${mapped})`);
    return {
      status: mapped === 'error' ? classified.status : mapped,
      email: idInfo.email,
      plan: '',
      buckets: [],
      errorMessage: rawUsage.trim().slice(0, 300),
      rawErrorText: rawUsage,
      ...(classified.actionUrl ? { actionUrl: classified.actionUrl } : {}),
    };
  }

  const buckets = parseAgyUsageOutput(rawUsage);
  if (buckets.length === 0) {
    const msg = rawUsage.trim() || 'agy -p /usage returned no quota rows';
    const classified = classifyAgyCliError(msg);
    const mapped = recordUpstreamError(
      state,
      classified.httpCode,
      msg,
      null,
      idInfo.credMtime,
      idInfo.idKey,
      classified.status,
      classified.actionUrl
    );
    logError(`antigravity: agy -p /usage unparseable (${mapped}): ${msg}`);
    return {
      status: mapped === 'error' ? classified.status : mapped,
      email: idInfo.email,
      plan: '',
      buckets: [],
      errorMessage: msg.slice(0, 300),
      rawErrorText: msg,
      ...(classified.actionUrl ? { actionUrl: classified.actionUrl } : {}),
    };
  }

  clearUpstreamErrors(state);
  try {
    writeAtomic(
      join(cacheDir, 'fqd-last-quota-raw-antigravity.json'),
      JSON.stringify({ fetchedAt: new Date().toISOString(), email: idInfo.email || '', rawUsage }, null, 2)
    );
  } catch {}

  const availableModels = await getAgyModels(linuxUser, opts);
  return {
    status: 'ok',
    email: idInfo.email,
    plan: '',
    buckets,
    availableModels,
  };
}

async function extractCloudCode(provider, idInfo, state, signal) {
  if (isExpiryPassed(idInfo.expiry)) return null;
  const host = 'https://cloudcode-pa.googleapis.com';
  const ua = 'GeminiCLI/0.1.0 (linux; x64)';
  const headers = {
    Authorization: `Bearer ${idInfo.accessToken}`,
    'User-Agent': ua,
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };

  const profileFile = join(CACHE_DIR, 'fqd-gemini-profile.json');
  const cached = readJsonSafe(profileFile);
  const profileFresh =
    Boolean(idInfo.email) &&
    cached &&
    cached.email === idInfo.email &&
    typeof cached.fetchedAt === 'number' &&
    Date.now() - cached.fetchedAt < PROFILE_TTL_MS;

  let project = profileFresh ? cached.project : undefined;
  let plan = profileFresh ? cached.plan || '' : '';

  if (!profileFresh) {
    const loadResp = await fetch(`${host}/v1internal:loadCodeAssist`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ metadata: { ideType: 'GEMINI_CLI' } }),
      signal,
    });
    if (!loadResp.ok) {
      const text = await loadResp.text().catch(() => '');
      const st = recordUpstreamError(state, loadResp.status, text, loadResp.headers.get('retry-after'), idInfo.credMtime, idInfo.idKey);
      return { status: st, email: idInfo.email, plan: '', buckets: [], errorMessage: `HTTP ${loadResp.status}` };
    }
    const loadData = await loadResp.json();
    const rawProj = loadData?.cloudaicompanionProject;
    project = typeof rawProj === 'string' ? rawProj : rawProj?.id || undefined;
    plan = loadData?.paidTier?.name || loadData?.currentTier?.name || '';
    if (idInfo.email) {
      try {
        writeAtomic(profileFile, JSON.stringify({ email: idInfo.email, project, plan, fetchedAt: Date.now() }));
      } catch {}
    }
  }

  const quotaResp = await fetch(`${host}/v1internal:retrieveUserQuota`, {
    method: 'POST',
    headers,
    body: JSON.stringify(project ? { project } : {}),
    signal,
  });
  if (!quotaResp.ok) {
    const text = await quotaResp.text().catch(() => '');
    const st = recordUpstreamError(state, quotaResp.status, text, quotaResp.headers.get('retry-after'), idInfo.credMtime, idInfo.idKey);
    return { status: st, email: idInfo.email, plan, buckets: [], errorMessage: `HTTP ${quotaResp.status}` };
  }
  clearUpstreamErrors(state);
  const quotaData = await quotaResp.json();
  try {
    writeAtomic(
      join(CACHE_DIR, `fqd-last-quota-raw-${provider}.json`),
      JSON.stringify({ fetchedAt: new Date().toISOString(), data: quotaData }, null, 2)
    );
  } catch {}
  const buckets = [];
  const seen = new Set();
  for (const b of Array.isArray(quotaData?.buckets) ? quotaData.buckets : []) {
    const modelId = String(b?.modelId || b?.bucketId || 'gemini').trim();
    const id = modelId.replace(/[^a-zA-Z0-9_.-]/g, '_');
    if (seen.has(id)) continue;
    let remFrac = typeof b?.remainingFraction === 'number' ? b.remainingFraction : null;
    if (remFrac === null && b?.resetTime) remFrac = 0;
    if (remFrac === null) continue;
    seen.add(id);
    buckets.push({
      id,
      label: modelId,
      windowType: 'sliding_window',
      usedPct: Math.max(0, Math.min(100, Math.round((1 - remFrac) * 10000) / 100)),
      resetsAt: b?.resetTime || null,
    });
  }
  return { status: 'ok', email: idInfo.email, plan, buckets, availableModels: [] };
}

/* ---------------- --install Mode (Safe Hook Merging) ---------------- */

function readJsonStrictOrEmpty(filePath) {
  if (!existsSync(filePath)) return {};
  const raw = readFileSync(filePath, 'utf8');
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}

function mergeJsonHooks(filePath, eventNames, cmd, scriptPath) {
  mkdirSync(dirname(filePath), { recursive: true });
  const cfg = readJsonStrictOrEmpty(filePath);
  cfg.hooks = cfg.hooks || {};
  let changed = false;
  for (const ev of eventNames) {
    const arr = Array.isArray(cfg.hooks[ev]) ? cfg.hooks[ev] : [];
    if (!JSON.stringify(arr).includes(scriptPath)) {
      arr.push({ hooks: [{ type: 'command', command: cmd }] });
      cfg.hooks[ev] = arr;
      changed = true;
    }
  }
  if (changed) writeFileSync(filePath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
}

function mergeAgyHooks(filePath, cmd, scriptPath) {
  mkdirSync(dirname(filePath), { recursive: true });
  const cfg = readJsonStrictOrEmpty(filePath);
  const existing = cfg['fqd-quota-reporter'] && typeof cfg['fqd-quota-reporter'] === 'object' ? cfg['fqd-quota-reporter'] : {};
  let changed = false;
  for (const ev of ['SessionStart', 'Stop']) {
    const arr = Array.isArray(existing[ev]) ? existing[ev] : [];
    if (!JSON.stringify(arr).includes(scriptPath)) {
      arr.push({ type: 'command', command: cmd, timeout: 10 });
      existing[ev] = arr;
      changed = true;
    }
  }
  if (changed) {
    cfg['fqd-quota-reporter'] = existing;
    writeFileSync(filePath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  }
}

function installHooks(providers = ['antigravity', 'gemini', 'codex']) {
  const wanted = new Set(providers.map((p) => (p === 'agy' ? 'antigravity' : p === 'chatgpt' ? 'codex' : p.toLowerCase())));
  const scriptPath = resolve(process.argv[1]);
  const nodeBin = JSON.stringify(process.execPath);
  const cmdFor = (prov) => `${nodeBin} ${JSON.stringify(scriptPath)} --provider ${prov} --detached 2>/dev/null || true`;
  const installed = [];

  if (wanted.has('claude')) {
    mergeJsonHooks(join(HOME, '.claude', 'settings.json'), ['Stop', 'SessionStart'], cmdFor('claude'), scriptPath);
    installed.push('Claude (~/.claude/settings.json)');
  }
  if (wanted.has('gemini')) {
    mergeJsonHooks(join(HOME, '.gemini', 'settings.json'), ['AfterAgent', 'SessionStart'], cmdFor('gemini'), scriptPath);
    installed.push('Gemini CLI (~/.gemini/settings.json)');
  }
  if (wanted.has('antigravity')) {
    mergeAgyHooks(join(HOME, '.gemini', 'config', 'hooks.json'), cmdFor('antigravity'), scriptPath);
    installed.push('AGY (~/.gemini/config/hooks.json)');
  }
  if (wanted.has('codex')) {
    const codexFile = join(HOME, '.codex', 'config.toml');
    mkdirSync(dirname(codexFile), { recursive: true });
    const existingToml = existsSync(codexFile) ? readFileSync(codexFile, 'utf8') : '';
    if (!existingToml.includes(scriptPath)) {
      if (/^\s*notify\s*=/m.test(existingToml)) {
        console.warn('Warning: ~/.codex/config.toml already defines notify = ...; skipping Codex hook.');
      } else {
        const notifyLine = `notify = [${nodeBin}, ${JSON.stringify(scriptPath)}, "--provider", "codex", "--detached"]\n`;
        writeFileSync(codexFile, notifyLine + existingToml, 'utf8');
        installed.push('Codex (~/.codex/config.toml)');
      }
    } else {
      installed.push('Codex (~/.codex/config.toml)');
    }
  }
  console.log(`FQD hooks installed (${installed.join(', ') || 'none'}).`);
}

/* ---------------- Main Orchestration ---------------- */

function applyRemoteSettings(state, json, now) {
  if (!json || typeof json !== 'object') return;
  if (typeof json.status === 'string' && json.status) {
    state.lastFqdStatus = json.status;
    state.lastFqdStatusAt = now;
  }
  state.paused = Boolean(json.paused);
  const holdExpMs = json.holdExpiresAt ? Date.parse(json.holdExpiresAt) : NaN;
  state.holdExpiresAtMs = Number.isFinite(holdExpMs) ? holdExpMs : null;
  if (state.paused) {
    state.pausedCheckAt = Math.min(now + PAUSED_CHECK_TTL_MS, state.holdExpiresAtMs || Infinity);
  } else {
    state.pausedCheckAt = 0;
  }
  if (json.pollingMode === 'manual' || json.pollingMode === 'auto') {
    state.remotePollingMode = json.pollingMode;
    state.remoteSettingsSyncedAt = now;
  }
  if (typeof json.netDebounceSec === 'number' && Number.isFinite(json.netDebounceSec) && json.netDebounceSec >= 60) {
    state.remoteNetDebounceSec = json.netDebounceSec;
    if (state.lastAttemptAt && state.nextAllowedAt) {
      state.nextAllowedAt = Math.min(state.nextAllowedAt, state.lastAttemptAt + jitteredMs(json.netDebounceSec));
    }
  }
}

const STRONG_QUARANTINE_EVIDENCE_RE =
  /\bTOS_VIOLATION\b|\bWORKSPACE_TOS_VIOLATION\b|terms of service|appeal_url|account\s+(?:has\s+been\s+|is\s+|was\s+)?(?:disabled|suspended|banned)|\bINELIGIBLE_ACCOUNT\b|\bUNSUPPORTED_LOCATION\b|\bRESTRICTED_AGE\b|\bRESTRICTED_DASHER_USER\b|(?:this|your current)\s+account\s+is\s+not\s+eligible\s+for\s+antigravity/i;
const STRONG_REAUTH_EVIDENCE_RE =
  /invalid_grant|invalid_scope|run\s+\/logout\s+to\s+sign\s+in\s+again|reauth|not logged in|login required/i;

/**
 * Downgrade weak-evidence agy /usage lock statuses (bare 401/UNAUTHENTICATED or bare 403/PERMISSION_DENIED)
 * to transient 'error' at the push site so a temporary Google error does not lock a healthy account.
 */
function resolveAgyPushStatus(status, messageText) {
  const text = String(messageText || '').replace(/\s+/g, ' ').trim();
  if (status === 'quarantined' && !STRONG_QUARANTINE_EVIDENCE_RE.test(text)) {
    return 'error';
  }
  if (status === 'reauth_required' && !STRONG_REAUTH_EVIDENCE_RE.test(text)) {
    return 'error';
  }
  return status || 'ok';
}

async function runProvider(provider, opts) {
  const cfg = loadConfig();
  if (!cfg.token) {
    logError(`Missing LOCAL_INGEST_TOKEN / FQD_TOKEN_FILE for ${provider}`);
    return;
  }

  const release = acquireLock(provider);
  if (!release) return;

  try {
    const state = loadState(provider);
    const idInfo = inspectLocalIdentity(provider);
    const linuxUser = userInfo().username;
    const apiProvider = provider === 'codex' ? 'chatgpt' : provider;
    const now = Date.now();

    if (state.holdExpiresAtMs && now >= state.holdExpiresAtMs) {
      state.paused = false;
      state.holdExpiresAtMs = null;
      state.pausedCheckAt = 0;
      syncCooldownMarker(provider, null);
    }

    // 1. Always collect & flush local Path B usage independently of upstream quota backoff/pause
    const usageDue = !state.lastUsageFlushAt || now - state.lastUsageFlushAt >= LOCAL_DEBOUNCE_SEC * 1000 || opts.force;
    const { events, pendingUpdates } = collectLocalUsage(provider, state, opts.hookCtx);
    const needModeRefresh =
      !state.remotePollingMode ||
      (state.remotePollingMode === 'manual' && now - (state.remoteSettingsSyncedAt || 0) >= PAUSED_CHECK_TTL_MS) ||
      !state.lastFqdStatus ||
      now - (state.lastFqdStatusAt || 0) > PAUSED_CHECK_TTL_MS ||
      opts.event === 'SessionStart';
    const needPausedCheck = Boolean(state.paused && (now >= (state.pausedCheckAt || 0) || opts.force || opts.event === 'auth_change'));

    if ((events.length > 0 && usageDue) || needPausedCheck || needModeRefresh) {
      if (!state.fqdBackoffUntil || now >= state.fqdBackoffUntil) {
        try {
          const uResp = await fqdPostJson(
            `${cfg.baseUrl}/api/local/usage`,
            cfg.token,
            { linuxUser, linuxHost: cfg.hostLabel, provider: apiProvider, email: idInfo.email, events },
            cfg.caCertPath
          );
          if (uResp.ok && uResp.json) {
            state.fqdBackoffUntil = 0;
            state.lastUsageFlushAt = now;
            applyRemoteSettings(state, uResp.json, now);
            if (Object.keys(pendingUpdates).length) {
              state.fileCursors = pruneCursors({ ...(state.fileCursors || {}), ...pendingUpdates });
            }
            if (events.length) {
              state.lastUsageTs = Math.max(state.lastUsageTs || 0, ...events.map((e) => e.ts));
            }
            syncCooldownMarker(provider, uResp.json);
            syncGuidanceMarker(provider, uResp.json);
            saveState(provider, state);
          } else {
            state.fqdBackoffUntil = now + 300_000;
            saveState(provider, state);
          }
        } catch (err) {
          state.fqdBackoffUntil = now + 300_000;
          saveState(provider, state);
          logError(`FQD usage push failed (${provider}): ${err.message}`);
        }
      }
    }

    // 2. If paused in FQD, never call upstream provider APIs
    if (state.paused) {
      clearGuidanceMarker(provider);
      return;
    }

    const isSessionStartRecovery =
      provider === 'antigravity' &&
      opts.event === 'SessionStart' &&
      Boolean(state.lastFqdStatus && BLOCK_STATUSES.has(state.lastFqdStatus));

    // 2b. Hook-mode block guard (N2, N3): skip all upstream/dedupe calls while FQD shows a block status,
    // except deliberate interactive SessionStart which runs one guarded /usage probe.
    if (provider === 'antigravity' && state.lastFqdStatus && BLOCK_STATUSES.has(state.lastFqdStatus) && !isSessionStartRecovery) {
      clearGuidanceMarker(provider);
      return;
    }

    // 3. Quarantine halt is identity-locked (email + refresh_token hash) and NEVER bypassed by --force/--seed
    if (!isSessionStartRecovery && state.quarantinedIdKey && state.quarantinedIdKey === idInfo.idKey && !idInfo.loggedOut) {
      syncCooldownMarker(provider, { provider, status: 'quarantined', reason: 'Quarantined locally (403 TOS)' });
      clearGuidanceMarker(provider);
      return;
    }

    // 4. Logout transition (zero upstream calls)
    if (idInfo.loggedOut) {
      clearGuidanceMarker(provider);
      const wasLoggedOut = state.lastStatus === 'logged_out';
      if (!wasLoggedOut || opts.force) {
        state.lastStatus = 'logged_out';
        state.lastSeenCredMtimeMs = 0;
        state.lastSeenEmail = '';
        saveState(provider, state);
        if (!state.fqdBackoffUntil || now >= state.fqdBackoffUntil) {
          const r = await fqdPostJson(
            `${cfg.baseUrl}/api/local/quota`,
            cfg.token,
            { linuxUser, linuxHost: cfg.hostLabel, provider: apiProvider, status: 'logged_out', buckets: [], activeAt: new Date().toISOString() },
            cfg.caCertPath
          ).catch(() => null);
          if (r?.ok && r.json) syncCooldownMarker(provider, r.json);
        }
      }
      return;
    }

    // 5. Reauth halt (mtime-based recovery)
    if (!isSessionStartRecovery && state.haltedCredMtimeMs && state.haltedCredMtimeMs === idInfo.credMtime && idInfo.credMtime > 0) {
      clearGuidanceMarker(provider);
      return;
    }
    if (!isSessionStartRecovery && state.backoffUntil && now < state.backoffUntil) {
      return;
    }

    const emailChanged = Boolean(idInfo.email && state.lastSeenEmail && idInfo.email !== state.lastSeenEmail);
    const leavingLoggedOut = state.lastStatus === 'logged_out';
    const credRecovered = Boolean(state.haltedCredMtimeMs && idInfo.credMtime !== state.haltedCredMtimeMs);
    const authBypass = opts.event === 'auth_change' && (emailChanged || leavingLoggedOut || credRecovered);

    if (!isSessionStartRecovery && !opts.force && !authBypass && state.nextAllowedAt && now < state.nextAllowedAt) {
      return;
    }
    if (!isSessionStartRecovery && state.fqdBackoffUntil && now < state.fqdBackoffUntil) {
      return;
    }

    const isManualMode = state.remotePollingMode === 'manual' && !opts.force && !isSessionStartRecovery;
    if (isManualMode && provider !== 'codex') {
      return;
    }

    // Persist pre-fetch attempt window BEFORE calling upstream
    const netDebounceSec = state.remoteNetDebounceSec || NET_DEBOUNCE_SEC;
    const debounceSec = provider === 'codex' ? LOCAL_DEBOUNCE_SEC : netDebounceSec;
    state.lastAttemptAt = now;
    state.nextAllowedAt = now + jitteredMs(debounceSec);
    state.lastSeenCredMtimeMs = idInfo.credMtime;
    state.lastSeenEmail = idInfo.email || '';
    saveState(provider, state);

    const signal = AbortSignal.timeout(TIMEOUT_MS);
    let extracted = null;
    let prevQuarantinedIdKey = '';
    let prevHaltedCredMtimeMs = 0;
    if (provider === 'claude') extracted = await extractClaude(idInfo, state, signal);
    else if (provider === 'codex') extracted = await extractCodex(idInfo, state, signal, opts.force, !isManualMode);
    else if (provider === 'gemini') extracted = await extractCloudCode(provider, idInfo, state, signal);
    else if (provider === 'antigravity') {
      prevQuarantinedIdKey = state.quarantinedIdKey || '';
      prevHaltedCredMtimeMs = state.haltedCredMtimeMs || 0;
      extracted = await extractAntigravityCli(idInfo, state, linuxUser, debounceSec, {
        ...opts,
        ...(isSessionStartRecovery ? { skipPoolCache: true } : {}),
      });
    }

    if (!extracted) {
      saveState(provider, state);
      return;
    }

    const pushStatus =
      provider === 'antigravity'
        ? resolveAgyPushStatus(extracted.status, extracted.rawErrorText ?? extracted.errorMessage)
        : extracted.status || 'ok';

    if (
      provider === 'antigravity' &&
      pushStatus === 'error' &&
      (extracted.status === 'quarantined' || extracted.status === 'reauth_required')
    ) {
      state.quarantinedIdKey = prevQuarantinedIdKey;
      state.haltedCredMtimeMs = prevHaltedCredMtimeMs;
      const errs = Math.max(1, state.consecutiveErrors || 1);
      state.backoffUntil = Date.now() + Math.min(3600 * 1000, 300_000 * 2 ** Math.min(3, errs - 1));
    }

    if (isSessionStartRecovery) {
      if (extracted.status !== 'ok' || !Array.isArray(extracted.buckets) || extracted.buckets.length === 0) {
        saveState(provider, state);
        return;
      }
      extracted.recoveryProbe = true;
    }

    state.lastStatus = pushStatus;
    if (pushStatus === 'quarantined' || pushStatus === 'rate_limited' || pushStatus === 'reauth_required') {
      clearGuidanceMarker(provider);
      if (pushStatus === 'quarantined' || pushStatus === 'rate_limited') {
        syncCooldownMarker(provider, { provider, status: pushStatus, reason: extracted.errorMessage });
      }
    }
    saveState(provider, state);

    const qResp = await fqdPostJson(
      `${cfg.baseUrl}/api/local/quota`,
      cfg.token,
      {
        linuxUser,
        linuxHost: cfg.hostLabel,
        provider: apiProvider,
        email: extracted.email,
        plan: extracted.plan || '',
        status: pushStatus,
        errorMessage: extracted.errorMessage,
        ...(extracted.actionUrl ? { actionUrl: extracted.actionUrl } : {}),
        ...(pushStatus === 'reauth_required' && idInfo.credMtime > 0
          ? { credMtimeMs: Math.floor(idInfo.credMtime / 1000) * 1000 }
          : {}),
        ...(extracted.recoveryProbe ? { recoveryProbe: true } : {}),
        ...(extracted.source ? { source: extracted.source } : {}),
        activeAt: extracted.activeAt || new Date().toISOString(),
        buckets: extracted.buckets || [],
        ...(Array.isArray(extracted.availableModels) && extracted.availableModels.length > 0
          ? { availableModels: extracted.availableModels }
          : {}),
      },
      cfg.caCertPath
    );
    if (!qResp.ok) {
      state.fqdBackoffUntil = Date.now() + 300_000;
      saveState(provider, state);
      throw new Error(`FQD quota push HTTP ${qResp.status}`);
    }
    state.fqdBackoffUntil = 0;
    if (qResp.json) {
      applyRemoteSettings(state, qResp.json, Date.now());
      syncCooldownMarker(provider, qResp.json);
      syncGuidanceMarker(provider, qResp.json);
    }
    saveState(provider, state);
  } finally {
    release();
  }
}

function drainStdinShort(maxBytes = 65536, timeoutMs = 200) {
  return new Promise((resolvePromise) => {
    if (process.stdin.isTTY) return resolvePromise('');
    const chunks = [];
    let total = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(t);
      process.stdin.pause();
      resolvePromise(Buffer.concat(chunks).toString('utf8'));
    };
    const t = setTimeout(finish, timeoutMs);
    process.stdin.on('data', (c) => {
      total += c.length;
      if (total <= maxBytes) chunks.push(c);
      if (total >= maxBytes) finish();
    });
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
    process.stdin.resume();
  });
}

function readPoolUsers(confPath = resolveAgyUsersConf()) {
  if (!existsSync(confPath)) return null;
  try {
    const raw = readFileSync(confPath, 'utf8');
    const users = raw
      .split(/\r?\n/)
      .map((l) => l.replace(/#.*/, '').trim())
      .filter(Boolean);
    return new Set(users);
  } catch {
    return null;
  }
}

function resolvePoolUserHome(linuxUser, execSyncFn = execFileSync) {
  try {
    const out = String(execSyncFn('getent', ['passwd', linuxUser], { encoding: 'utf8', timeout: 2000 })).trim();
    const parts = out.split(':');
    const homeDir = parts[5];
    return homeDir && homeDir.startsWith('/') ? homeDir : null;
  } catch {
    return null;
  }
}

function readUserOauthMtimeMs(linuxUser, execSyncFn = execFileSync) {
  const homeDir = resolvePoolUserHome(linuxUser, execSyncFn);
  if (!homeDir) return null;
  const tokenPath = join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  try {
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

async function runReportError({
  provider = 'antigravity',
  linuxUser,
  interactive = false,
  message = '',
  cfg = loadConfig(),
  poolConfPath = resolveAgyUsersConf(cfg),
  execSyncFn = execFileSync,
  postFn = fqdPostJson,
} = {}) {
  if (provider !== 'antigravity') return 0;
  if (!linuxUser || !/^[a-z_][a-z0-9_-]{0,31}$/.test(linuxUser)) {
    logError(`--report-error: invalid --user '${linuxUser || ''}'`);
    return 1;
  }
  const poolUsers = readPoolUsers(poolConfPath);
  if (poolUsers && !poolUsers.has(linuxUser)) {
    logError(`--report-error: user '${linuxUser}' is not in ${poolConfPath}`);
    return 1;
  }
  const classified = classifyAgyExitTail(message, { interactive });
  if (!BLOCK_STATUSES.has(classified.status)) {
    return 0;
  }
  if (!cfg.token) {
    logError('--report-error: missing LOCAL_INGEST_TOKEN / FQD_TOKEN_FILE');
    return 1;
  }
  let credMtimeMs = null;
  if (classified.status === 'reauth_required') {
    credMtimeMs = readUserOauthMtimeMs(linuxUser, execSyncFn);
  }
  const errorMessage = classified.reason || '';
  const resp = await postFn(
    `${cfg.baseUrl}/api/local/quota`,
    cfg.token,
    {
      linuxUser,
      linuxHost: cfg.hostLabel,
      provider: 'antigravity',
      status: classified.status,
      errorMessage,
      ...(classified.actionUrl ? { actionUrl: classified.actionUrl } : {}),
      ...(credMtimeMs ? { credMtimeMs } : {}),
      activeAt: new Date().toISOString(),
      buckets: [],
    },
    cfg.caCertPath
  );
  if (!resp?.ok || resp.json?.status !== classified.status) {
    logError(
      `--report-error: server rejected or mismatched status (sent=${classified.status}, got=${resp?.json?.status ?? 'none'}, http=${resp?.status ?? 0})`
    );
    return 1;
  }
  return 0;
}

async function runRecoverBlocked({
  provider = 'antigravity',
  linuxUser = userInfo().username,
  priorStatus = 'needs_verification',
  recoveryProbe = false,
  cfg = loadConfig(),
  stateDir = resolveAgyStateDir(cfg),
  withLock = withAgyLiveLock,
  postFn = fqdPostJson,
  ...opts
} = {}) {
  if (provider !== 'antigravity') return 20;
  const postRecoveryProbeError = async (errText, email = inspectLocalIdentity('antigravity').email) => {
    if (!recoveryProbe || !cfg.token) return;
    try {
      await postFn(
        `${cfg.baseUrl}/api/local/quota`,
        cfg.token,
        {
          linuxUser,
          linuxHost: cfg.hostLabel,
          provider: 'antigravity',
          email,
          plan: '',
          status: 'error',
          errorMessage: String(errText || 'recovery probe failed').replace(/\s+/g, ' ').trim().slice(0, 300),
          recoveryProbe: true,
          activeAt: new Date().toISOString(),
          buckets: [],
        },
        cfg.caCertPath
      );
    } catch {}
  };

  let safeStateDir;
  try {
    safeStateDir = validateAgyStateDir(stateDir);
  } catch (err) {
    const errMsg = `--recover-blocked: invalid stateDir ${stateDir}: ${err?.message || err}`;
    logError(errMsg);
    await postRecoveryProbeError(errMsg);
    return 20;
  }
  try {
    accessSync(safeJoin(safeStateDir, 'live-query.lock'), fsConstants.W_OK);
    accessSync(safeJoin(safeStateDir, 'last-live-query'), fsConstants.W_OK);
  } catch (err) {
    const errMsg = `--recover-blocked: shared lock pre-flight failed in ${safeStateDir}: ${err?.message || err}`;
    logError(errMsg);
    await postRecoveryProbeError(errMsg);
    return 20;
  }
  if (!cfg.token) {
    logError('--recover-blocked: missing LOCAL_INGEST_TOKEN / FQD_TOKEN_FILE');
    return 20;
  }

  let rawUsage = '';
  let probeErrMsg = '';
  try {
    const { stdout, stderr } = await withLock(
      linuxUser,
      () => execAgyCli(['-p', '/usage'], opts),
      { ...opts, stateDir: safeStateDir }
    );
    rawUsage = `${stdout || ''}\n${stderr || ''}`.trim();
  } catch (err) {
    if (err?.localFailure) {
      const errMsg = `--recover-blocked: local/lock failure before agy: ${err?.message || err}`;
      logError(errMsg);
      await postRecoveryProbeError(errMsg);
      return 20;
    }
    probeErrMsg = err?.message || String(err);
  }

  const buckets = !probeErrMsg && rawUsage ? parseAgyUsageOutput(rawUsage) : [];
  const cleanRecovery = !probeErrMsg && !hasAgyBlockIndicator(rawUsage) && buckets.length > 0;
  const idInfo = inspectLocalIdentity('antigravity');

  if (cleanRecovery) {
    const availableModels = await getAgyModels(linuxUser, opts);
    try {
      const resp = await postFn(
        `${cfg.baseUrl}/api/local/quota`,
        cfg.token,
        {
          linuxUser,
          linuxHost: cfg.hostLabel,
          provider: 'antigravity',
          email: idInfo.email,
          plan: '',
          status: 'ok',
          recoveryProbe: true,
          activeAt: new Date().toISOString(),
          buckets,
          ...(Array.isArray(availableModels) && availableModels.length > 0 ? { availableModels } : {}),
        },
        cfg.caCertPath
      );
      return resp?.ok ? 0 : 20;
    } catch {
      return 20;
    }
  }

  const msg = probeErrMsg || rawUsage || 'agy -p /usage returned no quota rows';
  const classified = classifyAgyCliError(msg);
  const pushStatus = resolveAgyPushStatus(classified.status, msg);
  if (!BLOCK_STATUSES.has(pushStatus)) {
    await postRecoveryProbeError(msg, idInfo.email);
    return 20;
  }
  try {
    const resp = await postFn(
      `${cfg.baseUrl}/api/local/quota`,
      cfg.token,
      {
        linuxUser,
        linuxHost: cfg.hostLabel,
        provider: 'antigravity',
        email: idInfo.email,
        plan: '',
        status: pushStatus,
        errorMessage: msg.replace(/\s+/g, ' ').trim().slice(0, 300),
        ...(recoveryProbe ? { recoveryProbe: true } : {}),
        ...(classified.actionUrl ? { actionUrl: classified.actionUrl } : {}),
        ...(pushStatus === 'reauth_required' && idInfo.credMtime > 0
          ? { credMtimeMs: Math.floor(idInfo.credMtime / 1000) * 1000 }
          : {}),
        activeAt: new Date().toISOString(),
        buckets: [],
      },
      cfg.caCertPath
    );
    if (!resp?.ok) return 20;
  } catch {
    return 20;
  }
  return pushStatus === priorStatus ? 10 : 11;
}

const LINUX_USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;

function parseSseChunk(buffer, chunk, onEvent) {
  let next = buffer + chunk;
  next = next.replace(/\r\n/g, '\n');
  let sepIdx;
  while ((sepIdx = next.indexOf('\n\n')) !== -1) {
    const rawFrame = next.slice(0, sepIdx);
    next = next.slice(sepIdx + 2);
    if (!rawFrame.trim()) continue;
    let eventName = 'message';
    const dataLines = [];
    for (const line of rawFrame.split('\n')) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim() || 'message';
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length > 0) {
      onEvent({ event: eventName, data: dataLines.join('\n') });
    }
  }
  return next;
}

function defaultTriggerCheckOnceUnit(linuxUser) {
  const child = spawn('systemctl', ['start', '--no-block', `fqd-check-once@${linuxUser}.service`], {
    stdio: 'ignore',
    detached: true,
  });
  child.unref();
}

function handleCheckOnceEvent(
  payload,
  {
    hostLabel = '',
    allowedUsers = null,
    triggerFn = defaultTriggerCheckOnceUnit,
  } = {}
) {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.provider !== 'antigravity') return false;
  if (hostLabel && payload.linuxHost && payload.linuxHost !== hostLabel) return false;
  const linuxUser = typeof payload.linuxUser === 'string' ? payload.linuxUser.trim() : '';
  if (!LINUX_USER_RE.test(linuxUser)) return false;
  if (!(allowedUsers instanceof Set) || allowedUsers.size === 0 || !allowedUsers.has(linuxUser)) return false;
  triggerFn(linuxUser, payload);
  return true;
}

async function runCheckOnceListener({
  cfg = loadConfig(),
  usersFile = resolveAgyUsersConf(cfg),
  triggerFn = defaultTriggerCheckOnceUnit,
  signal = undefined,
  onReady = undefined,
  baseReconnectMs = 2000,
  maxReconnectMs = 60_000,
  inactivityTimeoutMs = 75_000,
} = {}) {
  if (!cfg.token) {
    logError('--listen-check-requests: missing LOCAL_INGEST_TOKEN / FQD_TOKEN_FILE');
    return 1;
  }
  const streamUrl = new URL(
    `${cfg.baseUrl}/api/local/check-requests/stream?linuxHost=${encodeURIComponent(cfg.hostLabel)}`
  );
  const isHttps = streamUrl.protocol === 'https:';
  const mod = isHttps ? https : http;
  let ca;
  if (isHttps && cfg.caCertPath && existsSync(cfg.caCertPath)) {
    try {
      ca = [...tls.rootCertificates, readFileSync(cfg.caCertPath, 'utf8')];
    } catch {}
  }
  let attempt = 0;

  while (!signal?.aborted) {
    const allowedUsers = readPoolUsers(usersFile);

    await new Promise((resolveAttempt) => {
      let settled = false;
      let inactivityTimer = null;
      const clearInactivityTimer = () => {
        if (inactivityTimer) {
          clearTimeout(inactivityTimer);
          inactivityTimer = null;
        }
      };
      const done = () => {
        if (settled) return;
        settled = true;
        clearInactivityTimer();
        signal?.removeEventListener('abort', onAbort);
        resolveAttempt();
      };

      let activeRes = null;
      const onAbort = () => {
        clearInactivityTimer();
        req.destroy();
        activeRes?.destroy();
        done();
      };
      const resetInactivityTimer = () => {
        clearInactivityTimer();
        if (inactivityTimeoutMs > 0) {
          inactivityTimer = setTimeout(() => {
            const err = new Error(`SSE inactivity timeout after ${inactivityTimeoutMs}ms`);
            activeRes?.destroy(err);
            req.destroy(err);
            done();
          }, inactivityTimeoutMs);
          inactivityTimer.unref?.();
        }
      };
      const req = mod.request(
        {
          hostname: streamUrl.hostname,
          port: streamUrl.port || (isHttps ? 443 : 80),
          path: streamUrl.pathname + streamUrl.search,
          method: 'GET',
          headers: {
            Authorization: `Bearer ${cfg.token}`,
            Accept: 'text/event-stream',
          },
          ...(ca ? { ca } : {}),
        },
        (res) => {
          activeRes = res;
          if (res.statusCode !== 200) {
            logError(`--listen-check-requests: HTTP ${res.statusCode}`);
            res.resume();
            res.on('end', done);
            res.on('close', done);
            return;
          }
          attempt = 0;
          resetInactivityTimer();
          let sseBuf = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            resetInactivityTimer();
            sseBuf = parseSseChunk(sseBuf, chunk, ({ event, data }) => {
              if (event === 'ready') {
                if (typeof onReady === 'function') onReady();
                return;
              }
              if (event === 'check-once') {
                try {
                  const parsed = JSON.parse(data);
                  handleCheckOnceEvent(parsed, {
                    hostLabel: cfg.hostLabel,
                    allowedUsers,
                    triggerFn,
                  });
                } catch (err) {
                  logError(`--listen-check-requests: bad event payload: ${err?.message || err}`);
                }
              }
            });
          });
          res.on('end', done);
          res.on('close', done);
          res.on('error', done);
        }
      );

      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
      }
      req.on('error', (err) => {
        if (!signal?.aborted) {
          logError(`--listen-check-requests: stream error: ${err?.message || err}`);
        }
        done();
      });
      resetInactivityTimer();
      req.end();
    });

    if (signal?.aborted) break;
    const delayMs = Math.min(maxReconnectMs, baseReconnectMs * Math.pow(2, Math.min(attempt, 5)));
    attempt += 1;
    const jitter = Math.floor(Math.random() * Math.min(1000, delayMs * 0.25));
    await new Promise((r) => {
      const t = setTimeout(r, delayMs + jitter);
      const onAbort = () => {
        clearTimeout(t);
        r();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
  return 0;
}

async function main() {
  if (process.env.FQD_REPORTER_NO_RECURSE === '1') return;
  const args = process.argv.slice(2);
  if (args.includes('--install')) {
    const validProviders = new Set(['claude', 'codex', 'gemini', 'antigravity']);
    const pIdx = args.indexOf('--providers');
    const rawList = pIdx >= 0 && args[pIdx + 1] && !args[pIdx + 1].startsWith('--')
      ? args[pIdx + 1].split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
      : ['antigravity', 'gemini', 'codex'];
    const normalized = [];
    for (const raw of rawList) {
      const p = raw === 'agy' ? 'antigravity' : raw === 'chatgpt' ? 'codex' : raw;
      if (!validProviders.has(p)) {
        console.warn(`Warning: ignoring unknown provider '${raw}'.`);
        continue;
      }
      if (!normalized.includes(p)) normalized.push(p);
    }
    if (args.includes('--with-claude') && !normalized.includes('claude')) {
      normalized.push('claude');
    }
    installHooks(normalized);
    if (args.includes('--seed')) {
      for (const p of normalized) {
        await runProvider(p, { force: true, event: 'seed' }).catch((e) => logError(String(e)));
      }
    }
    return;
  }

  if (args.includes('--detached')) {
    const rawStdin = await drainStdinShort();
    const cfg = loadConfig();
    const childEnv = { ...process.env };
    if (cfg.caCertPath) childEnv.NODE_EXTRA_CA_CERTS = cfg.caCertPath;
    if (rawStdin.trim()) childEnv.FQD_HOOK_STDIN = rawStdin;
    const childArgs = [resolve(process.argv[1]), ...args.filter((a) => a !== '--detached')];
    const child = spawn(process.execPath, childArgs, { detached: true, stdio: 'ignore', env: childEnv });
    child.unref();
    process.stdout.write('{}\n');
    return;
  }

  if (args.includes('--listen-check-requests')) {
    const code = await runCheckOnceListener();
    if (code !== 0) process.exitCode = code;
    return;
  }

  const provIdx = args.indexOf('--provider');
  const rawProv = (provIdx >= 0 ? args[provIdx + 1] : '').toLowerCase();
  const provider = rawProv === 'agy' ? 'antigravity' : rawProv === 'chatgpt' ? 'codex' : rawProv;
  if (!['claude', 'codex', 'gemini', 'antigravity'].includes(provider)) return;

  if (args.includes('--report-error')) {
    const uIdx = args.indexOf('--user');
    const targetUser = uIdx >= 0 ? args[uIdx + 1] : '';
    const mIdx = args.indexOf('--message');
    const msgText = args.includes('--message-stdin')
      ? await drainStdinShort(65536, 500)
      : mIdx >= 0
        ? args[mIdx + 1] || ''
        : '';
    const code = await runReportError({
      provider,
      linuxUser: targetUser,
      interactive: args.includes('--interactive'),
      message: msgText,
    });
    if (code !== 0) process.exitCode = code;
    return;
  }

  if (args.includes('--recover-blocked')) {
    const pIdx = args.indexOf('--prior-status');
    const priorStatus = pIdx >= 0 && args[pIdx + 1] ? args[pIdx + 1] : 'needs_verification';
    const code = await runRecoverBlocked({
      provider,
      priorStatus,
      recoveryProbe: args.includes('--recovery-probe'),
    });
    process.exitCode = code;
    return;
  }

  let hookCtx = null;
  if (process.env.FQD_HOOK_STDIN) {
    try {
      hookCtx = JSON.parse(process.env.FQD_HOOK_STDIN);
    } catch {}
  }
  const evIdx = args.indexOf('--event');
  const event = evIdx >= 0 ? args[evIdx + 1] : '';
  await runProvider(provider, { force: args.includes('--force'), event, hookCtx });
}

export {
  acquireLock,
  agyChildEnv,
  classifyAgyCliError,
  classifyAgyExitTail,
  extractActionUrl,
  extractAntigravityCli,
  extractCloudCode,
  getAgyModels,
  getAgyVersion,
  handleCheckOnceEvent,
  inspectLocalIdentity,
  loadConfig,
  main,
  openSharedPoolFile,
  parseAgyModelsOutput,
  parseAgyUsageOutput,
  parseSseChunk,
  readFreshPoolState,
  readUserOauthMtimeMs,
  resolveAgyStateDir,
  resolveAgyUsersConf,
  resolveSharedReadingsDir,
  runCheckOnceListener,
  runProvider,
  runRecoverBlocked,
  runReportError,
  withAgyLiveLock,
  writeInPlace,
};

const isMainModule =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMainModule) {
  main().catch((err) => {
    if (process.argv.includes('--install')) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
      return;
    }
    logError(err instanceof Error ? err.message : String(err));
    process.exitCode = 0;
  });
}
