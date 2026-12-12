import React, { useEffect, useState } from 'react';
import { api } from '../../api';
import { href, type Route } from '../../route';
import { type PanelData } from '../common/bits';

type CpaStatus = Awaited<ReturnType<typeof api.cpaStatus>>;
type CpaPolicyData = Awaited<ReturnType<typeof api.cpaPolicy>>;

interface PolicyDraft {
  intervalSec: number;
  burnRateMax: number;
  rotationStrategy: 'balanced' | 'burn_urgency';
  drainPct: number;
  drainRecoveryPct: number;
  hardStopPct: number;
  hardStopRecoveryPct: number;
  urgencyFloorPct: number;
  terminalFloorPct: number;
  extractionWindowHours: number;
  minStandbyWeight: number;
  weightMinDwellSec: number;
  providerModes: Record<string, 'off' | 'shadow' | 'enforce'>;
}

const POLICY_PRESETS: Array<{
  id: string;
  label: string;
  desc: string;
  apply: (cur: PolicyDraft) => PolicyDraft;
  matches: (draft: PolicyDraft) => boolean;
}> = [
  {
    id: 'ban_safe_tokenmax',
    label: 'Ban-Safe Token-Maximizing',
    desc: 'Rotates by reset urgency, stops at 5% before 429s, 60s checks, 10m dwell.',
    apply: (cur) => ({
      intervalSec: 60,
      burnRateMax: 15,
      rotationStrategy: 'burn_urgency',
      drainPct: 20,
      drainRecoveryPct: 25,
      hardStopPct: 5,
      hardStopRecoveryPct: 8,
      urgencyFloorPct: 21,
      terminalFloorPct: 6,
      extractionWindowHours: 24,
      minStandbyWeight: 10,
      weightMinDwellSec: 600,
      providerModes: { ...cur.providerModes, claude: 'enforce', antigravity: 'shadow', gemini: 'shadow' },
    }),
    matches: (d) =>
      d.intervalSec === 60 &&
      d.rotationStrategy === 'burn_urgency' &&
      d.drainPct === 20 &&
      d.drainRecoveryPct === 25 &&
      d.hardStopPct === 5 &&
      d.hardStopRecoveryPct === 8 &&
      d.urgencyFloorPct === 21 &&
      d.terminalFloorPct === 6 &&
      d.extractionWindowHours === 24 &&
      d.minStandbyWeight === 10 &&
      d.weightMinDwellSec === 600,
  },
  {
    id: 'balanced',
    label: 'Balanced',
    desc: 'Even round-robin across healthy accounts with 20% drain / 5% hard stop.',
    apply: (cur) => ({
      ...cur,
      intervalSec: 60,
      rotationStrategy: 'balanced',
      drainPct: 20,
      drainRecoveryPct: 25,
      hardStopPct: 5,
      hardStopRecoveryPct: 8,
      urgencyFloorPct: 21,
      terminalFloorPct: 6,
      weightMinDwellSec: 600,
    }),
    matches: (d) =>
      d.intervalSec === 60 &&
      d.rotationStrategy === 'balanced' &&
      d.drainPct === 20 &&
      d.drainRecoveryPct === 25 &&
      d.hardStopPct === 5 &&
      d.hardStopRecoveryPct === 8 &&
      d.urgencyFloorPct === 21 &&
      d.terminalFloorPct === 6 &&
      d.weightMinDwellSec === 600,
  },
  {
    id: 'high_util',
    label: 'High Utilization',
    desc: 'Drains at 10%, hard-stops at 3%, extracts down to 4% near weekly reset.',
    apply: (cur) => ({
      ...cur,
      intervalSec: 60,
      rotationStrategy: 'burn_urgency',
      drainPct: 10,
      drainRecoveryPct: 15,
      hardStopPct: 3,
      hardStopRecoveryPct: 5,
      urgencyFloorPct: 12,
      terminalFloorPct: 4,
      extractionWindowHours: 24,
      minStandbyWeight: 10,
      weightMinDwellSec: 600,
    }),
    matches: (d) =>
      d.intervalSec === 60 &&
      d.rotationStrategy === 'burn_urgency' &&
      d.drainPct === 10 &&
      d.drainRecoveryPct === 15 &&
      d.hardStopPct === 3 &&
      d.hardStopRecoveryPct === 5 &&
      d.urgencyFloorPct === 12 &&
      d.terminalFloorPct === 4 &&
      d.extractionWindowHours === 24 &&
      d.minStandbyWeight === 10 &&
      d.weightMinDwellSec === 600,
  },
];

