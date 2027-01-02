import React from 'react';
import type { Account } from '../../api';
import { go, setParams, type Route } from '../../route';
import { quotaWindows, effectiveSnapshot, ACCOUNT_STATUS_LABEL, type AccountStatus } from '../common/cpaUiUtils';
import {
  Badge,
  BucketBar,
  ContextBar,
  Dot,
  Meter,
  READONLY_TOOLTIP,
  activeSessionOf,
  agoText,
  bindingOf,
  familyOf,
  levelsOf,
  providerColor,
  providerName,
  reasonOf,
  slotOf,
  statusOf,
  statusTooltipOf,
  untilText,
  updatedAtOf,
  updatedTooltipOf,
  type PanelData,
} from '../common/bits';

type StatusFilter = 'all' | 'inuse' | 'attention' | AccountStatus;
type SourceFilter = 'all' | 'cpa' | 'local_linux' | 'native';
const STATUS_ORDER: Record<AccountStatus, number> = {
  exhausted: 0,
  tos: 1,
  quarantined: 2,
  needs_verification: 3,
  reauth: 4,
  paused: 5,
  cooldown: 6,
  logged_out: 7,
  healthy: 8,
};
const SORT_LABEL: Record<string, string> = {
  name: 'account',
  provider: 'provider',
  fiveHour: '5-hour headroom',
  weekly: 'weekly headroom',
  reset: 'next reset',
  updated: 'last updated',
  status: 'status',
};

const isMobileViewport = () =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 640px)').matches;

