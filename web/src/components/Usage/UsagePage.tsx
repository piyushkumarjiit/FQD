import React, { useState } from 'react';
import { setParams, type Route } from '../../route';
import { useUsageState, USAGE_RANGE_LABEL, type UsageRangeKey } from './useUsage';
import { modelFamily } from '../../../../src/services/liteLlmUsage';
import { ContextBar, Dot, familyColor, familyOf, fmtCompact, fmtNum, fmtSpend, providerColor, providerName, type PanelData } from '../common/bits';
import type { UnifiedAccountRow } from '../../api';
import { AllowancesCharts } from './AllowancesCharts';

type SourceFilter = '' | 'cliproxy' | 'local_linux' | 'litellm';
type GroupBy = 'accounts' | 'models' | 'keys' | 'allowances';

const RANGE_KEYS: UsageRangeKey[] = ['5h', '24h', '7d', '30d'];

function parseRangeParam(raw: string | null): UsageRangeKey {
  if (raw === '5h' || raw === '24h' || raw === '7d' || raw === '30d') return raw;
  if (raw === '1') return '24h';
  if (raw === '30') return '30d';
  return '7d';
}

const sourceLabel = (s: 'cliproxy' | 'local_linux' | 'litellm') =>
  s === 'cliproxy' ? 'CLIProxy' : s === 'local_linux' ? 'Local Push' : 'LiteLLM Direct';

