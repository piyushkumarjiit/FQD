#!/usr/bin/env node
/**
 * Host recovery driver for blocked Antigravity pool accounts.
 * Runs as `agentic` via fqd-agy-recovery.timer; owns recovery.json.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import { homedir, hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_POOL_CONF = '/etc/firstmate/gpro-pool.conf';
const DEFAULT_RECOVERY_PATH = '/var/lib/firstmate/agy-pool/recovery.json';
const DEFAULT_REPORTER_PATH = '/usr/local/bin/fqd-quota-reporter.mjs';
const BLOCK_STATUSES = new Set(['needs_verification', 'quarantined', 'reauth_required']);
const SEVEN_DAYS_MS = 7 * 86400_000;
const ONE_DAY_MS = 86400_000;

function loadDriverConfig() {
  const cfgPath = process.env.FQD_CONFIG_PATH || join(homedir(), '.config', 'fqd-reporter.json');
  let fileCfg = {};
  try {
    if (existsSync(cfgPath)) {
      fileCfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    }
  } catch {}
  return {
    baseUrl: (process.env.FQD_BASE_URL || fileCfg.baseUrl || 'http://127.0.0.1:4317').replace(/\/+$/, ''),
    hostLabel: process.env.FQD_HOST_LABEL || fileCfg.hostLabel || hostname(),
    caCertPath: process.env.FQD_CA_CERT || fileCfg.caCertPath || '',
  };
}

function readPoolUsers(confPath = DEFAULT_POOL_CONF) {
  if (!existsSync(confPath)) return [];
  return readFileSync(confPath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.replace(/#.*/, '').trim())
    .filter(Boolean);
}

function loadRecoveryState(recoveryPath) {
  try {
    if (!existsSync(recoveryPath)) return {};
    const parsed = JSON.parse(readFileSync(recoveryPath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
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
  const url = `${cfg.baseUrl}/api/quota?provider=antigravity&source=local_linux&linuxHost=${encodeURIComponent(cfg.hostLabel)}`;
  const u = new URL(url);
  const mod = u.protocol === 'https:' ? https : http;
  const ca = cfg.caCertPath && existsSync(cfg.caCertPath) ? readFileSync(cfg.caCertPath) : undefined;
  return new Promise((resolvePromise, rejectPromise) => {
    const req = mod.request(
      u,
      { method: 'GET', timeout: 5000, ...(ca ? { ca } : {}) },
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
  poolConfPath = DEFAULT_POOL_CONF,
  recoveryPath = DEFAULT_RECOVERY_PATH,
  reporterPath = DEFAULT_REPORTER_PATH,
  now = Date.now(),
  fetchQuotaFn,
  execSyncFn = execFileSync,
  probeFn = (user, priorStatus) => invokeRecoverProbe(user, priorStatus, reporterPath),
  jitterFn = jitteredMs,
  logFn = console.log,
  cfg = loadDriverConfig(),
} = {}) {
  const users = readPoolUsers(poolConfPath);
  if (users.length === 0) return { probedUser: null, code: null };

  const quotaView = fetchQuotaFn ? await fetchQuotaFn(cfg) : await fetchQuotaSnapshot(cfg);
  const accounts = Array.isArray(quotaView?.accounts) ? quotaView.accounts : [];
  const state = loadRecoveryState(recoveryPath);
  const eligible = [];

  for (const user of users) {
    const account = accounts.find((a) => String(a.linuxUser || '').toLowerCase() === user.toLowerCase());
    if (!account) continue;

    const status = String(account.status || '');
    const entry = state[user];

    if (!BLOCK_STATUSES.has(status)) {
      if (entry) {
        entry.exhausted7d = false;
        entry.lastClearedAt = entry.lastClearedAt || now;
        if (now - entry.lastClearedAt > ONE_DAY_MS) {
          delete state[user];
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
      state[user] = cur;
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
    saveRecoveryState(recoveryPath, state);
    return { probedUser: null, code: null };
  }

  eligible.sort((a, b) => a.lastProbeAt - b.lastProbeAt);
  const chosen = eligible[0];
  const { code, stderr } = probeFn(chosen.user, chosen.status);
  const cur = state[chosen.user];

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

  saveRecoveryState(recoveryPath, state);
  return { probedUser: chosen.user, code };
}

export { invokeRecoverProbe, loadRecoveryState, readUserOauthMtimeMs, runRecoveryTick, saveRecoveryState };

const isMainModule =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMainModule) {
  runRecoveryTick().catch((err) => {
    console.error(`[fqd-agy-recovery-driver] ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
