import React, { useState } from 'react';
import type { Account } from '../../api';
import { href, go } from '../../route';
import { useUsage } from '../Usage/useUsage';
import {
  attentionGroupHeader,
  isGoogleProvider,
  quotaWindows,
  type AccountStatus,
} from '../common/cpaUiUtils';
import {
  Badge,
  CloseIcon,
  Dot,
  STATUS_COLOR,
  accountFamily,
  bindingOf,
  familyColor,
  familyOf,
  fmtCompact,
  fmtSpend,
  levelColor,
  levelsOf,
  providerColor,
  reasonOf,
  slotOf,
  statusOf,
  untilText,
  Meter,
  type PanelData,
} from '../common/bits';

const DISMISS_KEY = 'fqd.dismissedExhausted';
const DISMISSED_TOS_KEY = 'fqd.dismissedTos';

function readDismissed(): string | null {
  try {
    return sessionStorage.getItem(DISMISS_KEY);
  } catch {
    return null;
  }
}

function readDismissedTos(): string | null {
  try {
    return sessionStorage.getItem(DISMISSED_TOS_KEY);
  } catch {
    return null;
  }
}

const avg = (xs: number[]): number | null => (xs.length ? Math.round(xs.reduce((s, x) => s + x, 0) / xs.length) : null);

function getBatteryColor(st: AccountStatus, remainingPercent: number): string {
  if (st === 'tos' || st === 'quarantined') return 'var(--tos)';
  if (st === 'cooldown' || st === 'paused') return 'var(--cool)';
  if (st === 'reauth' || st === 'needs_verification') return 'var(--warn)';
  if (st === 'logged_out') return 'var(--muted)';
  if (remainingPercent <= 2) return 'var(--bad)';
  if (remainingPercent <= 20) return 'var(--warn)';
  return 'var(--ok)';
}

const isInactiveStatus = (st: AccountStatus) =>
  st === 'cooldown' ||
  st === 'tos' ||
  st === 'quarantined' ||
  st === 'paused' ||
  st === 'needs_verification' ||
  st === 'reauth' ||
  st === 'logged_out';

