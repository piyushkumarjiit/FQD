import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { WatermarkFleetOverview } from '../../server/src/cpaWatermarkTypes';
import type { TelemetryResponse } from '../../src/services/telemetryService';
import { DEFAULT_STATUS_LEVELS } from '../../src/constants/statusLevels';
import { api, ApiError, type Account } from './api';
import { href, go, useRoute } from './route';
import { isInsecurePage } from './session';
import { CloseIcon, NavIcon, statusOf, type PanelData } from './components/common/bits';
import { Overview } from './components/Overview/Overview';
import { AccountsPage } from './components/Accounts/AccountsPage';
import { UsagePage } from './components/Usage/UsagePage';
import { SettingsPage } from './components/Settings/SettingsPage';
import { AccountPanel } from './components/AccountPanel/AccountPanel';
import { AddAccount } from './components/Add/AddAccount';

const TABS: Array<[string, string]> = [
  ['overview', 'Overview'],
  ['accounts', 'Accounts'],
  ['usage', 'Usage'],
  ['settings', 'Settings'],
];

interface StateResponse {
  accounts: Account[]; // Loaded fleet accounts
  intervalMin: number;
  pollingMode?: 'auto' | 'manual';
  cpaActiveOnlyPolling?: boolean;
  cpaActiveWindowMin?: number;
  cpaUsageHealthy?: boolean;
  unauthenticatedQuotaRead?: { mode: 'off' | 'allowlist'; allowlist: string[] };
  localIngest?: boolean;
  gateways?: { cliproxyUrl: string | null; litellmUrl: string | null };
}

