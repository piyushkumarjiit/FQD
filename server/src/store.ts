import type { StatPoint } from '../../src/services/stats';
import { DatabaseSync as SqliteDatabase } from 'node:sqlite';
import { CpaWatermarkStore } from './cpaWatermarkStore';
import type { ManualHoldType } from './cpaWatermarkTypes';
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import type { AccountCredentials, AccountEntity, AlertKind, AlertLogEntry, UsageSnapshot } from '../../src/models/types';
import type { CpaLink } from '../../src/services/cpa/reconcile';
import type { LinkRoutingState } from '../../src/services/cpa/types';
import {
  DEFAULT_ROUTING,
  type RoutingConfig,
  validateRoutingConfig,
} from '../../src/services/cpa/routingPlanner';
import { validateAllowlistEntry } from './auth';
/** Server-side account record including its most recent usage snapshot. */
export type ServerAccount = AccountEntity & { latestSnapshot?: UsageSnapshot };
export interface CpaManualHoldRecord {
  accountId: string;
  holdType: ManualHoldType;
  reason?: string;
  createdAt: number;
  expiresAt?: number | null;
}

export interface NodeTokenRecord {
  id: string;
  label: string;
  createdAt: number;
  revokedAt: number | null;
  lastUsedAt: number | null;
}

export interface RecoveryCheckRequestRecord {
  accountId: string;
  requestId: string;
  status: 'pending' | 'running' | 'cleared' | 'still_locked' | 'failed';
  requestedAt: number;
  completedAt: number | null;
  outcome: string | null;
  priorStatus: string | null;
}

export interface UnauthenticatedQuotaReadConfig {
  mode: 'off' | 'allowlist';
  allowlist: string[];
}

/**
 * Narrows a file or directory mode, best effort: some filesystems (network
 * mounts, Windows-backed volumes) refuse chmod, and that must not stop startup.
 */
function restrict(path: string, mode: number): void {
  try {
    chmodSync(path, mode);
  } catch (e) {
    console.warn(`[store] could not set mode ${mode.toString(8)} on ${path}: ${(e as Error).message}`);
  }
}

/** AES-256-GCM credential vault keyed from APP_SECRET. */
class CredentialVault {
  private readonly primaryKey: Buffer;
  /** Pre-scrypt key (plain SHA-256); kept only to read records written by older versions. */
  private readonly legacyKey: Buffer;

  public constructor(secret: string) {
    this.primaryKey = scryptSync(secret, 'ai-limits-vault-v2', 32);
    this.legacyKey = createHash('sha256').update(`ai-limits-vault:${secret}`).digest();
  } // end constructor

