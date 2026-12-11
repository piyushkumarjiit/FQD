import React, { useEffect, useState } from 'react';
import { api } from '../../api';
import { href, type Route } from '../../route';
import { Badge, type PanelData } from '../common/bits';

type CpaStatus = Awaited<ReturnType<typeof api.cpaStatus>>;

const ROUTING_MODE_TIP =
  'Defaults to CPA_ROUTING_MODE (or policy.yaml). Toggling here overrides it at runtime and persists in SQLite. Use enforce for automatic cooldown/drain; observe (shadow) logs decisions only; off disables routing.';

/** Integrations and preferences. Connections are configured through server environment variables. */
export const SettingsPage: React.FC<{
  data: PanelData;
  route: Route;
  reload: () => Promise<void>;
  refresh: () => void;
  syncing: boolean;
  notify: (msg: string) => void;
}> = ({ data, route, reload, refresh, syncing, notify }) => {
  const focus = route.params.get('focus');
  const [cpa, setCpa] = useState<CpaStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [allowMode, setAllowMode] = useState<'off' | 'allowlist'>(data.unauthenticatedQuotaRead?.mode ?? 'off');
  const [allowText, setAllowText] = useState((data.unauthenticatedQuotaRead?.allowlist ?? []).join('\n'));
  const [nodeTokens, setNodeTokens] = useState<Array<{ id: string; label: string; createdAt: number; revokedAt: number | null; lastUsedAt: number | null }>>([]);
  const [newTokenLabel, setNewTokenLabel] = useState('');
  const [createdToken, setCreatedToken] = useState<string | null>(null);

  useEffect(() => {
    api.cpaStatus().then(setCpa).catch(() => setCpa(null));
    api.nodeTokens().then((r) => setNodeTokens(r.tokens)).catch(() => {});
  }, []);
  useEffect(() => {
    setAllowMode(data.unauthenticatedQuotaRead?.mode ?? 'off');
    setAllowText((data.unauthenticatedQuotaRead?.allowlist ?? []).join('\n'));
  }, [data.unauthenticatedQuotaRead?.mode, data.unauthenticatedQuotaRead?.allowlist]);

  const ring = (k: string): React.CSSProperties => (focus === k ? { borderColor: 'var(--accent)', boxShadow: '0 0 0 3px var(--accent-soft)' } : {});
  const litellm = data.telemetry ? data.telemetry.global.providers.litellm : null;
  const cpaBadge = !cpa ? ['b-tight', 'Unknown'] : !cpa.enabled ? ['b-cooldown', 'Not configured'] : cpa.lastDiscoveryOk ? ['b-healthy', 'Connected'] : ['b-exhausted', 'Unreachable'];
  const liteBadge = litellm === null ? ['b-tight', 'Unknown'] : litellm ? ['b-healthy', 'Connected'] : ['b-cooldown', 'Not connected'];
  const plainBadge = (cls: string, text: string) => <span className={`badge ${cls}`}>{text}</span>;

  const changeInterval = async (min: number) => {
    setBusy(true);
    try {
      await api.setInterval(min);
      await reload();
    } finally {
      setBusy(false);
    }
  };
  const changeRoutingMode = async (mode: 'off' | 'shadow' | 'enforce') => {
    setBusy(true);
    try {
      const res = await api.setRoutingMode(mode);
      const nextCpa = await api.cpaStatus().catch(() => null);
      if (nextCpa) setCpa(nextCpa);
      await reload();
      const effective = res.routingMode || mode;
      notify(
        effective === 'enforce'
          ? 'Routing mode switched to Enforce'
          : effective === 'off'
            ? 'Routing mode switched to Off'
            : 'Routing mode switched to Observe (shadow)'
      );
    } catch (e) {
      notify(e instanceof Error ? e.message : 'Could not change routing mode.');
    } finally {
      setBusy(false);
    }
  };
  const sendTest = async () => {
    try {
      await api.telegramTest();
      notify('Test message sent.');
    } catch (e) {
      notify(e instanceof Error ? e.message : 'Test message failed.');
    }
  };

  const lv = data.levels;
  // Enforce needs CLIProxy's weighted-round-robin strategy; otherwise the engine only logs decisions.
  const enforcePaused = data.overview?.mode === 'enforce' && data.overview?.writesBlockedReason === 'strategy';
  return (
    <>
      {focus && (
        <div className="context">
          <a className="link" href={href('overview')}>Back to Overview</a>
        </div>
      )}
      <div className="section-head">
        <h2>Integrations</h2>
        <span className="muted small">Configured through server environment variables</span>
      </div>
      <div className="grid-auto n3">
        <div className="card" style={ring('cliproxy')}>
          <div className="section-head"><h2>CLIProxy</h2>{plainBadge(cpaBadge[0], cpaBadge[1])}</div>
          {cpa?.enabled ? (
            <>
              <div className="kv"><span className="muted">URL</span><span>{data.gateways.cliproxyUrl ?? '-'}</span></div>
              <div className="kv">
                <span className="muted has-tip" title={ROUTING_MODE_TIP}>FQD routing mode</span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                  <div className="seg-group" role="group" aria-label="FQD routing mode">
                    <button
                      type="button"
                      className={cpa.routingMode === 'off' ? 'on' : ''}
                      disabled={busy}
                      onClick={() => changeRoutingMode('off')}
                    >
                      Off
                    </button>
                    <button
                      type="button"
                      className={cpa.routingMode === 'shadow' ? 'on' : ''}
                      disabled={busy}
                      onClick={() => changeRoutingMode('shadow')}
                    >
                      Observe
                    </button>
                    <button
                      type="button"
                      className={cpa.routingMode === 'enforce' ? 'on' : ''}
                      disabled={busy}
                      onClick={() => changeRoutingMode('enforce')}
                    >
                      Enforce
                    </button>
                  </div>
                  {enforcePaused ? ' (paused)' : ''}
                </span>
              </div>
              <div className="kv"><span className="muted has-tip" title="The routing strategy configured in CLIProxy, read from its management API.">CLIProxy strategy</span><span>{data.overview?.routingStrategy ?? '-'}</span></div>
              {enforcePaused && (
                <div className="banner warn" style={{ margin: '8px 0', display: 'block' }}>
                  Enforce is paused: CLIProxy's routing strategy is <code>{data.overview?.routingStrategy}</code>. Set <code>routing.strategy: weighted-round-robin</code> in CLIProxy's <code>config.yaml</code> so FQD can drain and disable accounts. Until then FQD only logs what it would do.
                </div>
              )}
              <div className="kv"><span className="muted">Last sync</span><span>{cpa.lastDiscoveryAt ? new Date(cpa.lastDiscoveryAt).toLocaleString() : 'never'}</span></div>
            </>
          ) : (
            <p className="muted small" style={{ margin: 0 }}>Set <code>CPA_BASE_URL</code> and <code>CPA_MANAGEMENT_KEY</code> in the server environment.</p>
          )}
        </div>
        <div className="card" style={ring('litellm')}>
          <div className="section-head"><h2>LiteLLM</h2>{plainBadge(liteBadge[0], liteBadge[1])}</div>
          {data.gateways.litellmUrl && <div className="kv"><span className="muted">URL</span><span>{data.gateways.litellmUrl}</span></div>}
          <div className="kv"><span className="muted">Provides</span><span>Requests, spend and failures by alias</span></div>
          {!data.gateways.litellmUrl && (
            <p className="muted small" style={{ margin: '6px 0 0' }}>Set <code>LITELLM_URL</code> and <code>LITELLM_KEY</code> in the server environment.</p>
          )}
        </div>
        <div className="card" style={ring('local_push')}>
          <div className="section-head">
            <h2>Local Linux Ingest</h2>
            {plainBadge(data.localIngest ? 'b-healthy' : 'b-cooldown', data.localIngest ? 'Enabled' : 'Not configured')}
          </div>
          {(() => {
            const localAccounts = data.accounts.filter((a) => a.readOnly);
            const hosts = new Set(localAccounts.map((a) => a.linuxHost).filter(Boolean));
            return (
              <>
                <div className="kv"><span className="muted">Local accounts</span><span>{localAccounts.length}</span></div>
                <div className="kv"><span className="muted">Reporting hosts</span><span>{hosts.size}</span></div>
                {!data.localIngest && (
                  <p className="muted small" style={{ margin: '6px 0 0' }}>
                    Set <code>LOCAL_INGEST_TOKEN</code> in the server environment to enable scoped push ingest.
                  </p>
                )}
              </>
            );
          })()}
        </div>
      </div>

      <div className="grid-auto n2">
        <div className="card">
          <div className="section-head"><h2>Preferences</h2></div>
          <div className="pref" style={{ paddingTop: 0 }}>
            <strong style={{ flex: 1 }}>Auto-refresh interval</strong>
            <select
              className="sel"
              aria-label="Auto-refresh interval"
              value={data.pollingMode === 'manual' ? 0 : (data.intervalMin ?? 15)}
              disabled={busy}
              onChange={(e) => changeInterval(Number(e.target.value))}
            >
              <option value={0}>Manual only (saved: {data.intervalMin ?? 15}m)</option>
              <option value={5}>Every 5 minutes</option>
              <option value={15}>Every 15 minutes</option>
              <option value={30}>Every 30 minutes</option>
              <option value={60}>Every hour</option>
            </select>
            <button className="btn" onClick={refresh} disabled={syncing}>{syncing ? 'Refreshing…' : 'Refresh now'}</button>
          </div>
          <p className="muted small" style={{ margin: '6px 0 10px' }}>
            Manual only pauses upstream quota checks for CPA, native, and local Linux hooks; local <code>.jsonl</code> token/request usage and CLIProxy logs continue recording. Auto intervals also set the local Linux reporter debounce.
          </p>

          <div className="pref" style={{ paddingTop: 8, borderTop: '1px solid var(--border)' }}>
            <div style={{ flex: 1 }}>
              <strong>Active-only CPA polling</strong>
              <div className="muted small">
                Skip idle CPA accounts with no recent CLIProxy usage ({data.cpaActiveWindowMin ?? 60}m window).
                {data.cpaUsageHealthy === false && ' Usage queue inactive — failing open to normal polling.'}
              </div>
            </div>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <input
                type="checkbox"
                checked={data.cpaActiveOnlyPolling ?? true}
                disabled={busy}
                onChange={async (e) => {
                  setBusy(true);
                  try {
                    await api.updateSettings({ cpaActiveOnlyPolling: e.target.checked });
                    await reload();
                    notify(`Active-only CPA polling ${e.target.checked ? 'enabled' : 'disabled'}.`);
                  } finally {
                    setBusy(false);
                  }
                }}
              />
              <span>{data.cpaActiveOnlyPolling ?? true ? 'Enabled' : 'Disabled'}</span>
            </label>
          </div>

          <div style={{ paddingTop: 12 }}>
            <div style={{ marginBottom: 4 }}>
              <strong>Status levels</strong> <span className="muted small">(from policy.yaml, read-only)</span>
            </div>
            <div className="lvl head"><span /><span>Pro tier</span><span>Non-Pro tier</span></div>
            <div className="lvl"><span><Badge status="healthy" /></span><span>above {lv.pro.tightPct}%</span><span>above {lv.nonPro.tightPct}%</span></div>
            <div className="lvl"><span><Badge status="tight" /></span><span>{lv.pro.tightPct}% or less (drain)</span><span>{lv.nonPro.tightPct}% or less (drain)</span></div>
            <div className="lvl"><span><Badge status="exhausted" /></span><span>{lv.pro.exhaustedPct}% or less (hard stop)</span><span>{lv.nonPro.exhaustedPct}% or less (hard stop)</span></div>
            <p className="muted small" style={{ margin: '8px 0 0' }}>
              Tiers come from the policy's classification rules. Change these in the file set by <code>CPA_WATERMARK_POLICY_FILE</code>.
            </p>
          </div>
        </div>
        <div className="card">
          <div className="section-head"><h2>Node Access &amp; IP Allowlist</h2></div>
          <div className="pref" style={{ paddingTop: 0 }}>
            <div style={{ flex: 1 }}>
              <strong>Read-only quota access without token</strong>
              <div className="muted small">Allows listed LAN/Tailscale IPs or CIDRs (e.g. <code>192.168.2.162</code>) to call <code>/api/quota</code>, <code>/api/quota/recommend</code>, and advisory <code>/api/quota/report-error</code>.</div>
            </div>
            <select
              className="sel"
              aria-label="Unauthenticated quota read mode"
              value={allowMode}
              disabled={busy}
              onChange={(e) => setAllowMode(e.target.value as 'off' | 'allowlist')}
            >
              <option value="off">Off (Token required)</option>
              <option value="allowlist">IP Allowlist</option>
            </select>
          </div>
          {allowMode === 'allowlist' && (
            <div style={{ marginTop: 8 }}>
              <textarea
                rows={2}
                style={{ width: '100%', fontFamily: 'monospace', padding: 8 }}
                placeholder="One IP or CIDR per line (e.g. 192.168.2.162)"
                value={allowText}
                onChange={(e) => setAllowText(e.target.value)}
              />
            </div>
          )}
          <div style={{ marginTop: 8 }}>
            <button
              className="btn"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  const allowlist = allowText
                    .split(/[\n,]+/)
                    .map((s) => s.trim())
                    .filter(Boolean);
                  await api.updateSettings({ unauthenticatedQuotaRead: { mode: allowMode, allowlist } });
                  await reload();
                  notify('Node allowlist settings saved.');
                } catch (err) {
                  notify(err instanceof Error ? err.message : 'Invalid IP/CIDR entry');
                } finally {
                  setBusy(false);
                }
              }}
            >
              Save Node Access
            </button>
          </div>

          <div style={{ marginTop: 16, paddingTop: 12, borderTop: '1px solid var(--border)' }}>
            <strong>Node Tokens</strong>
            <div className="muted small" style={{ marginBottom: 8 }}>
              Issue scoped tokens for non-allowlisted nodes (works for quota reads, local usage/quota push, and advisory error reporting).
            </div>
            <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
              <input
                className="inp"
                placeholder="Node label (e.g. dev-162)"
                value={newTokenLabel}
                onChange={(e) => setNewTokenLabel(e.target.value)}
              />
              <button
                className="btn"
                disabled={busy || !newTokenLabel.trim()}
                onClick={async () => {
                  setBusy(true);
                  try {
                    const res = await api.createNodeToken(newTokenLabel.trim());
                    setCreatedToken(res.token);
                    setNewTokenLabel('');
                    const list = await api.nodeTokens();
                    setNodeTokens(list.tokens);
                    notify(`Created token for ${res.record.label}`);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Create Token
              </button>
            </div>
            {createdToken && (
              <div style={{ padding: 8, marginBottom: 8, background: 'var(--bg-soft, #111)', border: '1px solid var(--border)', borderRadius: 6 }}>
                <div className="muted small">Copy this token now — it will not be shown again:</div>
                <code style={{ wordBreak: 'break-all' }}>{createdToken}</code>
              </div>
            )}
            {nodeTokens.filter((t) => !t.revokedAt).map((t) => (
              <div key={t.id} className="kv" style={{ alignItems: 'center' }}>
                <span><strong>{t.label}</strong></span>
                <button
                  className="btn danger"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      await api.revokeNodeToken(t.id);
                      const list = await api.nodeTokens();
                      setNodeTokens(list.tokens);
                      notify(`Revoked token ${t.label}`);
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  Revoke
                </button>
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="grid-auto n2">
        <div className="card">
          <div className="section-head"><h2>Telegram alerts</h2>{plainBadge(data.telegram ? 'b-healthy' : 'b-cooldown', data.telegram ? 'Configured' : 'Not configured')}</div>
          <p className="muted small" style={{ margin: '0 0 10px' }}>
            Low-quota, reset and re-login alerts.
            {!data.telegram && <> Set <code>TELEGRAM_BOT_TOKEN</code> and <code>TELEGRAM_CHAT_ID</code> in the server environment.</>}
          </p>
          {data.telegram && <button className="btn" onClick={sendTest}>Send test message</button>}
        </div>
        <div className="card">
          <div className="section-head">
            <h2>Reset-Period History</h2>
            {plainBadge('b-healthy', `${data.usageWindowRetentionDays ?? 180} days`)}
          </div>
          <div className="kv">
            <span className="muted">Window &amp; daily retention</span>
            <select
              className="sel"
              aria-label="Reset-period history retention"
              value={data.usageWindowRetentionDays ?? 180}
              disabled={busy}
              onChange={async (e) => {
                const days = Number(e.target.value);
                setBusy(true);
                try {
                  await api.setUsageWindowRetentionDays(days);
                  await reload();
                  notify(`Reset-period history retention set to ${days} days.`);
                } catch (err) {
                  notify(err instanceof Error ? err.message : 'Failed to update retention');
                } finally {
                  setBusy(false);
                }
              }}
            >
              <option value={30}>30 days</option>
              <option value={90}>90 days</option>
              <option value={180}>180 days (default)</option>
              <option value={365}>365 days</option>
              <option value={730}>730 days</option>
            </select>
          </div>
          <div className="kv"><span className="muted">Raw request logs</span><span>30 days (SQLite)</span></div>
          <p className="muted small" style={{ margin: '6px 0 0' }}>
            Stores completed 5h &amp; 7d reset cycles and LiteLLM daily summaries for long-term quota tracking.
          </p>
        </div>
      </div>
    </>
  );
};