/** Every per-account view in one place: one filtered list, as a table or as cards. */
export const AccountsPage: React.FC<{ data: PanelData; route: Route; openAccount: (id: string) => void }> = ({ data, route, openAccount }) => {
  const p = route.params;
  const st = (p.get('status') || 'all') as StatusFilter;
  const prov = p.get('provider') || '';
  const src = (p.get('source') || 'all') as SourceFilter;
  const search = p.get('q') || '';
  const sort = p.get('sort') || 'slot';
  const dir = p.get('dir') || 'asc';
  const viewParam = p.get('view');
  const view = viewParam === 'table' || viewParam === 'cards' ? viewParam : isMobileViewport() ? 'cards' : 'table';
  const highlight = p.get('highlight');

  const status = (a: Account) => statusOf(data, a);
  const matchStatus = (a: Account, f: StatusFilter) =>
    f === 'all' ||
    (f === 'inuse'
      ? activeSessionOf(a).inUse
      : f === 'attention'
        ? status(a) === 'exhausted' ||
          status(a) === 'tos' ||
          status(a) === 'quarantined' ||
          status(a) === 'needs_verification' ||
          status(a) === 'reauth'
        : status(a) === f);
  const matchSource = (a: Account, s: SourceFilter) =>
    s === 'all' || (s === 'local_linux' ? Boolean(a.readOnly) : s === 'cpa' ? Boolean(a.cpaLinked) : !a.readOnly && !a.cpaLinked);
  const counts = (f: StatusFilter) => data.accounts.filter((a) => matchStatus(a, f)).length;

  const key = (a: Account): string | number => {
    const w = quotaWindows(a);
    switch (sort) {
      case 'name': return a.name.toLowerCase();
      case 'provider': return familyOf(a);
      case 'fiveHour': return (w.fiveHour ?? w.binding)?.remaining ?? 101;
      case 'weekly': return w.weekly?.remaining ?? 101;
      case 'reset': return bindingOf(a)?.resetsAt ? new Date(bindingOf(a)!.resetsAt!).getTime() : Infinity;
      case 'updated': {
        const u = updatedAtOf(a);
        const ms = u ? Date.parse(u) : NaN;
        return Number.isFinite(ms) ? Date.now() - ms : Infinity;
      }
      case 'status': return STATUS_ORDER[status(a)];
      default: return data.accounts.indexOf(a);
    }
  };
  const list = data.accounts
    .filter((a) => matchStatus(a, st))
    .filter((a) => matchSource(a, src))
    .filter((a) => !prov || familyOf(a) === prov)
    .filter(
      (a) =>
        !search ||
        `${a.name} ${a.email ?? ''} ${a.linuxUser ?? ''} ${a.linuxHost ?? ''} ${slotOf(data, a)} ${providerName(a.providerType)} ${(a.latestSnapshot?.availableModels ?? []).map((m) => `${m.id} ${m.displayName} ${m.family}`).join(' ')} ${(a.latestSnapshot?.buckets ?? []).map((b) => `${b.id} ${b.label}`).join(' ')}`
          .toLowerCase()
          .includes(search.toLowerCase())
    )
    .sort((a, b) => {
      const x = key(a);
      const y = key(b);
      const r = typeof x === 'string' && typeof y === 'string' ? x.localeCompare(y) : (x as number) - (y as number);
      return dir === 'asc' ? r : -r;
    });

  const chips: Array<[string, string]> = [];
  if (st !== 'all') {
    chips.push([
      'status',
      st === 'attention' ? 'Needs attention' : st === 'inuse' ? 'In use' : ACCOUNT_STATUS_LABEL[st],
    ]);
  }
  if (prov) chips.push(['provider', prov]);
  if (search) chips.push(['q', `"${search}"`]);
  if (sort !== 'slot') chips.push(['sort', `Sorted by ${SORT_LABEL[sort] ?? sort} (${dir === 'asc' ? 'lowest first' : 'highest first'})`]);

  const families = [...new Set(data.accounts.map(familyOf))].sort();
  const statusButton = (f: StatusFilter, label: string, extraClass = '') => (
    <button
      key={f}
      className={`${st === f ? 'on' : ''} ${extraClass}`.trim()}
      onClick={() => setParams({ status: f === 'all' ? null : f })}
    >
      {label}<span className="n">{counts(f)}</span>
    </button>
  );
  const th = (k: string, label: string) => (
    <th
      className={`sortable ${sort === k ? 'sorted' : ''}`}
      aria-sort={sort === k ? (dir === 'asc' ? 'ascending' : 'descending') : 'none'}
    >
      <button
        type="button"
        className="th-sort-btn"
        onClick={() => setParams({ sort: k, dir: sort === k && dir === 'asc' ? 'desc' : 'asc' })}
      >
        {label}
      </button>
    </th>
  );

  return (
    <>
      <ContextBar from={p.get('from')} chips={chips} clearKeys={['status', 'provider', 'q', 'sort', 'dir']} />
      <div className="toolbar">
        <div className="seg-group" role="group" aria-label="Status">
          {statusButton('all', 'All')}
          {statusButton('inuse', 'In use')}
          {statusButton('attention', 'Needs attention')}
          {statusButton('healthy', 'Healthy')}
          {statusButton('exhausted', 'Exhausted')}
          {statusButton('cooldown', 'Cooldown')}
          {statusButton('tos', 'TOS', 'btn-tos')}
          {counts('quarantined') > 0 && statusButton('quarantined', 'Quarantined', 'btn-tos')}
          {counts('needs_verification') > 0 && statusButton('needs_verification', 'Verify')}
          {counts('reauth') > 0 && statusButton('reauth', 'Reauth')}
        </div>
        <select className="sel" aria-label="Provider" value={prov} onChange={(e) => setParams({ provider: e.target.value || null })}>
          <option value="">All providers</option>
          {families.map((f) => <option key={f} value={f}>{f}</option>)}
        </select>
        <select className="sel" aria-label="Source" value={src} onChange={(e) => setParams({ source: e.target.value === 'all' ? null : e.target.value })}>
          <option value="all">All sources</option>
          <option value="cpa">CLIProxy</option>
          <option value="local_linux">Local Push</option>
          <option value="native">Direct</option>
        </select>
        <input
          className="search"
          placeholder="Search account, slot, or model"
          aria-label="Search accounts"
          value={search}
          onChange={(e) => setParams({ q: e.target.value || null })}
        />
        <span className="spacer" />
        <div className="seg-group" role="group" aria-label="Layout">
          <button className={view === 'table' ? 'on' : ''} onClick={() => setParams({ view: isMobileViewport() ? 'table' : null })}>Table</button>
          <button className={view === 'cards' ? 'on' : ''} onClick={() => setParams({ view: isMobileViewport() ? null : 'cards' })}>Cards</button>
        </div>
        <button className="btn primary" onClick={() => go('add')}>Add account</button>
      </div>

      {view === 'cards' ? (
        list.length ? (
          <div className="cards">
            {list.map((a) => {
              const sess = activeSessionOf(a);
              const updatedAt = updatedAtOf(a);
              return (
                <button key={a.id} className={`card acard drill ${sess.inUse ? 'card-inuse' : ''}`.trim()} onClick={() => openAccount(a.id)}>
                  <div className="acard-head" style={{ width: '100%' }}>
                    <div>
                      <div className="acct-name-line">
                        <strong>{a.name}</strong>
                        {sess.inUse && (
                          <span className="b-inuse" title={sess.tooltip ?? 'Active session'}>
                            <i />
                            In use
                          </span>
                        )}
                        {a.readOnly && (
                          <span className="badge b-readonly" title={READONLY_TOOLTIP}>
                            Local Push
                          </span>
                        )}
                      </div>
                      <div className="muted small" title={updatedTooltipOf(a, updatedAt)}>
                        <Dot color={providerColor(a.providerType)} /> {providerName(a.providerType)} · slot {slotOf(data, a)}
                        {updatedAt ? ` · Updated ${agoText(updatedAt)}` : ''}
                      </div>
                    </div>
                    <Badge status={status(a)} title={statusTooltipOf(data, a)} inUse={sess.inUse} />
                  </div>
                  <div style={{ width: '100%' }}>
                    {(effectiveSnapshot(a)?.buckets ?? []).map((b) => <BucketBar key={b.id} bucket={b} levels={levelsOf(data, a)} />)}
                    {!(a.latestSnapshot?.buckets ?? []).length && <span className="muted small">No quota reported yet.</span>}
                  </div>
                  <div className="muted small">{reasonOf(data, a)}</div>
                </button>
              );
            })}
          </div>
        ) : (
          <div className="card empty">
            {data.accounts.length ? 'No accounts match these filters.' : 'No accounts yet. Connect CLIProxy in the server settings or add an account.'}
          </div>
        )
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                {th('slot', 'Slot')}
                {th('name', 'Account')}
                {th('provider', 'Provider')}
                {th('fiveHour', '5-hour')}
                {th('weekly', 'Weekly')}
                {th('reset', 'Next reset')}
                {th('updated', 'Updated')}
                {th('status', 'Status')}
              </tr>
            </thead>
            <tbody>
              {list.map((a) => {
                const w = quotaWindows(a);
                const b = bindingOf(a);
                const sess = activeSessionOf(a);
                const updatedAt = updatedAtOf(a);
                return (
                  <tr
                    key={a.id}
                    className={`clickable ${highlight === a.id ? 'hl' : ''} ${sess.inUse ? 'row-inuse' : ''}`.trim()}
                    tabIndex={0}
                    onClick={() => openAccount(a.id)}
                    onKeyDown={(e) => (e.key === 'Enter' ? openAccount(a.id) : undefined)}
                  >
                    <td className="muted small">#{slotOf(data, a)}</td>
                    <td>
                      <div className="acct-cell">
                        <div className="acct-name-line">
                          <strong>{a.name}</strong>
                          {sess.inUse && (
                            <span className="b-inuse" title={sess.tooltip ?? 'Active session'}>
                              <i />
                              In use
                            </span>
                          )}
                          {a.readOnly && (
                            <span className="badge b-readonly" title={READONLY_TOOLTIP}>
                              Local Push
                            </span>
                          )}
                        </div>
                        {a.email && a.email !== a.name && <small>{a.email}</small>}
                      </div>
                    </td>
                    <td><Dot color={providerColor(a.providerType)} /> {providerName(a.providerType)}</td>
                    <td><Meter value={(w.fiveHour ?? w.binding)?.remaining} levels={levelsOf(data, a)} /></td>
                    <td><Meter value={w.weekly?.remaining} levels={levelsOf(data, a)} /></td>
                    <td className="muted small">{b?.resetsAt ? `${b.label} in ${untilText(b.resetsAt)}` : '-'}</td>
                    <td className="muted small" title={updatedTooltipOf(a, updatedAt)}>
                      {updatedAt ? agoText(updatedAt) : '—'}
                    </td>
                    <td><Badge status={status(a)} title={statusTooltipOf(data, a)} inUse={sess.inUse} /></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {list.length === 0 && <div className="empty">{data.accounts.length ? 'No accounts match these filters.' : 'No accounts yet. Connect CLIProxy in the server settings or add an account.'}</div>}
        </div>
      )}
      <p className="muted small" style={{ marginTop: 10 }}>
        Showing {list.length} of {data.accounts.length} accounts · click any account for its quota windows, traffic and actions.
      </p>
    </>
  );
};