/** The one screen to check: anything wrong, how much room is left, and where. */
export const Overview: React.FC<{ data: PanelData; openAccount: (id: string) => void; refreshKey: number }> = ({ data, openAccount, refreshKey }) => {
  const { accounts } = data;
  const usage = useUsage(7, refreshKey);
  const [dismissed, setDismissed] = useState(readDismissed);
  const [dismissedTos, setDismissedTos] = useState(readDismissedTos);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const status = (a: Account) => statusOf(data, a);
  const live = accounts.filter((a) => !a.readOnly && !isInactiveStatus(status(a)));
  const win = (a: Account) => quotaWindows(a);
  const withFive = live.filter((a) => win(a).fiveHour);
  const withWeek = live.filter((a) => win(a).weekly);
  const five = avg(withFive.map((a) => win(a).fiveHour!.remaining));
  const week = avg(withWeek.map((a) => win(a).weekly!.remaining));
  const low5 = [...withFive].sort((a, b) => win(a).fiveHour!.remaining - win(b).fiveHour!.remaining)[0];
  const lowW = [...withWeek].sort((a, b) => win(a).weekly!.remaining - win(b).weekly!.remaining)[0];

  // Banner: exhausted pooled accounts only, dismissible until the set of exhausted accounts changes.
  const exhausted = accounts.filter((a) => !a.readOnly && status(a) === 'exhausted');
  const exhKey = exhausted.map((a) => a.id).sort().join(',');
  const nextBack = [...exhausted]
    .filter((a) => bindingOf(a)?.resetsAt)
    .sort((a, b) => new Date(bindingOf(a)!.resetsAt!).getTime() - new Date(bindingOf(b)!.resetsAt!).getTime())[0];
  const dismiss = () => {
    setDismissed(exhKey);
    try {
      sessionStorage.setItem(DISMISS_KEY, exhKey);
    } catch {}
  };

  // Top Alert Strip: TOS flagged accounts, dismissible for the browser session.
  const tosAccounts = accounts.filter((a) => status(a) === 'tos');
  const tosKey = tosAccounts.map((a) => a.id).sort().join(',');
  const dismissTos = () => {
    setDismissedTos(tosKey);
    try {
      sessionStorage.setItem(DISMISSED_TOS_KEY, tosKey);
    } catch {}
  };

  // Build Pooled Quota Providers (accounts.length > 0) and API Endpoints (unified.directModels grouped by family).
  const families = new Map<
    string,
    {
      accounts: Account[];
      requests: number;
      spend: number;
      localRequests: number;
      localTokens: number;
      localSpend: number;
      cacheIn: number;
      cacheRead: number;
    }
  >();
  const fam = (f: string) =>
    families.get(f) ??
    families
      .set(f, {
        accounts: [],
        requests: 0,
        spend: 0,
        localRequests: 0,
        localTokens: 0,
        localSpend: 0,
        cacheIn: 0,
        cacheRead: 0,
      })
      .get(f)!;
  for (const a of accounts) fam(familyOf(a)).accounts.push(a);
  for (const f of usage?.connected ? usage.families : []) {
    if (!families.has(f.family) && !(usage?.unified?.directModels ?? []).some((d) => d.family === f.family)) continue;
    const g = fam(f.family);
    g.requests = f.requests;
    g.spend = f.spend;
  }
  for (const r of usage?.localUsage ?? []) {
    const g = fam(accountFamily(r.provider));
    g.localRequests += r.requests;
    g.localTokens += r.totalTokens;
    g.localSpend += r.estimatedCostUsd;
    g.cacheIn += r.inputTokens;
    g.cacheRead += r.cacheReadTokens;
  }
  const pooledGroups = [...families.entries()]
    .filter(([, g]) => g.accounts.length > 0)
    .sort(
      ([an, a], [bn, b]) =>
        b.accounts.length - a.accounts.length ||
        b.spend + b.localSpend - (a.spend + a.localSpend) ||
        b.localRequests - a.localRequests ||
        an.localeCompare(bn)
    );

  // Direct-only LiteLLM API endpoints grouped by family (works for mixed families too)
  const directByFamily = new Map<
    string,
    {
      family: string;
      aliases: string[];
      requests: number;
      failed: number;
      tokens: number;
      spend: number;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheHitSupported: boolean;
    }
  >();
  for (const d of usage?.unified?.directModels ?? []) {
    const cur = directByFamily.get(d.family) ?? {
      family: d.family,
      aliases: [],
      requests: 0,
      failed: 0,
      tokens: 0,
      spend: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheHitSupported: false,
    };
    cur.aliases.push(d.alias);
    cur.requests += d.requests;
    cur.failed += d.failed;
    cur.tokens += d.tokens;
    cur.spend += d.spend;
    cur.inputTokens += d.inputTokens ?? 0;
    cur.outputTokens += d.outputTokens ?? 0;
    cur.cacheReadTokens += d.cacheReadTokens ?? 0;
    if (d.cacheHitSupported) cur.cacheHitSupported = true;
    directByFamily.set(d.family, cur);
  }
  const directGroups = [...directByFamily.values()].sort((a, b) => b.spend - a.spend || b.requests - a.requests);

  const attention = accounts
    .filter((a) => {
      const st = status(a);
      return st === 'exhausted' || st === 'tos' || st === 'quarantined' || st === 'needs_verification' || st === 'reauth';
    })
    .sort((a, b) => (bindingOf(a)?.remaining ?? 100) - (bindingOf(b)?.remaining ?? 100));

  const operationalCount = accounts.filter((a) => status(a) === 'healthy').length;
  const claudeCount = accounts.filter((a) => a.providerType === 'claude').length;
  const tosCount = tosAccounts.length;
  const famCounts = pooledGroups.map(([n, g]) => `${g.accounts.length} ${n}`).join(' · ');
  const accountsSub = accounts.length
    ? `${operationalCount} operational · ${claudeCount ? `${claudeCount} Claude · ` : ''}${tosCount ? `${tosCount} TOS` : famCounts}`
    : 'No accounts yet';

  const tile = (lbl: string, val: React.ReactNode, sub: string, link: string, color?: string) => (
    <a className="card tile drill" href={link}>
      <span className="lbl">{lbl}</span>
      <span className="val" style={{ color: color ?? 'var(--text)' }}>{val}</span>
      <span className="sub">{sub}</span>
      <span className="tile-link">Details</span>
    </a>
  );
  const pro = data.levels.pro;

  return (
    <>
      {tosAccounts.length > 0 && dismissedTos !== tosKey && (
        <div
          className="card status-strip"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            background: 'var(--tos-soft)',
            border: '1px solid var(--tos-border)',
            borderLeft: '5px solid var(--tos)',
            borderRadius: 'var(--radius)',
            padding: '12px 16px',
            marginBottom: 18,
            fontSize: 13,
          }}
        >
          <a
            className="drill"
            href={href('accounts', { status: 'tos', from: 'overview' })}
            style={{ display: 'flex', flexDirection: 'column', gap: 2 }}
          >
            <div style={{ fontSize: '13.5px', fontWeight: 700, color: 'var(--tos)' }}>
              {tosAccounts.length} account{tosAccounts.length > 1 ? 's' : ''} restricted ·{' '}
              {tosAccounts.every((a) => isGoogleProvider(a.providerType))
                ? 'Google 403 TOS notice'
                : 'Provider TOS notice'}
            </div>
            <div className="muted small">
              {tosAccounts.every((a) => isGoogleProvider(a.providerType))
                ? `Appeal submitted. Routing & quota polling paused in cooldown to protect account${tosAccounts.length > 1 ? 's' : ''}.`
                : `Routing & quota polling paused to protect account${tosAccounts.length > 1 ? 's' : ''}.`}
            </div>
          </a>
          <button
            className="icon-btn"
            title="Dismiss"
            aria-label="Dismiss warning"
            style={{
              background: 'none',
              border: 'none',
              color: 'var(--muted)',
              cursor: 'pointer',
              padding: '4px 8px',
              borderRadius: 6,
              fontSize: 16,
              fontWeight: 700,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
            onClick={dismissTos}
          >
            ✕
          </button>
        </div>
      )}

      {exhausted.length > 0 && dismissed !== exhKey && (
        <div className="card status-strip">
          <a className="status-main drill" href={href('accounts', { status: 'exhausted', from: 'overview' })}>
            <span>
              <div className="status-title">
                {exhausted.length} account{exhausted.length > 1 ? 's are' : ' is'} exhausted
              </div>
              <div className="muted small">
                Callers routed to {exhausted.length > 1 ? 'them' : 'it'} may get 429 errors.
                {nextBack && ` Next one back: ${nextBack.name} in ${untilText(bindingOf(nextBack)!.resetsAt)}.`}
              </div>
            </span>
          </a>
          <button className="icon-btn" title="Dismiss" aria-label="Dismiss warning" onClick={dismiss}>
            <CloseIcon />
          </button>
        </div>
      )}

      <div className="tiles">
        {tile('Accounts', accounts.length, accountsSub, href('accounts', { from: 'overview' }))}
        {tile(
          '5-hour quota',
          five === null ? '-' : `${five}%`,
          low5 ? `Active pool avg · lowest ${low5.name} at ${Math.round(win(low5).fiveHour!.remaining)}%` : 'No 5-hour windows reported',
          href('accounts', { sort: 'fiveHour', dir: 'asc', from: 'overview' }),
          levelColor(five, pro)
        )}
        {tile(
          'Weekly quota',
          week === null ? '-' : `${week}%`,
          lowW ? (tosCount > 0 ? `Active pool avg · ${tosCount} TOS accounts excluded` : `Active pool avg · lowest ${lowW.name} at ${Math.round(win(lowW).weekly!.remaining)}%`) : 'No weekly windows reported',
          href('accounts', { sort: 'weekly', dir: 'asc', from: 'overview' }),
          levelColor(week, pro)
        )}
        {(() => {
          const localRows = usage?.localUsage ?? [];
          const localReqs = localRows.reduce((s, r) => s + r.requests, 0);
          const localSpend = localRows.reduce((s, r) => s + r.estimatedCostUsd, 0);
          const cacheRows = (usage?.unified?.accounts ?? []).filter((a) => a.cacheHitSupported);
          const cacheIn = cacheRows.reduce((s, a) => s + a.inputTokens, 0);
          const cacheRead = cacheRows.reduce((s, a) => s + a.cacheReadTokens, 0);
          const totalToks = usage?.unified?.totals.totalTokens ?? 0;
          const cacheReportingToks = cacheRows.reduce((s, a) => s + a.totalTokens, 0);
          const showBlendedCache = cacheIn + cacheRead > 0 && (totalToks === 0 || cacheReportingToks >= totalToks * 0.25);
          const cachePct = showBlendedCache ? Math.round((cacheRead / (cacheIn + cacheRead)) * 100) : null;
          const cacheSaved = usage?.unified?.totals.cacheSavingsUsd ?? 0;
          if (usage?.connected) {
            return tile(
              'Usage · 7 days',
              `${fmtCompact(usage.totals.requests + localReqs)} req`,
              `${fmtSpend(usage.totals.spend)} API${cachePct !== null ? ` · ${cachePct}% cache` : ''}${cacheSaved >= 1 ? ` · ~${fmtSpend(cacheSaved)} saved` : ''} · ${localReqs ? `${fmtCompact(localReqs)} local` : `${usage.totals.requests ? ((usage.totals.failed / usage.totals.requests) * 100).toFixed(1) : '0.0'}% failed`}`,
              href('usage', { range: 7, from: 'overview' })
            );
          }
          if (localReqs > 0) {
            return tile(
              'Local CLI · 7 days',
              `${fmtCompact(localReqs)} turns`,
              `${localSpend > 0 ? `Est. ${fmtSpend(localSpend)} API-equiv` : 'Native OAuth CLI / AGY'}${cachePct !== null ? ` · ${cachePct}% cache hit` : ''}`,
              href('usage', { range: 7, from: 'overview' })
            );
          }
          return tile('Usage', 'Not connected', 'Connect LiteLLM or local CLI reporter', href('settings', { focus: 'litellm' }), 'var(--muted)');
        })()}
      </div>

      <section className="section">
        <div className="section-head">
          <h2>Headroom by provider</h2>
          <div className="legend">
            <span><Dot color="var(--warn)" />Low (&le;20%)</span>
            <span><Dot color="var(--bad)" />Exhausted</span>
            <span><Dot color="var(--cool)" />Cooldown</span>
            <span><Dot color="var(--tos)" />TOS</span>
            <span>· 5h | 7d (20%/block)</span>
          </div>
        </div>
        {pooledGroups.length === 0 && <div className="card muted small">Headroom appears here once accounts report quota.</div>}
        {pooledGroups.map(([name, g]) => {
          const accs = g.accounts;
          const open = Boolean(expanded[name]) && accs.length > 0;
          const opAccs = accs.filter((a) => !isInactiveStatus(status(a)));
          const h = avg(opAccs.map((a) => bindingOf(a)?.remaining).filter((v): v is number => typeof v === 'number'));
          const h5 = avg(
            opAccs
              .filter((a) => !win(a).isStale5h)
              .map((a) => win(a).fiveHour?.remaining)
              .filter((v): v is number => typeof v === 'number')
          );
          const h7 = avg(opAccs.map((a) => win(a).weekly?.remaining).filter((v): v is number => typeof v === 'number'));
          const healthyCount = accs.filter((a) => status(a) === 'healthy').length;
          const attn = accs.filter((a) => {
            const st = status(a);
            return st === 'exhausted' || st === 'tos' || st === 'quarantined' || st === 'needs_verification' || st === 'reauth';
          }).length;
          const color = familyColor(name);
          const famCachePct = g.cacheIn + g.cacheRead > 0 ? Math.round((g.cacheRead / (g.cacheIn + g.cacheRead)) * 100) : null;
          const usageLink = href('usage', { family: name, range: 7, from: 'overview' });
          const onRow = () => setExpanded((e) => ({ ...e, [name]: !e[name] }));
          return (
            <div className="prov" key={name}>
              <div className="prov-head" role="button" tabIndex={0} onClick={onRow} onKeyDown={(e) => (e.key === 'Enter' ? onRow() : undefined)}>
                <div className="prov-name">
                  <Dot color={color} />
                  <div>
                    <strong>{name}</strong>
                    <div className="muted small">
                      {accs.length} account{accs.length > 1 ? 's' : ''} · {healthyCount} healthy
                      {attn > 0 && <span style={{ color: 'var(--warn)' }}> · {attn} need{attn > 1 ? '' : 's'} attention</span>}
                    </div>
                  </div>
                </div>
                <div
                  className="prov-pct"
                  style={{ color: h !== null ? levelColor(h, pro) : undefined }}
                  title={h !== null ? "Average remaining in each account's tightest window" : undefined}
                >
                  <span>{h !== null ? `${h}%` : ''}</span>
                  {(h5 !== null || h7 !== null) && (
                    <span className="win-split">
                      {h5 !== null ? <>5h <b>{h5}%</b></> : null}
                      {h5 !== null && h7 !== null ? ' · ' : ''}
                      {h7 !== null ? <>7d <b>{h7}%</b></> : null}
                    </span>
                  )}
                </div>
                <div className="segs">
                  {accs.map((a) => {
                    const b = bindingOf(a);
                    const w = win(a);
                    const st = status(a);
                    const hasWeekly = Boolean(w.weekly);
                    const hasFive = Boolean(w.fiveHour) && !w.isStale5h;
                    const worstExtra = (w.extras ?? []).reduce<number | null>(
                      (min, ex) => (min === null || ex.remaining < min ? ex.remaining : min),
                      null
                    );
                    const extraDepleted = worstExtra !== null && worstExtra <= 20;
                    const fiveRem = hasFive && w.fiveHour ? Math.round(w.fiveHour.remaining) : null;
                    const weekRem = hasWeekly && w.weekly ? Math.round(w.weekly.remaining) : null;
                    const singleRem = fiveRem === null && weekRem === null ? (b ? Math.round(b.remaining) : 0) : null;

                    const blockState = (pct: number): { cls: string; brand: boolean } => {
                      if (st === 'tos' || st === 'quarantined') return { cls: 'tos', brand: false };
                      if (st === 'cooldown' || st === 'paused') return { cls: 'cool', brand: false };
                      if (st === 'reauth' || st === 'needs_verification' || st === 'logged_out') return { cls: 'warn', brand: false };
                      if (pct <= 0) return { cls: 'bad', brand: false };
                      if (pct <= 20 || extraDepleted) return { cls: 'warn', brand: false };
                      return { cls: '', brand: true };
                    };

                    const renderCol = (pct: number, keySuffix: string) => {
                      const lit = pct <= 0 ? 0 : Math.max(1, Math.round(pct / 20));
                      const { cls, brand } = blockState(pct);
                      return (
                        <span className="wcol" key={keySuffix}>
                          {[1, 2, 3, 4, 5].map((idx) => {
                            const isExhaustedCap = idx === 1 && pct <= 0;
                            const isLit = idx <= lit || isExhaustedCap;
                            const c = isExhaustedCap ? (cls || 'bad') : isLit ? cls : '';
                            return (
                              <span
                                key={idx}
                                className={`wblk${c ? ` ${c}` : ''}`}
                                style={isLit && brand ? { background: color } : undefined}
                              />
                            );
                          })}
                        </span>
                      );
                    };

                    const labelParts = [
                      a.name,
                      st,
                      w.isStale5h ? '5h stale' : fiveRem !== null ? `5h ${fiveRem}%` : null,
                      weekRem !== null ? `7d ${weekRem}%` : singleRem !== null && b ? `${b.label} ${singleRem}%` : null,
                      extraDepleted ? `extra ${Math.round(worstExtra!)}%` : null,
                    ].filter(Boolean);
                    const labelText = labelParts.join(' · ');
                    return (
                      <button
                        key={a.id}
                        className={`waffle-pair${extraDepleted ? ' extra-warn' : ''}`}
                        title={labelText}
                        aria-label={`Open ${labelText}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          openAccount(a.id);
                        }}
                      >
                        {fiveRem !== null && renderCol(fiveRem, '5h')}
                        {weekRem !== null && renderCol(weekRem, '7d')}
                        {singleRem !== null && renderCol(singleRem, 'single')}
                      </button>
                    );
                  })}
                </div>
                <div className="prov-usage">
                  {g.requests || g.localRequests ? (
                    <>
                      <a href={usageLink} onClick={(e) => e.stopPropagation()}>
                        {g.requests
                          ? `${fmtCompact(g.requests)} req · ${fmtSpend(g.spend)}${g.localRequests ? ` + ${fmtCompact(g.localRequests)} local` : ''}`
                          : `${fmtCompact(g.localRequests)} turns · ${g.localSpend > 0 ? `${fmtSpend(g.localSpend)} est.` : `${fmtCompact(g.localTokens)} tok`}`}
                      </a>
                      <div className="muted small">
                        {famCachePct !== null ? `${famCachePct}% cache · ` : ''}last 7 days
                      </div>
                    </>
                  ) : (
                    <span className="muted small">no usage</span>
                  )}
                </div>
                <span className="toggle-txt">{open ? 'Hide' : 'Show'}</span>
              </div>
              {open && (
                <div className="prov-body">
                  {accs.map((a) => {
                    const w = win(a);
                    return (
                      <div className="mini-row" key={a.id} role="button" tabIndex={0} onClick={() => openAccount(a.id)} onKeyDown={(e) => (e.key === 'Enter' ? openAccount(a.id) : undefined)}>
                        <span>{a.name}<span className="muted small"> · slot {slotOf(data, a)}</span></span>
                        <span className="hide-sm"><Meter value={(w.fiveHour ?? w.binding)?.remaining} levels={levelsOf(data, a)} /></span>
                        <span className="hide-sm"><Meter value={w.weekly?.remaining} levels={levelsOf(data, a)} /></span>
                        <span><Badge status={status(a)} /></span>
                      </div>
                    );
                  })}
                  <div className="mini-foot">
                    <a className="link" href={href('accounts', { provider: name, from: 'overview' })}>Open {accs.length} {name} accounts in Accounts</a>
                    {g.requests > 0 && <a className="link" href={usageLink}>See {name} usage</a>}
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </section>

      {directGroups.length > 0 && (
        <section className="section">
          <div className="section-head">
            <h2>API Endpoints (LiteLLM Direct)</h2>
            <div className="legend">
              <span><Dot color="var(--cool)" />Input</span>
              <span><Dot color="var(--ok)" />Cache</span>
              <span><Dot color="var(--warn)" />Output</span>
            </div>
          </div>
          {directGroups.map((dg) => {
            const color = familyColor(dg.family);
            const usageLink = href('usage', { family: dg.family, source: 'litellm', range: 7, from: 'overview' });
            const mixDenom = dg.inputTokens + dg.cacheReadTokens + dg.outputTokens;
            const inPct = mixDenom > 0 ? Math.round((dg.inputTokens / mixDenom) * 100) : 0;
            const cachePct =
              dg.cacheHitSupported && dg.inputTokens + dg.cacheReadTokens > 0
                ? Math.round((dg.cacheReadTokens / (dg.inputTokens + dg.cacheReadTokens)) * 100)
                : null;
            const cacheBarPct = mixDenom > 0 ? Math.round((dg.cacheReadTokens / mixDenom) * 100) : 0;
            const outPct = mixDenom > 0 ? Math.max(0, 100 - inPct - cacheBarPct) : 0;
            const failPct = dg.requests > 0 ? (dg.failed / dg.requests) * 100 : 0;
            const effRate = dg.tokens > 0 ? (dg.spend / dg.tokens) * 1_000_000 : null;
            return (
              <div className="prov" key={`direct:${dg.family}`}>
                <div
                  className="prov-head api-row"
                  role="button"
                  tabIndex={0}
                  onClick={() => go('usage', { family: dg.family, source: 'litellm', from: 'overview' })}
                  onKeyDown={(e) => (e.key === 'Enter' ? go('usage', { family: dg.family, source: 'litellm', from: 'overview' }) : undefined)}
                >
                  <div className="prov-name">
                    <Dot color={color} />
                    <div>
                      <strong>{dg.family}</strong>
                      <div className="muted small">
                        LiteLLM API · {dg.aliases.length} model{dg.aliases.length > 1 ? 's' : ''}
                      </div>
                    </div>
                  </div>
                  <div className="api-mid">
                    <div className="api-models">
                      {dg.aliases.slice(0, 3).map((al) => (
                        <span className="chip" key={al}>{al}</span>
                      ))}
                      {dg.aliases.length > 3 && <span className="muted small">+{dg.aliases.length - 3}</span>}
                      {cachePct !== null && (
                        <span className={cachePct >= 50 ? 'badge-ok' : 'badge-muted'}>{cachePct}% cache hit</span>
                      )}
                      {dg.failed > 0 && <span className="badge-warn">{failPct.toFixed(1)}% failed</span>}
                    </div>
                    {mixDenom > 0 && (
                      <div className="mix-bar" title={`In ${fmtCompact(dg.inputTokens)} · Cache ${fmtCompact(dg.cacheReadTokens)} · Out ${fmtCompact(dg.outputTokens)}`}>
                        <div className="mix-in" style={{ width: `${inPct}%` }} />
                        <div className="mix-cache" style={{ width: `${cacheBarPct}%` }} />
                        <div className="mix-out" style={{ width: `${outPct}%` }} />
                      </div>
                    )}
                  </div>
                  <div className="prov-usage">
                    <a href={usageLink} onClick={(e) => e.stopPropagation()}>
                      {fmtCompact(dg.requests)} req · {fmtSpend(dg.spend)}
                    </a>
                    <div className="muted small">
                      {fmtCompact(dg.tokens)} tok{effRate !== null ? ` · ${fmtSpend(effRate)}/1M` : ''}
                    </div>
                  </div>
                  <span className="toggle-txt">Usage</span>
                </div>
              </div>
            );
          })}
        </section>
      )}

      <section className="section">
        <div className="section-head">
          <h2>Needs attention</h2>
          {attention.length > 0 && (
            <a className="link" href={href('accounts', { status: 'attention', from: 'overview' })}>View all {attention.length} in Accounts</a>
          )}
        </div>
        {attention.length === 0 ? (
          <div className="card muted small">Nothing needs attention right now.</div>
        ) : (
          <div className="card" style={{ padding: 6 }}>
            {(['exhausted', 'tos', 'quarantined', 'needs_verification', 'reauth'] as const).map((st) => {
              const xs = attention.filter((a) => status(a) === st);
              if (!xs.length) return null;
              const hdr = attentionGroupHeader(st, xs);
              return (
                <React.Fragment key={st}>
                  <div className="attn-group" style={{ color: STATUS_COLOR[st] }}>
                    {hdr.title}
                    <span>{hdr.subtitle}</span>
                  </div>
                  {xs.map((a) => (
                    <div className="attn-item drill" key={a.id} role="button" tabIndex={0} onClick={() => openAccount(a.id)} onKeyDown={(e) => (e.key === 'Enter' ? openAccount(a.id) : undefined)}>
                      <span><Badge status={st} /></span>
                      <span>
                        <strong>{a.name}</strong>
                        <div className="muted small"><Dot color={providerColor(a.providerType)} /> {familyOf(a)} · slot {slotOf(data, a)}</div>
                      </span>
                      <span className="small">{reasonOf(data, a)}</span>
                    </div>
                  ))}
                </React.Fragment>
              );
            })}
          </div>
        )}
      </section>
    </>
  );
};
