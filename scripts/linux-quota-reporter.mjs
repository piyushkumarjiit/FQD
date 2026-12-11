#!/usr/bin/env node
/**
 * FQD Event-Driven Linux Quota, Usage & Cooldown Marker Reporter
 * (Zero Polling, Fail-Open, Anti-Ban Hardened)
 *
 * Supports: claude, codex, gemini, antigravity (agy)
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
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
import { spawn } from 'node:child_process';
import * as http from 'node:http';
import * as https from 'node:https';
import { homedir, hostname, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import * as tls from 'node:tls';

const HOME = homedir();
const CACHE_DIR = join(HOME, '.cache');
const LOG_FILE = join(CACHE_DIR, 'fqd-reporter.log');
const TIMEOUT_MS = Number(process.env.FQD_TIMEOUT_MS) || 4000;
const NET_DEBOUNCE_SEC = Number(process.env.FQD_NET_DEBOUNCE_SEC ?? 300);
const LOCAL_DEBOUNCE_SEC = Number(process.env.FQD_LOCAL_DEBOUNCE_SEC ?? 60);
const PAUSED_CHECK_TTL_MS = 15 * 60 * 1000;
const PROFILE_TTL_MS = 12 * 3600 * 1000;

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

function loadConfig() {
  const cfg = {};
  parseEnvFile('/etc/fqd/reporter.env', cfg);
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
  return { baseUrl, token, caCertPath, hostLabel };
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
      if (Date.now() - st.mtimeMs > 30_000) {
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

function recordUpstreamError(state, status, bodyText, retryAfterHeader, credMtimeMs, idKey) {
  const errs = (state.consecutiveErrors || 0) + 1;
  state.consecutiveErrors = errs;
  if (status === 403 && isTerminalQuarantineText(bodyText)) {
    state.quarantinedIdKey = idKey || 'unknown';
    state.haltedCredMtimeMs = credMtimeMs || Date.now();
    state.backoffUntil = 0; // Identity-locked quarantine; no 6h lockout after FQD Resume/identity change
    return 'quarantined';
  }
  if (status === 401 || status === 403 || isInvalidGrantText(bodyText)) {
    state.haltedCredMtimeMs = credMtimeMs || Date.now();
    state.backoffUntil = 0; // Recover immediately on re-login (mtime change)
    return 'reauth_required';
  }
  if (status === 429) {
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
        const inputTokens = Number(tu.input_tokens || 0);
        const outputTokens = Number(tu.output_tokens || 0);
        const cacheReadTokens = Number(tu.cached_input_tokens || 0);
        const totalTokens = Number(tu.total_tokens || inputTokens + outputTokens);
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
        const inputTokens = Number(u.input ?? u.promptTokenCount ?? 0);
        const outputTokens = Number(u.output ?? u.candidatesTokenCount ?? 0);
        const cacheReadTokens = Number(u.cached ?? u.cachedContentTokenCount ?? 0);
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

function getAgyVersion() {
  const cacheFile = join(CACHE_DIR, 'fqd-agy-version.json');
  const cached = readJsonSafe(cacheFile);
  if (cached?.version && Date.now() - (cached.fetchedAt || 0) < 24 * 3600 * 1000) {
    return cached.version;
  }
  try {
    const out = execFileSync('agy', ['--version'], { timeout: 1500, encoding: 'utf8' }).trim();
    const ver = out.split(/\s+/)[0] || '1.5.14';
    writeAtomic(cacheFile, JSON.stringify({ version: ver, fetchedAt: Date.now() }));
    return ver;
  } catch {
    return '1.5.14';
  }
}

function inspectLocalIdentity(provider) {
  if (provider === 'antigravity') {
    const file = join(HOME, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    const mtime = fileMtimeMs(file);
    const data = mtime ? readJsonSafe(file) : null;
    const tok = data?.token;
    const accessToken = tok?.access_token;
    const email = data?.id_token_email || undefined;
    const idKey = identityHash(email, tok?.refresh_token);
    return { credFile: file, credMtime: mtime, loggedOut: !accessToken, accessToken, expiry: tok?.expiry, authMethod: data?.auth_method || 'consumer', email, idKey };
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

function normalizeAgyBuckets(data) {
  const buckets = [];
  const seen = new Set();
  const groups = Array.isArray(data?.groups)
    ? data.groups
    : Array.isArray(data?.response?.groups)
      ? data.response.groups
      : [];

  const pushBucket = (raw, groupName) => {
    if (!raw || typeof raw !== 'object' || raw.disabled === true) return;
    const rawId = String(raw.bucketId || raw.bucket_id || raw.modelId || raw.displayName || 'gemini').trim();
    const label = String(raw.displayName || raw.display_name || raw.modelId || rawId).trim();
    const text = `${groupName || ''} ${rawId} ${label}`.toLowerCase();
    const family = text.includes('argon')
      ? 'argon'
      : text.includes('gemini')
        ? 'gemini'
        : text.includes('3p') || text.includes('claude') || text.includes('gpt') || text.includes('third')
          ? '3p'
          : 'other';
    const is5h = /(^|[-_ ])(5h|5-hour|five[ _-]hour)/i.test(text) || /5h/i.test(String(raw.window || ''));
    const isWeekly = /weekly|7d|7-day|week/i.test(text);
    const windowType = is5h ? 'session_5h' : isWeekly ? 'weekly_7d' : 'sliding_window';
    const suffix = is5h ? '5h' : isWeekly ? 'weekly' : 'quota';
    const id = `${family}_${suffix}`;
    if (seen.has(id)) return;

    const resetTime = raw.resetTime || raw.reset_time || null;
    let remFrac =
      typeof raw.remainingFraction === 'number'
        ? raw.remainingFraction
        : typeof raw.remaining_fraction === 'number'
          ? raw.remaining_fraction
          : null;
    // Proto3 zero-omission: absent remainingFraction with resetTime present => 0% remaining (100% used)
    if (remFrac === null && resetTime) remFrac = 0;
    if (remFrac === null) return;
    seen.add(id);
    const usedPct = Math.max(0, Math.min(100, Math.round((1 - remFrac) * 10000) / 100));
    buckets.push({ id, label: `${family} ${suffix}`, family, windowType, usedPct, resetsAt: resetTime });
  };

  for (const g of groups) {
    const gName = g?.displayName || g?.groupName || g?.name || '';
    for (const b of Array.isArray(g?.buckets) ? g.buckets : []) pushBucket(b, gName);
  }
  for (const b of Array.isArray(data?.buckets) ? data.buckets : []) pushBucket(b, '');
  return buckets;
}

function extractAgyModelsFromAvailableModels(data) {
  const rawModels = data?.models && typeof data.models === 'object' ? Object.entries(data.models) : [];
  const grouped = data?.groupedModels && typeof data.groupedModels === 'object' ? data.groupedModels : {};
  const availableModels = [];
  const seenNames = new Set();
  let minGeminiRemFrac = null;
  let minGeminiResetTime = null;

  for (const [modelId, info] of rawModels) {
    if (!info || typeof info !== 'object') continue;
    const qi = info.quotaInfo;
    if (!qi || typeof qi !== 'object') continue;
    const resetTime = qi.resetTime || qi.reset_time || null;
    let remFrac =
      typeof qi.remainingFraction === 'number'
        ? qi.remainingFraction
        : typeof qi.remaining_fraction === 'number'
          ? qi.remaining_fraction
          : null;
    if (remFrac === null && resetTime) remFrac = 0;
    if (remFrac === null) continue;

    if (/gemini/i.test(modelId)) {
      if (minGeminiRemFrac === null || remFrac < minGeminiRemFrac) {
        minGeminiRemFrac = remFrac;
        minGeminiResetTime = resetTime;
      }
    }

    const rawDisplay = typeof info.displayName === 'string' ? info.displayName.trim() : '';
    if (!rawDisplay) continue;
    // Collapse thinking-level variants like "Claude Opus 5.5 (Low)" into base displayName if grouped
    const baseName = rawDisplay.replace(/\s+\((Low|Medium|High)\)$/i, '').trim();
    const baseId = modelId.replace(/-(low|medium|high)$/i, '');
    const dedupKey = (grouped[baseId]?.displayName || baseName || modelId).toLowerCase();
    if (seenNames.has(dedupKey)) continue;
    seenNames.add(dedupKey);

    const lower = `${modelId} ${rawDisplay}`.toLowerCase();
    const family = lower.includes('argon')
      ? 'argon'
      : lower.includes('claude') || lower.includes('gpt') || lower.includes('3p')
        ? '3p'
        : lower.includes('gemini') || lower.includes('banana')
          ? 'gemini'
          : 'other';

    availableModels.push({
      id: grouped[baseId] ? baseId : modelId,
      displayName: grouped[baseId]?.displayName || baseName || rawDisplay,
      family,
      remainingPct: Math.max(0, Math.min(100, Math.round(remFrac * 10000) / 100)),
      resetsAt: resetTime,
    });
  }

  const geminiBucket =
    minGeminiRemFrac === null
      ? null
      : {
          id: 'gemini_quota',
          label: 'gemini quota',
          family: 'gemini',
          windowType: 'sliding_window',
          usedPct: Math.max(0, Math.min(100, Math.round((1 - minGeminiRemFrac) * 10000) / 100)),
          resetsAt: minGeminiResetTime,
        };

  return { availableModels, geminiBucket };
}

async function extractCloudCode(provider, idInfo, state, signal) {
  if (isExpiryPassed(idInfo.expiry)) return null;
  const isAgy = provider === 'antigravity';
  const host = isAgy ? 'https://daily-cloudcode-pa.googleapis.com' : 'https://cloudcode-pa.googleapis.com';
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
  const ua = isAgy
    ? `antigravity/${getAgyVersion()} (os_type=linux; arch=${arch}; aidev_client; auth_method=${idInfo.authMethod || 'consumer'})`
    : 'GeminiCLI/0.1.0 (linux; x64)';
  const headers = {
    Authorization: `Bearer ${idInfo.accessToken}`,
    'User-Agent': ua,
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };

  const profileFile = join(CACHE_DIR, isAgy ? 'fqd-agy-profile.json' : 'fqd-gemini-profile.json');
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
      body: JSON.stringify({ metadata: { ideType: isAgy ? 'ANTIGRAVITY' : 'GEMINI_CLI' } }),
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

  const quotaMethod = isAgy ? 'retrieveUserQuotaSummary' : 'retrieveUserQuota';
  const quotaResp = await fetch(`${host}/v1internal:${quotaMethod}`, {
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
  const buckets = isAgy ? normalizeAgyBuckets(quotaData) : [];
  let availableModelsData = null;
  let availableModels = [];
  if (isAgy) {
    try {
      const modelsResp = await fetch(`${host}/v1internal:fetchAvailableModels`, {
        method: 'POST',
        headers,
        body: JSON.stringify(project ? { project } : {}),
        signal,
      });
      if (modelsResp.ok) {
        availableModelsData = await modelsResp.json();
        const parsed = extractAgyModelsFromAvailableModels(availableModelsData);
        availableModels = parsed.availableModels;
        if (!buckets.some((b) => b.family === 'gemini') && parsed.geminiBucket) {
          buckets.push(parsed.geminiBucket);
        }
      }
    } catch {}
  }
  try {
    writeAtomic(
      join(CACHE_DIR, `fqd-last-quota-raw-${provider}.json`),
      JSON.stringify({ fetchedAt: new Date().toISOString(), data: quotaData, ...(availableModelsData ? { availableModels: availableModelsData } : {}) }, null, 2)
    );
  } catch {}
  if (!isAgy) {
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
  }
  return { status: 'ok', email: idInfo.email, plan, buckets, availableModels };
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

    // 3. Quarantine halt is identity-locked (email + refresh_token hash) and NEVER bypassed by --force/--seed
    if (state.quarantinedIdKey && state.quarantinedIdKey === idInfo.idKey && !idInfo.loggedOut) {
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
    if (state.haltedCredMtimeMs && state.haltedCredMtimeMs === idInfo.credMtime && idInfo.credMtime > 0) {
      clearGuidanceMarker(provider);
      return;
    }
    if (state.backoffUntil && now < state.backoffUntil) {
      return;
    }

    const emailChanged = Boolean(idInfo.email && state.lastSeenEmail && idInfo.email !== state.lastSeenEmail);
    const leavingLoggedOut = state.lastStatus === 'logged_out';
    const credRecovered = Boolean(state.haltedCredMtimeMs && idInfo.credMtime !== state.haltedCredMtimeMs);
    const authBypass = opts.event === 'auth_change' && (emailChanged || leavingLoggedOut || credRecovered);

    if (!opts.force && !authBypass && state.nextAllowedAt && now < state.nextAllowedAt) {
      return;
    }
    if (state.fqdBackoffUntil && now < state.fqdBackoffUntil) {
      return;
    }

    const isManualMode = state.remotePollingMode === 'manual' && !opts.force;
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
    if (provider === 'claude') extracted = await extractClaude(idInfo, state, signal);
    else if (provider === 'codex') extracted = await extractCodex(idInfo, state, signal, opts.force, !isManualMode);
    else if (provider === 'gemini' || provider === 'antigravity') extracted = await extractCloudCode(provider, idInfo, state, signal);

    if (!extracted) {
      saveState(provider, state);
      return;
    }

    state.lastStatus = extracted.status;
    if (extracted.status === 'quarantined' || extracted.status === 'rate_limited' || extracted.status === 'reauth_required') {
      clearGuidanceMarker(provider);
      if (extracted.status === 'quarantined' || extracted.status === 'rate_limited') {
        syncCooldownMarker(provider, { provider, status: extracted.status, reason: extracted.errorMessage });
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
        status: extracted.status || 'ok',
        errorMessage: extracted.errorMessage,
        activeAt: new Date().toISOString(),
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

async function main() {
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

  const provIdx = args.indexOf('--provider');
  const rawProv = (provIdx >= 0 ? args[provIdx + 1] : '').toLowerCase();
  const provider = rawProv === 'agy' ? 'antigravity' : rawProv === 'chatgpt' ? 'codex' : rawProv;
  if (!['claude', 'codex', 'gemini', 'antigravity'].includes(provider)) return;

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

main().catch((err) => {
  if (process.argv.includes('--install')) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
    return;
  }
  logError(err instanceof Error ? err.message : String(err));
  process.exitCode = 0;
});
