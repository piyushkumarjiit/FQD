import type { ModelRateRow, Store } from './store';

const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';
const REFRESH_TTL_MS = 24 * 60 * 60 * 1000;
const EFFORT_SUFFIX_RE = /-(minimal|low|medium|high|xhigh|max|thinking)$/i;

export interface TokenRate {
  input: number;
  output: number;
  cacheRead: number;
  source?: string;
}

/** Parses OpenRouter `/api/v1/models` payload into normalized `ModelRateRow` entries. */
export function parseOpenRouterModels(payload: any, now = Date.now()): ModelRateRow[] {
  const list = Array.isArray(payload?.data) ? payload.data : [];
  const byKey = new Map<string, ModelRateRow>();

  for (const item of list) {
    const id = typeof item?.id === 'string' ? item.id.trim().toLowerCase() : '';
    const p = item?.pricing;
    if (!id || !p || typeof p !== 'object') continue;
    const input = Number(p.prompt ?? 0);
    const output = Number(p.completion ?? 0);
    const cacheRead = Number(p.input_cache_read ?? 0);
    if (!Number.isFinite(input) || !Number.isFinite(output) || (input <= 0 && output <= 0)) continue;

    const short = id.includes('/') ? id.slice(id.indexOf('/') + 1) : id;
    const base = short.replace(EFFORT_SUFFIX_RE, '');
    const colonTrim = short.replace(/:free$/, '');

    for (const key of [id, short, base, colonTrim]) {
      if (!key || byKey.has(key)) continue;
      byKey.set(key, {
        modelKey: key,
        source: 'openrouter',
        inputCost: Math.max(0, input),
        outputCost: Math.max(0, output),
        cacheReadCost: Number.isFinite(cacheRead) && cacheRead > 0 ? cacheRead : 0,
        updatedAt: now,
      });
    }
  }

  return [...byKey.values()];
}

/** Looks up a token rate in the SQLite-cached rate map using exact, short, and effort-stripped keys. */
export function lookupModelRate(rates: Map<string, TokenRate>, model: string): TokenRate | null {
  if (!model || rates.size === 0) return null;
  const raw = model.trim().toLowerCase();
  const short = raw.includes('/') ? raw.slice(raw.indexOf('/') + 1) : raw;
  const baseRaw = raw.replace(EFFORT_SUFFIX_RE, '');
  const baseShort = short.replace(EFFORT_SUFFIX_RE, '');
  return rates.get(raw) ?? rates.get(short) ?? rates.get(baseRaw) ?? rates.get(baseShort) ?? null;
}

/** Estimates USD cost for a usage row, returning `null` if no pricing rate exists. */
export function computeEstimatedCostUsd(
  row: {
    model: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    estimatedCostUsd?: number | null;
  },
  rates: Map<string, TokenRate>
): number | null {
  if (typeof row.estimatedCostUsd === 'number' && row.estimatedCostUsd > 0) {
    return row.estimatedCostUsd;
  }
  const rate = lookupModelRate(rates, row.model);
  if (!rate) return null;
  const est =
    row.inputTokens * rate.input +
    row.outputTokens * rate.output +
    (row.cacheReadTokens ?? 0) * rate.cacheRead;
  return est > 0 ? est : null;
}

/** Estimates USD saved by prompt caching (`cacheReadTokens * (inputRate - cacheReadRate)`). */
export function computeCacheSavingsUsd(
  row: { model: string; cacheReadTokens?: number },
  rates: Map<string, TokenRate>
): number {
  const cacheRead = row.cacheReadTokens ?? 0;
  if (cacheRead <= 0) return 0;
  const rate = lookupModelRate(rates, row.model);
  if (!rate) return 0;
  const delta = rate.input - rate.cacheRead;
  return delta > 0 ? cacheRead * delta : 0;
}

/**
 * Ensures OpenRouter model rates are cached in SQLite (refreshes at most once every 24h).
 * Never throws; gracefully falls back to whatever is already in SQLite.
 */
export class ModelPricingService {
  private inflight: Promise<void> | null = null;
  private lastAttemptAt = 0;

  constructor(private readonly store: Store) {}

  async ensureRates(): Promise<Map<string, TokenRate>> {
    const now = Date.now();
    const updatedAt = this.store.getModelRatesUpdatedAt();
    const needsRefresh = updatedAt === 0 || now - updatedAt > REFRESH_TTL_MS;

    if (needsRefresh && now - this.lastAttemptAt > 60_000) {
      if (!this.inflight) {
        this.lastAttemptAt = now;
        this.inflight = this.refreshFromOpenRouter()
          .then(() => undefined)
          .catch(() => undefined)
          .finally(() => {
            this.inflight = null;
          });
      }
      await this.inflight;
    }

    return this.store.listModelRates();
  }

  async refreshFromOpenRouter(): Promise<number> {
    const res = await fetch(OPENROUTER_MODELS_URL, {
      method: 'GET',
      signal: AbortSignal.timeout(10_000),
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return 0;
    const body = await res.json().catch(() => null);
    const rows = parseOpenRouterModels(body, Date.now());
    if (rows.length > 0) {
      this.store.upsertModelRates(rows);
    }
    return rows.length;
  }
}
