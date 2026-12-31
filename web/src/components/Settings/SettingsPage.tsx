import React, { useEffect, useState } from 'react';
import { api } from '../../api';
import { href, type Route } from '../../route';
import { type PanelData } from '../common/bits';

type CpaStatus = Awaited<ReturnType<typeof api.cpaStatus>>;
type CpaPolicyData = Awaited<ReturnType<typeof api.cpaPolicy>>;
type ServiceKey = 'cliproxy' | 'litellm' | 'linux' | 'telegram';
type RotationStrategy = 'balanced' | 'burn_urgency' | 'drain_one';

interface PolicyDraft {
  intervalSec: number;
  burnRateMax: number;
  rotationStrategy: RotationStrategy;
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
  badge?: string;
  desc: string;
  apply: (cur: PolicyDraft) => PolicyDraft;
  matches: (draft: PolicyDraft) => boolean;
}> = [
  {
    id: 'drain_one',
    label: 'Drain One at a Time',
    badge: 'Recommended',
    desc: 'Focuses on #1 (soonest weekly reset). New sessions & subagents spill to #2 at ≤ 20%; active session finishes to 0% for cache hits.',
    apply: (cur) => ({
      ...cur,
      intervalSec: 60,
      burnRateMax: 15,
      rotationStrategy: 'drain_one',
      drainPct: 20,
      drainRecoveryPct: 25,
      hardStopPct: 0,
      hardStopRecoveryPct: 3,
      urgencyFloorPct: 21,
      terminalFloorPct: 1,
      extractionWindowHours: 24,
      minStandbyWeight: 1,
      weightMinDwellSec: 600,
    }),
    matches: (d) =>
      d.intervalSec === 60 &&
      d.rotationStrategy === 'drain_one' &&
      d.drainPct === 20 &&
      d.hardStopPct === 0 &&
      d.minStandbyWeight === 1 &&
      d.weightMinDwellSec === 600,
  },
  {
    id: 'spread_urgency',
    label: 'Spread by Urgency',
    desc: 'Shares traffic across all healthy accounts weighted by weekly reset urgency · Drain ≤ 20% · Stop ≤ 5%.',
    apply: (cur) => ({
      ...cur,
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
    }),
    matches: (d) =>
      d.intervalSec === 60 &&
      d.rotationStrategy === 'burn_urgency' &&
      d.drainPct === 20 &&
      d.hardStopPct === 5 &&
      d.minStandbyWeight === 10 &&
      d.weightMinDwellSec === 600,
  },
  {
    id: 'balanced',
    label: 'Balanced',
    desc: 'Even round-robin across all healthy accounts · Drain ≤ 20% · Stop ≤ 5%.',
    apply: (cur) => ({
      ...cur,
      intervalSec: 60,
      burnRateMax: 15,
      rotationStrategy: 'balanced',
      drainPct: 20,
      drainRecoveryPct: 25,
      hardStopPct: 5,
      hardStopRecoveryPct: 8,
      urgencyFloorPct: 21,
      terminalFloorPct: 6,
      extractionWindowHours: 24,
      minStandbyWeight: 10,
      weightMinDwellSec: 600,
    }),
    matches: (d) =>
      d.intervalSec === 60 &&
      d.rotationStrategy === 'balanced' &&
      d.drainPct === 20 &&
      d.hardStopPct === 5 &&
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
  const hardStop = Math.max(0, Math.min(40, Math.round(nextHardStop)));
  const drain = Math.max(hardStop + 3, Math.min(80, Math.round(nextDrain)));
  const hardStopRecovery =
    hardStop === 0
      ? Math.min(drain - 1, Math.max(2, 3))
      : Math.min(drain - 1, Math.max(hardStop + 1, hardStop + Math.min(3, Math.floor((drain - hardStop) / 2))));
  const drainRecovery = Math.min(95, drain + 5);
  const urgencyFloor = Math.min(99, drain + 1);
  const terminalFloor = hardStop === 0 ? 1 : Math.min(urgencyFloor - 1, hardStop + 1);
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

function normalizeProvider(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower === 'chatgpt') return 'codex';
  if (lower === 'agy') return 'antigravity';
  return lower;
}

const ROUTING_MODE_TIP =
  'Defaults to CPA_ROUTING_MODE (or policy.yaml). Toggling here overrides it at runtime and persists in SQLite. Use enforce for automatic cooldown/drain; observe (shadow) logs decisions only; off disables routing.';

/** System status, CLIProxy routing policy, quota sync & data retention, and remote machine access. */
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
  const [openSvc, setOpenSvc] = useState<ServiceKey | null>(() => {
    if (focus === 'cliproxy') return 'cliproxy';
    if (focus === 'litellm') return 'litellm';
    if (focus === 'local_push') return 'linux';
    return null;
  });
  const [allowMode, setAllowMode] = useState<'off' | 'allowlist'>(data.unauthenticatedQuotaRead?.mode ?? 'off');
  const [allowText, setAllowText] = useState((data.unauthenticatedQuotaRead?.allowlist ?? []).join('\n'));
  const [nodeTokens, setNodeTokens] = useState<
    Array<{ id: string; label: string; createdAt: number; revokedAt: number | null; lastUsedAt: number | null }>
  >([]);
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
  useEffect(() => {
    if (focus === 'cliproxy') setOpenSvc('cliproxy');
    else if (focus === 'litellm') setOpenSvc('litellm');
    else if (focus === 'local_push') setOpenSvc('linux');
  }, [focus]);

  const ring = (k: string): React.CSSProperties =>
    focus === k ? { borderColor: 'var(--accent)', boxShadow: '0 0 0 3px var(--accent-soft)' } : {};

  const litellm = data.telemetry ? data.telemetry.global.providers.litellm : null;
  const localAccounts = data.accounts.filter((a) => a.readOnly);
  const localHosts = Array.from(new Set(localAccounts.map((a) => a.linuxHost).filter(Boolean) as string[]));

  const cpaStatusInfo = !cpa
    ? { label: 'Unknown', color: 'var(--warn)' }
    : !cpa.enabled
      ? { label: 'Off', color: 'var(--muted)' }
      : cpa.lastDiscoveryOk
        ? { label: 'Connected', color: 'var(--ok)' }
        : { label: 'Unreachable', color: 'var(--bad)' };
  const liteStatusInfo =
    litellm === null
      ? { label: 'Unknown', color: 'var(--warn)' }
      : litellm
        ? { label: 'Connected', color: 'var(--ok)' }
        : { label: 'Off', color: 'var(--muted)' };
  const linuxStatusInfo = data.localIngest
    ? {
        label:
          localAccounts.length > 0
            ? `${localAccounts.length} acct${localAccounts.length === 1 ? '' : 's'}`
            : 'Enabled',
        color: 'var(--ok)',
      }
    : { label: 'Off', color: 'var(--muted)' };
  const telegramStatusInfo = data.telegram
    ? { label: 'Configured', color: 'var(--ok)' }
    : { label: 'Off', color: 'var(--muted)' };

  const toggleSvc = (key: ServiceKey) => setOpenSvc((cur) => (cur === key ? null : key));

  const changeInterval = async (min: number) => {
    setBusy(true);
    try {
      await api.setInterval(min);
      await reload();
    } catch (e) {
      notify(e instanceof Error ? e.message : 'Could not change polling interval.');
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
  const linkedAccountCounts = new Map<string, number>();
  for (const acc of data.accounts) {
    if (!acc.cpaLinked || !acc.isActive) continue;
    const prov = normalizeProvider(acc.providerType);
    linkedAccountCounts.set(prov, (linkedAccountCounts.get(prov) ?? 0) + 1);
  }
  const masterMode = (cpa?.routingMode ?? policyData?.effectiveMode ?? 'shadow') as 'off' | 'shadow' | 'enforce';
  const masterEnforce = masterMode === 'enforce';
  const masterBadge =
    masterMode === 'enforce'
      ? { cls: enforcePaused ? 'b-tight' : 'b-healthy', text: enforcePaused ? 'Enforcing (paused)' : 'Enforcing' }
      : masterMode === 'off'
        ? { cls: 'b-readonly', text: 'Routing off' }
        : { cls: 'b-readonly', text: 'Observing only' };
  const activePresetId = policyDraft ? (POLICY_PRESETS.find((p) => p.matches(policyDraft))?.id ?? null) : null;

  return (
    <>
      {focus && (
        <div className="context">
          <a className="link" href={href('overview')}>Back to Overview</a>
        </div>
      )}

      {/* 1. COMPACT SYSTEM STATUS BAR */}
      <section className="card section">
        <div className="section-head">
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
            <h2>System Status</h2>
            <span className="muted small">Click any service for connection details</span>
          </div>
          <span className="muted small">Configured via server env</span>
        </div>

        <div className="svc-grid">
          <button
            type="button"
            className={`svc-pill${openSvc === 'cliproxy' ? ' open' : ''}`}
            style={ring('cliproxy')}
            aria-expanded={openSvc === 'cliproxy'}
            onClick={() => toggleSvc('cliproxy')}
          >
            <div className="svc-pill-head">
              <span className="svc-pill-name">CLIProxy</span>
              <span className="svc-pill-status" style={{ color: cpaStatusInfo.color }}>
                <i />{cpaStatusInfo.label}
              </span>
            </div>
            <div className="svc-pill-sub">
              {cpa?.enabled ? (data.overview?.routingStrategy ?? 'Connected') : 'Not configured'}
            </div>
          </button>

          <button
            type="button"
            className={`svc-pill${openSvc === 'litellm' ? ' open' : ''}`}
            style={ring('litellm')}
            aria-expanded={openSvc === 'litellm'}
            onClick={() => toggleSvc('litellm')}
          >
            <div className="svc-pill-head">
              <span className="svc-pill-name">LiteLLM</span>
              <span className="svc-pill-status" style={{ color: liteStatusInfo.color }}>
                <i />{liteStatusInfo.label}
              </span>
            </div>
            <div className="svc-pill-sub">
              {data.gateways.litellmUrl ? 'Spend & alias telemetry' : 'Not configured'}
            </div>
          </button>

          <button
            type="button"
            className={`svc-pill${openSvc === 'linux' ? ' open' : ''}`}
            style={ring('local_push')}
            aria-expanded={openSvc === 'linux'}
            onClick={() => toggleSvc('linux')}
          >
            <div className="svc-pill-head">
              <span className="svc-pill-name">Local Linux</span>
              <span className="svc-pill-status" style={{ color: linuxStatusInfo.color }}>
                <i />{linuxStatusInfo.label}
              </span>
            </div>
            <div className="svc-pill-sub">
              {data.localIngest
                ? `${localHosts.length} reporting host${localHosts.length === 1 ? '' : 's'}`
                : 'Not configured'}
            </div>
          </button>

          <button
            type="button"
            className={`svc-pill${openSvc === 'telegram' ? ' open' : ''}`}
            aria-expanded={openSvc === 'telegram'}
            onClick={() => toggleSvc('telegram')}
          >
            <div className="svc-pill-head">
              <span className="svc-pill-name">Telegram</span>
              <span className="svc-pill-status" style={{ color: telegramStatusInfo.color }}>
                <i />{telegramStatusInfo.label}
              </span>
            </div>
            <div className="svc-pill-sub">
              {data.telegram ? 'Low-quota & re-login alerts' : 'Not configured'}
            </div>
          </button>
        </div>

        {openSvc && (
          <div className="svc-detail">
            {openSvc === 'cliproxy' && (
              cpa?.enabled ? (
                <span>
                  URL: <code>{data.gateways.cliproxyUrl ?? '-'}</code>
                  {' · '}
                  Strategy: <code>{data.overview?.routingStrategy ?? '-'}</code>
                  {' · '}
                  Last sync: {cpa.lastDiscoveryAt ? new Date(cpa.lastDiscoveryAt).toLocaleString() : 'never'}
                </span>
              ) : (
                <span>
                  Set <code>CPA_BASE_URL</code> and <code>CPA_MANAGEMENT_KEY</code> in the server environment.
                </span>
              )
            )}
            {openSvc === 'litellm' && (
              data.gateways.litellmUrl ? (
                <span>
                  URL: <code>{data.gateways.litellmUrl}</code> · Read-only spend &amp; alias telemetry
                </span>
              ) : (
                <span>
                  Set <code>LITELLM_URL</code> and <code>LITELLM_KEY</code> in the server environment.
                </span>
              )
            )}
            {openSvc === 'linux' && (
              data.localIngest ? (
                <span>
                  <code>LOCAL_INGEST_TOKEN</code> enabled · {localAccounts.length} local Antigravity account(s) reporting from{' '}
                  {localHosts.length} host(s){localHosts.length > 0 ? ` (${localHosts.join(', ')})` : ''}
                </span>
              ) : (
                <span>
                  Set <code>LOCAL_INGEST_TOKEN</code> in the server environment to enable scoped push ingest.
                </span>
              )
            )}
            {openSvc === 'telegram' && (
              data.telegram ? (
                <>
                  <span>Low-quota, reset and re-login alerts are active.</span>
                  <button type="button" className="btn" onClick={sendTest}>
                    Send test message
                  </button>
                </>
              ) : (
                <span>
                  Set <code>TELEGRAM_BOT_TOKEN</code> and <code>TELEGRAM_CHAT_ID</code> in the server environment to enable low-quota and re-login alerts.
                </span>
              )
            )}
          </div>
        )}

        {enforcePaused && (
          <div className="banner warn" style={{ marginTop: 12, marginBottom: 0, display: 'block' }}>
            Enforce is paused: CLIProxy's routing strategy is <code>{data.overview?.routingStrategy}</code>. Set{' '}
            <code>routing.strategy: weighted-round-robin</code> in CLIProxy's <code>config.yaml</code> so FQD can drain
            and disable accounts. Until then FQD only logs what it would do.
          </div>
        )}
      </section>

      {/* 2. CLIPROXY ROUTING */}
      {cpa?.enabled && policyData && policyDraft && (
        <section className="card section">
          <div className="section-head">
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <h2>CLIProxy Routing</h2>
                <span className={`badge ${masterBadge.cls}`}>{masterBadge.text}</span>
              </div>
              <div className="muted small" style={{ marginTop: 3 }}>
                Steers traffic across your CLIProxy pool while preserving prompt cache hits on active sessions.
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <div className="seg-group" role="group" aria-label="CLIProxy routing mode" title={ROUTING_MODE_TIP}>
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
            <div className="banner warn" style={{ margin: '10px 0' }}>
              <span>
                {policyData.unmanagedAccounts.length} active CLIProxy account(s) are currently <strong>unmanaged</strong> (
                {policyData.unmanagedAccounts.map((a) => a.name).join(', ')}) and skipped by automatic rotation.
              </span>
              <button type="button" className="btn" disabled={busy} onClick={remanageAll}>
                Re-manage all
              </button>
            </div>
          )}

          <div>
            <div className="muted small" style={{ fontWeight: 600 }}>Routing Strategy Preset</div>
            <div className="preset-grid">
              {POLICY_PRESETS.map((preset) => {
                const isActive = activePresetId === preset.id;
                const tagText = isActive ? (preset.badge ?? 'Active') : preset.badge;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    className={`preset-card${isActive ? ' on' : ''}`}
                    aria-pressed={isActive}
                    disabled={busy}
                    onClick={() => updateDraft((cur) => preset.apply(cur))}
                  >
                    <div className="preset-card-head">
                      <span className="preset-card-title">{preset.label}</span>
                      {tagText && (
                        <span
                          className="preset-card-tag"
                          style={isActive ? undefined : { color: 'var(--muted)' }}
                        >
                          {tagText}
                        </span>
                      )}
                    </div>
                    <p className="preset-card-desc">{preset.desc}</p>
                  </button>
                );
              })}
            </div>
          </div>

          {policyDraft.rotationStrategy === 'drain_one' && (
            <div className="flow-strip">
              <strong>How it routes:</strong>
              <span className="muted">
                ① <strong>Primary (#1)</strong> gets <code>W=100</code>
              </span>
              <span className="muted">
                → ② At <strong>≤ {policyDraft.drainPct}%</strong>, new sessions/subagents spill to <strong>#2</strong> (
                <code>W=100</code>) while #1 keeps its cache
              </span>
              <span className="muted">
                → ③ #1 runs to <strong>{policyDraft.hardStopPct}%</strong>
              </span>
            </div>
          )}

          <div className="routing-split">
            <div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
                <strong style={{ fontSize: 13 }}>Spillover &amp; Cutoff Thresholds</strong>
                {!activePresetId && <span className="badge b-tight">Custom</span>}
              </div>

              <div className="slider-field">
                <div className="slider-label">
                  <span
                    className="muted has-tip"
                    title="Moves an account to drain weight when remaining quota drops below this percentage. New sessions and subagents spill to #2."
                  >
                    Spill new sessions / subagents to #2 below
                  </span>
                  <strong style={{ fontVariantNumeric: 'tabular-nums' }}>{policyDraft.drainPct}%</strong>
                </div>
                <input
                  type="range"
                  className="slider-input"
                  aria-label="Spill new sessions or subagents to #2 below percent"
                  min={Math.max(5, policyDraft.hardStopPct + 3)}
                  max={Math.max(50, policyDraft.drainPct)}
                  value={policyDraft.drainPct}
                  disabled={busy}
                  onChange={(e) =>
                    updateDraft((cur) => withSafeBurnBounds(cur, Number(e.target.value), cur.hardStopPct))
                  }
                />
              </div>

              <div className="slider-field">
                <div className="slider-label">
                  <span
                    className="muted has-tip"
                    title="Stops routing to an account (weight 0) below this percentage. At 0%, active sessions finish without breaking prompt cache."
                  >
                    Hard-stop active session below
                  </span>
                  <strong style={{ fontVariantNumeric: 'tabular-nums' }}>
                    {policyDraft.hardStopPct === 0 ? '0% (finish session)' : `${policyDraft.hardStopPct}%`}
                  </strong>
                </div>
                <input
                  type="range"
                  className="slider-input"
                  aria-label="Hard-stop active session below percent"
                  min={0}
                  max={Math.min(15, policyDraft.drainPct - 3)}
                  value={policyDraft.hardStopPct}
                  disabled={busy}
                  onChange={(e) =>
                    updateDraft((cur) => withSafeBurnBounds(cur, cur.drainPct, Number(e.target.value)))
                  }
                />
                <div className="muted small">
                  {policyDraft.hardStopPct === 0
                    ? "At 0%, #1's in-flight session finishes without breaking prompt cache; CLIProxy fails over to #2 on exhaustion."
                    : `At ${policyDraft.hardStopPct}%, FQD disables #1 (weight 0) before it reaches 0% to avoid upstream 429s.`}
                </div>
              </div>
            </div>

            <div>
              <div style={{ marginBottom: 6 }}>
                <strong style={{ fontSize: 13 }}>Managed CLIProxy Providers</strong>
              </div>
              <div className="muted small" style={{ marginBottom: 10 }}>
                {masterMode === 'enforce' ? (
                  'Selected providers have their CLIProxy weights actively managed.'
                ) : masterMode === 'off' ? (
                  <>
                    Global mode is <strong>Off</strong> — CLIProxy routing is disabled.
                  </>
                ) : (
                  <>
                    Global mode is <strong>Observe</strong> — FQD logs decisions without changing CLIProxy weights.
                  </>
                )}
              </div>
              {linkedProviders.map((prov) => {
                const label = prov === 'deepseek' ? 'DeepSeek' : prov.charAt(0).toUpperCase() + prov.slice(1);
                const checked = (policyDraft.providerModes[prov] ?? (prov === 'claude' ? 'enforce' : 'shadow')) === 'enforce';
                const count = linkedAccountCounts.get(prov);
                const effLabel = masterMode === 'off' ? 'Off' : masterEnforce && checked ? 'Enforce' : 'Observe';
                return (
                  <label
                    key={prov}
                    className={`provider-row${masterEnforce ? '' : ' muted-row'}`}
                    style={{ cursor: masterEnforce ? 'pointer' : 'not-allowed' }}
                  >
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={busy || !masterEnforce}
                        style={{ accentColor: 'var(--accent)' }}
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
                      <strong>{label}</strong>
                      {typeof count === 'number' && count > 0 && (
                        <span className="muted small">
                          {count} linked account{count === 1 ? '' : 's'}
                        </span>
                      )}
                    </span>
                    <span className="muted small">{effLabel}</span>
                  </label>
                );
              })}
              <div className="muted small" style={{ marginTop: 8 }}>
                Only providers linked in CLIProxy appear here (Local Linux Antigravity accounts are read-only).
              </div>
            </div>
          </div>

          <details style={{ marginTop: 14, paddingTop: 10, borderTop: '1px solid var(--border)' }}>
            <summary className="muted small" style={{ cursor: 'pointer', userSelect: 'none' }}>
              Advanced routing thresholds (strategy, extraction window, dwell time, weight re-evaluation)
            </summary>
            <div className="adv-grid">
              <label className="adv-field">
                <span className="muted">Strategy</span>
                <select
                  className="sel"
                  aria-label="Rotation strategy"
                  value={policyDraft.rotationStrategy}
                  disabled={busy}
                  onChange={(e) =>
                    updateDraft((cur) => ({
                      ...cur,
                      rotationStrategy: e.target.value as RotationStrategy,
                    }))
                  }
                >
                  <option value="drain_one">Drain One at a Time</option>
                  <option value="burn_urgency">Spread by Urgency (burn_urgency)</option>
                  <option value="balanced">Balanced (even weights)</option>
                </select>
              </label>
              <label className="adv-field">
                <span
                  className="muted has-tip"
                  title="Hours before weekly reset when Spread by Urgency gradually lowers the reserve floor to use expiring quota."
                >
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
                  <option value={24}>Last 24 hours</option>
                  <option value={48}>Last 48 hours</option>
                  <option value={72}>Last 72 hours</option>
                </select>
              </label>
              <label className="adv-field">
                <span
                  className="muted has-tip"
                  title="How often FQD evaluates watermark weights. 60s keeps probe traffic conservative."
                >
                  Weight re-evaluation
                </span>
                <select
                  className="sel"
                  aria-label="Policy check interval"
                  value={policyDraft.intervalSec}
                  disabled={busy}
                  onChange={(e) => updateDraft((cur) => ({ ...cur, intervalSec: Number(e.target.value) }))}
                >
                  <option value={30}>Every 30 sec</option>
                  <option value={60}>Every 60 sec</option>
                  <option value={120}>Every 2 min</option>
                  <option value={300}>Every 5 min</option>
                </select>
              </label>
              <label className="adv-field">
                <span className="muted">Primary dwell (sec)</span>
                <input
                  type="number"
                  className="inp"
                  min={0}
                  max={3600}
                  value={policyDraft.weightMinDwellSec}
                  disabled={busy}
                  onChange={(e) => updateDraft((cur) => ({ ...cur, weightMinDwellSec: Number(e.target.value) }))}
                />
              </label>
              <label className="adv-field">
                <span className="muted">Standby weight</span>
                <input
                  type="number"
                  className="inp"
                  min={1}
                  max={100}
                  value={policyDraft.minStandbyWeight}
                  disabled={busy}
                  onChange={(e) => updateDraft((cur) => ({ ...cur, minStandbyWeight: Number(e.target.value) }))}
                />
              </label>
              <label className="adv-field">
                <span className="muted">Drain recovery (%)</span>
                <input
                  type="number"
                  className="inp"
                  min={policyDraft.drainPct + 1}
                  max={100}
                  value={policyDraft.drainRecoveryPct}
                  disabled={busy}
                  onChange={(e) => updateDraft((cur) => ({ ...cur, drainRecoveryPct: Number(e.target.value) }))}
                />
              </label>
              <label className="adv-field">
                <span className="muted">Hard-stop recovery (%)</span>
                <input
                  type="number"
                  className="inp"
                  min={policyDraft.hardStopPct + 1}
                  max={policyDraft.drainPct - 1}
                  value={policyDraft.hardStopRecoveryPct}
                  disabled={busy}
                  onChange={(e) => updateDraft((cur) => ({ ...cur, hardStopRecoveryPct: Number(e.target.value) }))}
                />
              </label>
              <label className="adv-field">
                <span className="muted">Urgency floor (%)</span>
                <input
                  type="number"
                  className="inp"
                  min={policyDraft.drainPct + 1}
                  max={100}
                  value={policyDraft.urgencyFloorPct}
                  disabled={busy}
                  onChange={(e) => updateDraft((cur) => ({ ...cur, urgencyFloorPct: Number(e.target.value) }))}
                />
              </label>
              <label className="adv-field">
                <span className="muted">Terminal floor (%)</span>
                <input
                  type="number"
                  className="inp"
                  min={policyDraft.hardStopPct + 1}
                  max={policyDraft.urgencyFloorPct - 1}
                  value={policyDraft.terminalFloorPct}
                  disabled={busy}
                  onChange={(e) => updateDraft((cur) => ({ ...cur, terminalFloorPct: Number(e.target.value) }))}
                />
              </label>
            </div>
          </details>
        </section>
      )}

      {/* 3 & 4. BOTTOM ROW */}
      <div className="grid-auto n2">
        {/* 3. QUOTA SYNC & DATA */}
        <section className="card">
          <div className="section-head" style={{ marginBottom: 4 }}>
            <h2>Quota Sync &amp; Data</h2>
          </div>
          <p className="muted small" style={{ margin: '0 0 12px' }}>
            Controls how often FQD syncs quota via CLIProxy (Local Linux Antigravity accounts push on their own — FQD never polls them).
          </p>

          <div className="pref" style={{ paddingTop: 0 }}>
            <div style={{ flex: 1 }}>
              <strong>CLIProxy quota sync</strong>
              <div className="muted small">
                Syncs active CLIProxy accounts &amp; Linux push debounce. Manual only keeps local <code>.jsonl</code> and CLIProxy logs recording.
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <select
                className="sel"
                aria-label="CLIProxy quota sync interval"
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
              <button type="button" className="btn" onClick={refresh} disabled={syncing}>
                {syncing ? 'Syncing…' : 'Sync now'}
              </button>
            </div>
          </div>

          <div className="pref">
            <div style={{ flex: 1 }}>
              <strong>Skip idle CLIProxy accounts</strong>
              <div className="muted small">
                Only sync accounts with traffic in the last {data.cpaActiveWindowMin ?? 60}m.
                {data.cpaUsageHealthy === false && ' Usage queue inactive — failing open to normal sync.'}
              </div>
            </div>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <input
                type="checkbox"
                checked={data.cpaActiveOnlyPolling ?? true}
                disabled={busy}
                style={{ accentColor: 'var(--accent)' }}
                onChange={async (e) => {
                  setBusy(true);
                  try {
                    await api.updateSettings({ cpaActiveOnlyPolling: e.target.checked });
                    await reload();
                    notify(`Skip idle CLIProxy accounts ${e.target.checked ? 'enabled' : 'disabled'}.`);
                  } catch (err) {
                    notify(err instanceof Error ? err.message : 'Could not update setting.');
                  } finally {
                    setBusy(false);
                  }
                }}
              />
              <span>{data.cpaActiveOnlyPolling ?? true ? 'Enabled' : 'Disabled'}</span>
            </label>
          </div>

          <div className="pref" style={{ borderBottom: 'none', paddingBottom: 0 }}>
            <div style={{ flex: 1 }}>
              <strong>Cycle history retention</strong>
              <div className="muted small">Completed 5h/7d cycles &amp; daily summaries (raw logs kept 30d in SQLite)</div>
            </div>
            <select
              className="sel"
              aria-label="Cycle history retention"
              value={data.usageWindowRetentionDays ?? 180}
              disabled={busy}
              onChange={async (e) => {
                const days = Number(e.target.value);
                setBusy(true);
                try {
                  await api.setUsageWindowRetentionDays(days);
                  await reload();
                  notify(`Cycle history retention set to ${days} days.`);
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
        </section>

        {/* 4. REMOTE MACHINES & AGENT API */}
        <section className="card">
          <div className="section-head" style={{ marginBottom: 4 }}>
            <h2>Remote Machines &amp; Agent API</h2>
          </div>
          <p className="muted small" style={{ margin: '0 0 12px' }}>
            Let other dev machines or coding agents on your LAN check which account has quota and push local usage.
          </p>

          <div className="pref" style={{ paddingTop: 0, borderBottom: 'none' }}>
            <div style={{ flex: 1 }}>
              <strong>Trusted LAN IPs (no token needed)</strong>
              <div className="muted small">
                Read-only quota lookups (<code>/api/quota</code>, <code>/api/quota/recommend</code>) and advisory{' '}
                <code>/api/quota/report-error</code> from listed IPs/CIDRs.
              </div>
            </div>
            <select
              className="sel"
              aria-label="Trusted LAN IPs mode"
              value={allowMode}
              disabled={busy}
              onChange={(e) => setAllowMode(e.target.value as 'off' | 'allowlist')}
            >
              <option value="off">Off (Token required)</option>
              <option value="allowlist">IP Allowlist</option>
            </select>
          </div>

          {allowMode === 'allowlist' && (
            <div style={{ marginBottom: 8 }}>
              <textarea
                rows={2}
                className="inp"
                style={{ width: '100%', fontFamily: 'ui-monospace, Consolas, monospace' }}
                placeholder="One IP or CIDR per line (e.g. 192.0.2.10)"
                value={allowText}
                onChange={(e) => setAllowText(e.target.value)}
              />
            </div>
          )}

          <div>
            <button
              type="button"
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
                  notify('Trusted LAN IP allowlist saved.');
                } catch (err) {
                  notify(err instanceof Error ? err.message : 'Invalid IP/CIDR entry');
                } finally {
                  setBusy(false);
                }
              }}
            >
              Save allowlist
            </button>
          </div>

          <div style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--border)' }}>
            <strong>Machine tokens</strong>
            <div className="muted small" style={{ marginBottom: 8 }}>
              Scoped tokens for non-allowlisted machines (quota reads, local usage/quota push, and advisory error reporting).
            </div>
            <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
              <input
                className="inp"
                style={{ flex: 1 }}
                placeholder="Machine label (e.g. dev-host-01)"
                value={newTokenLabel}
                onChange={(e) => setNewTokenLabel(e.target.value)}
              />
              <button
                type="button"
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
                  } catch (err) {
                    notify(err instanceof Error ? err.message : 'Could not create token.');
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Create token
              </button>
            </div>
            {createdToken && (
              <div style={{ padding: 8, marginBottom: 8, background: 'var(--inset)', border: '1px solid var(--border)', borderRadius: 6 }}>
                <div className="muted small">Copy this token now — it will not be shown again:</div>
                <code style={{ wordBreak: 'break-all' }}>{createdToken}</code>
              </div>
            )}
            {nodeTokens
              .filter((t) => !t.revokedAt)
              .map((t) => (
                <div key={t.id} className="kv" style={{ alignItems: 'center' }}>
                  <span>
                    <strong>{t.label}</strong>
                  </span>
                  <button
                    type="button"
                    className="btn danger"
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      try {
                        await api.revokeNodeToken(t.id);
                        const list = await api.nodeTokens();
                        setNodeTokens(list.tokens);
                        notify(`Revoked token ${t.label}`);
                      } catch (err) {
                        notify(err instanceof Error ? err.message : 'Could not revoke token.');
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
        </section>
      </div>
    </>
  );
};