/** Unified usage report across CLIProxy, Local Push, and LiteLLM with top-level filters. */
export const UsagePage: React.FC<{ data: PanelData; route: Route; openAccount: (id: string) => void; refreshKey: number }> = ({
  data,
  route,
  openAccount,
  refreshKey,
}) => {
  const p = route.params;
  const range = parseRangeParam(p.get('range'));
  const fam = p.get('family') || '';
  const srcParam = (p.get('source') || '') as SourceFilter;
  const src: SourceFilter = ['cliproxy', 'local_linux', 'litellm'].includes(srcParam) ? srcParam : '';
  const groupParam = p.get('group');
  const groupBy: GroupBy =
    groupParam === 'models'
      ? 'models'
      : groupParam === 'keys'
        ? 'keys'
        : groupParam === 'allowances'
          ? 'allowances'
          : 'accounts';

  const { report, error: usageError, retry: retryUsage } = useUsageState(range, refreshKey);
  const [open, setOpen] = useState<Record<string, boolean>>({});

  const unified = report?.unified;
  const allAccounts = unified?.accounts ?? [];
  const directAliases = unified?.directModels ?? [];
  const allAliases = report?.aliases ?? [];

  const families = [
    ...new Set([
      ...(report?.families ?? []).map((f) => f.family),
      ...allAccounts.map((a) => a.family),
      ...data.accounts.map(familyOf),
    ]),
  ]
    .filter(Boolean)
    .sort();

  const filteredAccounts = allAccounts.filter(
    (a) => (!fam || a.family === fam) && (!src || a.source === src)
  );
  const filteredDirect =
    !src || src === 'litellm' ? directAliases.filter((a) => !fam || a.family === fam) : [];

  // Build unified model/alias rows when groupBy === 'models'
  type UnifiedModelGroup = {
    key: string;
    name: string;
    family: string;
    source: 'cliproxy' | 'local_linux' | 'litellm';
    requests: number;
    failed: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    tokens: number;
    cacheHitSupported: boolean;
    cacheHitPct: number | null;
    spend: number | null;
    accounts: Array<{
      accountId: string | null;
      label: string;
      requests: number;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      tokens: number;
      cacheHitSupported: boolean;
      spend: number | null;
    }>;
  };

  const calcCacheHit = (inTok: number, cacheTok: number, supported: boolean): number | null =>
    supported && inTok + cacheTok > 0 ? Math.round((cacheTok / (inTok + cacheTok)) * 100) : null;

  const modelGroups: UnifiedModelGroup[] = [];
  if (groupBy === 'models') {
    if (!src || src === 'litellm') {
      // When viewing All sources, only include direct-only LiteLLM aliases so CLIProxy-routed aliases are not shown twice.
      const litellmList = src === 'litellm' ? allAliases : directAliases;
      for (const a of litellmList) {
        if (fam && a.family !== fam) continue;
        const accs: UnifiedModelGroup['accounts'] = [];
        for (const m of a.models) {
          for (const ac of m.accounts) {
            accs.push({
              accountId: ac.accountId,
              label: ac.accountId ? (data.accounts.find((x) => x.id === ac.accountId)?.name ?? ac.email) : ac.email,
              requests: ac.requests,
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              tokens: ac.tokens,
              cacheHitSupported: false,
              spend: null,
            });
          }
        }
        const inT = a.inputTokens ?? 0;
        const outT = a.outputTokens ?? 0;
        const cacheT = a.cacheReadTokens ?? 0;
        const supported = Boolean(a.cacheHitSupported);
        modelGroups.push({
          key: `litellm:${a.alias}`,
          name: a.alias,
          family: a.family,
          source: 'litellm',
          requests: a.requests,
          failed: a.failed,
          inputTokens: inT,
          outputTokens: outT,
          cacheReadTokens: cacheT,
          tokens: a.tokens,
          cacheHitSupported: supported,
          cacheHitPct: calcCacheHit(inT, cacheT, supported),
          spend: a.spend,
          accounts: accs.sort((x, y) => y.requests - x.requests),
        });
      }
    }
    if (!src || src === 'cliproxy' || src === 'local_linux') {
      const byModel = new Map<string, UnifiedModelGroup>();
      for (const acc of filteredAccounts) {
        const accCacheSup = acc.cacheHitSupported ?? acc.source === 'local_linux';
        for (const m of acc.models) {
          const gKey = `${acc.source}:${m.model}`;
          let g = byModel.get(gKey);
          if (!g) {
            g = {
              key: gKey,
              name: m.model,
              family: modelFamily(m.model),
              source: acc.source,
              requests: 0,
              failed: 0,
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              tokens: 0,
              cacheHitSupported: accCacheSup,
              cacheHitPct: null,
              spend: null,
              accounts: [],
            };
            byModel.set(gKey, g);
          }
          g.requests += m.requests;
          g.failed += m.failed;
          g.inputTokens += m.inputTokens;
          g.outputTokens += m.outputTokens;
          g.cacheReadTokens += m.cacheReadTokens;
          g.tokens += m.totalTokens;
          if (accCacheSup) g.cacheHitSupported = true;
          if (m.estimatedCostUsd !== null) g.spend = (g.spend ?? 0) + m.estimatedCostUsd;
          const accLabel =
            acc.source === 'local_linux' && acc.linuxUser && acc.linuxHost
              ? `${acc.linuxUser}@${acc.linuxHost}`
              : acc.name;
          g.accounts.push({
            accountId: acc.accountId,
            label: accLabel,
            requests: m.requests,
            inputTokens: m.inputTokens,
            outputTokens: m.outputTokens,
            cacheReadTokens: m.cacheReadTokens,
            tokens: m.totalTokens,
            cacheHitSupported: accCacheSup,
            spend: m.estimatedCostUsd,
          });
        }
      }
      for (const g of byModel.values()) {
        g.cacheHitPct = calcCacheHit(g.inputTokens, g.cacheReadTokens, g.cacheHitSupported);
        g.accounts.sort((x, y) => y.tokens - x.tokens || y.requests - x.requests);
        modelGroups.push(g);
      }
    }
    modelGroups.sort((x, y) => y.tokens - x.tokens || y.requests - x.requests);
  }

  // Compute KPI totals for the active filter selection
  const apiKeys = report?.apiKeys ?? [];
  const kpi =
    groupBy === 'keys'
      ? (() => {
          const supRows = apiKeys.filter((k) => k.cacheHitSupported);
          const supIn = supRows.reduce((s, k) => s + (k.inputTokens ?? 0), 0);
          const supCache = supRows.reduce((s, k) => s + (k.cacheReadTokens ?? 0), 0);
          return {
            requests: apiKeys.reduce((s, k) => s + k.requests, 0),
            failed: apiKeys.reduce((s, k) => s + k.failed, 0),
            err429: 0,
            err5xx: 0,
            inputTokens: apiKeys.reduce((s, k) => s + (k.inputTokens ?? 0), 0),
            outputTokens: apiKeys.reduce((s, k) => s + (k.outputTokens ?? 0), 0),
            cacheReadTokens: apiKeys.reduce((s, k) => s + (k.cacheReadTokens ?? 0), 0),
            tokens: apiKeys.reduce((s, k) => s + k.tokens, 0),
            cacheHitPct: calcCacheHit(supIn, supCache, supRows.length > 0),
            spend: apiKeys.reduce((s, k) => s + k.spend, 0),
            cacheSavingsUsd: apiKeys.reduce((s, k) => s + (k.cacheSavingsUsd ?? 0), 0),
            countLabel: 'Virtual keys',
            count: apiKeys.length,
          };
        })()
      : groupBy === 'models' && src === 'litellm'
      ? (() => {
          const inT = modelGroups.reduce((s, m) => s + m.inputTokens, 0);
          const outT = modelGroups.reduce((s, m) => s + m.outputTokens, 0);
          const cacheT = modelGroups.reduce((s, m) => s + m.cacheReadTokens, 0);
          const supRows = modelGroups.filter((m) => m.cacheHitSupported);
          const supIn = supRows.reduce((s, m) => s + m.inputTokens, 0);
          const supCache = supRows.reduce((s, m) => s + m.cacheReadTokens, 0);
          return {
            requests: modelGroups.reduce((s, m) => s + m.requests, 0),
            failed: modelGroups.reduce((s, m) => s + m.failed, 0),
            err429: 0,
            err5xx: 0,
            inputTokens: inT,
            outputTokens: outT,
            cacheReadTokens: cacheT,
            tokens: modelGroups.reduce((s, m) => s + m.tokens, 0),
            cacheHitPct: calcCacheHit(supIn, supCache, supRows.length > 0),
            spend: modelGroups.reduce((s, m) => s + (m.spend ?? 0), 0),
            cacheSavingsUsd: 0,
            countLabel: 'Models / aliases',
            count: modelGroups.length,
          };
        })()
      : (() => {
          const supAccs = filteredAccounts.filter((a) => a.cacheHitSupported ?? a.source === 'local_linux');
          const supDirect = filteredDirect.filter((d) => d.cacheHitSupported);
          const supIn = supAccs.reduce((s, a) => s + a.inputTokens, 0) + supDirect.reduce((s, d) => s + (d.inputTokens ?? 0), 0);
          const supCache = supAccs.reduce((s, a) => s + a.cacheReadTokens, 0) + supDirect.reduce((s, d) => s + (d.cacheReadTokens ?? 0), 0);
          const totalToks = filteredAccounts.reduce((s, a) => s + a.totalTokens, 0) + filteredDirect.reduce((s, d) => s + d.tokens, 0);
          const supToks = supAccs.reduce((s, a) => s + a.totalTokens, 0) + supDirect.reduce((s, d) => s + d.tokens, 0);
          const showBlended = (supAccs.length > 0 || supDirect.length > 0) && (totalToks === 0 || supToks >= totalToks * 0.25);
          return {
            requests: filteredAccounts.reduce((s, a) => s + a.requests, 0) + filteredDirect.reduce((s, d) => s + d.requests, 0),
            failed: filteredAccounts.reduce((s, a) => s + a.failed, 0) + filteredDirect.reduce((s, d) => s + d.failed, 0),
            err429: filteredAccounts.reduce((s, a) => s + (a.err429 ?? 0), 0),
            err5xx: filteredAccounts.reduce((s, a) => s + (a.err5xx ?? 0), 0),
            inputTokens: filteredAccounts.reduce((s, a) => s + a.inputTokens, 0) + filteredDirect.reduce((s, d) => s + (d.inputTokens ?? 0), 0),
            outputTokens: filteredAccounts.reduce((s, a) => s + a.outputTokens, 0) + filteredDirect.reduce((s, d) => s + (d.outputTokens ?? 0), 0),
            cacheReadTokens: filteredAccounts.reduce((s, a) => s + a.cacheReadTokens, 0) + filteredDirect.reduce((s, d) => s + (d.cacheReadTokens ?? 0), 0),
            tokens: totalToks,
            cacheHitPct: showBlended ? calcCacheHit(supIn, supCache, true) : null,
            spend: filteredAccounts.reduce((s, a) => s + (a.estimatedCostUsd ?? 0), 0) + filteredDirect.reduce((s, d) => s + d.spend, 0),
            cacheSavingsUsd: filteredAccounts.reduce((s, a) => s + (a.cacheSavingsUsd ?? 0), 0) + filteredDirect.reduce((s, d) => s + (d.cacheSavingsUsd ?? 0), 0),
            countLabel: groupBy === 'models' ? 'Models / aliases' : 'Active accounts',
            count: groupBy === 'models' ? modelGroups.length : filteredAccounts.length + filteredDirect.length,
          };
        })();

  const tile = (lbl: string, val: React.ReactNode, sub: string, color?: string) => (
    <div className="card tile">
      <span className="lbl">{lbl}</span>
      <span className="val" style={{ color: color ?? 'var(--text)' }}>{val}</span>
      <span className="sub">{sub}</span>
    </div>
  );

  const fmtCost = (v: number | null | undefined) => (typeof v === 'number' && Number.isFinite(v) ? fmtSpend(v) : '—');

  const chips: Array<[string, string]> = [];
  if (fam) chips.push(['family', fam]);
  if (src) chips.push(['source', sourceLabel(src)]);

  return (
    <>
      <ContextBar from={p.get('from')} chips={chips} clearKeys={['family', 'source']} />
      <div className="toolbar" style={{ flexWrap: 'wrap', gap: 8 }}>
        {groupBy !== 'allowances' && (
          <div className="seg-group" role="group" aria-label="Range">
            {RANGE_KEYS.map((k) => (
              <button
                key={k}
                className={range === k ? 'on' : ''}
                aria-pressed={range === k}
                onClick={() => setParams({ range: k === '7d' ? null : k })}
              >
                {USAGE_RANGE_LABEL[k]}
              </button>
            ))}
          </div>
        )}

        <div className="seg-group" role="group" aria-label="Group by">
          <button className={groupBy === 'accounts' ? 'on' : ''} onClick={() => setParams({ group: null })}>
            By account
          </button>
          <button className={groupBy === 'models' ? 'on' : ''} onClick={() => setParams({ group: 'models' })}>
            By model / alias
          </button>
          {apiKeys.length > 0 && (
            <button className={groupBy === 'keys' ? 'on' : ''} onClick={() => setParams({ group: 'keys' })}>
              By LiteLLM key
            </button>
          )}
          <button className={groupBy === 'allowances' ? 'on' : ''} onClick={() => setParams({ group: 'allowances' })}>
            Quota allowances
          </button>
        </div>

        <select className="sel" aria-label="Provider" value={fam} onChange={(e) => setParams({ family: e.target.value || null })}>
          <option value="">All providers</option>
          {families.map((f) => <option key={f} value={f}>{f}</option>)}
        </select>

        <select className="sel" aria-label="Source" value={src} onChange={(e) => setParams({ source: e.target.value || null })}>
          <option value="">All sources</option>
          <option value="cliproxy">CLIProxy</option>
          <option value="local_linux">Local Push</option>
          {groupBy !== 'allowances' && <option value="litellm">LiteLLM</option>}
        </select>
      </div>

      {groupBy === 'allowances' ? (
        <AllowancesCharts familyFilter={fam} sourceFilter={src} openAccount={openAccount} refreshKey={refreshKey} />
      ) : !report ? (
        usageError ? (
          <div className="banner danger">
            <span>{usageError}</span>
            <button type="button" className="btn" onClick={retryUsage}>Retry</button>
          </div>
        ) : (
          <div className="card muted small">Loading unified usage…</div>
        )
      ) : (
        <>
          {usageError && (
            <div className="banner danger">
              <span>Refresh failed: {usageError} (showing last loaded data)</span>
              <button type="button" className="btn" onClick={retryUsage}>Retry</button>
            </div>
          )}
          <div className="tiles">
            {tile('Requests / Turns', fmtNum(kpi.requests), `${fmtNum(Math.max(0, kpi.requests - kpi.failed))} succeeded`)}
            {tile(
              'Total Tokens',
              fmtCompact(kpi.tokens),
              kpi.cacheHitPct !== null
                ? `In ${fmtCompact(kpi.inputTokens)} · Cache ${fmtCompact(kpi.cacheReadTokens)} (${kpi.cacheHitPct}% hit) · Out ${fmtCompact(kpi.outputTokens)}`
                : kpi.inputTokens + kpi.outputTokens > 0
                  ? `In ${fmtCompact(kpi.inputTokens)} · Out ${fmtCompact(kpi.outputTokens)} · ${USAGE_RANGE_LABEL[range]}`
                  : `${USAGE_RANGE_LABEL[range]} across selected sources`
            )}
            {tile(
              'Est. Value / Spend',
              fmtSpend(kpi.spend),
              kpi.cacheSavingsUsd >= 0.01
                ? `+${fmtSpend(kpi.cacheSavingsUsd)} saved by cache${kpi.tokens > 0 ? ` · ${fmtSpend((kpi.spend / kpi.tokens) * 1_000_000)}/1M eff.` : ''}`
                : kpi.tokens > 0
                  ? `${fmtSpend((kpi.spend / kpi.tokens) * 1_000_000)}/1M eff. · OpenRouter & LiteLLM`
                  : 'OpenRouter rates & LiteLLM spend'
            )}
            {tile(
              'Failed Calls',
              fmtNum(kpi.failed),
              kpi.err429 > 0 || kpi.err5xx > 0
                ? `${kpi.requests ? `${((kpi.failed / kpi.requests) * 100).toFixed(1)}% · ` : ''}${kpi.err429 ? `${fmtNum(kpi.err429)}× 429` : ''}${kpi.err429 && kpi.err5xx ? ' · ' : ''}${kpi.err5xx ? `${fmtNum(kpi.err5xx)}× 5xx` : ''}`
                : kpi.requests
                  ? `${((kpi.failed / kpi.requests) * 100).toFixed(1)}% · ${kpi.count} ${kpi.countLabel.toLowerCase()}`
                  : `${kpi.count} ${kpi.countLabel.toLowerCase()}`,
              kpi.failed ? 'var(--warn)' : 'var(--ok)'
            )}
          </div>

          {(range === '7d' || range === '30d') && (unified?.dailySeries?.length ?? 0) > 0 && !fam && !src && (
            <div className="card" style={{ marginBottom: 16 }}>
              <div className="section-head" style={{ marginBottom: 4 }}>
                <h2>Daily token mix ({range === '7d' ? '7d' : '30d'} UTC)</h2>
                <div className="legend">
                  <span><Dot color="var(--cool)" />Input</span>
                  <span><Dot color="var(--ok)" />Cache Read</span>
                  <span><Dot color="var(--warn)" />Output</span>
                </div>
              </div>
              {(() => {
                const pts = unified!.dailySeries!;
                const maxTok = Math.max(1, ...pts.map((p) => p.totalTokens));
                return (
                  <div className="bars-daily">
                    {pts.map((pt) => {
                      const hPx = Math.max(4, Math.round((pt.totalTokens / maxTok) * 64));
                      const denom = Math.max(1, pt.inputTokens + pt.cacheReadTokens + pt.outputTokens);
                      const inP = Math.round((pt.inputTokens / denom) * 100);
                      const cP = Math.round((pt.cacheReadTokens / denom) * 100);
                      const oP = Math.max(0, 100 - inP - cP);
                      return (
                        <div
                          className="day-col"
                          key={pt.date}
                          title={`${pt.date} UTC · ${fmtNum(pt.requests)} req · ${fmtCompact(pt.totalTokens)} tok (In ${fmtCompact(pt.inputTokens)} · Cache ${fmtCompact(pt.cacheReadTokens)} · Out ${fmtCompact(pt.outputTokens)})`}
                        >
                          <div className="day-stack" style={{ height: `${hPx}px` }}>
                            <div className="mix-out" style={{ height: `${oP}%` }} />
                            <div className="mix-cache" style={{ height: `${cP}%` }} />
                            <div className="mix-in" style={{ height: `${inP}%` }} />
                          </div>
                          <span className="day-lbl">{pt.date.slice(5)}</span>
                        </div>
                      );
                    })}
                  </div>
                );
              })()}
            </div>
          )}

          <section className="section">
            <div className="section-head">
              <h2>
                {groupBy === 'accounts'
                  ? 'Unified account usage'
                  : groupBy === 'keys'
                    ? 'LiteLLM virtual key usage'
                    : 'Unified model & alias usage'}
              </h2>
              <span className="muted small">
                {groupBy === 'accounts'
                  ? 'All CLIProxy, Local Push, and direct LiteLLM traffic in one view (deduplicated).'
                  : groupBy === 'keys'
                    ? 'Per-key spend, cache efficiency, and average response latency from LiteLLM.'
                    : 'All models and LiteLLM aliases across your fleet.'}
              </span>
            </div>

            {groupBy === 'keys' ? (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Key Alias</th>
                      <th className="num">Requests</th>
                      <th className="num">Failed</th>
                      <th className="num">In / Out</th>
                      <th className="num">Cache Hit</th>
                      <th className="num">Avg Lat</th>
                      <th className="num">Spend / Saved</th>
                    </tr>
                  </thead>
                  <tbody>
                    {apiKeys.map((k) => {
                      const kIn = k.inputTokens ?? 0;
                      const kOut = k.outputTokens ?? 0;
                      const kCache = k.cacheReadTokens ?? 0;
                      const kCachePct = calcCacheHit(kIn, kCache, Boolean(k.cacheHitSupported));
                      const avgLatMs =
                        k.timedRequests && k.timedRequests > 0 && k.totalResponseTimeMs
                          ? Math.round(k.totalResponseTimeMs / k.timedRequests)
                          : null;
                      return (
                        <tr key={k.keyId}>
                          <td>
                            <strong><code>{k.keyAlias}</code></strong>
                            {k.keyAlias !== k.keyId && <div className="muted small">{k.keyId.slice(0, 12)}…</div>}
                          </td>
                          <td className="num">{fmtNum(k.requests)}</td>
                          <td className="num" style={{ color: k.failed ? 'var(--warn)' : undefined }}>
                            {fmtNum(k.failed)}
                          </td>
                          <td className="num">
                            <div><strong>{fmtCompact(kIn)}</strong> / {fmtCompact(kOut)}</div>
                            <div className="muted small">Total {fmtCompact(k.tokens)}</div>
                          </td>
                          <td className="num">
                            {kCachePct !== null ? (
                              <>
                                <span className={kCachePct >= 50 ? 'badge-ok' : 'badge-muted'}>{kCachePct}%</span>
                                <div className="muted small">{fmtCompact(kCache)}</div>
                              </>
                            ) : (
                              <span className="muted small">—</span>
                            )}
                          </td>
                          <td className="num">{avgLatMs !== null ? `${(avgLatMs / 1000).toFixed(2)}s` : '—'}</td>
                          <td className="num">
                            <div><b>{fmtSpend(k.spend)}</b></div>
                            {(k.cacheSavingsUsd ?? 0) >= 0.01 && (
                              <div className="small" style={{ color: 'var(--ok)' }}>+{fmtSpend(k.cacheSavingsUsd!)} saved</div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                {apiKeys.length === 0 && (
                  <div className="empty">No LiteLLM virtual key metrics recorded in this range.</div>
                )}
              </div>
            ) : groupBy === 'accounts' ? (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Account / Alias</th>
                      <th>Source</th>
                      <th>Provider</th>
                      <th className="num">Requests</th>
                      <th className="num">Failed</th>
                      <th className="num">Last 1h</th>
                      <th className="num">In / Out</th>
                      <th className="num">Cache Hit</th>
                      <th className="num">Est. value</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {filteredAccounts.map((a: UnifiedAccountRow) => {
                      const isOpen = Boolean(open[a.accountId]);
                      const toggle = () => setOpen((o) => ({ ...o, [a.accountId]: !o[a.accountId] }));
                      const cacheSup = a.cacheHitSupported ?? a.source === 'local_linux';
                      const cachePct = a.cacheHitPct ?? calcCacheHit(a.inputTokens, a.cacheReadTokens, cacheSup);
                      const effRate = a.totalTokens > 0 && a.estimatedCostUsd !== null ? (a.estimatedCostUsd / a.totalTokens) * 1_000_000 : null;
                      return (
                        <React.Fragment key={a.accountId}>
                          <tr
                            className="clickable"
                            tabIndex={0}
                            aria-expanded={isOpen}
                            onClick={toggle}
                            onKeyDown={(e) => (e.key === 'Enter' ? toggle() : undefined)}
                          >
                            <td>
                              <button
                                className="link"
                                style={{ textAlign: 'left', fontWeight: 600 }}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openAccount(a.accountId);
                                }}
                              >
                                {a.name}
                              </button>
                              {a.source === 'local_linux' && a.linuxUser && a.linuxHost ? (
                                <div className="muted small">{a.linuxUser}@{a.linuxHost}</div>
                              ) : (
                                a.email && a.email !== a.name && <div className="muted small">{a.email}</div>
                              )}
                            </td>
                            <td>
                              <span className="badge">{sourceLabel(a.source)}</span>
                            </td>
                            <td>
                              <Dot color={providerColor(a.provider)} /> {providerName(a.provider)}
                            </td>
                            <td className="num">{fmtNum(a.requests)}</td>
                            <td className="num" style={{ color: a.failed ? 'var(--warn)' : undefined }}>
                              <div>{fmtNum(a.failed)}</div>
                              {((a.err429 ?? 0) > 0 || (a.err5xx ?? 0) > 0) && (
                                <div className="muted small">
                                  {a.err429 ? `${fmtNum(a.err429)}×429` : ''}
                                  {a.err429 && a.err5xx ? ' ' : ''}
                                  {a.err5xx ? `${fmtNum(a.err5xx)}×5xx` : ''}
                                </div>
                              )}
                            </td>
                            <td className="num">
                              <div>{a.source === 'cliproxy' ? fmtNum(a.requestsLastHour) : '—'}</div>
                              {a.avgTtftMs != null && <div className="muted small">TTFT {a.avgTtftMs}ms</div>}
                            </td>
                            <td className="num">
                              <div><strong>{fmtCompact(a.inputTokens)}</strong> / {fmtCompact(a.outputTokens)}</div>
                              <div className="muted small">Total {fmtCompact(a.totalTokens)}</div>
                            </td>
                            <td className="num">
                              {cachePct !== null ? (
                                <>
                                  <span className={cachePct >= 50 ? 'badge-ok' : 'badge-muted'}>{cachePct}%</span>
                                  <div className="muted small">{fmtCompact(a.cacheReadTokens)}</div>
                                </>
                              ) : (
                                <span className="muted small" title={cacheSup ? 'No input/cache tokens' : 'Not reported by proxy'}>—</span>
                              )}
                            </td>
                            <td className="num">
                              <div>{fmtCost(a.estimatedCostUsd)}</div>
                              {(a.cacheSavingsUsd ?? 0) >= 0.01 ? (
                                <div className="small" style={{ color: 'var(--ok)' }}>+{fmtSpend(a.cacheSavingsUsd!)} saved</div>
                              ) : (
                                effRate !== null && <div className="muted small">{fmtSpend(effRate)}/1M</div>
                              )}
                            </td>
                            <td className="toggle-txt">
                              <button
                                className="link"
                                style={{ marginRight: 10 }}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openAccount(a.accountId);
                                }}
                              >
                                Details
                              </button>
                              {a.models.length > 0 ? (isOpen ? 'Hide models' : 'Models') : ''}
                            </td>
                          </tr>
                          {isOpen && (
                            <tr className="alias-split">
                              <td colSpan={10}>
                                {a.models.length === 0 ? (
                                  <div className="muted small">
                                    No per-model records in this {USAGE_RANGE_LABEL[range].toLowerCase()} window
                                    {a.sinceStartOk !== null ? ` (CLIProxy since start: ${fmtNum(a.sinceStartOk)} ok / ${fmtNum(a.sinceStartFailed ?? 0)} failed).` : '.'}
                                  </div>
                                ) : (
                                  a.models.map((m) => {
                                    const share = a.totalTokens ? Math.round((m.totalTokens / a.totalTokens) * 100) : 0;
                                    const mDenom = m.inputTokens + m.cacheReadTokens + m.outputTokens;
                                    const mInP = mDenom > 0 ? Math.round((m.inputTokens / mDenom) * 100) : 0;
                                    const mCacheP = mDenom > 0 ? Math.round((m.cacheReadTokens / mDenom) * 100) : 0;
                                    const mOutP = mDenom > 0 ? Math.max(0, 100 - mInP - mCacheP) : 0;
                                    const mCacheHit = calcCacheHit(m.inputTokens, m.cacheReadTokens, cacheSup);
                                    const mRate = m.totalTokens > 0 && m.estimatedCostUsd !== null ? (m.estimatedCostUsd / m.totalTokens) * 1_000_000 : null;
                                    return (
                                      <div className="split-row" key={m.model}>
                                        <code>{m.model}</code>
                                        <div>
                                          {mDenom > 0 ? (
                                            <>
                                              <div className="mix-bar">
                                                <div className="mix-in" style={{ width: `${mInP}%` }} />
                                                <div className="mix-cache" style={{ width: `${mCacheP}%` }} />
                                                <div className="mix-out" style={{ width: `${mOutP}%` }} />
                                              </div>
                                              <div className="mix-lbl">
                                                <span>
                                                  In {fmtCompact(m.inputTokens)}
                                                  {cacheSup ? ` · Cache ${fmtCompact(m.cacheReadTokens)}${mCacheHit !== null ? ` (${mCacheHit}%)` : ''}` : ''}
                                                </span>
                                                <span>Out {fmtCompact(m.outputTokens)}</span>
                                              </div>
                                            </>
                                          ) : (
                                            <div className="split-bar"><i style={{ width: `${share}%` }} /></div>
                                          )}
                                        </div>
                                        <span className="num">
                                          {fmtNum(m.requests)} req · {fmtCost(m.estimatedCostUsd)}{mRate !== null ? ` (${fmtSpend(mRate)}/1M)` : ''} · {share}%
                                        </span>
                                      </div>
                                    );
                                  })
                                )}
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    })}

                    {filteredDirect.map((d) => {
                      const dIn = d.inputTokens ?? 0;
                      const dOut = d.outputTokens ?? 0;
                      const dCache = d.cacheReadTokens ?? 0;
                      const dCachePct = calcCacheHit(dIn, dCache, Boolean(d.cacheHitSupported));
                      const dRate = d.tokens > 0 ? (d.spend / d.tokens) * 1_000_000 : null;
                      return (
                        <tr key={`direct:${d.alias}`}>
                          <td><strong>{d.alias}</strong></td>
                          <td><span className="badge">LiteLLM Direct</span></td>
                          <td><Dot color={familyColor(d.family)} /> {d.family}</td>
                          <td className="num">{fmtNum(d.requests)}</td>
                          <td className="num" style={{ color: d.failed ? 'var(--warn)' : undefined }}>{fmtNum(d.failed)}</td>
                          <td className="num">—</td>
                          <td className="num">
                            {dIn + dOut > 0 ? (
                              <>
                                <div><strong>{fmtCompact(dIn)}</strong> / {fmtCompact(dOut)}</div>
                                <div className="muted small">Total {fmtCompact(d.tokens)}</div>
                              </>
                            ) : (
                              <strong>{fmtCompact(d.tokens)}</strong>
                            )}
                          </td>
                          <td className="num">
                            {dCachePct !== null ? (
                              <>
                                <span className={dCachePct >= 50 ? 'badge-ok' : 'badge-muted'}>{dCachePct}%</span>
                                <div className="muted small">{fmtCompact(dCache)}</div>
                              </>
                            ) : (
                              <span className="muted small">—</span>
                            )}
                          </td>
                          <td className="num">
                            <div>{fmtSpend(d.spend)}</div>
                            {dRate !== null && <div className="muted small">{fmtSpend(dRate)}/1M</div>}
                          </td>
                          <td className="muted small">Direct API</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                {filteredAccounts.length === 0 && filteredDirect.length === 0 && (
                  <div className="empty">No usage recorded for the selected filters in this range.</div>
                )}
              </div>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Model / Alias</th>
                      <th>Source</th>
                      <th>Provider</th>
                      <th className="num">Requests</th>
                      <th className="num">Failed</th>
                      <th className="num">In / Out</th>
                      <th className="num">Cache Hit</th>
                      <th className="num">Est. value / Spend</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {modelGroups.map((g) => {
                      const isOpen = Boolean(open[g.key]);
                      const toggle = () => setOpen((o) => ({ ...o, [g.key]: !o[g.key] }));
                      const gRate = g.tokens > 0 && g.spend !== null ? (g.spend / g.tokens) * 1_000_000 : null;
                      return (
                        <React.Fragment key={g.key}>
                          <tr
                            className="clickable"
                            tabIndex={0}
                            aria-expanded={isOpen}
                            onClick={toggle}
                            onKeyDown={(e) => (e.key === 'Enter' ? toggle() : undefined)}
                          >
                            <td><strong><code>{g.name}</code></strong></td>
                            <td><span className="badge">{sourceLabel(g.source)}</span></td>
                            <td><Dot color={familyColor(g.family)} /> {g.family}</td>
                            <td className="num">{fmtNum(g.requests)}</td>
                            <td className="num" style={{ color: g.failed ? 'var(--warn)' : undefined }}>{fmtNum(g.failed)}</td>
                            <td className="num">
                              {g.inputTokens + g.outputTokens > 0 ? (
                                <>
                                  <div><strong>{fmtCompact(g.inputTokens)}</strong> / {fmtCompact(g.outputTokens)}</div>
                                  <div className="muted small">Total {fmtCompact(g.tokens)}</div>
                                </>
                              ) : (
                                <strong>{fmtCompact(g.tokens)}</strong>
                              )}
                            </td>
                            <td className="num">
                              {g.cacheHitPct !== null ? (
                                <>
                                  <span className={g.cacheHitPct >= 50 ? 'badge-ok' : 'badge-muted'}>{g.cacheHitPct}%</span>
                                  <div className="muted small">{fmtCompact(g.cacheReadTokens)}</div>
                                </>
                              ) : (
                                <span className="muted small">—</span>
                              )}
                            </td>
                            <td className="num">
                              <div>{fmtCost(g.spend)}</div>
                              {gRate !== null && <div className="muted small">{fmtSpend(gRate)}/1M</div>}
                            </td>
                            <td className="toggle-txt">{g.accounts.length > 0 ? (isOpen ? 'Hide accounts' : 'Accounts') : ''}</td>
                          </tr>
                          {isOpen && g.accounts.length > 0 && (
                            <tr className="alias-split">
                              <td colSpan={9}>
                                {g.accounts.map((ac, idx) => {
                                  const denom = g.tokens > 0 ? g.tokens : g.requests;
                                  const num = g.tokens > 0 ? ac.tokens : ac.requests;
                                  const share = denom ? Math.round((num / denom) * 100) : 0;
                                  const aDenom = ac.inputTokens + ac.cacheReadTokens + ac.outputTokens;
                                  const aInP = aDenom > 0 ? Math.round((ac.inputTokens / aDenom) * 100) : 0;
                                  const aCacheP = aDenom > 0 ? Math.round((ac.cacheReadTokens / aDenom) * 100) : 0;
                                  const aOutP = aDenom > 0 ? Math.max(0, 100 - aInP - aCacheP) : 0;
                                  const aCacheHit = calcCacheHit(ac.inputTokens, ac.cacheReadTokens, ac.cacheHitSupported);
                                  return (
                                    <div className="split-row" key={`${g.key}:${ac.accountId ?? ac.label}:${idx}`}>
                                      {ac.accountId ? (
                                        <button className="link" style={{ textAlign: 'left' }} onClick={() => openAccount(ac.accountId!)}>
                                          {ac.label}
                                        </button>
                                      ) : (
                                        <span>{ac.label}</span>
                                      )}
                                      <div>
                                        {aDenom > 0 ? (
                                          <>
                                            <div className="mix-bar">
                                              <div className="mix-in" style={{ width: `${aInP}%` }} />
                                              <div className="mix-cache" style={{ width: `${aCacheP}%` }} />
                                              <div className="mix-out" style={{ width: `${aOutP}%` }} />
                                            </div>
                                            <div className="mix-lbl">
                                              <span>
                                                In {fmtCompact(ac.inputTokens)}
                                                {ac.cacheHitSupported ? ` · Cache ${fmtCompact(ac.cacheReadTokens)}${aCacheHit !== null ? ` (${aCacheHit}%)` : ''}` : ''}
                                              </span>
                                              <span>Out {fmtCompact(ac.outputTokens)}</span>
                                            </div>
                                          </>
                                        ) : (
                                          <div className="split-bar"><i style={{ width: `${share}%` }} /></div>
                                        )}
                                      </div>
                                      <span className="num">
                                        {fmtNum(ac.requests)} req · {fmtCompact(ac.tokens)} tok · {share}%
                                      </span>
                                    </div>
                                  );
                                })}
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
                {modelGroups.length === 0 && (
                  <div className="empty">No models recorded for the selected filters in this range.</div>
                )}
              </div>
            )}
            {report.notes.map((n) => <p key={n} className="muted small">{n}</p>)}
          </section>
        </>
      )}
    </>
  );
};
