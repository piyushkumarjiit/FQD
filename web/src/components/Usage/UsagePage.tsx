import React, { useState } from 'react';
import { setParams, type Route } from '../../route';
import { useUsage, USAGE_RANGE_LABEL, type UsageRangeKey } from './useUsage';
import { modelFamily } from '../../../../src/services/liteLlmUsage';
import { ContextBar, Dot, familyOf, fmtCompact, fmtNum, fmtSpend, providerColor, providerName, type PanelData } from '../common/bits';
import type { UnifiedAccountRow } from '../../api';
import { AllowancesCharts } from './AllowancesCharts';

type SourceFilter = '' | 'cliproxy' | 'local_linux' | 'litellm';
type GroupBy = 'accounts' | 'models' | 'allowances';

const RANGE_KEYS: UsageRangeKey[] = ['5h', '24h', '7d', '30d'];

function parseRangeParam(raw: string | null): UsageRangeKey {
  if (raw === '5h' || raw === '24h' || raw === '7d' || raw === '30d') return raw;
  if (raw === '1') return '24h';
  if (raw === '30') return '30d';
  return '7d';
}

const sourceLabel = (s: 'cliproxy' | 'local_linux' | 'litellm') =>
  s === 'cliproxy' ? 'CLIProxy' : s === 'local_linux' ? 'Local CLI / AGY' : 'LiteLLM Direct';

