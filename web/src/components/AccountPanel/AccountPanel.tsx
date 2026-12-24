import React, { useEffect, useRef, useState } from 'react';
import { api, type Account, type AccountUsageDetail } from '../../api';
import { go, href } from '../../route';
import { effectiveSnapshot, isGoogleProvider } from '../common/cpaUiUtils';
import {
  Badge,
  BucketBar,
  Dot,
  IDLE_READING_NOTE,
  PencilIcon,
  READONLY_TOOLTIP,
  STATUS_COLOR,
  activeSessionOf,
  agoText,
  familyOf,
  fmtCompact,
  fmtNum,
  fmtSpend,
  levelsOf,
  lockStepsOf,
  providerColor,
  providerName,
  reasonOf,
  slotOf,
  statusOf,
  statusTooltipOf,
  updatedAtOf,
  updatedTooltipOf,
  viewOf,
  type PanelData,
} from '../common/bits';

/** Quick look at one account, opened in place from any page. */
export const AccountPanel: React.FC<{
  data: PanelData;
  account: Account;
  onClose: () => void;
  reload: () => Promise<void>;
  notify: (msg: string) => void;
}> = ({ data, account: a, onClose, reload, notify }) => {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(a.name);
  const [busy, setBusy] = useState(false);
  const [checkingOnce, setCheckingOnce] = useState(false);
  const [tipOpen, setTipOpen] = useState(false);
  const [checkNote, setCheckNote] = useState<{ tone: 'pending' | 'cleared' | 'still-locked'; text: string } | null>(null);
  const [usageDetail, setUsageDetail] = useState<AccountUsageDetail | null>(null);
  const [usageSpan, setUsageSpan] = useState<'5h' | '24h' | '7d' | '30d'>('7d');
  const [incidents, setIncidents] = useState<
    Array<{
      id: number;
      kind: string;
      reason: string | null;
      actionUrl: string | null;
      startedAt: string;
      clearedAt: string | null;
      clearedReason: string | null;
    }>
  >([]);
  const nameRef = useRef<HTMLInputElement>(null);
  const st = statusOf(data, a);
  const view = viewOf(data, a.id);
  const tele = data.telemetry?.accounts[a.id] ?? null;
  const fromCliproxy = Boolean(a.cpaLinked);
  const localHold = (a as Account & { manualHold?: { holdType: string; reason: string | null; expiresAt: string | null } | null }).manualHold ?? null;
  const onHold = Boolean((view && view.manualHold !== 'none') || localHold);
  const rawActionUrl = (a.latestSnapshot as { actionUrl?: string | null } | undefined)?.actionUrl;
  const safeActionUrl = typeof rawActionUrl === 'string' && rawActionUrl.startsWith('https://') ? rawActionUrl : null;
  const sess = activeSessionOf(a);
  const updatedAt = updatedAtOf(a);
  const lockGuidance = lockStepsOf(st, a);
  const pendingCheck = a.pendingRecoveryCheck ?? null;
  const isCheckPending = pendingCheck?.status === 'pending' || pendingCheck?.status === 'running';
  const canCheckOnce = !a.readOnly || a.checkOnceCapable === true;
  const checkTipId = `check-once-tip-${a.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`;

  useEffect(() => {
    setName(a.name);
    setEditing(false);
    setTipOpen(false);
    setCheckNote(null);
  }, [a.id, a.name]);
  useEffect(() => {
    setCheckNote(null);
  }, [pendingCheck?.requestId, pendingCheck?.status, pendingCheck?.completedAt]);
  useEffect(() => {
    let live = true;
    setUsageDetail(null);
    api
      .accountUsage(a.id)
      .then((res) => live && setUsageDetail(res))
      .catch(() => live && setUsageDetail(null));
    api
      .incidents(a.id, 10)
      .then((res) => live && setIncidents(res.incidents || []))
      .catch(() => live && setIncidents([]));
    return () => {
      live = false;
    };
  }, [a.id]);
  useEffect(() => {
    if (editing) nameRef.current?.select();
  }, [editing]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (tipOpen) {
          setTipOpen(false);
          return;
        }
        if (!editing) onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editing, tipOpen, onClose]);

  const run = async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try {
      const res = await fn();
      await reload();
      notify(typeof res === 'string' && res ? res : done);
    } catch (e) {
      notify(e instanceof Error ? e.message : 'That did not work.');
    } finally {
      setBusy(false);
    }
  };
  const refreshAccount = () =>
    run(async () => {
      const res = await api.refresh(a.id);
      if (res?.skipped) return res.reason || 'Refresh skipped';
    }, 'Account refreshed');
  const requestCheckOnce = async () => {
    setCheckingOnce(true);
    setTipOpen(false);
    try {
      const res = await api.checkOnce(a.id);
      if (res.request.status === 'pending' || res.request.status === 'running') {
        const host = a.linuxHost || 'the pool host';
        setCheckNote({
          tone: 'pending',
          text: `Queued for ${host}: waiting for one fresh recovery check (button locked while pending).`,
        });
        notify('One-shot check requested');
      } else if (res.request.status === 'cleared') {
        setCheckNote({
          tone: 'cleared',
          text: res.request.outcome || 'Fresh check succeeded; lock cleared.',
        });
        notify('Account healthy again — lock cleared');
      } else if (res.request.status === 'failed') {
        setCheckNote({
          tone: 'still-locked',
          text: res.request.outcome || 'Recovery check failed. Try again after cooldown.',
        });
        notify('Recovery check failed');
      } else {
        setCheckNote({
          tone: 'still-locked',
          text: res.request.outcome || 'Still locked. Complete the steps above before trying again.',
        });
        notify('Account is still locked');
      }
      await reload();
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Check-once request failed.';
      setCheckNote({ tone: 'still-locked', text: msg });
      notify(msg);
    } finally {
      setCheckingOnce(false);
    }
  };
  const saveName = async () => {
    const next = name.trim();
    if (!next || next === a.name) return setEditing(false);
    await run(() => api.rename(a.id, next), 'Name saved');
    setEditing(false);
  };
  const copyEmail = async () => {
    try {
      await navigator.clipboard.writeText(a.email ?? '');
      notify('Email copied');
    } catch {
      notify('Could not copy the email');
    }
  };
  const remove = async () => {
    if (!confirm(`Delete "${a.name}" and remove its stored credentials from FQD?`)) return;
    await run(() => api.remove(a.id), 'Account deleted');
    onClose();
  };

  const buckets = effectiveSnapshot(a)?.buckets ?? [];
  const family = familyOf(a);

  return (
    <>
      <div className="scrim" onClick={onClose} />
      <aside className="drawer" role="dialog" aria-label={`Details for ${a.name}`}>
        <div className="d-head">
          <div style={{ minWidth: 0 }}>
            {editing ? (
              <div className="name-edit">
                <input
                  ref={nameRef}
                  value={name}
                  aria-label="Display name"
                  maxLength={80}
                  onChange={(e) => setName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') saveName();
                    if (e.key === 'Escape') {
                      setName(a.name);
                      setEditing(false);
                    }
                  }}
                />
                <button className="btn" disabled={busy} onClick={saveName}>Save</button>
                <button className="btn" onClick={() => { setName(a.name); setEditing(false); }}>Cancel</button>
              </div>
            ) : (
              <div className="name-row">
                <h3>{a.name}</h3>
                {sess.inUse && (
                  <span className="b-inuse" title={sess.tooltip ?? 'Active session'}>
                    <i />
                    In use
                  </span>
                )}
                <button className="icon-btn" title="Edit display name" aria-label="Edit display name" onClick={() => setEditing(true)}>
                  <PencilIcon />
                </button>
              </div>
            )}
            {a.email && (
              <div className="muted small" style={{ marginTop: 4, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                {a.email !== a.name && a.email}
                <button className="link" onClick={copyEmail}>Copy email</button>
              </div>
            )}
            <div className="muted small">
              <Dot color={providerColor(a.providerType)} /> {providerName(a.providerType)} · slot {slotOf(data, a)} ·{' '}
              {a.readOnly
                ? `read-only local push (${a.linuxUser || '?'}@${a.linuxHost || '?'})`
                : fromCliproxy
                  ? 'from CLIProxy'
                  : 'added directly'}
            </div>
            {updatedAt && (
              <div className="muted small" style={{ marginTop: 2 }} title={updatedTooltipOf(a, updatedAt)}>
                Updated {agoText(updatedAt)}
              </div>
            )}
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            {!editing && a.readOnly && (
              <span className="badge b-readonly" title={READONLY_TOOLTIP}>
                Read-Only
              </span>
            )}
            {!editing && <Badge status={st} title={statusTooltipOf(data, a)} />}
            <button className="btn" aria-label="Close panel" onClick={onClose}>
              Close
            </button>
          </div>
        </div>

        <div className="why" style={{ borderLeft: `3px solid ${STATUS_COLOR[st]}` }}>{reasonOf(data, a)}</div>

        {sess.inUse && sess.tooltip && (
          <div className="d-sec" style={{ marginTop: 12 }}>
            <h4>Active session</h4>
            <p className="small" style={{ margin: 0 }}>{sess.tooltip}</p>
          </div>
        )}

        {lockGuidance && (
          <div className={`d-banner ${lockGuidance.bannerClass}`}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
              <b>{lockGuidance.title}</b>
              {updatedAt && <span className="muted small">Locked {agoText(updatedAt)}</span>}
            </div>
            <p className="small" style={{ margin: '6px 0 0', color: 'var(--text)' }}>
              {lockGuidance.summary}
              {safeActionUrl && (
                <>
                  {' '}
                  <a href={safeActionUrl} target="_blank" rel="noopener noreferrer" style={{ fontWeight: 600, color: 'var(--link)' }}>
                    Verify / Appeal
                  </a>
                </>
              )}
            </p>
            {(a.latestSnapshot?.errorMessage || a.lastError) && (
              <p className="muted small" style={{ margin: '4px 0 0' }}>
                {a.latestSnapshot?.errorMessage || a.lastError}
              </p>
            )}
            <ol className="d-steps">
              {lockGuidance.steps.map((step, i) => (
                <li key={i}>{step}</li>
              ))}
            </ol>
            {canCheckOnce && (
            <div className="d-check-row">
              <div className="d-tip-anchor">
                <button
                  type="button"
                  className="btn warn-action"
                  disabled={checkingOnce || isCheckPending}
                  aria-describedby={checkTipId}
                  onClick={requestCheckOnce}
                >
                  {checkingOnce
                    ? 'Checking…'
                    : isCheckPending
                      ? 'Check requested (1 pending)…'
                      : 'I verified it — check once'}
                </button>
                <button
                  type="button"
                  className="d-info-btn"
                  aria-label="Explain what I verified it — check once does"
                  aria-expanded={tipOpen}
                  aria-controls={checkTipId}
                  title="Explain what Check once does"
                  onClick={() => setTipOpen((v) => !v)}
                >
                  ?
                </button>
                <div
                  id={checkTipId}
                  className={`d-rich-tooltip ${tipOpen ? 'open' : ''}`.trim()}
                  role="tooltip"
                >
                  <strong>What &ldquo;I verified it — check once&rdquo; does</strong>
                  {a.readOnly ? (
                    <>
                      Asks the pool host (<code>{a.linuxHost || 'host'}</code>) to run <b>one</b> fresh check on this account.
                    </>
                  ) : (
                    <>
                      Runs <b>one</b> fresh check of this account right now (rate-limited; never recurring).
                    </>
                  )}
                  <ul>
                    <li>
                      <b>One check per click:</b>{' '}
                      {a.readOnly
                        ? 'FQD cannot run local CLI checks itself; the host picks up this single request.'
                        : 'Triggers one check of this account only, with a short cooldown before repeating.'}
                    </li>
                    <li>
                      <b>When to use:</b> Only <em>after</em> you finish the steps above with the provider.
                    </li>
                    <li>
                      <b>Does not unlock by itself:</b> It only clears FQD&apos;s lock flag if the account responds healthy again.
                    </li>
                  </ul>
                </div>
              </div>
              <span className="muted small">1 check per click · does not unlock by itself</span>
            </div>
            )}
            {(() => {
              if (checkNote) {
                return (
                  <div className={`d-check-state ${checkNote.tone}`}>
                    <span>{checkNote.text}</span>
                  </div>
                );
              }
              if (isCheckPending && pendingCheck) {
                return (
                  <div className="d-check-state pending">
                    <span>
                      <b>Check requested ({agoText(pendingCheck.requestedAt)}):</b>{' '}
                      {a.readOnly
                        ? `Waiting for ${a.linuxHost || 'host'} to run 1 recovery check.`
                        : 'Running one fresh check…'}
                    </span>
                  </div>
                );
              }
              if (pendingCheck?.status === 'still_locked') {
                return (
                  <div className="d-check-state still-locked">
                    <span>
                      <b>Still locked:</b> {pendingCheck.outcome || 'Complete the steps above before requesting another check.'}
                    </span>
                  </div>
                );
              }
              if (pendingCheck?.status === 'failed') {
                return (
                  <div className="d-check-state still-locked">
                    <span>
                      <b>Check failed:</b> {pendingCheck.outcome || 'Recovery check did not complete. Try again after cooldown.'}
                    </span>
                  </div>
                );
              }
              return null;
            })()}
          </div>
        )}

        {incidents.length > 0 && (
          <div className="d-sec" style={{ marginTop: 12 }}>
            <h4>Block History</h4>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {incidents.map((inc) => (
                <div key={inc.id} className="kv" style={{ alignItems: 'flex-start', gap: 8 }}>
                  <div>
                    <strong>{inc.kind}</strong>{' '}
                    <span className="muted small">
                      ({agoText(inc.startedAt)}
                      {inc.clearedAt ? ` · cleared ${agoText(inc.clearedAt)}` : ' · open'})
                    </span>
                    {inc.reason && <div className="muted small">{inc.reason}</div>}
                  </div>
                  {inc.actionUrl && inc.actionUrl.startsWith('https://') && (
                    <a href={inc.actionUrl} target="_blank" rel="noopener noreferrer" className="small">
                      Verify / Appeal
                    </a>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="d-sec" style={{ marginTop: 14 }}>
          <h4>Quota</h4>
          {buckets.length ? (
            buckets.map((b) => <BucketBar key={b.id} bucket={b} levels={levelsOf(data, a)} />)
          ) : (
            <span className="muted small">{a.lastError || 'The provider has not reported any quota yet.'}</span>
          )}
        </div>

        <div className="d-sec">
          <h4>Reading freshness</h4>
          <div className="kv">
            <span className="muted">Last updated</span>
            <b title={updatedTooltipOf(a, updatedAt)}>{updatedAt ? agoText(updatedAt) : '—'}</b>
          </div>
          <p className="muted small" style={{ margin: '6px 0 0' }}>{IDLE_READING_NOTE}</p>
        </div>

        <div className="d-sec">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 6 }}>
            <h4 style={{ margin: 0 }}>{a.readOnly ? 'Local activity' : fromCliproxy ? 'Proxy traffic & usage' : 'Account usage'}</h4>
            <div className="seg-group" role="group" aria-label="Usage window">
              {(['5h', '24h', '7d', '30d'] as const).map((sp) => (
                <button
                  key={sp}
                  className={usageSpan === sp ? 'on' : ''}
                  style={{ padding: '2px 7px', fontSize: 11 }}
                  onClick={() => setUsageSpan(sp)}
                >
                  {sp}
                </button>
              ))}
            </div>
          </div>

          {(() => {
            const spanData = usageDetail?.windows?.[usageSpan];
            const hasDbUsage = Boolean(spanData && (spanData.requests > 0 || spanData.totalTokens > 0));
            return (
              <>
                {fromCliproxy && tele && (
                  <>
                    <div className="kv">
                      <span className="muted">CLIProxy status</span>
                      <b>
                        {st === 'tos' ? (
                          <span style={{ color: 'var(--tos)' }}>
                            {isGoogleProvider(a.providerType) ? '403 TOS Violation (Paused)' : 'TOS Restriction (Paused)'}
                          </span>
                        ) : st === 'quarantined' ? (
                          <span style={{ color: 'var(--tos)' }}>Quarantined (Paused)</span>
                        ) : tele.disabled ? (
                          'Disabled'
                        ) : tele.proxyStatus ? (
                          tele.proxyStatus[0].toUpperCase() + tele.proxyStatus.slice(1)
                        ) : (
                          'Active'
                        )}
                      </b>
                    </div>
                    <div className="kv"><span className="muted">Requests (last hour)</span><b>{fmtNum(tele.requestsLastHour ?? 0)} ({fmtNum(tele.failedLastHour ?? 0)} failed)</b></div>
                    <div className="kv"><span className="muted">Requests (since proxy start)</span><b>{fmtNum(tele.successCount ?? 0)} ok / {fmtNum(tele.failedCount ?? 0)} failed</b></div>
                  </>
                )}

                {a.readOnly && a.linuxUser && a.linuxHost && (
                  <div className="kv">
                    <span className="muted">Local node</span>
                    <b><code>{a.linuxUser}@{a.linuxHost}</code></b>
                  </div>
                )}

                {hasDbUsage && spanData ? (
                  <>
                    <div className="kv">
                      <span className="muted">{a.readOnly ? `Turns (${usageSpan})` : `Requests (${usageSpan})`}</span>
                      <b>{fmtNum(spanData.requests)}{spanData.failed > 0 ? ` (${fmtNum(spanData.failed)} failed)` : ''}</b>
                    </div>
                    <div className="kv">
                      <span className="muted">Tokens ({usageSpan})</span>
                      <b>
                        {fmtCompact(spanData.totalTokens)}
                        {spanData.inputTokens + spanData.outputTokens > 0 && (
                          <span className="muted small" style={{ fontWeight: 500 }}>
                            {' '}· In {fmtCompact(spanData.inputTokens)} / Out {fmtCompact(spanData.outputTokens)}
                          </span>
                        )}
                      </b>
                    </div>
                    <div className="kv">
                      <span className="muted">Cache hit ({usageSpan})</span>
                      <b>
                        {spanData.cacheHitSupported === false ? (
                          <span className="muted small" style={{ fontWeight: 500 }}>Cache N/A (proxy)</span>
                        ) : typeof spanData.cacheHitPct === 'number' ? (
                          <span className={spanData.cacheHitPct >= 50 ? 'badge-ok' : 'badge-muted'}>
                            {spanData.cacheHitPct}% ({fmtCompact(spanData.cacheReadTokens)})
                          </span>
                        ) : (
                          '—'
                        )}
                      </b>
                    </div>
                    {(() => {
                      const denom = spanData.inputTokens + spanData.cacheReadTokens + spanData.outputTokens;
                      if (denom <= 0) return null;
                      const inP = Math.round((spanData.inputTokens / denom) * 100);
                      const cP = Math.round((spanData.cacheReadTokens / denom) * 100);
                      const oP = Math.max(0, 100 - inP - cP);
                      return (
                        <div style={{ margin: '4px 0 8px' }}>
                          <div className="mix-bar">
                            <div className="mix-in" style={{ width: `${inP}%` }} />
                            <div className="mix-cache" style={{ width: `${cP}%` }} />
                            <div className="mix-out" style={{ width: `${oP}%` }} />
                          </div>
                        </div>
                      );
                    })()}
                    <div className="kv">
                      <span className="muted">Est. value ({usageSpan})</span>
                      <b>{spanData.estimatedCostUsd !== null ? fmtSpend(spanData.estimatedCostUsd) : '—'}</b>
                    </div>
                    {spanData.models.map((m) => (
                      <div className="kv" key={m.model} style={{ paddingLeft: 10 }}>
                        <span className="muted">{m.model}</span>
                        <span>
                          {fmtNum(m.requests)} req · {fmtCompact(m.totalTokens)} tok
                          {m.estimatedCostUsd !== null ? ` · ${fmtSpend(m.estimatedCostUsd)}` : ''}
                        </span>
                      </div>
                    ))}
                  </>
                ) : (st === 'tos' || st === 'quarantined') && !fromCliproxy ? (
                  <div className="kv">
                    <span className="muted">CLIProxy status</span>
                    <b>
                      <span style={{ color: 'var(--tos)' }}>
                        {st === 'quarantined'
                          ? 'Quarantined (Paused)'
                          : isGoogleProvider(a.providerType)
                            ? '403 TOS Violation (Paused)'
                            : 'TOS Restriction (Paused)'}
                      </span>
                    </b>
                  </div>
                ) : !(fromCliproxy && tele) ? (
                  <p className="muted small" style={{ margin: 0 }}>
                    {a.readOnly
                      ? `No local usage recorded in the last ${usageSpan}.`
                      : fromCliproxy
                        ? data.telemetry?.global.notes?.[0] ?? `No proxy traffic recorded in the last ${usageSpan}.`
                        : `No usage recorded in the last ${usageSpan}.`}
                  </p>
                ) : (
                  <div className="kv">
                    <span className="muted">Tokens ({usageSpan})</span>
                    <b>0</b>
                  </div>
                )}
              </>
            );
          })()}

          {usageDetail && usageDetail.currentResetWindows.length > 0 && (
            <div style={{ marginTop: 10, paddingTop: 8, borderTop: '1px solid var(--border)' }}>
              <div className="muted small" style={{ marginBottom: 4, fontWeight: 600 }}>Current reset period burn</div>
              {usageDetail.currentResetWindows.map((cw) => (
                <div className="kv" key={cw.bucketId}>
                  <span className="muted">{cw.label}</span>
                  <span>{fmtNum(cw.requests)} req · <b>{fmtCompact(cw.totalTokens)} tok</b></span>
                </div>
              ))}
            </div>
          )}

          {usageDetail && usageDetail.history.length > 0 && (
            <details style={{ marginTop: 10, paddingTop: 8, borderTop: '1px solid var(--border)' }}>
              <summary className="muted small" style={{ cursor: 'pointer', fontWeight: 600 }}>
                Reset period history ({usageDetail.history.length} {usageDetail.history.length === 1 ? 'cycle' : 'cycles'})
              </summary>
              <div style={{ marginTop: 4 }}>
                {usageDetail.history.slice(0, 8).map((h) => {
                  const endStr = new Date(h.windowEndTs).toLocaleDateString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
                  return (
                    <div className="kv" key={`${h.windowType}-${h.windowEndTs}`}>
                      <span className="muted">{h.windowType} · {endStr}</span>
                      <span>
                        {fmtNum(h.requests)} req · <b>{fmtCompact(h.totalTokens)} tok</b>
                        {h.maxUsedPct != null ? ` (${Math.round(h.maxUsedPct)}%${h.exhaustedAt ? ' max' : ''})` : ''}
                      </span>
                    </div>
                  );
                })}
              </div>
            </details>
          )}

          <div style={{ marginTop: 10, display: 'flex', gap: 14, flexWrap: 'wrap' }}>
            <a className="link" href={href('accounts', { provider: family, highlight: a.id })} onClick={onClose}>Compare with other {family} accounts</a>
            <a className="link" href={href('usage', { family })} onClick={onClose}>View in Usage report</a>
          </div>
        </div>

        <div className="d-sec">
          <div className="d-actions">
            {a.readOnly ? (
              <>
                <button
                  className="btn"
                  disabled
                  title="Push-only local account; refreshed automatically by the Linux host's event hook."
                >
                  Refresh
                </button>
                <button
                  className="btn"
                  disabled={busy}
                  title={a.isActive ? 'Pause alerts and mark this account held (e.g. after 429 or TOS notice).' : 'Resume active monitoring and alerts for this local account.'}
                  onClick={() => run(() => api.setActive(a.id, !a.isActive), a.isActive ? 'Account paused' : 'Account resumed')}
                >
                  {a.isActive ? 'Pause' : 'Resume'}
                </button>
                {localHold ? (
                  <button
                    className="btn"
                    disabled={busy}
                    title={`Active ${localHold.holdType} hold${localHold.expiresAt ? ` until ${new Date(localHold.expiresAt).toLocaleString()}` : ''}`}
                    onClick={() => run(() => api.cpaHold({ accountId: a.id, hold: 'none', reason: 'Released in UI' }), 'Hold released')}
                  >
                    Release Hold
                  </button>
                ) : (
                  <button
                    className="btn"
                    disabled={busy}
                    title="Place this local account in a 1-hour cooldown (airgap) hold."
                    onClick={() => run(() => api.cpaHold({ accountId: a.id, hold: 'airgap', ttlSeconds: 3600, reason: 'Manual 1h cooldown' }), 'Placed on 1h cooldown')}
                  >
                    Cooldown (1h)
                  </button>
                )}
                <button
                  className="btn danger"
                  disabled={busy}
                  title="Remove this read-only local record from FQD's display. It will reappear if the user's CLI hook pushes again."
                  onClick={remove}
                >
                  Delete
                </button>
              </>
            ) : fromCliproxy ? (
              <>
                <button
                  className="btn"
                  disabled={busy || onHold || st === 'tos' || st === 'quarantined'}
                  title={
                    onHold
                      ? 'Polling is paused while this account is in cooldown/manual hold.'
                      : st === 'tos' || st === 'quarantined'
                        ? 'Polling is paused while this account is quarantined.'
                        : 'Fetch fresh quota for this account from CLIProxy now.'
                  }
                  onClick={refreshAccount}
                >
                  Refresh
                </button>
                {onHold ? (
                  <button
                    className="btn"
                    disabled={busy}
                    title="Clear the manual hold and return this account to automatic routing."
                    onClick={() => run(() => api.cpaHold({ accountId: a.id, hold: 'none' }), 'Back in rotation')}
                  >
                    Return to rotation
                  </button>
                ) : (
                  <button
                    className="btn"
                    disabled={busy}
                    title="Take this account out of the CLIProxy pool now (weight 0, disabled). The hold ends automatically after 24 hours."
                    onClick={() => run(() => api.cpaHold({ accountId: a.id, hold: 'airgap' }), 'Taken out of rotation for 24 hours')}
                  >
                    Cooldown
                  </button>
                )}
              </>
            ) : (
              <>
                <button
                  className="btn"
                  disabled={busy || st === 'tos' || st === 'quarantined'}
                  title={st === 'tos' || st === 'quarantined' ? 'Polling is paused while this account is quarantined.' : 'Fetch fresh quota for this account now.'}
                  onClick={refreshAccount}
                >
                  Refresh
                </button>
                <button
                  className="btn"
                  disabled={busy}
                  title="Sign in again for this account when its credentials have expired or been revoked."
                  onClick={() => {
                    onClose();
                    go(`add/${a.id}`);
                  }}
                >
                  Reconnect
                </button>
                <button className="btn danger" disabled={busy} title="Stop monitoring this account and remove its stored credentials from FQD." onClick={remove}>
                  Delete
                </button>
              </>
            )}
          </div>
        </div>
      </aside>
    </>
  );
};
