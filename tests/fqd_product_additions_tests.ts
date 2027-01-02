import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createApp } from '../server/src/app';
import { CpaPolicyLoader } from '../server/src/cpaWatermarkPolicy';
import { renderMetrics } from '../server/src/metrics';
import { QuotaCache } from '../server/src/quotaCache';
import { Store } from '../server/src/store';
import { Tracker } from '../server/src/tracker';
import { DEFAULT_STATUS_LEVELS } from '../src/constants/statusLevels';
import type { Account } from '../web/src/api';
import { AccountsPage } from '../web/src/components/Accounts/AccountsPage';
import { AccountPanel } from '../web/src/components/AccountPanel/AccountPanel';
import {
  IDLE_READING_NOTE,
  READONLY_TOOLTIP,
  activeSessionOf,
  lockStepsOf,
  statusTooltipOf,
  updatedAtOf,
  updatedTooltipOf,
  type PanelData,
} from '../web/src/components/common/bits';

async function runServerTests() {
  console.log('Suite 1: Server check-once endpoint, cooldown, local queue, and activeSession');
  const dir = mkdtempSync(join(tmpdir(), 'fqd-additions-'));
  const adminPassword = 'super-strong-admin-password-123456';
  const appSecret = 'super-strong-app-secret-1234567890';
  const apiToken = 'admin-api-token-12345678901234567890';
  const localIngestToken = 'local-ingest-token-1234567890123456';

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
      localIngestToken,
      secureCookies: false,
      trustProxy: false,
      webDir: dir,
      checkOnceCooldownMs: 1_500,
    },
    { store, tracker, quotaCache, policyLoader }
  );

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  const adminHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${apiToken}` };
  const nodeHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${localIngestToken}` };

  try {
    // Seed a healthy local_linux account with active session heartbeat
    const healthyRes = await fetch(`${base}/api/local/quota`, {
      method: 'POST',
      headers: nodeHeaders,
      body: JSON.stringify({
        linuxUser: 'worker-a',
        linuxHost: 'devbox-01',
        provider: 'antigravity',
        email: 'worker-a@example.com',
        sessionActive: true,
        sessionLabel: 'worker-01',
        buckets: [{ id: 'five_hour', label: '5-hour', windowType: 'session_5h', usedPct: 30 }],
      }),
    });
    assert.equal(healthyRes.status, 200);
    const healthyId = ((await healthyRes.json()) as any).accountId;

    // Seed a locked local_linux account (needs_verification)
    const lockedRes = await fetch(`${base}/api/local/quota`, {
      method: 'POST',
      headers: nodeHeaders,
      body: JSON.stringify({
        linuxUser: 'worker-b',
        linuxHost: 'devbox-01',
        provider: 'antigravity',
        email: 'worker-b@example.com',
        status: 'needs_verification',
        errorMessage: 'Please verify your account in the Antigravity app.',
        buckets: [],
      }),
    });
    assert.equal(lockedRes.status, 200);
    const lockedId = ((await lockedRes.json()) as any).accountId;

    // 1. Unauthenticated request is rejected
    const unauth = await fetch(`${base}/api/accounts/${encodeURIComponent(lockedId)}/check-once`, { method: 'POST' });
    assert.equal(unauth.status, 401);

    // 2. Non-existent account returns 404
    const missing = await fetch(`${base}/api/accounts/nonexistent-id/check-once`, {
      method: 'POST',
      headers: adminHeaders,
    });
    assert.equal(missing.status, 404);

    // 3. Healthy account returns 400 (check-once is locked-only)
    const healthyCheck = await fetch(`${base}/api/accounts/${encodeURIComponent(healthyId)}/check-once`, {
      method: 'POST',
      headers: adminHeaders,
    });
    assert.equal(healthyCheck.status, 400);

    // 4. Locked local_linux account queues a single pending recovery check
    const check1 = await fetch(`${base}/api/accounts/${encodeURIComponent(lockedId)}/check-once`, {
      method: 'POST',
      headers: adminHeaders,
    });
    assert.equal(check1.status, 200);
    const check1Body = (await check1.json()) as any;
    assert.equal(check1Body.ok, true);
    assert.equal(check1Body.mode, 'queued');
    assert.equal(check1Body.request.status, 'pending');
    assert.ok(check1Body.request.requestId);

    // 5. Repeat while pending returns 409 (enforces one check per click)
    const checkDup = await fetch(`${base}/api/accounts/${encodeURIComponent(lockedId)}/check-once`, {
      method: 'POST',
      headers: adminHeaders,
    });
    assert.equal(checkDup.status, 409);

    // 6. Node-authenticated GET /api/local/check-requests lists the queued request for devbox-01
    const listReqs = await fetch(`${base}/api/local/check-requests?linuxHost=devbox-01`, {
      headers: nodeHeaders,
    });
    assert.equal(listReqs.status, 200);
    const listReqsBody = (await listReqs.json()) as any;
    assert.equal(listReqsBody.requests.length, 1);
    assert.equal(listReqsBody.requests[0].accountId, lockedId);
    assert.equal(listReqsBody.requests[0].priorStatus, 'needs_verification');

    // Different host sees no requests
    const otherHostReqs = await fetch(`${base}/api/local/check-requests?linuxHost=other-host`, {
      headers: nodeHeaders,
    });
    assert.equal(((await otherHostReqs.json()) as any).requests.length, 0);

    // 7. GET /api/state exposes pendingRecoveryCheck on locked account and activeSession on active account
    const state1 = (await (await fetch(`${base}/api/state`, { headers: adminHeaders })).json()) as any;
    const stateHealthy = state1.accounts.find((a: any) => a.id === healthyId);
    const stateLocked = state1.accounts.find((a: any) => a.id === lockedId);
    assert.ok(stateHealthy.activeSession, 'Active local account should expose activeSession');
    assert.equal(stateHealthy.activeSession.host, 'devbox-01');
    assert.equal(stateHealthy.pendingRecoveryCheck, null);
    assert.equal(stateLocked.activeSession, null);
    assert.equal(stateLocked.pendingRecoveryCheck?.status, 'pending');

    // 8. Host posts recoveryProbe: true with still-locked status -> marks still_locked
    const stillLockedPost = await fetch(`${base}/api/local/quota`, {
      method: 'POST',
      headers: nodeHeaders,
      body: JSON.stringify({
        linuxUser: 'worker-b',
        linuxHost: 'devbox-01',
        provider: 'antigravity',
        email: 'worker-b@example.com',
        status: 'needs_verification',
        errorMessage: 'Still needs verification',
        recoveryProbe: true,
        buckets: [],
      }),
    });
    assert.equal(stillLockedPost.status, 200);

    // 9. Immediate repeat after completion is refused with 429 cooldown + Retry-After header
    const cooldownRes = await fetch(`${base}/api/accounts/${encodeURIComponent(lockedId)}/check-once`, {
      method: 'POST',
      headers: adminHeaders,
    });
    assert.equal(cooldownRes.status, 429);
    assert.ok(Number(cooldownRes.headers.get('retry-after')) >= 1);

    // 10. After cooldown elapses, a new single check is accepted, then recoveryProbe: true with ok clears lock
    await new Promise((r) => setTimeout(r, 1_600));
    const check2 = await fetch(`${base}/api/accounts/${encodeURIComponent(lockedId)}/check-once`, {
      method: 'POST',
      headers: adminHeaders,
    });
    assert.equal(check2.status, 200);

    const clearPost = await fetch(`${base}/api/local/quota`, {
      method: 'POST',
      headers: nodeHeaders,
      body: JSON.stringify({
        linuxUser: 'worker-b',
        linuxHost: 'devbox-01',
        provider: 'antigravity',
        email: 'worker-b@example.com',
        status: 'ok',
        recoveryProbe: true,
        buckets: [{ id: 'five_hour', label: '5-hour', windowType: 'session_5h', usedPct: 10 }],
      }),
    });
    assert.equal(clearPost.status, 200);
    const state2 = (await (await fetch(`${base}/api/state`, { headers: adminHeaders })).json()) as any;
    const clearedAcc = state2.accounts.find((a: any) => a.id === lockedId);
    assert.equal(clearedAcc.lastStatus, 'ok');
    assert.equal(clearedAcc.pendingRecoveryCheck?.status, 'cleared');

    // 11. review-1: recoveryProbe: true with non-ok, non-block status ('error') preserves sticky lock & marks failed
    await fetch(`${base}/api/local/quota`, {
      method: 'POST',
      headers: nodeHeaders,
      body: JSON.stringify({
        linuxUser: 'worker-b',
        linuxHost: 'devbox-01',
        provider: 'antigravity',
        email: 'worker-b@example.com',
        status: 'needs_verification',
        errorMessage: 'Locked again',
        buckets: [],
      }),
    });
    await new Promise((r) => setTimeout(r, 1_600));
    const checkErr = await fetch(`${base}/api/accounts/${encodeURIComponent(lockedId)}/check-once`, {
      method: 'POST',
      headers: adminHeaders,
    });
    assert.equal(checkErr.status, 200);
    const errProbePost = await fetch(`${base}/api/local/quota`, {
      method: 'POST',
      headers: nodeHeaders,
      body: JSON.stringify({
        linuxUser: 'worker-b',
        linuxHost: 'devbox-01',
        provider: 'antigravity',
        email: 'worker-b@example.com',
        status: 'error',
        errorMessage: 'Transient network error',
        recoveryProbe: true,
        buckets: [],
      }),
    });
    assert.equal(errProbePost.status, 200);
    const stateErrProbe = (await (await fetch(`${base}/api/state`, { headers: adminHeaders })).json()) as any;
    const errProbeAcc = stateErrProbe.accounts.find((a: any) => a.id === lockedId);
    assert.equal(errProbeAcc.lastStatus, 'needs_verification');
    assert.equal(errProbeAcc.pendingRecoveryCheck?.status, 'failed');

    // 12. review-1: Direct check-once on unlinked CPA account fails instead of clearing lock
    store.upsertAccount({
      id: 'cpa-unlinked-1',
      name: 'cpa-unlinked',
      providerType: 'antigravity',
      plan: 'Pro',
      email: 'cpa-unlinked@example.com',
      orderIndex: 99,
      isActive: true,
      lastStatus: 'quarantined',
      createdAt: new Date().toISOString(),
    });
    store.setCredentials('cpa-unlinked-1', { authType: 'cpa', quarantined: true });
    store.upsertCpaLink({
      accountId: 'cpa-unlinked-1',
      cpaName: 'cpa-file-1.json',
      authIndex: 'idx-cpa-unlinked-1',
      identityKey: 'antigravity:idx-cpa-unlinked-1',
      state: 'unlinked',
      lastSeenAt: Date.now(),
      unlinkedAt: Date.now(),
    });
    const cpaCheckRes = await fetch(`${base}/api/accounts/cpa-unlinked-1/check-once`, {
      method: 'POST',
      headers: adminHeaders,
    });
    assert.equal(cpaCheckRes.status, 200);
    const cpaCheckBody = (await cpaCheckRes.json()) as any;
    assert.equal(cpaCheckBody.request.status, 'failed');
    assert.equal(store.getCredentials('cpa-unlinked-1')?.quarantined, true);

    // 13. review-2: GET /api/local/check-requests filters stale pending requests & non-probe logout clears pending request
    await new Promise((r) => setTimeout(r, 1_600));
    const checkBeforeLogout = await fetch(`${base}/api/accounts/${encodeURIComponent(lockedId)}/check-once`, {
      method: 'POST',
      headers: adminHeaders,
    });
    assert.equal(checkBeforeLogout.status, 200);
    // Non-probe not_configured (logout) clears the pending recovery check request
    const logoutPost = await fetch(`${base}/api/local/quota`, {
      method: 'POST',
      headers: nodeHeaders,
      body: JSON.stringify({
        linuxUser: 'worker-b',
        linuxHost: 'devbox-01',
        provider: 'antigravity',
        status: 'not_configured',
        buckets: [],
      }),
    });
    assert.equal(logoutPost.status, 200);
    const reqsAfterLogout = (await (
      await fetch(`${base}/api/local/check-requests?linuxHost=devbox-01`, { headers: nodeHeaders })
    ).json()) as any;
    assert.equal(reqsAfterLogout.requests.length, 0);

    // Stale pending request (> 10 minutes old) is excluded from GET /api/local/check-requests
    await fetch(`${base}/api/local/quota`, {
      method: 'POST',
      headers: nodeHeaders,
      body: JSON.stringify({
        linuxUser: 'worker-b',
        linuxHost: 'devbox-01',
        provider: 'antigravity',
        email: 'worker-b@example.com',
        status: 'needs_verification',
        buckets: [],
      }),
    });
    store.upsertRecoveryCheckRequest({
      accountId: lockedId,
      requestId: 'stale-req-1',
      status: 'pending',
      requestedAt: Date.now() - 11 * 60_000,
      completedAt: null,
      outcome: null,
      priorStatus: 'needs_verification',
    });
    const staleList = (await (
      await fetch(`${base}/api/local/check-requests?linuxHost=devbox-01`, { headers: nodeHeaders })
    ).json()) as any;
    assert.equal(staleList.requests.length, 0);

    // 14. review-3: sessionActive: false clears activeSession even when usage events were pushed within 5 minutes
    const exitUsageRes = await fetch(`${base}/api/local/usage`, {
      method: 'POST',
      headers: nodeHeaders,
      body: JSON.stringify({
        linuxUser: 'worker-a',
        linuxHost: 'devbox-01',
        provider: 'antigravity',
        email: 'worker-a@example.com',
        sessionActive: false,
        events: [
          {
            requestId: 'exit-turn-1',
            model: 'gemini-2.5-pro',
            inputTokens: 100,
            outputTokens: 50,
            ts: Date.now() - 1_000,
          },
        ],
      }),
    });
    assert.equal(exitUsageRes.status, 200);
    const stateAfterExit = (await (await fetch(`${base}/api/state`, { headers: adminHeaders })).json()) as any;
    const workerAAfterExit = stateAfterExit.accounts.find((a: any) => a.id === healthyId);
    assert.equal(workerAAfterExit.activeSession, null);

    // 15. Local host check-once capability gating (live SSE stream + antigravity only)
    assert.equal(stateAfterExit.accounts.find((a: any) => a.id === lockedId).checkOnceCapable, false);
    assert.equal(stateAfterExit.accounts.find((a: any) => a.id === 'cpa-unlinked-1').checkOnceCapable, true);

    const nonAgyLockedRes = await fetch(`${base}/api/local/quota`, {
      method: 'POST',
      headers: nodeHeaders,
      body: JSON.stringify({
        linuxUser: 'claude1',
        linuxHost: 'stream-box',
        provider: 'claude',
        email: 'claude1@example.com',
        status: 'needs_verification',
        buckets: [],
      }),
    });
    assert.equal(nonAgyLockedRes.status, 200);
    const nonAgyLockedId = ((await nonAgyLockedRes.json()) as any).accountId;

    // 16. SSE stream GET /api/local/check-requests/stream drives checkOnceCapable & pushes check-once events
    const streamUnauth = await fetch(`${base}/api/local/check-requests/stream?linuxHost=stream-box`);
    assert.equal(streamUnauth.status, 401);
    const streamBadHost = await fetch(`${base}/api/local/check-requests/stream?linuxHost=bad%20host`, {
      headers: { Authorization: `Bearer ${localIngestToken}` },
    });
    assert.equal(streamBadHost.status, 400);

    const streamAccRes = await fetch(`${base}/api/local/quota`, {
      method: 'POST',
      headers: nodeHeaders,
      body: JSON.stringify({
        linuxUser: 'worker2',
        linuxHost: 'stream-box',
        provider: 'antigravity',
        email: 'worker2@example.com',
        status: 'needs_verification',
        buckets: [],
      }),
    });
    assert.equal(streamAccRes.status, 200);
    const streamAccId = ((await streamAccRes.json()) as any).accountId;

    const stateBeforeStream = (await (await fetch(`${base}/api/state`, { headers: adminHeaders })).json()) as any;
    assert.equal(stateBeforeStream.accounts.find((a: any) => a.id === streamAccId).checkOnceCapable, false);

    const streamAbort = new AbortController();
    const streamRes = await fetch(`${base}/api/local/check-requests/stream?linuxHost=stream-box`, {
      headers: { Authorization: `Bearer ${localIngestToken}` },
      signal: streamAbort.signal,
    });
    assert.equal(streamRes.status, 200);
    assert.ok(streamRes.headers.get('content-type')?.includes('text/event-stream'));

    const reader = streamRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';
    const readUntil = async (needle: string) => {
      const deadline = Date.now() + 3_000;
      while (!sseBuf.includes(needle) && Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        sseBuf += decoder.decode(value, { stream: true });
      }
      assert.ok(sseBuf.includes(needle), `Expected SSE stream to include ${needle}, got: ${sseBuf}`);
    };

    await readUntil('event: ready');
    const stateOnStream = (await (await fetch(`${base}/api/state`, { headers: adminHeaders })).json()) as any;
    assert.equal(stateOnStream.accounts.find((a: any) => a.id === streamAccId).checkOnceCapable, true);
    assert.equal(stateOnStream.accounts.find((a: any) => a.id === nonAgyLockedId).checkOnceCapable, false);

    const triggerRes = await fetch(`${base}/api/accounts/${encodeURIComponent(streamAccId)}/check-once`, {
      method: 'POST',
      headers: adminHeaders,
    });
    assert.equal(triggerRes.status, 200);
    await readUntil('"linuxUser":"worker2"');
    streamAbort.abort();
    await reader.cancel().catch(() => {});

    let capableAfterDisconnect = true;
    const disconnectDeadline = Date.now() + 2_000;
    while (capableAfterDisconnect && Date.now() < disconnectDeadline) {
      await new Promise((r) => setTimeout(r, 50));
      const s = (await (await fetch(`${base}/api/state`, { headers: adminHeaders })).json()) as any;
      capableAfterDisconnect = s.accounts.find((a: any) => a.id === streamAccId).checkOnceCapable;
    }
    assert.equal(capableAfterDisconnect, false);

    // 17. One click means one check: a listener reconnect while the delivered request is
    // still pending must not redeliver it (otherwise the listener starts the unit again).
    const pendingDelivered = (await (
      await fetch(`${base}/api/local/check-requests?linuxHost=stream-box`, {
        headers: { Authorization: `Bearer ${localIngestToken}` },
      })
    ).json()) as any;
    assert.ok(
      pendingDelivered.requests.some((r: any) => r.accountId === streamAccId),
      'request should still be pending after delivery'
    );
    const reconnectAbort = new AbortController();
    const reconnectRes = await fetch(`${base}/api/local/check-requests/stream?linuxHost=stream-box`, {
      headers: { Authorization: `Bearer ${localIngestToken}` },
      signal: reconnectAbort.signal,
    });
    assert.equal(reconnectRes.status, 200);
    const reconnectReader = reconnectRes.body!.getReader();
    let reconnectBuf = '';
    const reconnectDeadline = Date.now() + 500;
    while (Date.now() < reconnectDeadline) {
      const chunk = await Promise.race([
        reconnectReader.read(),
        new Promise<null>((r) => setTimeout(() => r(null), Math.max(1, reconnectDeadline - Date.now()))),
      ]);
      if (!chunk || chunk.done) break;
      reconnectBuf += decoder.decode(chunk.value, { stream: true });
    }
    reconnectAbort.abort();
    await reconnectReader.cancel().catch(() => {});
    assert.ok(reconnectBuf.includes('event: ready'), `Expected ready on reconnect, got: ${reconnectBuf}`);
    assert.ok(
      !reconnectBuf.includes('event: check-once'),
      `Reconnect must not redeliver an already-delivered request, got: ${reconnectBuf}`
    );

    console.log('  ✓ [PASS] Server check-once, cooldown (429), single-flight (409), host queue, and activeSession');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeAccount(overrides: Partial<Account> & { id: string; name: string }): Account {
  return {
    providerType: 'antigravity',
    plan: 'Pro',
    email: `${overrides.name}@example.com`,
    orderIndex: 0,
    isActive: true,
    lastStatus: 'ok',
    createdAt: '2026-12-01T00:00:00Z',
    latestSnapshot: {
      accountId: overrides.id,
      providerType: overrides.providerType ?? 'antigravity',
      planName: 'Pro',
      status: 'ok',
      fetchedAt: new Date(Date.now() - 22 * 3600_000).toISOString(),
      buckets: [
        {
          id: 'five_hour',
          label: '5-hour',
          windowType: 'session_5h',
          utilizationPercent: 10,
          remainingPercent: 90,
          resetsAt: null,
          isExhausted: false,
          severity: 'normal',
        },
      ],
    },
    ...overrides,
  };
}

function makePanelData(accounts: Account[]): PanelData {
  return {
    accounts,
    overview: null,
    telemetry: null,
    levels: DEFAULT_STATUS_LEVELS,
    gateways: { cliproxyUrl: null, litellmUrl: null },
    intervalMin: 5,
    telegram: false,
  };
}

function runUiTests() {
  console.log('Suite 2: UI helpers & rendered states (AccountsPage + AccountPanel)');

  const healthyIdle = makeAccount({
    id: 'agy-1',
    name: 'worker-c@devbox-01',
    readOnly: true,
    linuxUser: 'worker-c',
    linuxHost: 'devbox-01',
  });
  const healthyInUse = makeAccount({
    id: 'agy-2',
    name: 'worker-a@devbox-01',
    readOnly: true,
    linuxUser: 'worker-a',
    linuxHost: 'devbox-01',
    activeSession: { startedAt: new Date(Date.now() - 12 * 60_000).toISOString(), host: 'devbox-01' },
  });
  const verifyAcc = makeAccount({
    id: 'agy-3',
    name: 'worker-b@devbox-01',
    readOnly: true,
    linuxUser: 'worker-b',
    linuxHost: 'devbox-01',
    lastStatus: 'needs_verification',
    lastError: 'Please verify your account in the Antigravity app.',
    latestSnapshot: {
      accountId: 'agy-3',
      providerType: 'antigravity',
      planName: 'Pro',
      status: 'needs_verification',
      errorMessage: 'Please verify your account in the Antigravity app.',
      fetchedAt: new Date(Date.now() - 75 * 60_000).toISOString(),
      buckets: [],
    },
  });
  const quarantinedAcc = makeAccount({
    id: 'agy-5',
    name: 'worker-d@devbox-01',
    readOnly: true,
    linuxUser: 'worker-d',
    linuxHost: 'devbox-01',
    lastStatus: 'quarantined',
    latestSnapshot: {
      accountId: 'agy-5',
      providerType: 'antigravity',
      planName: 'Pro',
      status: 'quarantined',
      errorMessage: 'HTTP 403 restriction notice',
      fetchedAt: new Date(Date.now() - 3 * 3600_000).toISOString(),
      buckets: [],
    },
  });
  const reauthAcc = makeAccount({
    id: 'agy-6',
    name: 'worker-e@devbox-02',
    readOnly: true,
    linuxUser: 'worker-e',
    linuxHost: 'devbox-02',
    lastStatus: 'reauth_required',
    latestSnapshot: {
      accountId: 'agy-6',
      providerType: 'antigravity',
      planName: 'Pro',
      status: 'reauth_required',
      errorMessage: 'HTTP 401 UNAUTHENTICATED',
      fetchedAt: new Date(Date.now() - 52 * 60_000).toISOString(),
      buckets: [],
    },
  });
  const claudeDirect = makeAccount({
    id: 'cld-1',
    name: 'claude-max-01',
    providerType: 'claude',
    readOnly: false,
  });

  const data = makePanelData([healthyIdle, healthyInUse, verifyAcc, quarantinedAcc, reauthAcc, claudeDirect]);

  // 1. Helper checks
  assert.equal(lockStepsOf('healthy', healthyIdle), null, 'Healthy account has no lock steps');
  assert.equal(lockStepsOf('exhausted', healthyIdle), null, 'Exhausted account has no lock steps');
  assert.equal(lockStepsOf('cooldown', healthyIdle), null, 'Cooldown account has no lock steps');
  assert.equal(lockStepsOf('needs_verification', verifyAcc)?.steps.length, 3);
  assert.equal(lockStepsOf('quarantined', quarantinedAcc)?.steps.length, 3);
  assert.equal(lockStepsOf('tos', quarantinedAcc)?.steps.length, 3);
  assert.equal(lockStepsOf('reauth', reauthAcc)?.steps.length, 3);

  assert.ok(updatedAtOf(claudeDirect), 'updatedAtOf works for direct non-readOnly accounts too');
  const tip = updatedTooltipOf(healthyIdle);
  assert.ok(tip.includes(IDLE_READING_NOTE), 'Updated tooltip includes neutral idle reading explanation');
  assert.ok(!/unverified|stale/i.test(tip), 'Updated tooltip must not warn about unverified/stale readings');

  assert.equal(activeSessionOf(healthyInUse).inUse, true);
  assert.ok(activeSessionOf(healthyInUse).tooltip?.includes('devbox-01'));
  assert.equal(activeSessionOf(healthyIdle).inUse, false);

  assert.ok(statusTooltipOf(data, verifyAcc).includes('verification required'));
  assert.ok(statusTooltipOf(data, quarantinedAcc).includes('quarantined'));
  assert.ok(statusTooltipOf(data, reauthAcc).includes('sign-in expired'));

  // 2. AccountsPage table view: Updated column, In use pill, Read-Only tooltip, NO check-once button (Variant A)
  const tableHtml = renderToStaticMarkup(
    React.createElement(AccountsPage, {
      data,
      route: { path: 'accounts', param: undefined, params: new URLSearchParams() },
      openAccount: () => {},
    })
  );
  assert.ok(tableHtml.includes('>Updated<'), 'Accounts table renders uniform Updated column header');
  assert.ok(tableHtml.includes('In use'), 'Accounts table renders In use filter & marker');
  assert.ok(tableHtml.includes(READONLY_TOOLTIP), 'Read-Only badge keeps explanatory tooltip');
  assert.ok(!tableHtml.includes('I verified it — check once'), 'Variant A: rows must not render check-once button');

  // 3. AccountsPage filtered by In use shows only active accounts
  const inUseHtml = renderToStaticMarkup(
    React.createElement(AccountsPage, {
      data,
      route: { path: 'accounts', param: undefined, params: new URLSearchParams('status=inuse') },
      openAccount: () => {},
    })
  );
  assert.ok(inUseHtml.includes('worker-a@devbox-01'));
  assert.ok(!inUseHtml.includes('worker-c@devbox-01'));

  // 4. AccountPanel on locked local_linux account WITHOUT checkOnceCapable hides check-once button, keeps steps
  for (const locked of [verifyAcc, quarantinedAcc, reauthAcc]) {
    const panelHtml = renderToStaticMarkup(
      React.createElement(AccountPanel, {
        data,
        account: locked,
        onClose: () => {},
        reload: async () => {},
        notify: () => {},
      })
    );
    assert.ok(!panelHtml.includes('I verified it — check once'), `AccountPanel hides check-once button when capability absent for ${locked.id}`);
    assert.ok(panelHtml.includes('d-steps'), `AccountPanel renders recovery steps list for ${locked.id}`);
  }

  // 4b. AccountPanel on locked local_linux account WITH checkOnceCapable: true and direct locked account shows check-once button & tooltip
  const verifyCapableAcc: Account = { ...verifyAcc, checkOnceCapable: true };
  const directLockedAcc: Account = { ...claudeDirect, lastStatus: 'reauth_required' };
  for (const locked of [verifyCapableAcc, directLockedAcc]) {
    const panelHtml = renderToStaticMarkup(
      React.createElement(AccountPanel, {
        data: makePanelData([locked]),
        account: locked,
        onClose: () => {},
        reload: async () => {},
        notify: () => {},
      })
    );
    assert.ok(panelHtml.includes('I verified it — check once'), `AccountPanel shows check-once button for ${locked.id}`);
    assert.ok(panelHtml.includes('role="tooltip"'), `AccountPanel includes tooltip for ${locked.id}`);
    assert.ok(panelHtml.includes('d-steps'), `AccountPanel renders recovery steps list for ${locked.id}`);
  }

  // 5. AccountPanel on healthy account NEVER renders check-once button or lock banner
  const healthyPanelHtml = renderToStaticMarkup(
    React.createElement(AccountPanel, {
      data,
      account: healthyIdle,
      onClose: () => {},
      reload: async () => {},
      notify: () => {},
    })
  );
  assert.ok(!healthyPanelHtml.includes('I verified it — check once'), 'Healthy AccountPanel must never show check-once button');
  assert.ok(!healthyPanelHtml.includes('d-steps'), 'Healthy AccountPanel must never show lock recovery steps');
  assert.ok(!healthyPanelHtml.includes('Reading freshness'), 'AccountPanel no longer duplicates Reading freshness section');
  assert.ok(healthyPanelHtml.includes(IDLE_READING_NOTE), 'AccountPanel includes neutral idle reading note');

  // 6. AccountPanel on pending recovery check disables button and shows pending bar
  const pendingAcc: Account = {
    ...verifyCapableAcc,
    pendingRecoveryCheck: {
      requestId: 'req-1',
      status: 'pending',
      requestedAt: new Date().toISOString(),
    },
  };
  const pendingPanelHtml = renderToStaticMarkup(
    React.createElement(AccountPanel, {
      data: makePanelData([pendingAcc]),
      account: pendingAcc,
      onClose: () => {},
      reload: async () => {},
      notify: () => {},
    })
  );
  assert.ok(pendingPanelHtml.includes('Check requested (1 pending)'), 'Pending recovery check updates button label');
  assert.ok(pendingPanelHtml.includes('disabled=""'), 'Pending recovery check disables button');

  // 7. AccountPanel on failed recovery check renders persisted failure reason and unlocks button
  const failedAcc: Account = {
    ...verifyCapableAcc,
    pendingRecoveryCheck: {
      requestId: 'req-fail-1',
      status: 'failed',
      requestedAt: new Date(Date.now() - 30_000).toISOString(),
      completedAt: new Date().toISOString(),
      outcome: 'Transient network error',
    },
  };
  const failedPanelHtml = renderToStaticMarkup(
    React.createElement(AccountPanel, {
      data: makePanelData([failedAcc]),
      account: failedAcc,
      onClose: () => {},
      reload: async () => {},
      notify: () => {},
    })
  );
  assert.ok(failedPanelHtml.includes('Check failed:'), 'Failed recovery check renders Check failed banner');
  assert.ok(failedPanelHtml.includes('Transient network error'), 'Failed recovery check renders outcome');
  assert.ok(!failedPanelHtml.includes('Check requested (1 pending)'), 'Failed recovery check unlocks button');

  console.log('  ✓ [PASS] UI helpers, Variant A AccountsPage, and AccountPanel locked/healthy/pending states');
}

async function main() {
  await runServerTests();
  runUiTests();
  console.log('\nALL FQD PRODUCT ADDITIONS TESTS PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