/** Unified usage report across CLIProxy, Local CLI/AGY, and LiteLLM with top-level filters. */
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
    groupParam === 'models' ? 'models' : groupParam === 'allowances' ? 'allowances' : 'accounts';

  const report = useUsage(range, refreshKey);
  const [open, setOpen] = useState<Record<string, boolean>>({});

  const familyColor = (f: string) => {
    const a = data.accounts.find((x) => familyOf(x) === f);
    if (a) return providerColor(a.providerType);
    if (f === 'Anthropic') return providerColor('claude');
    if (f === 'Google') return providerColor('gemini');
    if (f === 'OpenAI') return providerColor('chatgpt');
    return 'var(--muted)';
  };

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
    tokens: number;
    spend: number | null;
    accounts: Array<{ accountId: string | null; label: string; requests: number; tokens: number; spend: number | null }>;
  };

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
              tokens: ac.tokens,
              spend: null,
            });
          }
        }
        modelGroups.push({
          key: `litellm:${a.alias}`,
          name: a.alias,
          family: a.family,
          source: 'litellm',
          requests: a.requests,
          failed: a.failed,
          tokens: a.tokens,
          spend: a.spend,
          accounts: accs.sort((x, y) => y.requests - x.requests),
        });
      }
    }
    if (!src || src === 'cliproxy' || src === 'local_linux') {
      const byModel = new Map<string, UnifiedModelGroup>();
      for (const acc of filteredAccounts) {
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
              tokens: 0,
              spend: null,
              accounts: [],
            };
            byModel.set(gKey, g);
          }
          g.requests += m.requests;
          g.failed += m.failed;
          g.tokens += m.totalTokens;
          if (m.estimatedCostUsd !== null) g.spend = (g.spend ?? 0) + m.estimatedCostUsd;
          g.accounts.push({
            accountId: acc.accountId,
            label: acc.name,
            requests: m.requests,
            tokens: m.totalTokens,
            spend: m.estimatedCostUsd,
          });
        }
      }
      for (const g of byModel.values()) {
        g.accounts.sort((x, y) => y.tokens - x.tokens || y.requests - x.requests);
        modelGroups.push(g);
      }
    }
    modelGroups.sort((x, y) => y.tokens - x.tokens || y.requests - x.requests);
  }

  // Compute KPI totals for the active filter selection
  const kpi =
    groupBy === 'models' && src === 'litellm'
      ? {
          requests: modelGroups.reduce((s, m) => s + m.requests, 0),
          failed: modelGroups.reduce((s, m) => s + m.failed, 0),
          tokens: modelGroups.reduce((s, m) => s + m.tokens, 0),
          spend: modelGroups.reduce((s, m) => s + (m.spend ?? 0), 0),
          countLabel: 'Models / aliases',
          count: modelGroups.length,
        }
      : {
          requests: filteredAccounts.reduce((s, a) => s + a.requests, 0) + filteredDirect.reduce((s, d) => s + d.requests, 0),
          failed: filteredAccounts.reduce((s, a) => s + a.failed, 0) + filteredDirect.reduce((s, d) => s + d.failed, 0),
          tokens: filteredAccounts.reduce((s, a) => s + a.totalTokens, 0) + filteredDirect.reduce((s, d) => s + d.tokens, 0),
          spend: filteredAccounts.reduce((s, a) => s + (a.estimatedCostUsd ?? 0), 0) + filteredDirect.reduce((s, d) => s + d.spend, 0),
          countLabel: groupBy === 'models' ? 'Models / aliases' : 'Active accounts',
          count: groupBy === 'models' ? modelGroups.length : filteredAccounts.length + filteredDirect.length,
        };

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
          <option value="local_linux">Local CLI / AGY</option>
          {groupBy !== 'allowances' && <option value="litellm">LiteLLM</option>}
        </select>
      </div>

      {groupBy === 'allowances' ? (
        <AllowancesCharts familyFilter={fam} sourceFilter={src} openAccount={openAccount} refreshKey={refreshKey} />
      ) : !report ? (
        <div className="card muted small">Loading unified usage…</div>
      ) : (
        <>
          <div className="tiles">
            {tile('Requests / Turns', fmtNum(kpi.requests), `${fmtNum(Math.max(0, kpi.requests - kpi.failed))} succeeded`)}
            {tile('Total Tokens', fmtCompact(kpi.tokens), `${USAGE_RANGE_LABEL[range]} across selected sources`)}
            {tile('Est. Value / Spend', fmtSpend(kpi.spend), 'OpenRouter rates & LiteLLM spend')}
            {tile(
              'Failed Calls',
              fmtNum(kpi.failed),
              kpi.requests ? `${((kpi.failed / kpi.requests) * 100).toFixed(1)}% · ${kpi.count} ${kpi.countLabel.toLowerCase()}` : `${kpi.count} ${kpi.countLabel.toLowerCase()}`,
              kpi.failed ? 'var(--warn)' : 'var(--ok)'
            )}
          </div>

          <section className="section">
            <div className="section-head">
              <h2>{groupBy === 'accounts' ? 'Unified account usage' : 'Unified model & alias usage'}</h2>
              <span className="muted small">
                {groupBy === 'accounts'
                  ? 'All CLIProxy, Local CLI/AGY, and direct LiteLLM traffic in one view (deduplicated).'
                  : 'All models and LiteLLM aliases across your fleet.'}
              </span>
            </div>

            {groupBy === 'accounts' ? (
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
                      <th className="num">Tokens</th>
                      <th className="num">Est. value</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {filteredAccounts.map((a: UnifiedAccountRow) => {
                      const isOpen = Boolean(open[a.accountId]);
                      const toggle = () => setOpen((o) => ({ ...o, [a.accountId]: !o[a.accountId] }));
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
                              {a.email && a.email !== a.name && (
                                <div className="muted small">{a.email}</div>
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
                              {fmtNum(a.failed)}
                            </td>
                            <td className="num">{a.source === 'cliproxy' ? fmtNum(a.requestsLastHour) : '—'}</td>
                            <td className="num"><strong>{fmtCompact(a.totalTokens)}</strong></td>
                            <td className="num">{fmtCost(a.estimatedCostUsd)}</td>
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
                              <td colSpan={9}>
                                {a.models.length === 0 ? (
                                  <div className="muted small">
                                    No per-model records in this {USAGE_RANGE_LABEL[range].toLowerCase()} window
                                    {a.sinceStartOk !== null ? ` (CLIProxy since start: ${fmtNum(a.sinceStartOk)} ok / ${fmtNum(a.sinceStartFailed ?? 0)} failed).` : '.'}
                                  </div>
                                ) : (
                                  a.models.map((m) => {
                                    const share = a.totalTokens ? Math.round((m.totalTokens / a.totalTokens) * 100) : 0;
                                    return (
                                      <div className="split-row" key={m.model}>
                                        <code>{m.model}</code>
                                        <div className="split-bar"><i style={{ width: `${share}%` }} /></div>
                                        <span className="num">
                                          {fmtNum(m.requests)} req · {fmtCompact(m.totalTokens)} tok · {fmtCost(m.estimatedCostUsd)} ({share}%)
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

                    {filteredDirect.map((d) => (
                      <tr key={`direct:${d.alias}`}>
                        <td><strong>{d.alias}</strong></td>
                        <td><span className="badge">LiteLLM Direct</span></td>
                        <td><Dot color={familyColor(d.family)} /> {d.family}</td>
                        <td className="num">{fmtNum(d.requests)}</td>
                        <td className="num" style={{ color: d.failed ? 'var(--warn)' : undefined }}>{fmtNum(d.failed)}</td>
                        <td className="num">—</td>
                        <td className="num"><strong>{fmtCompact(d.tokens)}</strong></td>
                        <td className="num">{fmtSpend(d.spend)}</td>
                        <td className="muted small">Direct API</td>
                      </tr>
                    ))}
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
                      <th className="num">Tokens</th>
                      <th className="num">Est. value / Spend</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {modelGroups.map((g) => {
                      const isOpen = Boolean(open[g.key]);
                      const toggle = () => setOpen((o) => ({ ...o, [g.key]: !o[g.key] }));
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
                            <td className="num"><strong>{fmtCompact(g.tokens)}</strong></td>
                            <td className="num">{fmtCost(g.spend)}</td>
                            <td className="toggle-txt">{g.accounts.length > 0 ? (isOpen ? 'Hide accounts' : 'Accounts') : ''}</td>
                          </tr>
                          {isOpen && g.accounts.length > 0 && (
                            <tr className="alias-split">
                              <td colSpan={8}>
                                {g.accounts.map((ac, idx) => {
                                  const denom = g.tokens > 0 ? g.tokens : g.requests;
                                  const num = g.tokens > 0 ? ac.tokens : ac.requests;
                                  const share = denom ? Math.round((num / denom) * 100) : 0;
                                  return (
                                    <div className="split-row" key={`${g.key}:${ac.accountId ?? ac.label}:${idx}`}>
                                      {ac.accountId ? (
                                        <button className="link" style={{ textAlign: 'left' }} onClick={() => openAccount(ac.accountId!)}>
                                          {ac.label}
                                        </button>
                                      ) : (
                                        <span>{ac.label}</span>
                                      )}
                                      <div className="split-bar"><i style={{ width: `${share}%` }} /></div>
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