export function App() {
  const route = useRoute();
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [state, setState] = useState<StateResponse | null>(null);
  const [overview, setOverview] = useState<WatermarkFleetOverview | null>(null);
  const [telemetry, setTelemetry] = useState<TelemetryResponse | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [openId, setOpenId] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null); // Ephemeral status message
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [, setClockTick] = useState(0);
  const loadSeqRef = useRef(0);
  const lastLoadAtRef = useRef(0);
  const notify = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast((t) => (t === msg ? null : t)), 2400);
  }, []);
  const load = useCallback(async () => { // Fetch initial state, overview, and telemetry
      const seq = ++loadSeqRef.current;
      lastLoadAtRef.current = Date.now();
      let res: StateResponse;
      try {
          res = await api.state();
      } catch (err) {
          if (seq !== loadSeqRef.current) return;
          if (err instanceof ApiError && err.status === 401) {
              setLoadErr(null);
              setAuthed(false);
              return;
          }
          console.error(err);
          setLoadErr(err instanceof Error && err.message ? err.message : 'Unable to reach FQD server.');
          return;
      }
      if (seq !== loadSeqRef.current) return;
      setLoadErr(null);
      setState(res); setAuthed(true);
      const [ov, tel] = await Promise.allSettled([api.cpaOverview(), api.telemetry()]);
      if (seq !== loadSeqRef.current) return;
      if (ov.status === 'fulfilled') setOverview(ov.value);
      if (tel.status === 'fulfilled') setTelemetry(tel.value);
  }, []);
  useEffect(() => { // Load on mount and listen for 401 events
      void load();
      const onUnauthorized = () => setAuthed(false);
      window.addEventListener('alt:unauthorized', onUnauthorized);
      return () => {
          window.removeEventListener('alt:unauthorized', onUnauthorized);
      };
  }, [load]); // end mount effect
  // Silent visibility-aware auto-refresh of local state + 30s relative timestamp ticker
  useEffect(() => {
    if (!authed) return;
    const poll = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void load();
      }
    }, 60_000);
    const tick = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        setClockTick((n) => n + 1);
      }
    }, 30_000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        setClockTick((n) => n + 1);
        if (Date.now() - lastLoadAtRef.current >= 10_000) {
          void load();
        }
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(poll);
      window.clearInterval(tick);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [authed, load]);
  // Reloads the dashboard on user request; background provider polling is server-driven.
  const refresh = async () => {
      setSyncing(true);
      let succeeded = false;
      try {
          await api.refreshAll();
          await load();
          succeeded = true;
      } catch (err) {
          notify(err instanceof Error ? err.message : 'Refresh failed');
      } finally {
          setSyncing(false);
      }
      if (succeeded) {
          setRefreshKey((k) => k + 1);
          notify('Refreshed');
      }
  }; // end refresh
  // Clear client session state on sign-out
  const signOut = async () => {
    try {
      await api.logout();
    } finally {
      setAuthed(false);
      setState(null);
    }
  };

  // Close the account panel whenever the page changes.
  useEffect(() => setOpenId(null), [route.path]);
  if (authed === null) {
    if (loadErr) {
      return (
        <div className="splash">
          <div className="card" style={{ maxWidth: 420, textAlign: 'center', display: 'grid', gap: 12 }}>
            <strong>Unable to connect to FQD</strong>
            <span className="muted small">{loadErr}</span>
            <div>
              <button type="button" className="btn primary" onClick={() => { setLoadErr(null); void load(); }}>
                Retry
              </button>
            </div>
          </div>
        </div>
      );
    }
    return (
      <div className="splash">
        <div className="spinner" />
      </div>
    );
  }
  if (!authed) {
    return <Login onDone={load} />;
  }
  if (!state) {
    return null;
  }
  const data: PanelData = {
    accounts: state.accounts,
    overview,
    telemetry,
    levels: overview?.statusLevels ?? DEFAULT_STATUS_LEVELS,
    gateways: state.gateways ?? { cliproxyUrl: null, litellmUrl: null },
    intervalMin: state.intervalMin,
    pollingMode: state.pollingMode,
    cpaActiveOnlyPolling: state.cpaActiveOnlyPolling,
    cpaActiveWindowMin: state.cpaActiveWindowMin,
    cpaUsageHealthy: state.cpaUsageHealthy,
    unauthenticatedQuotaRead: state.unauthenticatedQuotaRead,
    localIngest: state.localIngest,
  };
  const exhausted = data.accounts.filter((a) => !a.readOnly && statusOf(data, a) === 'exhausted').length;
  const openAccount = (id: string) => setOpenId(id);
  const opened = openId ? data.accounts.find((a) => a.id === openId) : undefined;
  const tab = TABS.some(([k]) => k === route.path) ? route.path : route.path === 'add' ? 'accounts' : 'overview';
  const count = (k: string) => (k === 'accounts' && exhausted > 0 ? <span className="count" title={`${exhausted} exhausted`}>{exhausted}</span> : null);

  const cliproxyOk = Boolean(telemetry?.global.providers.cliproxy);
  const litellmOk = Boolean(telemetry?.global.providers.litellm);
  const localAccounts = data.accounts.filter((a) => a.readOnly);
  const latestPushMs = Math.max(0, ...localAccounts.map((a) => Date.parse(a.lastActiveAt || a.lastSyncAt || '') || 0));
  const localPushActive = Boolean(state.localIngest) && localAccounts.length > 0 && Date.now() - latestPushMs <= 24 * 3600_000;
  const localPushDot = localPushActive ? 'var(--ok)' : state.localIngest ? 'var(--warn)' : 'var(--bad)';
  const localPushTitle = !state.localIngest
    ? 'Local Push: not configured'
    : localAccounts.length === 0
      ? 'Local Push: enabled (no accounts yet)'
      : localPushActive
        ? `Local Push: ${localAccounts.length} accounts (active within 24h)`
        : `Local Push: ${localAccounts.length} accounts (idle >24h)`;
  const gatewayPill = (key: string, label: string, ok: boolean) => (
    <a className="pill" href={href('settings', { focus: key })} title={`${label}: ${ok ? 'connected' : 'not connected'}`} aria-label={`${label} ${ok ? 'connected' : 'not connected'}`}>
      <span className="dot" style={{ background: ok ? 'var(--ok)' : 'var(--bad)' }} />
      {label}
    </a>
  );

  const renderPage = (): React.ReactNode => {
    switch (route.path) {
      case 'accounts':
        return <AccountsPage data={data} route={route} openAccount={openAccount} />;
      case 'usage':
        return <UsagePage data={data} route={route} openAccount={openAccount} refreshKey={refreshKey} />;
      case 'settings':
        return <SettingsPage data={data} route={route} reload={load} refresh={refresh} syncing={syncing} notify={notify} />;
      case 'add':
        return <AddAccount accounts={data.accounts} reload={load} reconnectId={route.param} />;
      default:
        return <Overview data={data} openAccount={openAccount} refreshKey={refreshKey} />;
    }
  };
  const page = renderPage();
  return ( // App shell
    <>
      <div className="wrap">
        <InsecureBanner />
        <header className="top">
          <a className="brand" href={href('overview')}>
            <b>FQD</b>
            <span>Fleet Quota Display</span>
          </a>
        </header>
        <nav className="tabs" aria-label="Main">
          {TABS.map(([k, label]) => (
            <button key={k} className={`tab ${tab === k ? 'active' : ''}`} aria-current={tab === k ? 'page' : undefined} onClick={() => go(k)}>
              {label}
              {count(k)}
            </button>
          ))}
          <div className="nav-right">
            {gatewayPill('cliproxy', 'CLIProxy', cliproxyOk)}
            {gatewayPill('litellm', 'LiteLLM', litellmOk)}
            <a className="pill" href={href('settings', { focus: 'local_push' })} title={localPushTitle} aria-label={localPushTitle}>
              <span className="dot" style={{ background: localPushDot }} />
              Local Push
            </a>
            <button className="btn danger" onClick={signOut}>Sign out</button>
          </div>
        </nav>{/* Bottom navigation */}

        <main>
          {loadErr && (
            <div className="banner danger">
              <span>Connection error: {loadErr} (showing last loaded state)</span>
              <button type="button" className="btn" onClick={() => void load()}>Retry</button>
            </div>
          )}
          {page}
        </main>

        <footer className="app-footer">
          <span>FQD · Fleet Quota Display</span>
          <a href="https://github.com/caldvik/FQD" target="_blank" rel="noreferrer">GitHub</a>
          <a href="https://github.com/caldvik/FQD#readme" target="_blank" rel="noreferrer">Documentation</a>
          <span>BUSL-1.1 License</span>
        </footer>
      </div>

      <nav className="bottom-nav" aria-label="Main">
        {TABS.map(([k, label]) => (
          <button key={k} className={tab === k ? 'active' : ''} aria-current={tab === k ? 'page' : undefined} onClick={() => go(k)}>
            <NavIcon name={k} />
            {label}
            {count(k)}
          </button>
        ))}
      </nav>{/* Bottom navigation */}
      {/* Slide-over panel and toast */}
      {opened && <AccountPanel data={data} account={opened} onClose={() => setOpenId(null)} reload={load} notify={notify} />}
      {toast && <div className="toast" role="status">{toast}</div>}
    </>
  ); // end App render
};
// Password gate rendered while unauthenticated
const InsecureBanner: React.FC = () => {
  const [dismissed, setDismissed] = useState(false);
  if (dismissed || !isInsecurePage()) return null;
  return (
    <div className="banner warn" style={{ marginTop: 12 }}>
      <span>FQD session cookies require HTTPS. Over plain HTTP, sign-in persists until the tab closes.</span>
      <button className="icon-btn" type="button" onClick={() => setDismissed(true)} aria-label="Dismiss">
        <CloseIcon />
      </button>
    </div>
  );
};
function Login({ onDone }: { onDone: () => void }) {
  const [pass, setPass] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false); // Submitting state
  const submit = async (event: React.FormEvent) => {
      event.preventDefault();
      setBusy(true);
      setErr(null);
      let loggedIn = false;
      try {
          await api.login(pass);
          loggedIn = true;
      } catch (error) {
          setErr(error instanceof Error && error.message ? error.message : 'Invalid password');
      } finally {
          setBusy(false);
      }
      if (loggedIn) {
          onDone();
      }
  }; // end submit
  return ( // Login form
      <div className="login-box">
          <div className="card">
              <h2>Fleet Quota Display</h2>
              <p className="muted small" style={{ margin: 0 }}>Enter your FQD admin password</p>
              <form onSubmit={submit}>
                  <input type="password" value={pass} onChange={(e) => setPass(e.target.value)} placeholder="Admin password" aria-label="Admin password" autoFocus />
                  {err && <div className="banner danger" style={{ margin: 0 }}>{err}</div>}
                  <button type="submit" className="btn primary" disabled={busy || !pass}>
                      {busy ? 'Signing in…' : 'Sign in'}
                  </button>
              </form>
          </div>
      </div>
  ); // end Login render
}
export default App;