function draftFromPolicy(p: CpaPolicyData['policy']): PolicyDraft {
  const claudePro = { ...p.pro, ...(p.providers?.claude?.pro ?? {}) };
  const providerModes: Record<string, 'off' | 'shadow' | 'enforce'> = {
    claude: p.providers?.claude?.mode ?? 'enforce',
    antigravity: p.providers?.antigravity?.mode ?? 'shadow',
    gemini: p.providers?.gemini?.mode ?? 'shadow',
  };
  for (const [prov, ov] of Object.entries(p.providers ?? {})) {
    if (ov?.mode) providerModes[prov] = ov.mode;
  }
  return {
    intervalSec: p.intervalSec ?? 60,
    burnRateMax: p.burnRateMax ?? 15,
    rotationStrategy: claudePro.rotationStrategy ?? 'balanced',
    drainPct: claudePro.drainPct ?? 20,
    drainRecoveryPct: claudePro.drainRecoveryPct ?? 25,
    hardStopPct: claudePro.hardStopPct ?? 5,
    hardStopRecoveryPct: claudePro.hardStopRecoveryPct ?? 8,
    urgencyFloorPct: claudePro.urgencyFloorPct ?? 21,
    terminalFloorPct: claudePro.terminalFloorPct ?? 6,
    extractionWindowHours: claudePro.extractionWindowHours ?? 24,
    minStandbyWeight: claudePro.minStandbyWeight ?? 10,
    weightMinDwellSec: claudePro.weightMinDwellSec ?? 600,
    providerModes,
  };
}