  public encrypt(value: unknown): string {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.primaryKey, nonce);
    const plaintext = Buffer.from(JSON.stringify(value), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v2.${[nonce, tag, ciphertext].map((part) => part.toString('base64')).join('.')}`;
  } // end encrypt

  public decrypt<T>(payload: string | null): T | null {
    if (!payload) { return null; }
    const isV2 = payload.startsWith('v2.');
    const encoded = isV2 ? payload.slice(3) : payload;
    const parts = encoded.split('.').map((s) => Buffer.from(s, 'base64'));
    if (parts.length !== 3) { return null; }
    const [iv, tag, data] = parts;
    const key = isV2 ? this.primaryKey : this.legacyKey;
    try { // decrypt AES-256-GCM payload
      const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
      decipher.setAuthTag(tag); // Verify GCM auth tag before parsing JSON
      const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
      return JSON.parse(plain) as T;
    } catch { return null; }
  } // end decrypt

  public isLegacy(payload: string | null): boolean {
    return Boolean(payload) && !payload!.startsWith('v2.');
  }
} // End of CredentialVault
export interface CpaUsageRow {
  requestId: string;
  ts: number;
  email: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  ttftMs?: number;
  latencyMs?: number;
  statusCode?: number;
  totalTokens: number;
  failed: boolean;
}

export interface CpaUsageSummaryRow {
  email: string;
  model: string;
  requests: number;
  failed: number;
  err429: number;
  err5xx: number;
  avgTtftMs: number | null;
  avgLatencyMs: number | null;
  ttftCount: number;
  latencyCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
}

export interface ModelRateRow {
  modelKey: string;
  source: string;
  inputCost: number;
  outputCost: number;
  cacheReadCost: number;
  updatedAt: number;
}

export interface LiteLlmDailyRow {
  date: string;
  kind: 'alias' | 'model' | 'meta';
  name: string;
  model: string;
  family: string;
  requests: number;
  failed: number;
  tokens: number;
  cacheReadTokens: number;
  spend: number;
  updatedAt: number;
}

export interface UsageWindowHistoryRow {
  id?: number;
  accountId: string;
  windowType: string;
  windowStartTs: number;
  windowEndTs: number;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  maxUsedPct: number | null;
  exhaustedAt: number | null;
}

/** SQLite persistence layer for accounts, encrypted credentials, history, alerts, and settings. */
export class Store { // SQLite + encrypted vault
  private readonly db: SqliteDatabase;
  private readonly vault: CredentialVault;
  /**
   * Persistent store for CPA watermark engine state and audit history.
   */
  public readonly watermarkStore: CpaWatermarkStore;
  public constructor(baseDir: string, fileName: string, secret: string) {
    const base = resolve(baseDir);
    const path = resolve(base, fileName);
    // Confine the database file to the data directory (no traversal, no null bytes)
    if (`${baseDir}${fileName}`.includes('\0') || !path.startsWith(base + sep)) throw new Error('Invalid database path');
    const dir = dirname(path);
    // The database holds encrypted credentials, so keep it private to the user
    // running the server. `mode` only applies on creation, so narrow an existing
    // directory too.
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    restrict(dir, 0o700);
    this.db = new SqliteDatabase(path);
    this.vault = new CredentialVault(secret);
    this.watermarkStore = new CpaWatermarkStore(this.db);
    this.db.exec('PRAGMA journal_mode = WAL');
    const coreTables = [
      `CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, provider_type TEXT NOT NULL,
        plan TEXT NOT NULL DEFAULT '', email TEXT, order_index INTEGER NOT NULL DEFAULT 0,
        is_active INTEGER NOT NULL DEFAULT 1, last_sync_at TEXT, last_status TEXT NOT NULL DEFAULT 'idle',
        last_error TEXT, created_at TEXT NOT NULL, credentials TEXT, latest_snapshot TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS history (
        id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL,
        t INTEGER NOT NULL, session REAL, weekly REAL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_history ON history(account_id, t)`,
      `CREATE TABLE IF NOT EXISTS alerts (
        id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL,
        kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS alert_state (
        account_id TEXT PRIMARY KEY,
        armed20 INTEGER NOT NULL DEFAULT 1, armed10 INTEGER NOT NULL DEFAULT 1, armed0 INTEGER NOT NULL DEFAULT 1
      )`,
      `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
    ];
    for (const ddl of coreTables) this.db.exec(ddl);
    const extendedSchema = `
      CREATE TABLE IF NOT EXISTS account_incidents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        reason TEXT,
        action_url TEXT,
        cred_mtime_ms INTEGER,
        started_at TEXT NOT NULL,
        cleared_at TEXT,
        cleared_reason TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_account_incidents_acct ON account_incidents(account_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_account_incidents_open ON account_incidents(account_id, cleared_at);
      CREATE TABLE IF NOT EXISTS cpa_links (
        account_id TEXT PRIMARY KEY,
        identity_key TEXT NOT NULL UNIQUE,
        cpa_name TEXT NOT NULL,
        auth_index TEXT NOT NULL,
        state TEXT NOT NULL,
        last_seen_at INTEGER NOT NULL,
        unlinked_at INTEGER,
        routing_json TEXT
      );
      CREATE TABLE IF NOT EXISTS cpa_usage (
        request_id TEXT PRIMARY KEY,
        ts INTEGER NOT NULL,
        email TEXT NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
        ttft_ms INTEGER NOT NULL DEFAULT 0,
        latency_ms INTEGER NOT NULL DEFAULT 0,
        status_code INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL,
        failed INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS cpa_usage_ts ON cpa_usage (ts);
      CREATE TABLE IF NOT EXISTS cpa_manual_holds (
        account_id TEXT PRIMARY KEY,
        hold_type TEXT NOT NULL,
        reason TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS local_usage (
        request_id TEXT PRIMARY KEY,
        ts INTEGER NOT NULL,
        account_id TEXT NOT NULL,
        linux_user TEXT NOT NULL,
        linux_host TEXT NOT NULL,
        provider TEXT NOT NULL,
        email TEXT,
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL,
        estimated_cost_usd REAL NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS local_usage_ts ON local_usage (ts);
      CREATE INDEX IF NOT EXISTS local_usage_acc ON local_usage (account_id, ts);
      CREATE TABLE IF NOT EXISTS model_rates (
        model_key TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        input_cost REAL NOT NULL,
        output_cost REAL NOT NULL,
        cache_read_cost REAL NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS litellm_daily_usage (
        date TEXT NOT NULL,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        model TEXT NOT NULL,
        family TEXT NOT NULL,
        requests INTEGER NOT NULL,
        failed INTEGER NOT NULL,
        tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        spend REAL NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (date, kind, name, model)
      );
      CREATE INDEX IF NOT EXISTS litellm_daily_date ON litellm_daily_usage (date);
      CREATE TABLE IF NOT EXISTS usage_window_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id TEXT NOT NULL,
        window_type TEXT NOT NULL,
        window_start_ts INTEGER NOT NULL,
        window_end_ts INTEGER NOT NULL,
        requests INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        max_used_pct REAL,
        exhausted_at INTEGER,
        UNIQUE(account_id, window_type, window_end_ts)
      );
      CREATE INDEX IF NOT EXISTS idx_window_history ON usage_window_history (account_id, window_type, window_end_ts DESC);
      CREATE TABLE IF NOT EXISTS node_tokens (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        revoked_at INTEGER,
        last_used_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS recovery_check_requests (
        account_id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL,
        status TEXT NOT NULL,
        requested_at INTEGER NOT NULL,
        completed_at INTEGER,
        outcome TEXT,
        prior_status TEXT
      );
    `;
    this.db.exec(extendedSchema);
    // SQLite creates these with the process umask; the WAL/SHM siblings appear
    // once the journal is enabled. Tighten whichever exist now.
    for (const file of [path, `${path}-wal`, `${path}-shm`]) {
      if (existsSync(file)) restrict(file, 0o600);
    }

    // Idempotent schema migrations for local_linux / readOnly metadata
    const cols = new Set(
      (this.db.prepare('PRAGMA table_info(accounts)').all() as Array<{ name: string }>).map((c) => c.name)
    );
    if (!cols.has('read_only')) this.db.exec('ALTER TABLE accounts ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0');
    if (!cols.has('linux_user')) this.db.exec('ALTER TABLE accounts ADD COLUMN linux_user TEXT');
    if (!cols.has('linux_host')) this.db.exec('ALTER TABLE accounts ADD COLUMN linux_host TEXT');
    if (!cols.has('last_active_at')) this.db.exec('ALTER TABLE accounts ADD COLUMN last_active_at TEXT');

    const localUsageCols = new Set(
      (this.db.prepare('PRAGMA table_info(local_usage)').all() as Array<{ name: string }>).map((c) => c.name)
    );
    if (!localUsageCols.has('email')) this.db.exec('ALTER TABLE local_usage ADD COLUMN email TEXT');

    const cpaUsageCols = new Set(
      (this.db.prepare('PRAGMA table_info(cpa_usage)').all() as Array<{ name: string }>).map((c) => c.name)
    );
    if (!cpaUsageCols.has('cache_read_tokens')) {
      this.db.exec('ALTER TABLE cpa_usage ADD COLUMN cache_read_tokens INTEGER NOT NULL DEFAULT 0');
    }
    if (!cpaUsageCols.has('cache_creation_tokens')) {
      this.db.exec('ALTER TABLE cpa_usage ADD COLUMN cache_creation_tokens INTEGER NOT NULL DEFAULT 0');
    }
    if (!cpaUsageCols.has('ttft_ms')) {
      this.db.exec('ALTER TABLE cpa_usage ADD COLUMN ttft_ms INTEGER NOT NULL DEFAULT 0');
    }
    if (!cpaUsageCols.has('latency_ms')) {
      this.db.exec('ALTER TABLE cpa_usage ADD COLUMN latency_ms INTEGER NOT NULL DEFAULT 0');
    }
    if (!cpaUsageCols.has('status_code')) {
      this.db.exec('ALTER TABLE cpa_usage ADD COLUMN status_code INTEGER NOT NULL DEFAULT 0');
    }

    this.deduplicateWindowHistory();
  }

  /** Collapses legacy jittered usage_window_history rows into 5-minute window_end_ts buckets. */
  private deduplicateWindowHistory(): void {
    const hasUnaligned = this.db
      .prepare('SELECT 1 FROM usage_window_history WHERE (window_end_ts % 300000) != 0 LIMIT 1')
      .get();
    if (!hasUnaligned) return;

    const rows = this.db
      .prepare(
        `SELECT account_id, window_type, window_start_ts, window_end_ts,
                requests, input_tokens, output_tokens, cache_read_tokens, total_tokens,
                max_used_pct, exhausted_at
         FROM usage_window_history`
      )
      .all() as Array<any>;
    if (!rows.length) return;

    const merged = new Map<
      string,
      {
        accountId: string;
        windowType: string;
        windowStartTs: number;
        windowEndTs: number;
        requests: number;
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        totalTokens: number;
        maxUsedPct: number | null;
        exhaustedAt: number | null;
      }
    >();

    for (const r of rows) {
      const accountId = String(r.account_id);
      const windowType = String(r.window_type);
      const rawEnd = Number(r.window_end_ts);
      const rawStart = Number(r.window_start_ts);
      const bucketEnd = Math.round(rawEnd / 300_000) * 300_000;
      const dur =
        windowType === '5h'
          ? 5 * 3600_000
          : windowType === '7d'
            ? 7 * 86_400_000
            : Math.max(0, rawEnd - rawStart);
      const bucketStart = bucketEnd - dur;
      const key = `${accountId}\0${windowType}\0${bucketEnd}`;

      const reqs = Number(r.requests) || 0;
      const inTok = Number(r.input_tokens) || 0;
      const outTok = Number(r.output_tokens) || 0;
      const cacheTok = Number(r.cache_read_tokens) || 0;
      const totTok = Number(r.total_tokens) || 0;
      const pct = r.max_used_pct != null ? Number(r.max_used_pct) : null;
      const exh = r.exhausted_at != null ? Number(r.exhausted_at) : null;

      const cur = merged.get(key);
      if (!cur) {
        merged.set(key, {
          accountId,
          windowType,
          windowStartTs: bucketStart,
          windowEndTs: bucketEnd,
          requests: reqs,
          inputTokens: inTok,
          outputTokens: outTok,
          cacheReadTokens: cacheTok,
          totalTokens: totTok,
          maxUsedPct: pct,
          exhaustedAt: exh,
        });
      } else {
        cur.requests = Math.max(cur.requests, reqs);
        cur.inputTokens = Math.max(cur.inputTokens, inTok);
        cur.outputTokens = Math.max(cur.outputTokens, outTok);
        cur.cacheReadTokens = Math.max(cur.cacheReadTokens, cacheTok);
        cur.totalTokens = Math.max(cur.totalTokens, totTok);
        if (pct != null) {
          cur.maxUsedPct = cur.maxUsedPct == null ? pct : Math.max(cur.maxUsedPct, pct);
        }
        if (exh != null) {
          cur.exhaustedAt = cur.exhaustedAt == null ? exh : Math.min(cur.exhaustedAt, exh);
        }
      }
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec('DELETE FROM usage_window_history');
      const ins = this.db.prepare(
        `INSERT INTO usage_window_history
         (account_id, window_type, window_start_ts, window_end_ts, requests, input_tokens, output_tokens, cache_read_tokens, total_tokens, max_used_pct, exhausted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const m of merged.values()) {
        ins.run(
          m.accountId,
          m.windowType,
          m.windowStartTs,
          m.windowEndTs,
          m.requests,
          m.inputTokens,
          m.outputTokens,
          m.cacheReadTokens,
          m.totalTokens,
          m.maxUsedPct,
          m.exhaustedAt
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  } // end transaction

  /** Map a SQLite accounts row into a ServerAccount model. */
  private rowToAccount(row: Record<string, any>): ServerAccount {
    const acct: ServerAccount = {
      id: String(row.id),
      name: String(row.name),
      providerType: row.provider_type,
      plan: row.plan ?? '',
      email: row.email || undefined,
      orderIndex: Number(row.order_index),
      isActive: Boolean(row.is_active),
      readOnly: Boolean(row.read_only) || undefined,
      linuxUser: row.linux_user || undefined,
      linuxHost: row.linux_host || undefined,
      lastActiveAt: row.last_active_at || undefined,
      lastSyncAt: row.last_sync_at || undefined,
      lastStatus: row.last_status,
      lastError: row.last_error || undefined,
      createdAt: String(row.created_at),
      latestSnapshot: row.latest_snapshot ? (JSON.parse(row.latest_snapshot) as UsageSnapshot) : undefined,
    } satisfies ServerAccount;
    return acct;
  }

  public listAccounts(): Array<ServerAccount> {
    const stmt = this.db.prepare('SELECT * FROM accounts ORDER BY order_index ASC, created_at ASC');
    return (stmt.all() as Array<Record<string, any>>).map((row) => this.rowToAccount(row));
  }

  public getAccount(id: string): ServerAccount | null {
    const row = this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) as Record<string, any> | undefined;
    return row ? this.rowToAccount(row) : null;
  }

  public upsertAccount(account: ServerAccount): void {
    const prev = account.latestSnapshot ? this.getAccount(account.id) : null;
    const sql = [
      'INSERT INTO accounts (id, name, provider_type, plan, email, order_index, is_active, read_only, linux_user, linux_host, last_active_at, last_sync_at, last_status, last_error, created_at, latest_snapshot)',
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      'ON CONFLICT(id) DO UPDATE SET',
      'name=excluded.name, provider_type=excluded.provider_type, plan=excluded.plan,',
      'email=excluded.email, order_index=excluded.order_index, is_active=excluded.is_active,',
      'read_only=excluded.read_only, linux_user=excluded.linux_user, linux_host=excluded.linux_host,',
      'last_active_at=excluded.last_active_at, last_sync_at=excluded.last_sync_at,',
      'last_status=excluded.last_status, last_error=excluded.last_error,',
      'latest_snapshot=excluded.latest_snapshot',
    ].join(' ');
    this.db.prepare(sql).run(
      account.id,
      account.name,
      account.providerType,
      account.plan || '',
      account.email ?? null,
      account.orderIndex,
      account.isActive ? 1 : 0,
      account.readOnly ? 1 : 0,
      account.linuxUser ?? null,
      account.linuxHost ?? null,
      account.lastActiveAt ?? null,
      account.lastSyncAt ?? null,
      account.lastStatus ?? 'idle',
      account.lastError ?? null,
      account.createdAt,
      account.latestSnapshot ? JSON.stringify(account.latestSnapshot) : null
    );
    if (account.latestSnapshot) {
      this.recordWindowSnapshot(account, prev?.latestSnapshot);
    }
  } // end upsertAccount
  public deleteAccount(id: string): void {
    for (const table of ['accounts', 'history', 'alerts', 'alert_state']) {
      const col = table === 'accounts' ? 'id' : 'account_id';
      this.db.prepare(`DELETE FROM ${table} WHERE ${col} = ?`).run(id);
    }
    this.db.prepare('DELETE FROM cpa_links WHERE account_id = ?').run(id);
    this.db.prepare('DELETE FROM cpa_manual_holds WHERE account_id = ?').run(id);
    this.db.prepare('DELETE FROM local_usage WHERE account_id = ?').run(id);
    this.db.prepare('DELETE FROM usage_window_history WHERE account_id = ?').run(id);
    this.db.prepare('DELETE FROM account_incidents WHERE account_id = ?').run(id);
    this.db.prepare('DELETE FROM recovery_check_requests WHERE account_id = ?').run(id);
  } // end deleteAccount

  getRecoveryCheckRequest(accountId: string): RecoveryCheckRequestRecord | null {
    const r = this.db
      .prepare(
        'SELECT account_id, request_id, status, requested_at, completed_at, outcome, prior_status FROM recovery_check_requests WHERE account_id = ?'
      )
      .get(accountId) as any;
    if (!r) return null;
    return {
      accountId: String(r.account_id),
      requestId: String(r.request_id),
      status: r.status as RecoveryCheckRequestRecord['status'],
      requestedAt: Number(r.requested_at),
      completedAt: r.completed_at != null ? Number(r.completed_at) : null,
      outcome: r.outcome ?? null,
      priorStatus: r.prior_status ?? null,
    };
  }

  listRecoveryCheckRequests(status?: RecoveryCheckRequestRecord['status']): RecoveryCheckRequestRecord[] {
    const rows = (
      status
        ? this.db
            .prepare(
              'SELECT account_id, request_id, status, requested_at, completed_at, outcome, prior_status FROM recovery_check_requests WHERE status = ? ORDER BY requested_at ASC'
            )
            .all(status)
        : this.db
            .prepare(
              'SELECT account_id, request_id, status, requested_at, completed_at, outcome, prior_status FROM recovery_check_requests ORDER BY requested_at DESC'
            )
            .all()
    ) as any[];
    return rows.map((r) => ({
      accountId: String(r.account_id),
      requestId: String(r.request_id),
      status: r.status as RecoveryCheckRequestRecord['status'],
      requestedAt: Number(r.requested_at),
      completedAt: r.completed_at != null ? Number(r.completed_at) : null,
      outcome: r.outcome ?? null,
      priorStatus: r.prior_status ?? null,
    }));
  }

  upsertRecoveryCheckRequest(rec: RecoveryCheckRequestRecord): void {
    this.db
      .prepare(
        `INSERT INTO recovery_check_requests (account_id, request_id, status, requested_at, completed_at, outcome, prior_status)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(account_id) DO UPDATE SET
           request_id = excluded.request_id,
           status = excluded.status,
           requested_at = excluded.requested_at,
           completed_at = excluded.completed_at,
           outcome = excluded.outcome,
           prior_status = excluded.prior_status`
      )
      .run(
        rec.accountId,
        rec.requestId,
        rec.status,
        rec.requestedAt,
        rec.completedAt ?? null,
        rec.outcome ?? null,
        rec.priorStatus ?? null
      );
  }

  markRecoveryCheckCompleted(
    accountId: string,
    status: 'cleared' | 'still_locked' | 'failed',
    outcome: string | null = null,
    completedAt: number = Date.now()
  ): void {
    this.db
      .prepare(
        `UPDATE recovery_check_requests
         SET status = ?, outcome = ?, completed_at = ?
         WHERE account_id = ? AND status IN ('pending', 'running')`
      )
      .run(status, outcome, completedAt, accountId);
  }

  openOrUpdateIncident(
    accountId: string,
    kind: string,
    reason: string | null | undefined,
    actionUrl: string | null | undefined,
    credMtimeMs: number | null | undefined,
    serverNowIso: string
  ): void {
    const cleanReason = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 300) : null;
    const cleanUrl = typeof actionUrl === 'string' && actionUrl.trim() ? actionUrl.trim() : null;
    const cleanMtime = typeof credMtimeMs === 'number' && Number.isFinite(credMtimeMs) && credMtimeMs > 0
      ? Math.trunc(credMtimeMs)
      : null;

    const open = this.db
      .prepare('SELECT id, kind, reason, action_url, cred_mtime_ms FROM account_incidents WHERE account_id = ? AND cleared_at IS NULL ORDER BY id DESC LIMIT 1')
      .get(accountId) as { id: number; kind: string; reason: string | null; action_url: string | null; cred_mtime_ms: number | null } | undefined;

    if (!open) {
      this.db
        .prepare(
          'INSERT INTO account_incidents (account_id, kind, reason, action_url, cred_mtime_ms, started_at, cleared_at, cleared_reason) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)'
        )
        .run(accountId, kind, cleanReason, cleanUrl, cleanMtime, serverNowIso);
      return;
    }

    if (open.kind === kind) {
      const nextReason = cleanReason ?? open.reason;
      const nextUrl = cleanUrl ?? open.action_url;
      const nextMtime = cleanMtime ?? open.cred_mtime_ms;
      if (nextReason !== open.reason || nextUrl !== open.action_url || nextMtime !== open.cred_mtime_ms) {
        this.db
          .prepare('UPDATE account_incidents SET reason = ?, action_url = ?, cred_mtime_ms = ? WHERE id = ?')
          .run(nextReason, nextUrl, nextMtime, open.id);
      }
      return;
    }

    this.db
      .prepare('UPDATE account_incidents SET cleared_at = ?, cleared_reason = ? WHERE id = ?')
      .run(serverNowIso, kind, open.id);
    this.db
      .prepare(
        'INSERT INTO account_incidents (account_id, kind, reason, action_url, cred_mtime_ms, started_at, cleared_at, cleared_reason) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)'
      )
      .run(accountId, kind, cleanReason, cleanUrl, cleanMtime, serverNowIso);
  }

  clearOpenIncidents(accountId: string, clearedReason: string, serverNowIso: string): void {
    this.db
      .prepare('UPDATE account_incidents SET cleared_at = ?, cleared_reason = ? WHERE account_id = ? AND cleared_at IS NULL')
      .run(serverNowIso, clearedReason, accountId);
  }

  getLastClosedIncident(accountId: string, kind: string): {
    id: number;
    accountId: string;
    kind: string;
    reason: string | null;
    actionUrl: string | null;
    credMtimeMs: number | null;
    startedAt: string;
    clearedAt: string | null;
    clearedReason: string | null;
  } | undefined {
    const r = this.db
      .prepare(
        'SELECT id, account_id, kind, reason, action_url, cred_mtime_ms, started_at, cleared_at, cleared_reason FROM account_incidents WHERE account_id = ? AND kind = ? AND cleared_at IS NOT NULL ORDER BY cleared_at DESC, id DESC LIMIT 1'
      )
      .get(accountId, kind) as any;
    if (!r) return undefined;
    return {
      id: Number(r.id),
      accountId: String(r.account_id),
      kind: String(r.kind),
      reason: r.reason ?? null,
      actionUrl: r.action_url ?? null,
      credMtimeMs: r.cred_mtime_ms != null ? Number(r.cred_mtime_ms) : null,
      startedAt: String(r.started_at),
      clearedAt: r.cleared_at ?? null,
      clearedReason: r.cleared_reason ?? null,
    };
  }

  private mapIncidentRow(r: any) {
    return {
      id: Number(r.id),
      accountId: String(r.account_id),
      accountName: r.account_name ?? null,
      provider: r.provider ?? null,
      kind: String(r.kind),
      reason: r.reason ?? null,
      actionUrl: r.action_url ?? null,
      credMtimeMs: r.cred_mtime_ms != null ? Number(r.cred_mtime_ms) : null,
      startedAt: String(r.started_at),
      clearedAt: r.cleared_at ?? null,
      clearedReason: r.cleared_reason ?? null,
    };
  }

  listOpenIncidents() {
    const rows = this.db
      .prepare(
        `SELECT i.id, i.account_id, a.name AS account_name, a.provider_type AS provider, i.kind, i.reason, i.action_url, i.cred_mtime_ms, i.started_at, i.cleared_at, i.cleared_reason
         FROM account_incidents i
         LEFT JOIN accounts a ON a.id = i.account_id
         WHERE i.cleared_at IS NULL
         ORDER BY i.started_at DESC, i.id DESC`
      )
      .all() as any[];
    return rows.map((r) => this.mapIncidentRow(r));
  }

  listIncidents(opts?: { accountId?: string; limit?: number; openOnly?: boolean }): Array<{
    id: number;
    accountId: string;
    accountName: string | null;
    provider: string | null;
    kind: string;
    reason: string | null;
    actionUrl: string | null;
    credMtimeMs: number | null;
    startedAt: string;
    clearedAt: string | null;
    clearedReason: string | null;
  }> {
    const limit = Math.max(1, Math.min(200, Number(opts?.limit ?? 50) || 50));
    const clauses: string[] = [];
    const params: any[] = [];
    if (opts?.accountId) {
      clauses.push('i.account_id = ?');
      params.push(opts.accountId);
    }
    if (opts?.openOnly) {
      clauses.push('i.cleared_at IS NULL');
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(limit);
    const rows = this.db
      .prepare(
        `SELECT i.id, i.account_id, a.name AS account_name, a.provider_type AS provider, i.kind, i.reason, i.action_url, i.cred_mtime_ms, i.started_at, i.cleared_at, i.cleared_reason
         FROM account_incidents i
         LEFT JOIN accounts a ON a.id = i.account_id
         ${where}
         ORDER BY i.started_at DESC, i.id DESC
         LIMIT ?`
      )
      .all(...params) as any[];
    return rows.map((r) => this.mapIncidentRow(r));
  }

  private rowToCpaLink(r: any): CpaLink {
    return {
      accountId: r.account_id,
      identityKey: r.identity_key,
      cpaName: r.cpa_name,
      authIndex: r.auth_index,
      state: r.state as 'linked' | 'unlinked',
      lastSeenAt: Number(r.last_seen_at),
      unlinkedAt: r.unlinked_at != null ? Number(r.unlinked_at) : null,
      routingJson: r.routing_json ?? null,
    };
  }

  /** Saves CLIProxy usage records once each (keyed by request id); returns how many were new. */
  addCpaUsage(rows: CpaUsageRow[]): number {
    const stmt = this.db.prepare(
      'INSERT OR IGNORE INTO cpa_usage (request_id, ts, email, model, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, ttft_ms, latency_ms, status_code, total_tokens, failed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );
    let added = 0;
    for (const r of rows) {
      added += Number(
        stmt.run(
          r.requestId,
          r.ts,
          r.email,
          r.model,
          r.inputTokens,
          r.outputTokens,
          r.cacheReadTokens ?? 0,
          r.cacheCreationTokens ?? 0,
          r.ttftMs ?? 0,
          r.latencyMs ?? 0,
          r.statusCode ?? 0,
          r.totalTokens,
          r.failed ? 1 : 0
        ).changes
      );
    }
    return added;
  }

  /** Token and request totals per account email and model between `sinceMs` and `untilMs`. */
  cpaUsageSummary(sinceMs: number, untilMs: number = Date.now() + 86_400_000): CpaUsageSummaryRow[] {
    return (
      this.db
        .prepare(
          `SELECT email, model, COUNT(*) AS requests, SUM(failed) AS failed,
                  SUM(CASE WHEN failed = 1 AND status_code = 429 THEN 1 ELSE 0 END) AS err429,
                  SUM(CASE WHEN failed = 1 AND status_code >= 500 THEN 1 ELSE 0 END) AS err5xx,
                  SUM(CASE WHEN ttft_ms > 0 THEN ttft_ms ELSE 0 END) AS sum_ttft,
                  SUM(CASE WHEN ttft_ms > 0 THEN 1 ELSE 0 END) AS cnt_ttft,
                  SUM(CASE WHEN latency_ms > 0 THEN latency_ms ELSE 0 END) AS sum_lat,
                  SUM(CASE WHEN latency_ms > 0 THEN 1 ELSE 0 END) AS cnt_lat,
                  SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
                  COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
                  COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation_tokens,
                  SUM(total_tokens) AS total_tokens
           FROM cpa_usage WHERE ts >= ? AND ts <= ? GROUP BY email, model`
        )
        .all(sinceMs, untilMs) as any[]
    ).map((r) => {
      const cntTtft = Number(r.cnt_ttft) || 0;
      const cntLat = Number(r.cnt_lat) || 0;
      return {
        email: r.email,
        model: r.model,
        requests: Number(r.requests),
        failed: Number(r.failed),
        err429: Number(r.err429) || 0,
        err5xx: Number(r.err5xx) || 0,
        avgTtftMs: cntTtft > 0 ? Math.round((Number(r.sum_ttft) || 0) / cntTtft) : null,
        avgLatencyMs: cntLat > 0 ? Math.round((Number(r.sum_lat) || 0) / cntLat) : null,
        ttftCount: cntTtft,
        latencyCount: cntLat,
        inputTokens: Number(r.input_tokens),
        outputTokens: Number(r.output_tokens),
        cacheReadTokens: Number(r.cache_read_tokens) || 0,
        cacheCreationTokens: Number(r.cache_creation_tokens) || 0,
        totalTokens: Number(r.total_tokens),
      };
    });
  }

  pruneCpaUsage(beforeMs: number): void {
    this.db.prepare('DELETE FROM cpa_usage WHERE ts < ?').run(beforeMs);
  }

  getCpaLink(accountId: string): CpaLink | null {
    const r = this.db.prepare('SELECT * FROM cpa_links WHERE account_id = ?').get(accountId);
    return r ? this.rowToCpaLink(r) : null;
  }

  listCpaLinks(): CpaLink[] {
    const rows = this.db.prepare('SELECT * FROM cpa_links').all() as any[];
    return rows.map((r) => this.rowToCpaLink(r));
  }

  upsertCpaLink(link: CpaLink): void {
    this.db
      .prepare(
        `INSERT INTO cpa_links (account_id, identity_key, cpa_name, auth_index, state, last_seen_at, unlinked_at, routing_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(account_id) DO UPDATE SET
           identity_key = excluded.identity_key,
           cpa_name = excluded.cpa_name,
           auth_index = excluded.auth_index,
           state = excluded.state,
           last_seen_at = excluded.last_seen_at,
           unlinked_at = excluded.unlinked_at,
           routing_json = excluded.routing_json`
      )
      .run(
        link.accountId,
        link.identityKey,
        link.cpaName,
        link.authIndex ?? null,
        link.state,
        link.lastSeenAt ?? Date.now(),
        link.unlinkedAt ?? null,
        link.routingJson ?? null
      );
  }

  deleteCpaLink(accountId: string): void {
    this.db.prepare('DELETE FROM cpa_links WHERE account_id = ?').run(accountId);
  } // end deleteCpaLink
  public getCredentials(id: string): AccountCredentials | null {
    const row = this.db.prepare('SELECT credentials FROM accounts WHERE id = ?').get(id) as { credentials?: string } | undefined;
    const raw = row?.credentials ?? null;
    const creds = this.vault.decrypt<AccountCredentials>(raw);
    // Transparent migration: re-encrypt records written with the legacy key
    if (creds && this.vault.isLegacy(raw)) this.setCredentials(id, creds);
    return creds;
  } // end getCredentials
  public setCredentials(id: string, creds: AccountCredentials): void {
    const encrypted = this.vault.encrypt(creds);
    this.db.prepare('UPDATE accounts SET credentials = ? WHERE id = ?').run(encrypted, id);
  } // end setCredentials
  /** Record a history sample unless values are unchanged within the 30-minute dedupe window. */
  public addHistory(accountId: string, t: number, session: number | null, weekly: number | null): void {
    const prevSql = 'SELECT t, session, weekly FROM history WHERE account_id = ? ORDER BY t DESC LIMIT 1';
    const prev = this.db.prepare(prevSql).get(accountId) as { t: number; session: number | null; weekly: number | null } | undefined;
    const dedupeWindowMs = 30 * 60 * 1000;
    if (prev && prev.session === session && prev.weekly === weekly && t - prev.t < dedupeWindowMs) {
      return;
    }
    const insertSql = 'INSERT INTO history (account_id, t, session, weekly) VALUES (?, ?, ?, ?)';
    this.db.prepare(insertSql).run(accountId, t, session, weekly);
  } // end addHistory
  public history(sinceMs: number, accountId?: string): Array<StatPoint> {
    const sql = accountId
      ? 'SELECT account_id, t, session, weekly FROM history WHERE t >= ? AND account_id = ? ORDER BY t'
      : 'SELECT account_id, t, session, weekly FROM history WHERE t >= ? ORDER BY t';
    const rows = (accountId ? this.db.prepare(sql).all(sinceMs, accountId) : this.db.prepare(sql).all(sinceMs)) as Array<{
      account_id: string;
      t: number;
      session: number | null;
      weekly: number | null;
    }>;
    return rows.map((row) => ({ accountId: row.account_id, t: row.t, session: row.session, weekly: row.weekly }));
  } // end history
  public pruneHistory(beforeMs: number): void { this.db.prepare('DELETE FROM history WHERE t < ?').run(beforeMs); }
  public logAlert(accountId: string, kind: AlertKind, title: string, body: string): void {
    const timestamp = new Date().toISOString();
    this.db.prepare('INSERT INTO alerts (account_id, kind, title, body, created_at) VALUES (?, ?, ?, ?, ?)').run(
      accountId,
      kind,
      title,
      body,
      timestamp
    );
  } // end logAlert
  public alerts(limit = 100): Array<AlertLogEntry> {
    const rows = this.db.prepare('SELECT * FROM alerts ORDER BY id DESC LIMIT ?').all(limit) as Array<Record<string, any>>;
    const entries: Array<AlertLogEntry> = [];
    for (const row of rows) {
      entries.push({
        id: Number(row.id),
        accountId: String(row.account_id),
        kind: row.kind as AlertKind,
        title: String(row.title),
        body: String(row.body),
        createdAt: String(row.created_at),
      });
    }
    return entries;
  } // end alerts
  public clearAlerts(): void { this.db.prepare('DELETE FROM alerts').run(); }
  public alertState(accountId: string): { armed20: boolean; armed10: boolean; armed0: boolean } {
    const row = this.db.prepare('SELECT * FROM alert_state WHERE account_id = ?').get(accountId) as
      | { armed20: number; armed10: number; armed0: number }
      | undefined;
    if (!row) return { armed20: true, armed10: true, armed0: true };
    return { armed20: Boolean(row.armed20), armed10: Boolean(row.armed10), armed0: Boolean(row.armed0) };
  } // end alertState
  public setAlertState(accountId: string, state: { armed20: boolean; armed10: boolean; armed0: boolean }): void {
    const sql =
      'INSERT INTO alert_state (account_id, armed20, armed10, armed0) VALUES (?, ?, ?, ?) ' +
      'ON CONFLICT(account_id) DO UPDATE SET armed20=excluded.armed20, armed10=excluded.armed10, armed0=excluded.armed0';
    this.db.prepare(sql).run(accountId, state.armed20 ? 1 : 0, state.armed10 ? 1 : 0, state.armed0 ? 1 : 0);
  } // end setAlertState
  public getSetting(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value?: string } | undefined;
    return row?.value ?? null;
  } // end getSetting
  public setSetting(key: string, value: string): void {
    const sql = 'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value';
    this.db.prepare(sql).run(key, value);
  } // end settings

  getRoutingModeOverride(): 'off' | 'shadow' | 'enforce' | null {
    const raw = this.getSetting('cpa_routing_mode_override');
    if (raw === 'off' || raw === 'shadow' || raw === 'enforce') return raw;
    return null;
  }

  setRoutingModeOverride(mode: 'off' | 'shadow' | 'enforce' | null): void {
    if (mode === null) {
      this.db.prepare('DELETE FROM settings WHERE key = ?').run('cpa_routing_mode_override');
    } else {
      this.setSetting('cpa_routing_mode_override', mode);
    }
  }

  getCpaRoutingConfig(): RoutingConfig {
    const override = this.getRoutingModeOverride();
    const raw = this.getSetting('cpa_routing');
    if (raw) {
      try {
        const parsed = validateRoutingConfig(JSON.parse(raw));
        return override ? { ...parsed, mode: override } : parsed;
      } catch {
        // Fall back to default
      }
    }
    if (override) {
      return { ...DEFAULT_ROUTING, mode: override };
    }
    const envMode = process.env.CPA_ROUTING_MODE?.trim();
    if (envMode === 'off' || envMode === 'shadow' || envMode === 'enforce') {
      return { ...DEFAULT_ROUTING, mode: envMode };
    }
    return { ...DEFAULT_ROUTING };
  }

  setCpaRoutingConfig(cfg: RoutingConfig): void {
    const validated = validateRoutingConfig(cfg);
    this.setSetting('cpa_routing', JSON.stringify(validated));
  }

  updateCpaLinkRouting(accountId: string, routing: LinkRoutingState | null): void {
    const json = routing ? JSON.stringify(routing) : null;
    this.db
      .prepare('UPDATE cpa_links SET routing_json = ? WHERE account_id = ?')
      .run(json, accountId);
  }

  getCpaLinkRouting(accountId: string): LinkRoutingState | null {
    const link = this.getCpaLink(accountId);
    if (!link || !link.routingJson) return null;
    try {
      return JSON.parse(link.routingJson) as LinkRoutingState;
    } catch {
      return null;
    }
  }

  setCpaLinkManaged(accountId: string, managed: boolean): void {
    const routing = this.getCpaLinkRouting(accountId) || {};
    routing.managed = managed;
    this.updateCpaLinkRouting(accountId, routing);
  }

  getManualHold(accountId: string, now: number = Date.now()): CpaManualHoldRecord | null {
    const row = this.db
      .prepare('SELECT account_id, hold_type, reason, created_at, expires_at FROM cpa_manual_holds WHERE account_id = ?')
      .get(accountId) as { account_id: string; hold_type: string; reason: string | null; created_at: number; expires_at: number | null } | undefined;
    if (!row) return null;
    if (row.expires_at != null && row.expires_at <= now) {
      this.db.prepare('DELETE FROM cpa_manual_holds WHERE account_id = ?').run(accountId);
      return null;
    }
    return {
      accountId: row.account_id,
      holdType: row.hold_type as ManualHoldType,
      reason: row.reason || undefined,
      createdAt: Number(row.created_at),
      expiresAt: row.expires_at != null ? Number(row.expires_at) : null,
    };
  }

  setManualHold(
    accountId: string,
    holdType: ManualHoldType,
    reason?: string,
    expiresAt?: number | null,
    now: number = Date.now()
  ): void {
    if (holdType === 'none') {
      this.db.prepare('DELETE FROM cpa_manual_holds WHERE account_id = ?').run(accountId);
      return;
    }
    const effectiveExpiresAt = expiresAt === undefined ? now + 24 * 3600 * 1000 : expiresAt;
    this.db
      .prepare(
        `INSERT INTO cpa_manual_holds (account_id, hold_type, reason, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(account_id) DO UPDATE SET
           hold_type = excluded.hold_type,
           reason = excluded.reason,
           created_at = excluded.created_at,
           expires_at = excluded.expires_at`
      )
      .run(accountId, holdType, reason || null, now, effectiveExpiresAt ?? null);
  }

  deleteManualHold(accountId: string): void {
    this.db.prepare('DELETE FROM cpa_manual_holds WHERE account_id = ?').run(accountId);
  }

  listManualHolds(now: number = Date.now()): CpaManualHoldRecord[] {
    const rows = this.db
      .prepare('SELECT account_id, hold_type, reason, created_at, expires_at FROM cpa_manual_holds')
      .all() as Array<{ account_id: string; hold_type: string; reason: string | null; created_at: number; expires_at: number | null }>;
    const active: CpaManualHoldRecord[] = [];
    for (const r of rows) {
      if (r.expires_at != null && r.expires_at <= now) {
        this.db.prepare('DELETE FROM cpa_manual_holds WHERE account_id = ?').run(r.account_id);
      } else {
        active.push({
          accountId: r.account_id,
          holdType: r.hold_type as ManualHoldType,
          reason: r.reason || undefined,
          createdAt: Number(r.created_at),
          expiresAt: r.expires_at != null ? Number(r.expires_at) : null,
        });
      }
    }
    return active;
  }

  /** Read-only active manual holds query (safe to call from QuotaCache GET paths without SQLite writes). */
  listActiveManualHolds(now: number = Date.now()): CpaManualHoldRecord[] {
    const rows = this.db
      .prepare(
        'SELECT account_id, hold_type, reason, created_at, expires_at FROM cpa_manual_holds WHERE expires_at IS NULL OR expires_at > ?'
      )
      .all(now) as Array<{ account_id: string; hold_type: string; reason: string | null; created_at: number; expires_at: number | null }>;
    return rows.map((r) => ({
      accountId: r.account_id,
      holdType: r.hold_type as ManualHoldType,
      reason: r.reason || undefined,
      createdAt: Number(r.created_at),
      expiresAt: r.expires_at != null ? Number(r.expires_at) : null,
    }));
  }

  getCpaActiveOnlyPolling(): boolean {
    const raw = this.getSetting('cpa_active_only_polling');
    if (raw === null) return true;
    return raw === '1' || raw === 'true';
  }

  setCpaActiveOnlyPolling(enabled: boolean): void {
    this.setSetting('cpa_active_only_polling', enabled ? '1' : '0');
  }

  getCpaActiveWindowMin(): number {
    const raw = Number(this.getSetting('cpa_active_window_min'));
    return Number.isFinite(raw) ? Math.max(5, Math.min(1440, Math.round(raw))) : 60;
  }

  setCpaActiveWindowMin(minutes: number): number {
    const clamped = Math.max(5, Math.min(1440, Math.round(Number(minutes) || 60)));
    this.setSetting('cpa_active_window_min', String(clamped));
    return clamped;
  }

  getUnauthenticatedQuotaRead(): UnauthenticatedQuotaReadConfig {
    const raw = this.getSetting('unauthenticated_quota_read');
    if (!raw) return { mode: 'off', allowlist: [] };
    try {
      const parsed = JSON.parse(raw) as Partial<UnauthenticatedQuotaReadConfig>;
      const mode = parsed.mode === 'allowlist' ? 'allowlist' : 'off';
      const allowlist = Array.isArray(parsed.allowlist)
        ? parsed.allowlist
            .map((e) => (typeof e === 'string' ? validateAllowlistEntry(e) : null))
            .filter((e): e is string => e !== null)
            .slice(0, 64)
        : [];
      return { mode, allowlist };
    } catch {
      return { mode: 'off', allowlist: [] };
    }
  }

  setUnauthenticatedQuotaRead(cfg: UnauthenticatedQuotaReadConfig): UnauthenticatedQuotaReadConfig {
    const mode = cfg.mode === 'allowlist' ? 'allowlist' : 'off';
    const seen = new Set<string>();
    const allowlist: string[] = [];
    for (const rawEntry of cfg.allowlist || []) {
      const norm = typeof rawEntry === 'string' ? validateAllowlistEntry(rawEntry) : null;
      if (!norm) {
        throw new Error(`Invalid IP/CIDR allowlist entry: ${String(rawEntry)}`);
      }
      if (!seen.has(norm)) {
        seen.add(norm);
        allowlist.push(norm);
      }
      if (allowlist.length > 64) {
        throw new Error('Allowlist cannot exceed 64 entries');
      }
    }
    const clean: UnauthenticatedQuotaReadConfig = { mode, allowlist };
    this.setSetting('unauthenticated_quota_read', JSON.stringify(clean));
    return clean;
  }

  hasAnyCpaUsage(): boolean {
    const row = this.db.prepare('SELECT 1 AS ok FROM cpa_usage LIMIT 1').get() as { ok?: number } | undefined;
    return Boolean(row?.ok);
  }

  getRecentCpaActivity(sinceMs: number): Array<{ email: string; model: string; lastTs: number }> {
    return this.db
      .prepare('SELECT LOWER(email) AS email, model, MAX(ts) AS lastTs FROM cpa_usage WHERE ts >= ? GROUP BY LOWER(email), model')
      .all(sinceMs) as Array<{ email: string; model: string; lastTs: number }>;
  }

  getRecentLocalUsageEmails(sinceMs: number): Set<string> {
    const rows = this.db
      .prepare("SELECT DISTINCT LOWER(email) AS email FROM local_usage WHERE ts >= ? AND email IS NOT NULL AND email != ''")
      .all(sinceMs) as Array<{ email: string }>;
    return new Set(rows.map((r) => r.email));
  }

  getRecentActiveCpaSummary(sinceMs: number): Map<string, { count: number; firstTs: number; lastTs: number }> {
    const rows = this.db
      .prepare('SELECT LOWER(email) AS email, COUNT(*) AS cnt, MIN(ts) AS firstTs, MAX(ts) AS lastTs FROM cpa_usage WHERE ts >= ? GROUP BY LOWER(email)')
      .all(sinceMs) as Array<{ email: string; cnt: number; firstTs: number; lastTs: number }>;
    const map = new Map<string, { count: number; firstTs: number; lastTs: number }>();
    for (const r of rows) {
      map.set(r.email, { count: Number(r.cnt), firstTs: Number(r.firstTs), lastTs: Number(r.lastTs) });
    }
    return map;
  }

  getRecentActiveLocalSummary(sinceMs: number): Map<string, { count: number; firstTs: number; lastTs: number }> {
    const rows = this.db
      .prepare('SELECT account_id AS accountId, COUNT(*) AS cnt, MIN(ts) AS firstTs, MAX(ts) AS lastTs FROM local_usage WHERE ts >= ? GROUP BY account_id')
      .all(sinceMs) as Array<{ accountId: string; cnt: number; firstTs: number; lastTs: number }>;
    const map = new Map<string, { count: number; firstTs: number; lastTs: number }>();
    for (const r of rows) {
      map.set(String(r.accountId), { count: Number(r.cnt), firstTs: Number(r.firstTs), lastTs: Number(r.lastTs) });
    }
    return map;
  }

  listNodeTokens(): NodeTokenRecord[] {
    const rows = this.db
      .prepare('SELECT id, label, created_at, revoked_at, last_used_at FROM node_tokens ORDER BY created_at DESC')
      .all() as Array<{ id: string; label: string; created_at: number; revoked_at: number | null; last_used_at: number | null }>;
    return rows.map((r) => ({
      id: r.id,
      label: r.label,
      createdAt: Number(r.created_at),
      revokedAt: r.revoked_at != null ? Number(r.revoked_at) : null,
      lastUsedAt: r.last_used_at != null ? Number(r.last_used_at) : null,
    }));
  }

  createNodeToken(id: string, label: string, tokenHash: string, now: number = Date.now()): NodeTokenRecord {
    this.db
      .prepare('INSERT INTO node_tokens (id, label, token_hash, created_at) VALUES (?, ?, ?, ?)')
      .run(id, label, tokenHash, now);
    return { id, label, createdAt: now, revokedAt: null, lastUsedAt: null };
  }

  revokeNodeToken(id: string, now: number = Date.now()): boolean {
    const res = this.db
      .prepare('UPDATE node_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(now, id);
    return Number(res.changes) > 0;
  }

  findActiveNodeTokenByHash(tokenHash: string): { id: string; label: string } | null {
    const row = this.db
      .prepare('SELECT id, label FROM node_tokens WHERE token_hash = ? AND revoked_at IS NULL')
      .get(tokenHash) as { id: string; label: string } | undefined;
    return row ?? null;
  }

  touchNodeToken(id: string, now: number = Date.now()): void {
    this.db.prepare('UPDATE node_tokens SET last_used_at = ? WHERE id = ?').run(now, id);
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN TRANSACTION');
    try {
      const res = fn();
      this.db.exec('COMMIT');
      return res;
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Rollback may fail if SQLite already rolled back (e.g. on disk full or I/O error)
      }
      throw e;
    }
  }

  /** Flushes the write-ahead log into the database file (used on shutdown). */
  checkpoint(): void {
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }

  recordLocalUsage(
    rows: Array<{
      requestId: string;
      ts: number;
      accountId: string;
      linuxUser: string;
      linuxHost: string;
      provider: string;
      email?: string;
      model: string;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens?: number;
      totalTokens: number;
      estimatedCostUsd?: number;
    }>
  ): number {
    if (!rows.length) return 0;
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO local_usage
       (request_id, ts, account_id, linux_user, linux_host, provider, email, model, input_tokens, output_tokens, cache_read_tokens, total_tokens, estimated_cost_usd)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    let inserted = 0;
    this.transaction(() => {
      for (const r of rows) {
        const res = stmt.run(
          r.requestId,
          r.ts,
          r.accountId,
          r.linuxUser,
          r.linuxHost,
          r.provider,
          r.email ?? null,
          r.model,
          r.inputTokens,
          r.outputTokens,
          r.cacheReadTokens ?? 0,
          r.totalTokens,
          r.estimatedCostUsd ?? 0
        );
        if (res.changes > 0) inserted++;
      }
    });
    return inserted;
  }

  pruneLocalUsage(cutoffMs: number): void {
    this.db.prepare('DELETE FROM local_usage WHERE ts < ?').run(cutoffMs);
  }

  localUsageSummary(sinceMs: number, untilMs: number = Date.now() + 86_400_000): Array<{
    accountId: string;
    linuxUser: string;
    linuxHost: string;
    provider: string;
    model: string;
    requests: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    totalTokens: number;
    estimatedCostUsd: number;
  }> {
    return (
      this.db
        .prepare(
          `SELECT account_id, linux_user, linux_host, provider, model,
                  COUNT(*) AS requests,
                  COALESCE(SUM(
                    CASE
                      WHEN provider IN ('chatgpt', 'codex', 'gemini')
                           AND cache_read_tokens > 0
                           AND input_tokens + output_tokens = total_tokens
                      THEN MAX(0, input_tokens - cache_read_tokens)
                      ELSE input_tokens
                    END
                  ), 0) AS input_tokens,
                  COALESCE(SUM(output_tokens), 0) AS output_tokens,
                  COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
                  COALESCE(SUM(total_tokens), 0) AS total_tokens,
                  COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd
           FROM local_usage
           WHERE ts >= ? AND ts <= ?
           GROUP BY account_id, model
           ORDER BY total_tokens DESC`
        )
        .all(sinceMs, untilMs) as Array<any>
    ).map((r) => ({
      accountId: String(r.account_id),
      linuxUser: String(r.linux_user),
      linuxHost: String(r.linux_host),
      provider: String(r.provider),
      model: String(r.model),
      requests: Number(r.requests) || 0,
      inputTokens: Number(r.input_tokens) || 0,
      outputTokens: Number(r.output_tokens) || 0,
      cacheReadTokens: Number(r.cache_read_tokens) || 0,
      totalTokens: Number(r.total_tokens) || 0,
      estimatedCostUsd: Number(r.estimated_cost_usd) || 0,
    }));
  }

  localUsageDailySeries(sinceMs: number, untilMs: number = Date.now() + 86_400_000): Array<{
    date: string;
    requests: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    totalTokens: number;
    estimatedCostUsd: number;
  }> {
    return (
      this.db
        .prepare(
          `SELECT strftime('%Y-%m-%d', ts / 1000, 'unixepoch') AS date,
                  COUNT(*) AS requests,
                  COALESCE(SUM(
                    CASE
                      WHEN provider IN ('chatgpt', 'codex', 'gemini')
                           AND cache_read_tokens > 0
                           AND input_tokens + output_tokens = total_tokens
                      THEN MAX(0, input_tokens - cache_read_tokens)
                      ELSE input_tokens
                    END
                  ), 0) AS input_tokens,
                  COALESCE(SUM(output_tokens), 0) AS output_tokens,
                  COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
                  COALESCE(SUM(total_tokens), 0) AS total_tokens,
                  COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd
           FROM local_usage
           WHERE ts >= ? AND ts <= ?
           GROUP BY date
           ORDER BY date ASC`
        )
        .all(sinceMs, untilMs) as Array<any>
    ).map((r) => ({
      date: String(r.date),
      requests: Number(r.requests) || 0,
      inputTokens: Number(r.input_tokens) || 0,
      outputTokens: Number(r.output_tokens) || 0,
      cacheReadTokens: Number(r.cache_read_tokens) || 0,
      totalTokens: Number(r.total_tokens) || 0,
      estimatedCostUsd: Number(r.estimated_cost_usd) || 0,
    }));
  }

  cpaUsageDailySeries(sinceMs: number, untilMs: number = Date.now() + 86_400_000): Array<{
    date: string;
    requests: number;
    failed: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    totalTokens: number;
  }> {
    return (
      this.db
        .prepare(
          `SELECT strftime('%Y-%m-%d', ts / 1000, 'unixepoch') AS date,
                  COUNT(*) AS requests,
                  COALESCE(SUM(failed), 0) AS failed,
                  COALESCE(SUM(input_tokens), 0) AS input_tokens,
                  COALESCE(SUM(output_tokens), 0) AS output_tokens,
                  COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
                  COALESCE(SUM(total_tokens), 0) AS total_tokens
           FROM cpa_usage
           WHERE ts >= ? AND ts <= ?
           GROUP BY date
           ORDER BY date ASC`
        )
        .all(sinceMs, untilMs) as Array<any>
    ).map((r) => ({
      date: String(r.date),
      requests: Number(r.requests) || 0,
      failed: Number(r.failed) || 0,
      inputTokens: Number(r.input_tokens) || 0,
      outputTokens: Number(r.output_tokens) || 0,
      cacheReadTokens: Number(r.cache_read_tokens) || 0,
      totalTokens: Number(r.total_tokens) || 0,
    }));
  }

  /** Computes usage totals and per-model breakdown for a single account between `sinceMs` and `untilMs`. */
  accountUsageTotals(
    acc: ServerAccount,
    sinceMs: number,
    untilMs: number = Date.now() + 86_400_000
  ): {
    requests: number;
    failed: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    totalTokens: number;
    estimatedCostUsd: number;
    models: Array<{
      model: string;
      requests: number;
      failed: number;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      totalTokens: number;
      estimatedCostUsd: number;
    }>;
  } {
    if (acc.readOnly) {
      const rows = (
        this.db
          .prepare(
            `SELECT model, COUNT(*) AS requests,
                    COALESCE(SUM(
                      CASE
                        WHEN provider IN ('chatgpt', 'codex', 'gemini')
                             AND cache_read_tokens > 0
                             AND input_tokens + output_tokens = total_tokens
                        THEN MAX(0, input_tokens - cache_read_tokens)
                        ELSE input_tokens
                      END
                    ), 0) AS input_tokens,
                    COALESCE(SUM(output_tokens), 0) AS output_tokens,
                    COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
                    COALESCE(SUM(total_tokens), 0) AS total_tokens,
                    COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd
             FROM local_usage
             WHERE account_id = ? AND ts >= ? AND ts <= ?
             GROUP BY model
             ORDER BY total_tokens DESC`
          )
          .all(acc.id, sinceMs, untilMs) as Array<any>
      ).map((r) => ({
        model: String(r.model),
        requests: Number(r.requests) || 0,
        failed: 0,
        inputTokens: Number(r.input_tokens) || 0,
        outputTokens: Number(r.output_tokens) || 0,
        cacheReadTokens: Number(r.cache_read_tokens) || 0,
        totalTokens: Number(r.total_tokens) || 0,
        estimatedCostUsd: Number(r.estimated_cost_usd) || 0,
      }));
      return {
        requests: rows.reduce((s, r) => s + r.requests, 0),
        failed: 0,
        inputTokens: rows.reduce((s, r) => s + r.inputTokens, 0),
        outputTokens: rows.reduce((s, r) => s + r.outputTokens, 0),
        cacheReadTokens: rows.reduce((s, r) => s + r.cacheReadTokens, 0),
        totalTokens: rows.reduce((s, r) => s + r.totalTokens, 0),
        estimatedCostUsd: rows.reduce((s, r) => s + r.estimatedCostUsd, 0),
        models: rows,
      };
    }

    if (!acc.email) {
      return { requests: 0, failed: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0, estimatedCostUsd: 0, models: [] };
    }
    const email = acc.email.toLowerCase();
    const rows = (
      this.db
        .prepare(
          `SELECT model, COUNT(*) AS requests, COALESCE(SUM(failed), 0) AS failed,
                  COALESCE(SUM(input_tokens), 0) AS input_tokens,
                  COALESCE(SUM(output_tokens), 0) AS output_tokens,
                  COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
                  COALESCE(SUM(total_tokens), 0) AS total_tokens
           FROM cpa_usage
           WHERE email = ? AND ts >= ? AND ts <= ?
           GROUP BY model
           ORDER BY total_tokens DESC`
        )
        .all(email, sinceMs, untilMs) as Array<any>
    ).map((r) => ({
      model: String(r.model),
      requests: Number(r.requests) || 0,
      failed: Number(r.failed) || 0,
      inputTokens: Number(r.input_tokens) || 0,
      outputTokens: Number(r.output_tokens) || 0,
      cacheReadTokens: Number(r.cache_read_tokens) || 0,
      totalTokens: Number(r.total_tokens) || 0,
      estimatedCostUsd: 0,
    }));
    return {
      requests: rows.reduce((s, r) => s + r.requests, 0),
      failed: rows.reduce((s, r) => s + r.failed, 0),
      inputTokens: rows.reduce((s, r) => s + r.inputTokens, 0),
      outputTokens: rows.reduce((s, r) => s + r.outputTokens, 0),
      cacheReadTokens: rows.reduce((s, r) => s + r.cacheReadTokens, 0),
      totalTokens: rows.reduce((s, r) => s + r.totalTokens, 0),
      estimatedCostUsd: 0,
      models: rows,
    };
  }

  getUsageWindowRetentionDays(): number {
    const raw = this.getSetting('usage_window_retention_days');
    const n = raw ? Number(raw) : NaN;
    return Number.isInteger(n) && n >= 7 && n <= 3650 ? n : 180;
  }

  setUsageWindowRetentionDays(days: number): number {
    const clamped = Math.max(7, Math.min(3650, Math.round(days)));
    this.setSetting('usage_window_retention_days', String(clamped));
    return clamped;
  }

  pruneAllUsageData(rawDays = 30): void {
    const now = Date.now();
    const rawCutoff = now - Math.max(1, rawDays) * 86_400_000;
    const histDays = this.getUsageWindowRetentionDays();
    const histCutoff = now - histDays * 86_400_000;
    const histCutoffDate = new Date(histCutoff).toISOString().slice(0, 10);
    this.db.prepare('DELETE FROM cpa_usage WHERE ts < ?').run(rawCutoff);
    this.db.prepare('DELETE FROM local_usage WHERE ts < ?').run(rawCutoff);
    this.db.prepare('DELETE FROM usage_window_history WHERE window_end_ts < ?').run(histCutoff);
    this.db.prepare('DELETE FROM litellm_daily_usage WHERE date < ?').run(histCutoffDate);
  }

  upsertModelRates(rates: ModelRateRow[]): void {
    if (!rates.length) return;
    const stmt = this.db.prepare(
      `INSERT INTO model_rates (model_key, source, input_cost, output_cost, cache_read_cost, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(model_key) DO UPDATE SET
         source = excluded.source,
         input_cost = excluded.input_cost,
         output_cost = excluded.output_cost,
         cache_read_cost = excluded.cache_read_cost,
         updated_at = excluded.updated_at`
    );
    this.transaction(() => {
      for (const r of rates) {
        stmt.run(r.modelKey.toLowerCase(), r.source, r.inputCost, r.outputCost, r.cacheReadCost, r.updatedAt);
      }
    });
  }

  listModelRates(): Map<string, { input: number; output: number; cacheRead: number; source: string }> {
    const rows = this.db.prepare('SELECT model_key, source, input_cost, output_cost, cache_read_cost FROM model_rates').all() as Array<any>;
    const map = new Map<string, { input: number; output: number; cacheRead: number; source: string }>();
    for (const r of rows) {
      map.set(String(r.model_key), {
        input: Number(r.input_cost) || 0,
        output: Number(r.output_cost) || 0,
        cacheRead: Number(r.cache_read_cost) || 0,
        source: String(r.source),
      });
    }
    return map;
  }

  getModelRatesUpdatedAt(): number {
    const r = this.db.prepare('SELECT MAX(updated_at) AS ts FROM model_rates').get() as any;
    return Number(r?.ts) || 0;
  }

  upsertLiteLlmDailyUsage(rows: LiteLlmDailyRow[]): void {
    if (!rows.length) return;
    const stmt = this.db.prepare(
      `INSERT INTO litellm_daily_usage (date, kind, name, model, family, requests, failed, tokens, cache_read_tokens, spend, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(date, kind, name, model) DO UPDATE SET
         family = excluded.family,
         requests = excluded.requests,
         failed = excluded.failed,
         tokens = excluded.tokens,
         cache_read_tokens = excluded.cache_read_tokens,
         spend = excluded.spend,
         updated_at = excluded.updated_at`
    );
    this.transaction(() => {
      for (const r of rows) {
        stmt.run(r.date, r.kind, r.name, r.model, r.family, r.requests, r.failed, r.tokens, r.cacheReadTokens, r.spend, r.updatedAt);
      }
    });
  }

  listLiteLlmDailyUsage(startDate: string, endDate: string): LiteLlmDailyRow[] {
    return (
      this.db
        .prepare(
          `SELECT date, kind, name, model, family, requests, failed, tokens, cache_read_tokens, spend, updated_at
           FROM litellm_daily_usage
           WHERE date >= ? AND date <= ?`
        )
        .all(startDate, endDate) as Array<any>
    ).map((r) => ({
      date: String(r.date),
      kind: r.kind as 'alias' | 'model' | 'meta',
      name: String(r.name),
      model: String(r.model),
      family: String(r.family),
      requests: Number(r.requests) || 0,
      failed: Number(r.failed) || 0,
      tokens: Number(r.tokens) || 0,
      cacheReadTokens: Number(r.cache_read_tokens) || 0,
      spend: Number(r.spend) || 0,
      updatedAt: Number(r.updated_at) || 0,
    }));
  }

  getLiteLlmLatestDateSyncedAt(date: string): number {
    const r = this.db.prepare('SELECT MAX(updated_at) AS ts FROM litellm_daily_usage WHERE date = ?').get(date) as any;
    return Number(r?.ts) || 0;
  }

  private recordWindowSnapshot(acc: ServerAccount, prevSnapshot?: UsageSnapshot): void {
    const cur = acc.latestSnapshot;
    if (!cur?.buckets?.length) return;
    const now = Date.now();
    const prevBuckets = new Map((prevSnapshot?.buckets ?? []).map((b) => [b.id, b]));

    const windowDurMs = (wt: string): number | null => {
      if (wt === 'session_5h') return 5 * 3600_000;
      if (wt === 'weekly_7d') return 7 * 86_400_000;
      return null;
    };

    const bucketEndTs = (ts: number): number => Math.round(ts / 300_000) * 300_000;

    const upsertHist = this.db.prepare(
      `INSERT INTO usage_window_history
       (account_id, window_type, window_start_ts, window_end_ts, requests, input_tokens, output_tokens, cache_read_tokens, total_tokens, max_used_pct, exhausted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(account_id, window_type, window_end_ts) DO UPDATE SET
         requests = MAX(usage_window_history.requests, excluded.requests),
         input_tokens = MAX(usage_window_history.input_tokens, excluded.input_tokens),
         output_tokens = MAX(usage_window_history.output_tokens, excluded.output_tokens),
         cache_read_tokens = MAX(usage_window_history.cache_read_tokens, excluded.cache_read_tokens),
         total_tokens = MAX(usage_window_history.total_tokens, excluded.total_tokens),
         max_used_pct = CASE
           WHEN usage_window_history.max_used_pct IS NULL THEN excluded.max_used_pct
           WHEN excluded.max_used_pct IS NULL THEN usage_window_history.max_used_pct
           ELSE MAX(usage_window_history.max_used_pct, excluded.max_used_pct)
         END,
         exhausted_at = CASE
           WHEN usage_window_history.exhausted_at IS NULL THEN excluded.exhausted_at
           WHEN excluded.exhausted_at IS NULL THEN usage_window_history.exhausted_at
           ELSE MIN(usage_window_history.exhausted_at, excluded.exhausted_at)
         END`
    );

    for (const b of cur.buckets) {
      const dur = windowDurMs(b.windowType);
      if (!dur) continue;
      const wType = b.windowType === 'session_5h' ? '5h' : '7d';
      const prev = prevBuckets.get(b.id);
      const prevResetMs = prev?.resetsAt ? Date.parse(prev.resetsAt) : NaN;
      const curResetMs = b.resetsAt ? Date.parse(b.resetsAt) : NaN;

      // 1. If the previous reset timestamp elapsed or rolled forward to a new cycle, finalize the previous window
      if (Number.isFinite(prevResetMs) && (prevResetMs <= now || (Number.isFinite(curResetMs) && curResetMs - prevResetMs > 60_000))) {
        const endTs = bucketEndTs(prevResetMs);
        const startTs = endTs - dur;
        const tot = this.accountUsageTotals(acc, prevResetMs - dur, prevResetMs);
        if (tot.requests > 0 || tot.totalTokens > 0 || (prev?.utilizationPercent ?? 0) > 0) {
          upsertHist.run(
            acc.id,
            wType,
            startTs,
            endTs,
            tot.requests,
            tot.inputTokens,
            tot.outputTokens,
            tot.cacheReadTokens,
            tot.totalTokens,
            prev?.utilizationPercent ?? null,
            prev?.isExhausted ? endTs : null
          );
        }
      }

      // 2. Track the active window if it has a valid future resetsAt and either usage or exhaustion
      if (Number.isFinite(curResetMs) && curResetMs > now) {
        const endTs = bucketEndTs(curResetMs);
        const startTs = endTs - dur;
        const tot = this.accountUsageTotals(acc, Math.min(startTs, curResetMs - dur), now);
        const usedPct = b.utilizationPercent ?? null;
        const exhaustedAt = b.isExhausted || (usedPct != null && usedPct >= 99.5) ? now : null;
        if (tot.requests > 0 || tot.totalTokens > 0 || exhaustedAt != null) {
          upsertHist.run(
            acc.id,
            wType,
            startTs,
            endTs,
            tot.requests,
            tot.inputTokens,
            tot.outputTokens,
            tot.cacheReadTokens,
            tot.totalTokens,
            usedPct,
            exhaustedAt
          );
        }
      }
    }
  }

  listWindowHistory(accountId: string, limit = 40): UsageWindowHistoryRow[] {
    return (
      this.db
        .prepare(
          `SELECT id, account_id, window_type, window_start_ts, window_end_ts,
                  requests, input_tokens, output_tokens, cache_read_tokens, total_tokens,
                  max_used_pct, exhausted_at
           FROM usage_window_history
           WHERE account_id = ?
           ORDER BY window_end_ts DESC
           LIMIT ?`
        )
        .all(accountId, limit) as Array<any>
    ).map((r) => ({
      id: Number(r.id),
      accountId: String(r.account_id),
      windowType: String(r.window_type),
      windowStartTs: Number(r.window_start_ts),
      windowEndTs: Number(r.window_end_ts),
      requests: Number(r.requests) || 0,
      inputTokens: Number(r.input_tokens) || 0,
      outputTokens: Number(r.output_tokens) || 0,
      cacheReadTokens: Number(r.cache_read_tokens) || 0,
      totalTokens: Number(r.total_tokens) || 0,
      maxUsedPct: r.max_used_pct != null ? Number(r.max_used_pct) : null,
      exhaustedAt: r.exhausted_at != null ? Number(r.exhausted_at) : null,
    }));
  }

  /** Aggregates raw usage into fixed-width time buckets (e.g. 5h or 7d) for allowance charts & trend history. */
  usageBucketsByPeriod(
    acc: ServerAccount,
    bucketMs: number,
    sinceMs: number,
    untilMs: number = Date.now()
  ): Array<{ bucketStartTs: number; bucketEndTs: number; requests: number; totalTokens: number }> {
    const sql = acc.readOnly
      ? `SELECT CAST(ts / ? AS INTEGER) AS bkt, COUNT(*) AS requests, COALESCE(SUM(total_tokens), 0) AS total_tokens
         FROM local_usage WHERE account_id = ? AND ts >= ? AND ts <= ? GROUP BY bkt ORDER BY bkt ASC`
      : acc.email
        ? `SELECT CAST(ts / ? AS INTEGER) AS bkt, COUNT(*) AS requests, COALESCE(SUM(total_tokens), 0) AS total_tokens
           FROM cpa_usage WHERE email = ? AND ts >= ? AND ts <= ? GROUP BY bkt ORDER BY bkt ASC`
        : null;
    if (!sql) return [];
    const key = acc.readOnly ? acc.id : acc.email!.toLowerCase();
    return (this.db.prepare(sql).all(bucketMs, key, sinceMs, untilMs) as Array<any>).map((r) => {
      const start = Number(r.bkt) * bucketMs;
      return {
        bucketStartTs: start,
        bucketEndTs: start + bucketMs,
        requests: Number(r.requests) || 0,
        totalTokens: Number(r.total_tokens) || 0,
      };
    });
  }

  close(): void {
    this.db.close();
  }
} // End of Store
