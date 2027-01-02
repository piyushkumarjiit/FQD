import React, { useEffect, useState } from 'react';
import { api, type AllowanceAccountRow, type AllowancesReport } from '../../api';
import { Dot, fmtCompact, fmtNum, providerColor, providerName } from '../common/bits';

/** Pure-SVG + CSS allowance comparison charts: Provider 5h/7d, Per-Account burn vs projected, and Cycle-over-Cycle trend. */
export const AllowancesCharts: React.FC<{
  familyFilter: string;
  sourceFilter: string;
  openAccount: (id: string) => void;
  refreshKey: number;
}> = ({ familyFilter, sourceFilter, openAccount, refreshKey }) => {
  const [data, setData] = useState<AllowancesReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState(0);
  const [win, setWin] = useState<'5h' | '7d'>('7d');
  const [trendTarget, setTrendTarget] = useState<string>('');

  useEffect(() => {
    let live = true;
    api
      .usageAllowances()
      .then((res) => {
        if (!live) return;
        setData(res);
        setError(null);
      })
      .catch((err) => {
        if (!live) return;
        setError(err instanceof Error && err.message ? err.message : 'Failed to load quota allowance charts.');
      });
    return () => {
      live = false;
    };
  }, [refreshKey, retryTick]);

  const retry = () => {
    setError(null);
    setRetryTick((t) => t + 1);
  };

  if (!data) {
    if (error) {
      return (
        <div className="banner danger" style={{ marginBottom: 0 }}>
          <span>{error}</span>
          <button type="button" className="btn" onClick={retry}>Retry</button>
        </div>
      );
    }
    return <div className="card muted small">Loading quota allowance charts…</div>;
  }

  const accounts = data.accounts.filter(
    (a) => (!familyFilter || a.family === familyFilter) && (!sourceFilter || a.source === sourceFilter)
  );
  const providers = data.providers.filter((p) => !familyFilter || p.family === familyFilter);

  const selectedAccount: AllowanceAccountRow | undefined =
    accounts.find((a) => a.accountId === trendTarget) ?? accounts[0];
  const trendCycles = selectedAccount
    ? (win === '5h' ? selectedAccount.cycles5h : selectedAccount.cycles7d)
    : [];

  const maxProvVal = Math.max(
    1,
    ...providers.flatMap((p) =>
      win === '5h' ? [p.median5hTokens, p.peak5hTokens] : [p.median7dTokens, p.peak7dTokens]
    )
  );

  const accountBars = [...accounts]
    .map((a) => {
      const m = win === '5h' ? a.fiveHour : a.sevenDay;
      const peakCycle = Math.max(0, ...(win === '5h' ? a.cycles5h : a.cycles7d).map((c) => c.totalTokens));
      const totalBar = Math.max(m.burnedTokens, m.projectedTokens ?? 0, peakCycle);
      return { a, m, peakCycle, totalBar };
    })
    .filter((x) => x.totalBar > 0)
    .sort((x, y) => y.totalBar - x.totalBar);

  const maxAccVal = Math.max(1, ...accountBars.map((x) => x.totalBar));
  const maxTrendVal = Math.max(1, ...trendCycles.map((c) => c.totalTokens));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {error && (
        <div className="banner danger" style={{ marginBottom: 0 }}>
          <span>Refresh failed: {error} (showing last loaded data)</span>
          <button type="button" className="btn" onClick={retry}>Retry</button>
        </div>
      )}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <div className="seg-group" role="group" aria-label="Allowance window">
          <button className={win === '5h' ? 'on' : ''} onClick={() => setWin('5h')}>5-hour window</button>
          <button className={win === '7d' ? 'on' : ''} onClick={() => setWin('7d')}>Weekly (7-day) window</button>
        </div>
        <span className="muted small">
          Solid = burned in current window · Faded = projected full-cycle allowance (burned / % used)
        </span>
      </div>

      {/* 1. Provider Allowance Comparison */}
      <section className="card">
        <div className="section-head" style={{ marginBottom: 10 }}>
          <h2>Provider allowance comparison ({win === '5h' ? '5h' : '7d'})</h2>
          <span className="muted small">Median projected/current vs. peak observed cycle tokens</span>
        </div>
        {providers.length === 0 ? (
          <div className="muted small">No provider allowance data for the selected filters.</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {providers.map((p) => {
              const med = win === '5h' ? p.median5hTokens : p.median7dTokens;
              const peak = win === '5h' ? p.peak5hTokens : p.peak7dTokens;
              const col = providerColor(p.provider);
              return (
                <div key={p.provider} className="allowance-row allowance-prov-row">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Dot color={col} />
                    <strong>{providerName(p.provider)}</strong>
                    <span className="muted small">({p.accountCount})</span>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <div style={{ height: 10, background: 'var(--track)', borderRadius: 99, overflow: 'hidden', position: 'relative' }}>
                      <div style={{ width: `${Math.min(100, (peak / maxProvVal) * 100)}%`, height: '100%', background: col, opacity: 0.3, position: 'absolute', left: 0, top: 0 }} />
                      <div style={{ width: `${Math.min(100, (med / maxProvVal) * 100)}%`, height: '100%', background: col, borderRadius: 99, position: 'relative' }} />
                    </div>
                  </div>
                  <div className="num small">
                    <b>{fmtCompact(med)}</b> <span className="muted">/ peak {fmtCompact(peak)}</span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 2. Per-Account Quota Allowance & Burn */}
      <section className="card">
        <div className="section-head" style={{ marginBottom: 10 }}>
          <h2>Per-account quota allowance ({win === '5h' ? '5h' : '7d'})</h2>
          <span className="muted small">Click any account to inspect details &amp; reset history</span>
        </div>
        {accountBars.length === 0 ? (
          <div className="muted small">No account usage recorded for this window yet.</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {accountBars.map(({ a, m, peakCycle }) => {
              const col = providerColor(a.provider);
              const burnedPct = (m.burnedTokens / maxAccVal) * 100;
              const projVal = m.projectedTokens ?? peakCycle;
              const projPct = (projVal / maxAccVal) * 100;
              return (
                <button
                  key={a.accountId}
                  type="button"
                  className="allowance-row allowance-acct-row clickable"
                  onClick={() => openAccount(a.accountId)}
                >
                  <div style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    <Dot color={col} /> <strong>{a.name}</strong>
                  </div>
                  <div style={{ height: 12, background: 'var(--track)', borderRadius: 99, overflow: 'hidden', position: 'relative' }}>
                    {projVal > m.burnedTokens && (
                      <div
                        title={`Projected / Peak: ${fmtCompact(projVal)} tokens`}
                        style={{ width: `${Math.min(100, projPct)}%`, height: '100%', background: col, opacity: 0.32, position: 'absolute', left: 0, top: 0 }}
                      />
                    )}
                    <div
                      title={`Burned: ${fmtCompact(m.burnedTokens)} tokens (${fmtNum(m.requests)} req)`}
                      style={{ width: `${Math.min(100, burnedPct)}%`, height: '100%', background: col, borderRadius: 99, position: 'relative' }}
                    />
                  </div>
                  <div className="num small">
                    <b>{fmtCompact(m.burnedTokens)}</b>
                    {m.projectedTokens ? <span className="muted"> → ~{fmtCompact(m.projectedTokens)}</span> : null}
                    {m.usedPct !== null ? <span className="muted"> ({Math.round(m.usedPct)}%)</span> : null}
                    <span className="muted"> · {fmtNum(m.requests)} req</span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </section>

      {/* 3. Cycle-over-Cycle Trend (Shrinkflation Tracker) */}
      <section className="card">
        <div className="section-head" style={{ marginBottom: 10, flexWrap: 'wrap', gap: 8 }}>
          <div>
            <h2 style={{ marginBottom: 2 }}>Cycle-over-cycle trend ({win === '5h' ? '5h' : '7d'} periods)</h2>
            <span className="muted small">Tracks tokens &amp; requests across successive reset cycles</span>
          </div>
          {accounts.length > 0 && (
            <select
              className="sel"
              aria-label="Account for cycle trend"
              value={selectedAccount?.accountId ?? ''}
              onChange={(e) => setTrendTarget(e.target.value)}
            >
              {accounts.map((a) => (
                <option key={a.accountId} value={a.accountId}>
                  {a.name} ({providerName(a.provider)})
                </option>
              ))}
            </select>
          )}
        </div>
        {!selectedAccount || trendCycles.length === 0 ? (
          <div className="muted small">No completed or active {win} cycles recorded for this account yet.</div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <svg
              viewBox={`0 0 ${Math.max(480, trendCycles.length * 64)} 190`}
              style={{ width: '100%', minWidth: 420, height: 190, display: 'block' }}
              role="img"
              aria-label={`Cycle-over-cycle token trend for ${selectedAccount.name}`}
            >
              {[0.25, 0.5, 0.75, 1].map((frac) => {
                const y = 150 - frac * 125;
                return (
                  <g key={frac}>
                    <line x1={48} y1={y} x2={Math.max(480, trendCycles.length * 64) - 10} y2={y} stroke="var(--border)" strokeDasharray="3 3" />
                    <text x={42} y={y + 4} textAnchor="end" fontSize="10" fill="var(--muted)">
                      {fmtCompact(Math.round(maxTrendVal * frac))}
                    </text>
                  </g>
                );
              })}
              {trendCycles.map((c, i) => {
                const barW = 34;
                const x = 60 + i * 56;
                const h = Math.max(4, (c.totalTokens / maxTrendVal) * 125);
                const y = 150 - h;
                const col = providerColor(selectedAccount.provider);
                const lbl = new Date(c.endTs).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
                return (
                  <g key={c.endTs}>
                    <title>{`${lbl}: ${fmtCompact(c.totalTokens)} tokens · ${fmtNum(c.requests)} req${c.maxUsedPct != null ? ` · ${Math.round(c.maxUsedPct)}% peak` : ''}`}</title>
                    <rect x={x} y={y} width={barW} height={h} rx={4} fill={col} opacity={0.85} />
                    <text x={x + barW / 2} y={y - 5} textAnchor="middle" fontSize="10" fill="var(--text)">
                      {fmtCompact(c.totalTokens)}
                    </text>
                    <text x={x + barW / 2} y={168} textAnchor="middle" fontSize="10" fill="var(--muted)">
                      {lbl}
                    </text>
                  </g>
                );
              })}
            </svg>
          </div>
        )}
      </section>
    </div>
  );
};