/** Auto-adjust dependent thresholds so simple Drain / Hard-stop edits always pass validation. */
function withSafeBurnBounds(draft: PolicyDraft, nextDrain: number, nextHardStop: number): PolicyDraft {
  const hardStop = Math.max(1, Math.min(40, Math.round(nextHardStop)));
  const drain = Math.max(hardStop + 3, Math.min(80, Math.round(nextDrain)));
  const hardStopRecovery = Math.min(drain - 1, Math.max(hardStop + 1, hardStop + Math.min(3, Math.floor((drain - hardStop) / 2))));
  const drainRecovery = Math.min(95, drain + 5);
  const urgencyFloor = Math.min(99, drain + 1);
  const terminalFloor = Math.min(urgencyFloor - 1, hardStop + 1);
  return {
    ...draft,
    drainPct: drain,
    drainRecoveryPct: drainRecovery,
    hardStopPct: hardStop,
    hardStopRecoveryPct: hardStopRecovery,
    urgencyFloorPct: urgencyFloor,
    terminalFloorPct: terminalFloor,
  };
}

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
  const [policyData, setPolicyData] = useState<CpaPolicyData | null>(null);
  const [policyDraft, setPolicyDraft] = useState<PolicyDraft | null>(null);
  const [policyDirty, setPolicyDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [allowMode, setAllowMode] = useState<'off' | 'allowlist'>(data.unauthenticatedQuotaRead?.mode ?? 'off');
  const [allowText, setAllowText] = useState((data.unauthenticatedQuotaRead?.allowlist ?? []).join('\n'));
  const [nodeTokens, setNodeTokens] = useState<Array<{ id: string; label: string; createdAt: number; revokedAt: number | null; lastUsedAt: number | null }>>([]);
  const [newTokenLabel, setNewTokenLabel] = useState('');
  const [createdToken, setCreatedToken] = useState<string | null>(null);

  const loadPolicy = () =>
    api
      .cpaPolicy()
      .then((res) => {
        setPolicyData(res);
        setPolicyDraft(draftFromPolicy(res.policy));
        setPolicyDirty(false);
      })
      .catch(() => setPolicyData(null));

  useEffect(() => {
    api.cpaStatus().then(setCpa).catch(() => setCpa(null));
    api.nodeTokens().then((r) => setNodeTokens(r.tokens)).catch(() => {});
    loadPolicy();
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
  const updateDraft = (updater: (cur: PolicyDraft) => PolicyDraft) => {
    setPolicyDraft((cur) => (cur ? updater(cur) : cur));
    setPolicyDirty(true);
  };
  const savePolicy = async () => {
    if (!policyData || !policyDraft) return;
    setBusy(true);
    try {
      const base = policyData.policy;
      const proBlock = {
        ...base.pro,
        rotationStrategy: policyDraft.rotationStrategy,
        drainPct: policyDraft.drainPct,
        drainRecoveryPct: policyDraft.drainRecoveryPct,
        hardStopPct: policyDraft.hardStopPct,
        hardStopRecoveryPct: policyDraft.hardStopRecoveryPct,
        urgencyFloorPct: policyDraft.urgencyFloorPct,
        terminalFloorPct: policyDraft.terminalFloorPct,
        extractionWindowHours: policyDraft.extractionWindowHours,
        minStandbyWeight: policyDraft.minStandbyWeight,
        weightMinDwellSec: policyDraft.weightMinDwellSec,
      };
      const nextRules = base.classificationRules.map((r) =>
        r.pattern.toLowerCase().includes('claude')
          ? { ...r, provider: 'claude', tier: 'pro' as const, managed: true }
          : r
      );
      const linkedList = policyData.linkedProviders?.length ? policyData.linkedProviders : ['claude'];
      const linkedSet = new Set(linkedList);
      const nextProviders: Record<string, Record<string, unknown>> = {};
      for (const [k, v] of Object.entries(base.providers ?? {})) {
        nextProviders[k] = { ...v };
      }
      for (const prov of linkedList) {
        const mode = policyDraft.providerModes[prov] ?? (prov === 'claude' ? 'enforce' : 'shadow');
        nextProviders[prov] = {
          ...(nextProviders[prov] ?? {}),
          mode,
          ...(prov === 'claude' ? { pro: proBlock } : {}),
        };
      }
      for (const safeProv of ['antigravity', 'gemini'] as const) {
        if (!linkedSet.has(safeProv)) {
          nextProviders[safeProv] = {
            ...(nextProviders[safeProv] ?? {}),
            mode: 'shadow',
          };
        }
      }
      await api.updateCpaPolicy({
        intervalSec: policyDraft.intervalSec,
        burnRateMax: policyDraft.burnRateMax,
        pro: proBlock,
        providers: nextProviders,
        classificationRules: nextRules,
      });
      await loadPolicy();
      await reload();
      notify('Routing policy saved and applied.');
    } catch (e) {
      notify(e instanceof Error ? e.message : 'Could not save policy.');
    } finally {
      setBusy(false);
    }
  };
  const remanageAll = async () => {
    setBusy(true);
    try {
      const res = await api.cpaRemanage();
      await loadPolicy();
      await reload();
      notify(`Re-managed ${res.managedCount} account(s).`);
    } catch (e) {
      notify(e instanceof Error ? e.message : 'Could not re-manage accounts.');
    } finally {
      setBusy(false);
    }
  };

  // Enforce needs CLIProxy's weighted-round-robin strategy; otherwise the engine only logs decisions.
  const enforcePaused = data.overview?.mode === 'enforce' && data.overview?.writesBlockedReason === 'strategy';
  const linkedProviders = policyData?.linkedProviders?.length ? policyData.linkedProviders : ['claude'];
  const masterMode = (cpa?.routingMode ?? policyData?.effectiveMode ?? 'shadow') as 'off' | 'shadow' | 'enforce';
  const masterEnforce = masterMode === 'enforce';
  const activePresetId = policyDraft ? (POLICY_PRESETS.find((p) => p.matches(policyDraft))?.id ?? null) : null;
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

      {cpa?.enabled && policyData && policyDraft && (
        <div className="card" style={{ marginBottom: 16 }}>
          <div className="section-head">
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <h2>CLIProxy Routing Policy</h2>
                <span className="badge b-readonly">CLIProxy only</span>
              </div>
              <span className="muted small">
                Choose a preset or adjust drain / hard-stop percentages directly — saved to <code>watermark-policy.yaml</code> and applied immediately.
              </span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <div className="seg-group" role="group" aria-label="FQD routing mode" title={ROUTING_MODE_TIP}>
                <button
                  type="button"
                  className={masterMode === 'off' ? 'on' : ''}
                  disabled={busy}
                  onClick={() => changeRoutingMode('off')}
                >
                  Off
                </button>
                <button
                  type="button"
                  className={masterMode === 'shadow' ? 'on' : ''}
                  disabled={busy}
                  onClick={() => changeRoutingMode('shadow')}
                >
                  Observe
                </button>
                <button
                  type="button"
                  className={masterMode === 'enforce' ? 'on' : ''}
                  disabled={busy}
                  onClick={() => changeRoutingMode('enforce')}
                >
                  Enforce
                </button>
              </div>
              {enforcePaused && <span className="muted small">(paused)</span>}
              <button
                type="button"
                className="btn primary"
                disabled={busy || !policyDirty || !policyData.writable}
                onClick={savePolicy}
              >
                {busy ? 'Saving…' : 'Save policy'}
              </button>
            </div>
          </div>

          {policyData.unmanagedAccounts.length > 0 && (
            <div className="banner warn" style={{ margin: '10px 0', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
              <span>
                {policyData.unmanagedAccounts.length} active CLIProxy account(s) are currently <strong>unmanaged</strong> ({policyData.unmanagedAccounts.map((a) => a.name).join(', ')}) and skipped by automatic rotation.
              </span>
              <button type="button" className="btn" disabled={busy} onClick={remanageAll}>
                Re-manage all
              </button>
            </div>
          )}

          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, margin: '10px 0 14px' }}>
            {POLICY_PRESETS.map((preset) => {
              const isActive = activePresetId === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={isActive ? 'btn on' : 'btn'}
                  aria-pressed={isActive}
                  title={preset.desc}
                  disabled={busy}
                  onClick={() => updateDraft((cur) => preset.apply(cur))}
                >
                  {preset.label}
                </button>
              );
            })}
            {!activePresetId && <span className="badge b-tight">Custom</span>}
          </div>

          <div className="grid-auto n2" style={{ gap: 16 }}>
            <div>
              <div style={{ marginBottom: 8 }}><strong>Burn Thresholds</strong></div>
              <div className="kv">
                <span className="muted has-tip" title="Slows an account down to weight 1 when remaining quota drops below this percentage. Recovery and urgency floors adjust automatically.">
                  Drain below (%)
                </span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                  <input
                    type="range"
                    aria-label="Drain below percent"
                    min={Math.max(4, policyDraft.hardStopPct + 3)}
                    max={60}
                    value={policyDraft.drainPct}
                    disabled={busy}
                    onChange={(e) => updateDraft((cur) => withSafeBurnBounds(cur, Number(e.target.value), cur.hardStopPct))}
                  />
                  <strong style={{ minWidth: 38, textAlign: 'right' }}>{policyDraft.drainPct}%</strong>
                </span>
              </div>
              <div className="kv">
                <span className="muted has-tip" title="Stops routing to an account (weight 0) before hitting upstream 429 rate limits. 5% is recommended for ban safety.">
                  Hard stop below (%)
                </span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                  <input
                    type="range"
                    aria-label="Hard stop below percent"
                    min={2}
                    max={Math.min(30, policyDraft.drainPct - 3)}
                    value={policyDraft.hardStopPct}
                    disabled={busy}
                    onChange={(e) => updateDraft((cur) => withSafeBurnBounds(cur, cur.drainPct, Number(e.target.value)))}
                  />
                  <strong style={{ minWidth: 38, textAlign: 'right' }}>{policyDraft.hardStopPct}%</strong>
                </span>
              </div>
            </div>

            <div>
              <div style={{ marginBottom: 6 }}><strong>Providers to enforce</strong></div>
              {!masterEnforce && (
                <div className="muted small" style={{ marginBottom: 6 }}>
                  Observing only — no weights written
                </div>
              )}
              {linkedProviders.map((prov) => {
                const label = prov === 'deepseek' ? 'DeepSeek' : prov.charAt(0).toUpperCase() + prov.slice(1);
                const checked = (policyDraft.providerModes[prov] ?? (prov === 'claude' ? 'enforce' : 'shadow')) === 'enforce';
                return (
                  <label
                    key={prov}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      padding: '3px 0',
                      opacity: masterEnforce ? 1 : 0.5,
                      cursor: masterEnforce ? 'pointer' : 'not-allowed',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={busy || !masterEnforce}
                      onChange={(e) =>
                        updateDraft((cur) => ({
                          ...cur,
                          providerModes: {
                            ...cur.providerModes,
                            [prov]: e.target.checked ? 'enforce' : 'shadow',
                          },
                        }))
                      }
                    />
                    <span>{label}</span>
                  </label>
                );
              })}
            </div>
          </div>

          <div className="muted small" style={{ marginTop: 10 }}>
            {policyDraft.rotationStrategy === 'burn_urgency' ? 'Rotates by weekly reset urgency' : 'Balanced even rotation'}
            {' · '}
            Drains ≤ {policyDraft.drainPct}%
            {' · '}
            Stops ≤ {policyDraft.hardStopPct}%
            {' · '}
            Checks every {policyDraft.intervalSec % 60 === 0 && policyDraft.intervalSec > 60 ? `${policyDraft.intervalSec / 60}m` : `${policyDraft.intervalSec}s`}
          </div>

          <details style={{ marginTop: 12 }}>
            <summary className="muted small" style={{ cursor: 'pointer' }}>Customize thresholds</summary>
            <div className="grid-auto n3" style={{ gap: 12, marginTop: 10 }}>
              <label className="kv">
                <span className="muted small">Strategy</span>
                <select
                  className="sel"
                  aria-label="Rotation strategy"
                  value={policyDraft.rotationStrategy}
                  disabled={busy}
                  onChange={(e) =>
                    updateDraft((cur) => ({
                      ...cur,
                      rotationStrategy: e.target.value as 'balanced' | 'burn_urgency',
                    }))
                  }
                >
                  <option value="burn_urgency">Token-Maximizing (burn urgency)</option>
                  <option value="balanced">Balanced (even weights)</option>
                </select>
              </label>
              <label className="kv">
                <span className="muted small has-tip" title="Hours before weekly reset when Token-Maximizing gradually lowers the reserve floor to use expiring quota.">
                  Extraction window
                </span>
                <select
                  className="sel"
                  aria-label="Extraction window hours"
                  value={policyDraft.extractionWindowHours}
                  disabled={busy}
                  onChange={(e) => updateDraft((cur) => ({ ...cur, extractionWindowHours: Number(e.target.value) }))}
                >
                  <option value={12}>Last 12 hours</option>
                  <option value={24}>Last 24 hours (recommended)</option>
                  <option value={48}>Last 48 hours</option>
                  <option value={72}>Last 72 hours</option>
                </select>
              </label>
              <label className="kv">
                <span className="muted small has-tip" title="How often FQD evaluates watermark weights. 60s keeps probe traffic conservative.">
                  Check interval
                </span>
                <select
                  className="sel"
                  aria-label="Policy check interval"
                  value={policyDraft.intervalSec}
                  disabled={busy}
                  onChange={(e) => updateDraft((cur) => ({ ...cur, intervalSec: Number(e.target.value) }))}
                >
                  <option value={30}>Every 30 seconds</option>
                  <option value={60}>Every 60 seconds (recommended)</option>
                  <option value={120}>Every 2 minutes</option>
                  <option value={300}>Every 5 minutes</option>
                </select>
              </label>
              <label className="kv">
                <span className="muted small">Drain recovery (%)</span>
                <input
                  type="number"
                  className="inp"
                  style={{ width: 72 }}
                  min={policyDraft.drainPct + 1}
                  max={100}
                  value={policyDraft.drainRecoveryPct}
                  disabled={busy}
                  onChange={(e) => updateDraft((cur) => ({ ...cur, drainRecoveryPct: Number(e.target.value) }))}
                />
              </label>
              <label className="kv">
                <span className="muted small">Hard-stop recovery (%)</span>
                <input
                  type="number"
                  className="inp"
                  style={{ width: 72 }}
                  min={policyDraft.hardStopPct + 1}
                  max={policyDraft.drainPct - 1}
                  value={policyDraft.hardStopRecoveryPct}
                  disabled={busy}
                  onChange={(e) => updateDraft((cur) => ({ ...cur, hardStopRecoveryPct: Number(e.target.value) }))}
                />
              </label>
              <label className="kv">
                <span className="muted small">Urgency floor (%)</span>
                <input
                  type="number"
                  className="inp"
                  style={{ width: 72 }}
                  min={policyDraft.drainPct + 1}
                  max={100}
                  value={policyDraft.urgencyFloorPct}
                  disabled={busy}
                  onChange={(e) => updateDraft((cur) => ({ ...cur, urgencyFloorPct: Number(e.target.value) }))}
                />
              </label>
              <label className="kv">
                <span className="muted small">Terminal floor (%)</span>
                <input
                  type="number"
                  className="inp"
                  style={{ width: 72 }}
                  min={policyDraft.hardStopPct + 1}
                  max={policyDraft.urgencyFloorPct - 1}
                  value={policyDraft.terminalFloorPct}
                  disabled={busy}
                  onChange={(e) => updateDraft((cur) => ({ ...cur, terminalFloorPct: Number(e.target.value) }))}
                />
              </label>
              <label className="kv">
                <span className="muted small">Weight dwell (sec)</span>
                <input
                  type="number"
                  className="inp"
                  style={{ width: 82 }}
                  min={0}
                  max={3600}
                  value={policyDraft.weightMinDwellSec}
                  disabled={busy}
                  onChange={(e) => updateDraft((cur) => ({ ...cur, weightMinDwellSec: Number(e.target.value) }))}
                />
              </label>
              <label className="kv">
                <span className="muted small">Min standby weight</span>
                <input
                  type="number"
                  className="inp"
                  style={{ width: 72 }}
                  min={2}
                  max={100}
                  value={policyDraft.minStandbyWeight}
                  disabled={busy}
                  onChange={(e) => updateDraft((cur) => ({ ...cur, minStandbyWeight: Number(e.target.value) }))}
                />
              </label>
            </div>
          </details>
        </div>
      )}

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
