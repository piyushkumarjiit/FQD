import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/src/app';
import { CpaPolicyLoader } from '../server/src/cpaWatermarkPolicy';
import { renderMetrics } from '../server/src/metrics';
import { QuotaCache, computeLocalAdvisory } from '../server/src/quotaCache';
import { Store } from '../server/src/store';
import { Tracker } from '../server/src/tracker';
import { reconcile } from '../src/services/cpa/reconcile';

async function run() {
  const dir = mkdtempSync(join(tmpdir(), 'fqd-local-linux-'));
  const adminPassword = 'super-strong-admin-password-123456';
  const appSecret = 'super-strong-app-secret-1234567890';
  const apiToken = 'admin-api-token-12345678901234567890';
  const localIngestToken = 'local-ingest-token-1234567890123456';
  const metricsToken = 'metrics-token-12345678901234567890';

  const store = new Store(dir, 'tracker.db', appSecret);
  const tracker = new Tracker(store);
  const policyLoader = new CpaPolicyLoader();
  policyLoader.loadPolicy();
  const quotaCache = new QuotaCache(() => store.listAccounts(), undefined, renderMetrics);
  tracker.onSynced(() => quotaCache.invalidateImmediate());

  const server = createApp(
    {
      adminPassword,
      appSecret,
      apiToken,
      metricsToken,
      localIngestToken,
      secureCookies: false,
      trustProxy: false,
      webDir: dir,
    },
    { store, tracker, quotaCache, policyLoader }
  );

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Scoped LOCAL_INGEST_TOKEN: rejected on admin routes, accepted on /api/local/quota
    const unauthState = await fetch(`${base}/api/state`, {
      headers: { Authorization: `Bearer ${localIngestToken}` },
    });
    assert.equal(unauthState.status, 401, 'LOCAL_INGEST_TOKEN must be rejected on /api/state');

    const futureReset = new Date(Date.now() + 3600_000).toISOString();
    const ingest1 = await fetch(`${base}/api/local/quota`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${localIngestToken}`,
      },
      body: JSON.stringify({
        linuxUser: 'alice',
        linuxHost: 'dev-box-1',
        provider: 'claude',
        email: 'alice@example.com',
        plan: 'Max',
        buckets: [
          { id: 'five_hour', label: 'Session (5h)', windowType: 'session_5h', usedPct: 65, resetsAt: futureReset },
        ],
      }),
    });
    assert.equal(ingest1.status, 200);
    const body1 = (await ingest1.json()) as any;
    assert.equal(body1.accountId, 'local:dev-box-1:alice:claude');
    assert.equal(body1.readOnly, true);

    // 2. Idempotent upsert updates existing account without duplicating
    const pastReset = new Date(Date.now() - 60_000).toISOString();
    const ingest2 = await fetch(`${base}/api/local/quota`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${localIngestToken}`,
      },
      body: JSON.stringify({
        linuxUser: 'alice',
        linuxHost: 'dev-box-1',
        provider: 'claude',
        buckets: [
          { id: 'five_hour', label: 'Session (5h)', windowType: 'session_5h', usedPct: 80, resetsAt: pastReset },
        ],
      }),
    });
    assert.equal(ingest2.status, 200);
    assert.equal(store.listAccounts().length, 1, 'Upsert must not duplicate account');

    // 3. Tracker.syncAll and Tracker.sync must skip local_linux / readOnly accounts
    await tracker.syncAll(true);
    await tracker.sync('local:dev-box-1:alice:claude');
    const acc = store.getAccount('local:dev-box-1:alice:claude');
    assert.ok(acc);
    assert.equal(acc.readOnly, true);
    assert.equal(acc.linuxUser, 'alice');
    assert.equal(acc.linuxHost, 'dev-box-1');

    // 4. Timed holds work on local_linux accounts, while /api/accounts/:id/refresh stays blocked
    const holdResp = await fetch(`${base}/api/cpa/hold`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiToken}` },
      body: JSON.stringify({ accountId: acc.id, hold: 'airgap', ttlSeconds: 300 }),
    });
    assert.equal(holdResp.status, 200);
    const holdData = (await holdResp.json()) as any;
    assert.equal(holdData.hold, 'airgap');
    assert.ok(holdData.expiresAt);

    // Release hold so subsequent projection assertions test the active account
    const unholdResp = await fetch(`${base}/api/cpa/hold`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiToken}` },
      body: JSON.stringify({ accountId: acc.id, hold: 'none' }),
    });
    assert.equal(unholdResp.status, 200);

    const refreshResp = await fetch(`${base}/api/accounts/${encodeURIComponent(acc.id)}/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiToken}` },
    });
    assert.equal(refreshResp.status, 400);

    // 5. Reset-elapsed projection in /api/quota and /metrics without polling
    const quotaResp = await fetch(`${base}/api/quota?source=local_linux`, {
      headers: { Authorization: `Bearer ${apiToken}` },
    });
    assert.equal(quotaResp.status, 200);
    const quotaView = (await quotaResp.json()) as any;
    assert.equal(quotaView.accounts.length, 1);
    assert.equal(quotaView.accounts[0].source, 'local_linux');
    assert.equal(quotaView.accounts[0].readOnly, true);
    assert.equal(quotaView.accounts[0].stale, false);
    assert.equal(quotaView.accounts[0].windows[0].usedPct, 0);
    assert.equal(quotaView.accounts[0].windows[0].remainingPct, 100);

    const metricsResp = await fetch(`${base}/metrics`, {
      headers: { Authorization: `Bearer ${metricsToken}` },
    });
    assert.equal(metricsResp.status, 200);
    const metricsText = await metricsResp.text();
    assert.ok(metricsText.includes('alt_quota_remaining_ratio{provider="claude",account="local:dev-box-1:alice:claude"'));
    assert.ok(metricsText.includes('} 1\n') || metricsText.includes('} 1\r\n'), 'Projected remaining ratio should be 1');

    // 5b. /metrics ETag & reset-elapsed projection when cached BEFORE resetsAt
    const nearReset = new Date(Date.now() + 80).toISOString();
    await fetch(`${base}/api/local/quota`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${localIngestToken}` },
      body: JSON.stringify({
        linuxUser: 'bob',
        linuxHost: 'dev-box-1',
        provider: 'gemini',
        email: 'bob@example.com',
        buckets: [{ id: 'gemini_pro', label: 'gemini-pro', windowType: 'sliding_window', usedPct: 55, resetsAt: nearReset }],
        usageEvents: [
          { requestId: 'turn-1', ts: Date.now(), model: 'gemini-2.5-pro', inputTokens: 1000, outputTokens: 500, totalTokens: 1500, estimatedCostUsd: 0.00625 },
        ],
      }),
    });
    const gemQuotaResp = await fetch(`${base}/api/quota?provider=gemini&source=local_linux`, {
      headers: { Authorization: `Bearer ${apiToken}` },
    });
    assert.equal(gemQuotaResp.status, 200, 'GET /api/quota?provider=gemini must succeed');

    const m1 = await fetch(`${base}/metrics`, { headers: { Authorization: `Bearer ${metricsToken}` } });
    const etag1 = m1.headers.get('etag');
    await new Promise((r) => setTimeout(r, 120));
    const m2 = await fetch(`${base}/metrics`, {
      headers: { Authorization: `Bearer ${metricsToken}`, 'If-None-Match': etag1 || '' },
    });
    assert.equal(m2.status, 200, 'Elapsed reset must invalidate /metrics ETag rather than returning 304');
    const m2Text = await m2.text();
    assert.ok(m2Text.includes('alt_quota_remaining_ratio{provider="gemini",account="local:dev-box-1:bob:gemini"'));

    // 5c. reconcile() must NOT adopt readOnly local_linux accounts on matching email
    const rec = reconcile(
      [{ name: 'cpa-bob.json', auth_index: '1', provider: 'gemini', email: 'bob@example.com', status: 'active', source: 'file' } as any],
      [],
      store.listAccounts(),
      Date.now(),
      { adoptExisting: true, purgeDays: 30, emptyStreak: 0 }
    );
    assert.ok(!rec.actions.some((a) => a.accountId === 'local:dev-box-1:bob:gemini'), 'reconcile must never adopt readOnly account');

    // 5d. Pause / Resume via PATCH /api/accounts/:id + oauth/start guard
    const oauthGuard = await fetch(`${base}/api/oauth/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiToken}` },
      body: JSON.stringify({ provider: 'claude', accountId: acc.id }),
    });
    assert.equal(oauthGuard.status, 400);

    const pauseResp = await fetch(`${base}/api/accounts/${encodeURIComponent(acc.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiToken}` },
      body: JSON.stringify({ isActive: false }),
    });
    assert.equal(pauseResp.status, 200);
    const pausedPush = await fetch(`${base}/api/local/quota`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${localIngestToken}` },
      body: JSON.stringify({ linuxUser: 'alice', linuxHost: 'dev-box-1', provider: 'claude', buckets: [] }),
    });
    const pausedBody = (await pausedPush.json()) as any;
    assert.equal(pausedBody.paused, true);

    // 5e. Path B localUsage ingested and exposed in /api/usage
    const usageResp = await fetch(`${base}/api/usage?days=7`, {
      headers: { Authorization: `Bearer ${apiToken}` },
    });
    assert.equal(usageResp.status, 200);
    const usageBody = (await usageResp.json()) as any;
    assert.ok(Array.isArray(usageBody.localUsage) && usageBody.localUsage.length >= 1, 'localUsage must be returned');
    assert.equal(usageBody.localUsage[0].totalTokens, 1500);

    // 5f. AGY (antigravity) ingest preserves details.family, paused status in /metrics, & logged_out clears email
    const agyResp = await fetch(`${base}/api/local/quota`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${localIngestToken}` },
      body: JSON.stringify({
        linuxUser: 'deepak',
        linuxHost: '192.168.2.162',
        provider: 'antigravity',
        email: 'deepak@example.com',
        plan: 'Consumer',
        buckets: [
          { id: 'gemini_5h', label: 'gemini 5h', family: 'gemini', windowType: 'session_5h', usedPct: 30, resetsAt: futureReset },
          { id: '3p_5h', label: '3p 5h', family: '3p', windowType: 'session_5h', usedPct: 100, resetsAt: futureReset },
        ],
      }),
    });
    assert.equal(agyResp.status, 200);
    const agyQuota = await fetch(`${base}/api/quota?provider=antigravity&source=local_linux`, {
      headers: { Authorization: `Bearer ${apiToken}` },
    });
    assert.equal(agyQuota.status, 200);
    const agyView = (await agyQuota.json()) as any;
    assert.equal(agyView.accounts.length, 1);
    assert.deepEqual(
      agyView.accounts[0].windows.map((w: any) => w.id),
      ['gemini_5h', '3p_5h'],
      'AGY bucket families must not collide'
    );

    // Pausing AGY account reflects in /api/local/usage and /metrics (alt_account_up = 0)
    await fetch(`${base}/api/accounts/${encodeURIComponent('local:192.168.2.162:deepak:antigravity')}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiToken}` },
      body: JSON.stringify({ isActive: false }),
    });
    const agyUsageCheck = await fetch(`${base}/api/local/usage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${localIngestToken}` },
      body: JSON.stringify({ linuxUser: 'deepak', linuxHost: '192.168.2.162', provider: 'antigravity', events: [] }),
    });
    assert.equal(agyUsageCheck.status, 200);
    const agyUsageBody = (await agyUsageCheck.json()) as any;
    assert.equal(agyUsageBody.paused, true);
    assert.equal(agyUsageBody.status, 'paused');

    const pausedMetrics = await (await fetch(`${base}/metrics`, { headers: { Authorization: `Bearer ${metricsToken}` } })).text();
    assert.ok(
      pausedMetrics.includes('alt_account_up{provider="antigravity",account="local:192.168.2.162:deepak:antigravity",auth_index="",email="deepak@example.com",status="paused"} 0')
    );

    // logged_out clears stale email & buckets
    const logoutResp = await fetch(`${base}/api/local/quota`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${localIngestToken}` },
      body: JSON.stringify({ linuxUser: 'deepak', linuxHost: '192.168.2.162', provider: 'antigravity', status: 'logged_out', buckets: [] }),
    });
    assert.equal(logoutResp.status, 200);
    const loggedOutAcc = store.getAccount('local:192.168.2.162:deepak:antigravity');
    assert.equal(loggedOutAcc?.email, undefined);
    assert.equal(loggedOutAcc?.latestSnapshot?.buckets.length, 0);

    // 6. Dynamic Observe vs Enforce toggle persists in SQLite settings
    const modeResp = await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiToken}` },
      body: JSON.stringify({ routingMode: 'enforce' }),
    });
    assert.equal(modeResp.status, 200);
    const modeBody = (await modeResp.json()) as any;
    assert.equal(modeBody.routingMode, 'enforce');
    assert.equal(policyLoader.getPolicy().mode, 'enforce');

    // 7. Advisory Soft-Shaping guidance (maximize, conserve, cooldown, normal + short-window guard)
    const nowMs = Date.now();
    const advPolicy = {
      ...policyLoader.getPolicy(),
      providers: {
        antigravity: {
          advisory: { enabled: true, maximizeMinRemainingPct: 60, conserveMaxRemainingPct: 20, extractionWindowHours: 24, shortWindowExtractionHours: 1.5 },
        },
      },
    };
    // session_5h with 4h left -> normal (NOT maximize under 24h weekly extraction window!)
    const advNormal5h = computeLocalAdvisory(
      {
        isActive: true,
        providerType: 'antigravity',
        status: 'ok',
        snapshot: {
          accountId: 'a1',
          providerType: 'antigravity',
          planName: 'Pro',
          status: 'ok',
          fetchedAt: new Date(nowMs).toISOString(),
          buckets: [{ id: 'g5h', label: 'Gemini 5h', windowType: 'session_5h', utilizationPercent: 10, remainingPercent: 90, resetsAt: new Date(nowMs + 4 * 3600000).toISOString(), isExhausted: false, severity: 'normal' }],
        },
      },
      advPolicy,
      nowMs
    );
    assert.equal(advNormal5h.guidance, 'normal', 'session_5h with 4h left is normal under 1.5h short-window threshold');

    // session_5h with 1h left and 90% remaining -> maximize
    const advMax5h = computeLocalAdvisory(
      {
        isActive: true,
        providerType: 'antigravity',
        status: 'ok',
        snapshot: {
          accountId: 'a1',
          providerType: 'antigravity',
          planName: 'Pro',
          status: 'ok',
          fetchedAt: new Date(nowMs).toISOString(),
          buckets: [{ id: 'g5h', label: 'Gemini 5h', windowType: 'session_5h', utilizationPercent: 10, remainingPercent: 90, resetsAt: new Date(nowMs + 1 * 3600000).toISOString(), isExhausted: false, severity: 'normal' }],
        },
      },
      advPolicy,
      nowMs
    );
    assert.equal(advMax5h.guidance, 'maximize');

    // not_configured / logged_out / empty buckets -> normal (never maximize)
    assert.equal(computeLocalAdvisory({ isActive: true, providerType: 'antigravity', status: 'not_configured', snapshot: { accountId: 'a1', providerType: 'antigravity', planName: '', status: 'not_configured', fetchedAt: new Date(nowMs).toISOString(), buckets: [] } }, advPolicy, nowMs).guidance, 'normal');

    // paused -> cooldown
    assert.equal(computeLocalAdvisory({ isActive: false, providerType: 'antigravity', status: 'paused' }, advPolicy, nowMs).guidance, 'cooldown');

    // HTTP /api/local/quota returns guidance field
    const advQuotaResp = await fetch(`${base}/api/local/quota`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${localIngestToken}` },
      body: JSON.stringify({
        linuxUser: 'soniya',
        linuxHost: '192.168.2.162',
        provider: 'antigravity',
        email: 'soniya@example.com',
        status: 'ok',
        buckets: [{ id: 'g5h', label: 'Gemini 5h', windowType: 'session_5h', usedPct: 85, resetsAt: new Date(nowMs + 3 * 3600000).toISOString() }],
      }),
    });
    assert.equal(advQuotaResp.status, 200);
    const advQuotaBody = (await advQuotaResp.json()) as any;
    assert.equal(advQuotaBody.guidance, 'conserve');

    // Simulate restart: new Store + new CpaPolicyLoader reading from same SQLite DB
    const store2 = new Store(dir, 'tracker.db', appSecret);
    const policyLoader2 = new CpaPolicyLoader();
    policyLoader2.loadPolicy();
    policyLoader2.setModeOverride(store2.getRoutingModeOverride());
    assert.equal(policyLoader2.getPolicy().mode, 'enforce');
    assert.equal(store2.getCpaRoutingConfig().mode, 'enforce');

    // 11. C1, C4, H1, M1: availableModels id-list + ?model= filtering + unknown reason + other_<slug> + session_5h >5h staleness
    await fetch(`${base}/api/local/quota`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${localIngestToken}` },
      body: JSON.stringify({
        linuxUser: 'neon-user',
        linuxHost: '192.168.2.162',
        provider: 'antigravity',
        email: 'neon@example.com',
        status: 'ok',
        buckets: [
          { id: 'gemini_weekly', label: 'gemini weekly', family: 'gemini', windowType: 'weekly_7d', remainingPct: 80, resetsAt: new Date(nowMs + 48 * 3600000).toISOString() },
          { id: 'gemini_5h', label: 'gemini 5h', family: 'gemini', windowType: 'session_5h', remainingPct: null, resetsAt: null, reason: 'quota info unavailable' },
          { id: 'other_veo_models_weekly', label: 'veo_models weekly', family: 'other', windowType: 'weekly_7d', remainingPct: 50, resetsAt: null },
        ],
        availableModels: ['gemini-4-neon-high', 'gemini-4-hydrogen-high'],
      }),
    });

    await fetch(`${base}/api/local/quota`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${localIngestToken}` },
      body: JSON.stringify({
        linuxUser: 'hydro-user',
        linuxHost: '192.168.2.162',
        provider: 'antigravity',
        email: 'hydro@example.com',
        status: 'ok',
        buckets: [
          { id: 'gemini_weekly', label: 'gemini weekly', family: 'gemini', windowType: 'weekly_7d', remainingPct: 90, resetsAt: new Date(nowMs + 48 * 3600000).toISOString() },
        ],
        availableModels: ['gemini-4-hydrogen-high'],
      }),
    });

    const modelFilterResp = await fetch(`${base}/api/quota/recommend?provider=antigravity&linuxHost=192.168.2.162&model=gemini-4-neon-high`, {
      headers: { Authorization: `Bearer ${apiToken}` },
    });
    assert.equal(modelFilterResp.status, 200);
    const modelFilterBody = (await modelFilterResp.json()) as any;
    assert.equal(modelFilterBody.candidates.length, 1);
    assert.equal(modelFilterBody.candidates[0].linuxUser, 'neon-user');
    const neonWin5h = modelFilterBody.candidates[0].windows.find((w: any) => w.id === 'gemini_5h');
    assert.equal(neonWin5h.reason, 'quota info unavailable');
    const veoWin = modelFilterBody.candidates[0].windows.find((w: any) => w.id === 'other_veo_models_weekly');
    assert.ok(veoWin, 'other_<slug>_weekly id must be preserved');

    // C1: session_5h older than 5h with no future resetsAt becomes per-window stale without making account stale
    const sixHoursAgo = new Date(nowMs - 6 * 3600_000).toISOString();
    const stale5hAcc = {
      id: 'local:192.168.2.162:idle-user:antigravity',
      name: 'idle-user',
      providerType: 'antigravity' as const,
      plan: 'Pro',
      orderIndex: 99,
      isActive: true,
      readOnly: true,
      linuxUser: 'idle-user',
      linuxHost: '192.168.2.162',
      createdAt: sixHoursAgo,
      lastStatus: 'ok' as const,
      latestSnapshot: {
        accountId: 'local:192.168.2.162:idle-user:antigravity',
        providerType: 'antigravity' as const,
        planName: 'Pro',
        status: 'ok' as const,
        fetchedAt: sixHoursAgo,
        buckets: [
          { id: 'gemini_weekly', label: 'gemini weekly', windowType: 'weekly_7d' as const, utilizationPercent: 20, remainingPercent: 80, resetsAt: new Date(nowMs + 24 * 3600_000).toISOString(), isExhausted: false, severity: 'normal' as const, details: { family: 'gemini' } },
          { id: 'gemini_5h', label: 'gemini 5h', windowType: 'session_5h' as const, utilizationPercent: 30, remainingPercent: 70, resetsAt: null, isExhausted: false, severity: 'normal' as const, details: { family: 'gemini' } },
        ],
      },
    };
    const { buildQuotaView, recommendQuotaAccount } = await import('../server/src/quotaCache');
    const qv = buildQuotaView([stale5hAcc], undefined, nowMs);
    assert.equal(qv.accounts[0].stale, false, 'Account-level stale must stay false for idle local_linux');
    const w5h = qv.accounts[0].windows.find((w) => w.id === 'gemini_5h')!;
    assert.equal(w5h.stale, true);
    assert.equal(w5h.remainingPct, null);
    assert.equal(w5h.severity, 'unavailable');
    const wWk = qv.accounts[0].windows.find((w) => w.id === 'gemini_weekly')!;
    assert.equal(wWk.remainingPct, 80);
    assert.equal(wWk.stale, undefined);
    const recIdle = recommendQuotaAccount(qv, { source: 'local_linux' }, nowMs);
    assert.equal(recIdle.candidates.length, 1, 'Idle account with stale 5h window remains recommendable');

    // A stale (unknown) 5h window neither excludes the account as exhausted nor drives its effective remaining
    const staleExhaustedAcc = {
      ...stale5hAcc,
      latestSnapshot: {
        ...stale5hAcc.latestSnapshot,
        buckets: [
          stale5hAcc.latestSnapshot.buckets[0],
          { ...stale5hAcc.latestSnapshot.buckets[1], utilizationPercent: 100, remainingPercent: 0, isExhausted: true, severity: 'critical' as const },
        ],
      },
    };
    const qvStaleEx = buildQuotaView([staleExhaustedAcc], undefined, nowMs);
    const w5hEx = qvStaleEx.accounts[0].windows.find((w) => w.id === 'gemini_5h')!;
    assert.equal(w5hEx.stale, true);
    assert.equal(w5hEx.exhausted, false);
    assert.equal(qvStaleEx.accounts[0].effectiveRemainingPct, 80);
    const recStaleEx = recommendQuotaAccount(qvStaleEx, { source: 'local_linux' }, nowMs);
    assert.equal(recStaleEx.candidates.length, 1, 'Unknown 5h reading must not exclude the account as exhausted');

    // Reset-elapsed projection wins over >5h age rule
    const resetElapsedAcc = {
      ...stale5hAcc,
      latestSnapshot: {
        ...stale5hAcc.latestSnapshot,
        buckets: [
          { id: 'gemini_5h', label: 'gemini 5h', windowType: 'session_5h' as const, utilizationPercent: 80, remainingPercent: 20, resetsAt: new Date(nowMs - 60_000).toISOString(), isExhausted: false, severity: 'warning' as const, details: { family: 'gemini' } },
        ],
      },
    };
    const qvReset = buildQuotaView([resetElapsedAcc], undefined, nowMs);
    assert.equal(qvReset.accounts[0].windows[0].remainingPct, 100);
    assert.equal(qvReset.accounts[0].windows[0].stale, undefined);

    console.log('✓ All local_linux_quota_tests passed!');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows may still hold SQLite WAL handle briefly
    }
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
