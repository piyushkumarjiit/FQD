import React, { useEffect, useRef, useState } from 'react';
import { api, type Account } from '../../api';
import { go, href } from '../../route';
import { effectiveSnapshot } from '../common/cpaUiUtils';
import {
  Badge,
  BucketBar,
  Dot,
  PencilIcon,
  STATUS_COLOR,
  agoText,
  familyOf,
  fmtCompact,
  fmtNum,
  fmtSpend,
  levelsOf,
  providerColor,
  providerName,
  reasonOf,
  slotOf,
  statusOf,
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
  const nameRef = useRef<HTMLInputElement>(null);
  const st = statusOf(data, a);
  const view = viewOf(data, a.id);
  const tele = data.telemetry?.accounts[a.id] ?? null;
  const fromCliproxy = Boolean(a.cpaLinked);
  const onHold = Boolean(view && view.manualHold !== 'none');

  useEffect(() => {
    setName(a.name);
    setEditing(false);
  }, [a.id, a.name]);
  useEffect(() => {
    if (editing) nameRef.current?.select();
  }, [editing]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !editing) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editing, onClose]);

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
            {a.readOnly && (a.lastActiveAt || a.lastSyncAt) && (
              <div className="muted small" style={{ marginTop: 2 }}>
                Last active {agoText(a.lastActiveAt || a.lastSyncAt)}
              </div>
            )}
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            {!editing && a.readOnly && <span className="badge b-readonly">Read-Only</span>}
            {!editing && <Badge status={st} />}
            <button className="btn" aria-label="Close panel" onClick={onClose}>
              Close
            </button>
          </div>
        </div>

        <div className="why" style={{ borderLeft: `3px solid ${STATUS_COLOR[st]}` }}>{reasonOf(data, a)}</div>

        {st === 'tos' && (
          <div className="d-banner d-banner-tos">
            {a.readOnly ? (
              <>
                <b>Account Restricted (403 TOS / Disabled)</b><br />
                Upstream quota checks are halted on the host until local credentials change.
              </>
            ) : (
              <>
                <b>Google 403 TOS Restriction</b><br />
                Google 403 TOS notice · Appeal submitted. Polling paused in cooldown to protect account.<br />
                <small style={{ opacity: 0.85 }}>Appeal submitted. Routing &amp; quota polling paused in cooldown to protect account.</small>
              </>
            )}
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
          <h4>{a.readOnly ? 'Local activity (last 24 h)' : 'Proxy traffic'}</h4>
          {a.readOnly && tele ? (
            <>
              <div className="kv"><span className="muted">Turns (24 h)</span><b>{fmtNum(tele.successCount ?? 0)}</b></div>
              <div className="kv"><span className="muted">Tokens (24 h)</span><b>{fmtCompact(tele.totalTokens ?? 0)}</b></div>
              {typeof (tele as any).estimatedCostUsd === 'number' && (tele as any).estimatedCostUsd > 0 && (
                <div className="kv"><span className="muted">Est. API-equiv value</span><b>{fmtSpend((tele as any).estimatedCostUsd)}</b></div>
              )}
              {tele.models?.map((m: any) => (
                <div className="kv" key={m.model} style={{ paddingLeft: 10 }}>
                  <span className="muted">{m.model}</span>
                  <span>{fmtNum(m.requests)} turns · {fmtCompact(m.totalTokens)} tokens{m.estimatedCostUsd > 0 ? ` · ${fmtSpend(m.estimatedCostUsd)}` : ''}</span>
                </div>
              ))}
            </>
          ) : fromCliproxy && tele ? (
            <>
              <div className="kv">
                <span className="muted">CLIProxy status</span>
                <b>
                  {st === 'tos' ? (
                    <span style={{ color: 'var(--tos)' }}>403 TOS Violation (Paused)</span>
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
              {tele.totalTokens > 0 && <div className="kv"><span className="muted">Tokens (last 24 h)</span><b>{fmtCompact(tele.totalTokens)}</b></div>}
              {tele.models?.map((m) => (
                <div className="kv" key={m.model} style={{ paddingLeft: 10 }}>
                  <span className="muted">{m.model}</span>
                  <span>{fmtNum(m.requests)} req · {fmtCompact(m.totalTokens)} tokens</span>
                </div>
              ))}
            </>
          ) : st === 'tos' ? (
            <div className="kv">
              <span className="muted">CLIProxy status</span>
              <b><span style={{ color: 'var(--tos)' }}>403 TOS Violation (Paused)</span></b>
            </div>
          ) : (
            <p className="muted small" style={{ margin: 0 }}>
              {a.readOnly
                ? 'No proxy telemetry for this account. It is a read-only local CLI push and is not routed through CLIProxy.'
                : fromCliproxy
                  ? data.telemetry?.global.notes?.[0] ?? 'No proxy telemetry for this account yet.'
                  : 'No proxy telemetry for this account. It was added directly in FQD and is not routed through CLIProxy.'}
            </p>
          )}
          <div style={{ marginTop: 10, display: 'flex', gap: 14, flexWrap: 'wrap' }}>
            <a className="link" href={href('accounts', { provider: family, highlight: a.id })} onClick={onClose}>Compare with other {family} accounts</a>
            <a className="link" href={href('usage', { family })} onClick={onClose}>{family} usage by alias</a>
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
                  disabled={busy || onHold || st === 'tos'}
                  title={
                    onHold
                      ? 'Polling is paused while this account is in cooldown/manual hold.'
                      : st === 'tos'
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
                  disabled={busy || st === 'tos'}
                  title={st === 'tos' ? 'Polling is paused while this account is quarantined.' : 'Fetch fresh quota for this account now.'}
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
