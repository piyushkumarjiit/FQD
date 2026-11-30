#!/usr/bin/env node
/**
 * FQD Event-Driven Linux Quota & Local Usage Reporter (Zero Polling, Fail-Open)
 *
 * Invoked by Claude Code / Codex CLI / Gemini CLI hooks (or systemd PathModified)
 * on active use or auth state changes.
 *
 * Safety & Anti-Ban Guarantees:
 * - Zero timers/cron: runs only on CLI lifecycle hooks or auth file changes.
 * - Pre-fetch state & lock: records attempt timestamps BEFORE calling upstream.
 * - Native User-Agent & headers per provider; 12h cache for Gemini loadCodeAssist.
 * - Local token expiry check: skips upstream calls when local OAuth token is expired.
 * - Exponential backoff on 429/5xx; halts 401/403/TOS until credential mtime changes.
 * - Tail-only (256 KB) Codex rollout JSONL parsing with zero-network preference.
 * - Always exits 0 during hook runs (non-zero only on --install parse errors).
 */

import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawn } from 'node:child_process';
import { homedir, hostname, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const HOME = homedir();
const CACHE_DIR = join(HOME, '.cache');
const LOG_FILE = join(CACHE_DIR, 'fqd-reporter.log');
const TIMEOUT_MS = Number(process.env.FQD_TIMEOUT_MS) || 4000;
const NET_DEBOUNCE_SEC = Number(process.env.FQD_NET_DEBOUNCE_SEC ?? 300);
const LOCAL_DEBOUNCE_SEC = Number(process.env.FQD_LOCAL_DEBOUNCE_SEC ?? 60);
const GEMINI_PROFILE_TTL_MS = 12 * 3600 * 1000;

// Approximate API-equivalent USD per 1M tokens for Path B subscription value estimation
const MODEL_PRICING_PER_1M = [
  [/opus/i, { input: 15, output: 75, cacheRead: 1.5 }],
  [/sonnet/i, { input: 3, output: 15, cacheRead: 0.3 }],
  [/haiku/i, { input: 0.8, output: 4, cacheRead: 0.08 }],
  [/gemini.*pro/i, { input: 1.25, output: 10, cacheRead: 0.31 }],
  [/gemini.*flash/i, { input: 0.15, output: 0.6, cacheRead: 0.0375 }],
  [/gpt-5|codex/i, { input: 2.5, output: 10, cacheRead: 0.625 }],
  [/o3|o4/i, { input: 2.0, output: 8.0, cacheRead: 0.5 }],
];

function estimateCostUsd(model, inputTokens, outputTokens, cacheReadTokens = 0) {
  for (const [re, p] of MODEL_PRICING_PER_1M) {
    if (re.test(model || '')) {
      return (
        (inputTokens * p.input + outputTokens * p.output + cacheReadTokens * p.cacheRead) /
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
  } catch {
    // Fail-open
  }
}

function readJsonSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function fileMtimeMs(filePath) {
  try {
    return existsSync(filePath) ? statSync(filePath).mtimeMs : 0;
  } catch {
    return 0;
  }
}

function resolveIngestToken() {
  const envTok = (process.env.LOCAL_INGEST_TOKEN || process.env.FQD_INGEST_TOKEN || '').trim();
  if (envTok) return envTok;
  const tokenFile = process.env.FQD_TOKEN_FILE || '/etc/fqd/reporter.token';
  try {
    if (existsSync(tokenFile)) return readFileSync(tokenFile, 'utf8').trim();
  } catch {
    // ignore
  }
  return '';
}

/* ---------------- Per-Provider State, Lock & Backoff ---------------- */

function statePath(provider) {
  return join(CACHE_DIR, `fqd-state-${provider}.json`);
}

function lockPath(provider) {
  return join(CACHE_DIR, `fqd-lock-${provider}`);
}

function acquireLock(provider) {
  mkdirSync(CACHE_DIR, { recursive: true });
  const lp = lockPath(provider);
  try {
    const fd = openSync(lp, 'wx');
    writeFileSync(fd, String(process.pid), 'utf8');
    closeSync(fd);
    return () => {
      try {
        unlinkSync(lp);
      } catch {}
    };
  } catch {
    // Break stale lock older than 30s
    try {
      const st = statSync(lp);
      if (Date.now() - st.mtimeMs > 30_000) {
        unlinkSync(lp);
        const fd = openSync(lp, 'wx');
        closeSync(fd);
        return () => {
          try {
            unlinkSync(lp);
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
    mkdirSync(CACHE_DIR, { recursive: true });
    writeFileSync(statePath(provider), JSON.stringify(state), 'utf8');
  } catch {
    // ignore
  }
}

function jitteredMs(baseSec) {
  const factor = 0.8 + Math.random() * 0.4; // ±20% jitter
  return Math.round(baseSec * 1000 * factor);
}

function shouldSkipAttempt(state, credMtimeMs, debounceSec, force) {
  if (force) return false;
  const now = Date.now();
  if (state.haltedCredMtimeMs && state.haltedCredMtimeMs === credMtimeMs && credMtimeMs > 0) {
    return true; // Halted on 401/403/TOS until credential file changes
  }
  if (state.backoffUntil && now < state.backoffUntil) {
    return true;
  }
  if (state.lastAttemptAt && now - state.lastAttemptAt < jitteredMs(debounceSec)) {
    return true;
  }
  return false;
}

function recordErrorBackoff(state, status, retryAfterHeader, credMtimeMs) {
  const errs = (state.consecutiveErrors || 0) + 1;
  state.consecutiveErrors = errs;
  if (status === 401 || status === 403) {
    state.haltedCredMtimeMs = credMtimeMs || Date.now();
    state.backoffUntil = Date.now() + 6 * 3600 * 1000;
    return;
  }
  if (status === 429) {
    const retrySec = Number(retryAfterHeader);
    const baseSec = Number.isFinite(retrySec) && retrySec > 0 ? retrySec : 900;
    const waitMs = Math.min(2 * 3600 * 1000, baseSec * 1000 * 2 ** Math.min(3, errs - 1));
    state.backoffUntil = Date.now() + waitMs;
    return;
  }
  // 5xx / network error: 5m -> 15m -> 30m -> 60m
  const waitMs = Math.min(3600 * 1000, 300_000 * 2 ** Math.min(3, errs - 1));
  state.backoffUntil = Date.now() + waitMs;
}

function clearErrorBackoff(state) {
  state.consecutiveErrors = 0;
  state.backoffUntil = 0;
  state.haltedCredMtimeMs = 0;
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

function isTokenExpired(expiresAtMs) {
  return typeof expiresAtMs === 'number' && Number.isFinite(expiresAtMs) && expiresAtMs > 0 && Date.now() >= expiresAtMs - 30_000;
}

/* ---------------- Tail Reader & Local Usage Extractors (Path B) ---------------- */

function readTailUtf8(filePath, maxBytes = 262_144) {
  const st = statSync(filePath);
  const size = st.size;
  const start = Math.max(0, size - maxBytes);
  const len = size - start;
  const buf = Buffer.allocUnsafe(len);
  const fd = openSync(filePath, 'r');
  try {
    readSync(fd, buf, 0, len, start);
  } finally {
    closeSync(fd);
  }
  let text = buf.toString('utf8');
  if (start > 0) {
    const nl = text.indexOf('\n');
    if (nl >= 0) text = text.slice(nl + 1);
  }
  return text;
}

function findNewestFile(rootDir, matchFn, maxDepth = 4) {
  if (!existsSync(rootDir)) return null;
  let newest = null;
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
          if (!newest || st.mtimeMs > newest.mtimeMs) newest = { path: full, mtimeMs: st.mtimeMs };
        } catch {}
      }
    }
  }
  return newest?.path || null;
}

function extractClaudeLocalUsage(sinceTs) {
  const newest = findNewestFile(join(HOME, '.claude', 'projects'), (n) => n.endsWith('.jsonl'), 3);
  if (!newest) return [];
  const events = [];
  try {
    const lines = readTailUtf8(newest).split('\n');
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
      const ts = row?.timestamp ? new Date(row.timestamp).getTime() : Date.now();
      if (!Number.isFinite(ts) || ts <= sinceTs) continue;
      const model = String(msg?.model || row?.model || 'claude').trim();
      const inputTokens = Number(u.input_tokens || 0);
      const outputTokens = Number(u.output_tokens || 0);
      const cacheReadTokens = Number(u.cache_read_input_tokens || 0);
      const totalTokens = inputTokens + outputTokens + cacheReadTokens;
      if (totalTokens <= 0) continue;
      const requestId = String(row?.uuid || msg?.id || `${ts}:${totalTokens}`);
      events.push({
        requestId,
        ts,
        model,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        totalTokens,
        estimatedCostUsd: estimateCostUsd(model, inputTokens, outputTokens, cacheReadTokens),
      });
    }
  } catch {}
  return events.slice(-50);
}

function extractGeminiLocalUsage(sinceTs) {
  const newest = findNewestFile(join(HOME, '.gemini', 'tmp'), (n) => n.startsWith('session-') && n.endsWith('.json'), 4);
  if (!newest) return [];
  const sess = readJsonSafe(newest);
  const messages = Array.isArray(sess?.messages) ? sess.messages : [];
  const events = [];
  for (const m of messages) {
    const u = m?.tokens || m?.usageMetadata;
    if (!u || typeof u !== 'object') continue;
    const ts = m?.timestamp ? new Date(m.timestamp).getTime() : Date.now();
    if (!Number.isFinite(ts) || ts <= sinceTs) continue;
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
  return events.slice(-50);
}

/* ---------------- Per-Provider Extractors (Zero Prompt Tokens) ---------------- */

async function extractClaude(state, deadlineSignal) {
  const credFile = join(HOME, '.claude', '.credentials.json');
  const credMtime = fileMtimeMs(credFile);
  if (!credMtime) return { loggedOut: true };
  const creds = readJsonSafe(credFile);
  const oauth = creds?.claudeAiOauth;
  if (!oauth?.accessToken) return { loggedOut: true };
  if (isTokenExpired(oauth.expiresAt)) return null;

  state.lastAttemptAt = Date.now();
  saveState('claude', state);

  const resp = await fetch('https://api.anthropic.com/api/oauth/usage', {
    headers: {
      Authorization: `Bearer ${oauth.accessToken}`,
      'anthropic-beta': 'oauth-2025-04-20',
      'User-Agent': 'claude-code/2.1.0 (linux; x64)',
      Accept: 'application/json',
    },
    signal: deadlineSignal,
  });
  if (resp.status === 401 || resp.status === 403 || resp.status === 429) {
    recordErrorBackoff(state, resp.status, resp.headers.get('retry-after'), credMtime);
    saveState('claude', state);
    return {
      status: resp.status === 429 ? 'rate_limited' : 'reauth_required',
      plan: oauth.subscriptionType || '',
      buckets: [],
      errorMessage: `HTTP ${resp.status}`,
    };
  }
  if (!resp.ok) {
    recordErrorBackoff(state, resp.status, null, credMtime);
    saveState('claude', state);
    throw new Error(`Claude usage HTTP ${resp.status}`);
  }
  clearErrorBackoff(state);
  saveState('claude', state);
  const data = await resp.json();

  const buckets = [];
  const windows = [
    ['five_hour', 'Session (5h)', 'session_5h'],
    ['seven_day', 'Weekly', 'weekly_7d'],
    ['seven_day_opus', 'Weekly · Opus', 'weekly_7d'],
    ['seven_day_sonnet', 'Weekly · Sonnet', 'weekly_7d'],
  ];
  for (const [key, label, windowType] of windows) {
    const w = data?.[key];
    if (w && typeof w.utilization === 'number') {
      buckets.push({ id: key, label, windowType, usedPct: w.utilization, resetsAt: w.resets_at || null });
    }
  }
  return {
    status: 'ok',
    plan: oauth.subscriptionType || '',
    buckets,
    usageEvents: extractClaudeLocalUsage(state.lastUsageTs || 0),
  };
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
  const label = windowType === 'weekly_7d' ? 'Codex · Weekly' : fallbackLabel;
  return { id, label, windowType, usedPct, resetsAt };
}

async function extractCodex(state, deadlineSignal, force) {
  const authFile = join(HOME, '.codex', 'auth.json');
  const credMtime = fileMtimeMs(authFile);
  const rolloutPath = findNewestFile(join(HOME, '.codex', 'sessions'), (n) => n.startsWith('rollout-') && n.endsWith('.jsonl'), 4);
  if (!credMtime && !rolloutPath) return { loggedOut: true };

  const auth = readJsonSafe(authFile);
  const claims = decodeJwtPayload(auth?.tokens?.id_token);
  const email = claims?.email || undefined;
  const authClaims = claims?.['https://api.openai.com/auth'] || {};
  const plan = authClaims.chatgpt_plan_type || '';
  const accountId = authClaims.chatgpt_account_id || auth?.tokens?.account_id || undefined;

  // 1. Prefer zero-network tail read of newest rollout JSONL
  if (rolloutPath) {
    try {
      const lines = readTailUtf8(rolloutPath).split('\n');
      let latestBuckets = null;
      const usageEvents = [];
      const sinceTs = state.lastUsageTs || 0;
      let latestModel = 'codex';
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        let evt;
        try {
          evt = JSON.parse(line);
        } catch {
          continue; // skip partial trailing line cleanly
        }
        if (evt?.payload?.model) latestModel = String(evt.payload.model);
        const rl = evt?.payload?.rate_limits || evt?.rate_limits;
        if (rl) {
          const b = [];
          const p = parseCodexWindow('primary', 'Codex · 5h', rl.primary || rl.primary_window);
          const s = parseCodexWindow('secondary', 'Codex · Weekly', rl.secondary || rl.secondary_window);
          if (p) b.push(p);
          if (s) b.push(s);
          if (b.length > 0) latestBuckets = b;
        }
        const tu = evt?.payload?.info?.last_token_usage || evt?.payload?.token_usage;
        if (tu && typeof tu === 'object') {
          const ts = evt?.timestamp ? new Date(evt.timestamp).getTime() : Date.now();
          if (Number.isFinite(ts) && ts > sinceTs) {
            const inputTokens = Number(tu.input_tokens || 0);
            const outputTokens = Number(tu.output_tokens || 0);
            const cacheReadTokens = Number(tu.cached_input_tokens || 0);
            const totalTokens = Number(tu.total_tokens || inputTokens + outputTokens);
            if (totalTokens > 0) {
              usageEvents.push({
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
        }
      }
      if (latestBuckets) {
        state.lastAttemptAt = Date.now();
        saveState('codex', state);
        return { status: 'ok', email, plan, buckets: latestBuckets, usageEvents: usageEvents.slice(-50) };
      }
    } catch {
      // fall through only if stat/open failed
    }
  }

  // 2. Fallback to ChatGPT wham/usage only under network debounce + token expiry check
  const accessToken = auth?.tokens?.access_token;
  if (!accessToken) return credMtime ? null : { loggedOut: true };
  const accessClaims = decodeJwtPayload(accessToken);
  if (accessClaims?.exp && isTokenExpired(accessClaims.exp * 1000)) return null;
  if (!force && state.lastNetAttemptAt && Date.now() - state.lastNetAttemptAt < jitteredMs(NET_DEBOUNCE_SEC)) {
    return null;
  }

  state.lastAttemptAt = Date.now();
  state.lastNetAttemptAt = Date.now();
  saveState('codex', state);

  const headers = {
    Authorization: `Bearer ${accessToken}`,
    'User-Agent': 'codex_cli_rs/0.1.0 (terminal)',
    Accept: 'application/json',
    originator: 'codex_cli_rs',
  };
  if (accountId) headers['ChatGPT-Account-Id'] = accountId;

  const resp = await fetch('https://chatgpt.com/backend-api/wham/usage', {
    headers,
    signal: deadlineSignal,
  });
  if (resp.status === 401 || resp.status === 403 || resp.status === 429) {
    recordErrorBackoff(state, resp.status, resp.headers.get('retry-after'), credMtime);
    saveState('codex', state);
    return {
      status: resp.status === 429 ? 'rate_limited' : 'reauth_required',
      email,
      plan,
      buckets: [],
      errorMessage: `HTTP ${resp.status}`,
    };
  }
  if (!resp.ok) {
    recordErrorBackoff(state, resp.status, null, credMtime);
    saveState('codex', state);
    throw new Error(`Codex usage HTTP ${resp.status}`);
  }
  clearErrorBackoff(state);
  saveState('codex', state);
  const body = await resp.json();
  const rl = body?.rate_limit || body?.rateLimits || {};
  const buckets = [];
  const p = parseCodexWindow('primary', 'Codex · 5h', rl.primary_window || rl.primary);
  const s = parseCodexWindow('secondary', 'Codex · Weekly', rl.secondary_window || rl.secondary);
  if (p) buckets.push(p);
  if (s) buckets.push(s);
  return { status: 'ok', email, plan: body?.plan_type || plan, buckets };
}

async function extractGemini(state, deadlineSignal) {
  const credFile = join(HOME, '.gemini', 'oauth_creds.json');
  const credMtime = fileMtimeMs(credFile);
  if (!credMtime) return { loggedOut: true };
  const creds = readJsonSafe(credFile);
  const accounts = readJsonSafe(join(HOME, '.gemini', 'google_accounts.json'));
  const accessToken = creds?.access_token;
  if (!accessToken) return { loggedOut: true };
  if (isTokenExpired(creds.expiry_date)) return null;

  const email = accounts?.active || undefined;
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    'User-Agent': 'GeminiCLI/0.1.0 (linux; x64)',
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };

  state.lastAttemptAt = Date.now();
  saveState('gemini', state);

  // Use 12h cached loadCodeAssist profile when available
  const profileFile = join(CACHE_DIR, 'fqd-gemini-profile.json');
  let profile = readJsonSafe(profileFile);
  const profileFresh =
    profile &&
    profile.email === email &&
    typeof profile.fetchedAt === 'number' &&
    Date.now() - profile.fetchedAt < GEMINI_PROFILE_TTL_MS;

  let project = profileFresh ? profile.project : undefined;
  let plan = profileFresh ? profile.plan || '' : '';

  if (!profileFresh) {
    const loadResp = await fetch('https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist', {
      method: 'POST',
      headers,
      body: JSON.stringify({ metadata: { ideType: 'GEMINI_CLI', pluginType: 'GEMINI' } }),
      signal: deadlineSignal,
    });
    if (loadResp.status === 401 || loadResp.status === 403 || loadResp.status === 429) {
      recordErrorBackoff(state, loadResp.status, loadResp.headers.get('retry-after'), credMtime);
      saveState('gemini', state);
      return {
        status: loadResp.status === 429 ? 'rate_limited' : 'reauth_required',
        email,
        plan: '',
        buckets: [],
        errorMessage: `HTTP ${loadResp.status}`,
      };
    }
    if (loadResp.ok) {
      const loadData = await loadResp.json();
      const rawProj = loadData?.cloudaicompanionProject;
      project = typeof rawProj === 'string' ? rawProj : rawProj?.id || undefined;
      plan = loadData?.currentTier?.name || loadData?.paidTier?.name || '';
      try {
        writeFileSync(profileFile, JSON.stringify({ email, project, plan, fetchedAt: Date.now() }), 'utf8');
      } catch {}
    }
  }

  const quotaResp = await fetch('https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota', {
    method: 'POST',
    headers,
    body: JSON.stringify(project ? { project } : {}),
    signal: deadlineSignal,
  });
  if (quotaResp.status === 401 || quotaResp.status === 403 || quotaResp.status === 429) {
    recordErrorBackoff(state, quotaResp.status, quotaResp.headers.get('retry-after'), credMtime);
    saveState('gemini', state);
    return {
      status: quotaResp.status === 429 ? 'rate_limited' : 'reauth_required',
      email,
      plan,
      buckets: [],
      errorMessage: `HTTP ${quotaResp.status}`,
    };
  }
  if (!quotaResp.ok) {
    recordErrorBackoff(state, quotaResp.status, null, credMtime);
    saveState('gemini', state);
    throw new Error(`Gemini quota HTTP ${quotaResp.status}`);
  }
  clearErrorBackoff(state);
  saveState('gemini', state);

  const quotaData = await quotaResp.json();
  const rawBuckets = Array.isArray(quotaData?.buckets) ? quotaData.buckets : [];
  const buckets = [];
  const seen = new Set();
  for (const b of rawBuckets) {
    const modelId = String(b?.modelId || b?.bucketId || 'gemini').trim();
    const id = modelId.replace(/[^a-zA-Z0-9_.-]/g, '_');
    if (seen.has(id)) continue;
    seen.add(id);
    const remFrac = typeof b?.remainingFraction === 'number' ? b.remainingFraction : null;
    if (remFrac === null) continue;
    const usedPct = Math.max(0, Math.min(100, Math.round((1 - remFrac) * 10000) / 100));
    buckets.push({
      id,
      label: modelId,
      windowType: 'sliding_window',
      usedPct,
      resetsAt: b?.resetTime || null,
    });
  }
  return {
    status: 'ok',
    email,
    plan,
    buckets,
    usageEvents: extractGeminiLocalUsage(state.lastUsageTs || 0),
  };
}

/* ---------------- --install Mode (Safe Hook Merging) ---------------- */

function readJsonStrictOrEmpty(filePath) {
  if (!existsSync(filePath)) return {};
  const raw = readFileSync(filePath, 'utf8');
  if (!raw.trim()) return {};
  return JSON.parse(raw); // throws on malformed JSON so we never wipe user config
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
  if (changed) {
    writeFileSync(filePath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  }
}

function installHooks() {
  const scriptPath = resolve(process.argv[1]);
  const cmdFor = (prov) => `node ${JSON.stringify(scriptPath)} --provider ${prov} --detached >/dev/null 2>&1 || true`;

  mergeJsonHooks(join(HOME, '.claude', 'settings.json'), ['Stop', 'SessionStart'], cmdFor('claude'), scriptPath);
  mergeJsonHooks(join(HOME, '.gemini', 'settings.json'), ['AfterAgent', 'SessionStart'], cmdFor('gemini'), scriptPath);

  const codexFile = join(HOME, '.codex', 'config.toml');
  mkdirSync(dirname(codexFile), { recursive: true });
  const existingToml = existsSync(codexFile) ? readFileSync(codexFile, 'utf8') : '';
  if (!existingToml.includes(scriptPath) && !/^\s*notify\s*=/m.test(existingToml)) {
    const notifyLine = `notify = ["node", ${JSON.stringify(scriptPath)}, "--provider", "codex", "--detached"]\n`;
    writeFileSync(codexFile, notifyLine + existingToml, 'utf8');
  }

  console.log('FQD hooks installed into ~/.claude/settings.json, ~/.gemini/settings.json, and ~/.codex/config.toml');
}

/* ---------------- Main ---------------- */

async function runProvider(provider, opts) {
  const fqdUrl = (process.env.FQD_URL || 'http://127.0.0.1:8795').replace(/\/+$/, '');
  const token = resolveIngestToken();
  if (!token) {
    logError(`Missing LOCAL_INGEST_TOKEN / FQD_TOKEN_FILE for ${provider}`);
    return;
  }

  const release = acquireLock(provider);
  if (!release) return;

  try {
    const state = loadState(provider);
    const credFile =
      provider === 'claude'
        ? join(HOME, '.claude', '.credentials.json')
        : provider === 'gemini'
          ? join(HOME, '.gemini', 'oauth_creds.json')
          : join(HOME, '.codex', 'auth.json');
    const credMtime = fileMtimeMs(credFile);
    const debounceSec = provider === 'codex' ? LOCAL_DEBOUNCE_SEC : NET_DEBOUNCE_SEC;

    if (shouldSkipAttempt(state, credMtime, debounceSec, opts.force || opts.event === 'auth_change')) {
      return;
    }

    const deadlineSignal = AbortSignal.timeout(TIMEOUT_MS);
    let extracted = null;
    if (provider === 'claude') extracted = await extractClaude(state, deadlineSignal);
    else if (provider === 'codex') extracted = await extractCodex(state, deadlineSignal, opts.force);
    else if (provider === 'gemini') extracted = await extractGemini(state, deadlineSignal);

    if (!extracted) return;

    const linuxUser = userInfo().username;
    const linuxHost = (process.env.FQD_HOST_LABEL || '').trim() || hostname();
    const usageEvents = Array.isArray(extracted.usageEvents) ? extracted.usageEvents : [];

    const payload = extracted.loggedOut
      ? {
          linuxUser,
          linuxHost,
          provider: provider === 'codex' ? 'chatgpt' : provider,
          status: 'logged_out',
          buckets: [],
          activeAt: new Date().toISOString(),
        }
      : {
          linuxUser,
          linuxHost,
          provider: provider === 'codex' ? 'chatgpt' : provider,
          email: extracted.email,
          plan: extracted.plan || '',
          status: extracted.status || 'ok',
          errorMessage: extracted.errorMessage,
          activeAt: new Date().toISOString(),
          buckets: extracted.buckets || [],
          ...(usageEvents.length ? { usageEvents } : {}),
        };

    const resp = await fetch(`${fqdUrl}/api/local/quota`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!resp.ok) {
      recordErrorBackoff(state, resp.status, null, credMtime);
      saveState(provider, state);
      throw new Error(`FQD push HTTP ${resp.status}`);
    }
    if (usageEvents.length) {
      state.lastUsageTs = Math.max(state.lastUsageTs || 0, ...usageEvents.map((e) => e.ts));
      saveState(provider, state);
    }
  } finally {
    release();
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--install')) {
    installHooks();
    if (args.includes('--seed')) {
      for (const p of ['claude', 'codex', 'gemini']) {
        await runProvider(p, { force: true, event: 'seed' }).catch((e) => logError(String(e)));
      }
    }
    return;
  }

  if (args.includes('--detached')) {
    const childArgs = [resolve(process.argv[1]), ...args.filter((a) => a !== '--detached')];
    const child = spawn(process.execPath, childArgs, { detached: true, stdio: 'ignore' });
    child.unref();
    return;
  }

  const provIdx = args.indexOf('--provider');
  const provider = (provIdx >= 0 ? args[provIdx + 1] : '').toLowerCase();
  if (!['claude', 'codex', 'gemini'].includes(provider)) return;

  const evIdx = args.indexOf('--event');
  const event = evIdx >= 0 ? args[evIdx + 1] : '';
  await runProvider(provider, { force: args.includes('--force'), event });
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
