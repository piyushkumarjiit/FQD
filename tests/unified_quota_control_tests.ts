import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/src/app';
import { Store } from '../server/src/store';
import { Tracker } from '../server/src/tracker';
import { QuotaCache, type AdvisoryCooldown } from '../server/src/quotaCache';
import { canonicalizeIp, isIpInAllowlist, validateAllowlistEntry } from '../server/src/auth';
import { makeBucket } from '../src/services/providers/common';

async function run() {
  // 1. IP canonicalization & BlockList matching
  assert.equal(canonicalizeIp('::ffff:203.0.113.10'), '203.0.113.10');
  assert.equal(canonicalizeIp('fe80::1%eth0'), 'fe80::1');
  assert.equal(validateAllowlistEntry('::ffff:203.0.113.10'), '203.0.113.10');
  assert.equal(validateAllowlistEntry('203.0.113.0/24'), '203.0.113.0/24');
  assert.equal(validateAllowlistEntry('not-an-ip'), null);
  assert.equal(isIpInAllowlist('::ffff:203.0.113.10', ['203.0.113.0/24']), true);
  assert.equal(isIpInAllowlist('198.51.100.10', ['203.0.113.0/24']), false);

  const dir = mkdtempSync(join(tmpdir(), 'fqd-unified-test-'));
  process.env.APP_SECRET = 'a'.repeat(32);
  const store = new Store(dir, 'test.db', 'a'.repeat(32));
  const tracker = new Tracker(store);
  const advisoryCooldowns = new Map<string, AdvisoryCooldown>();
  const quotaCache = new QuotaCache(
    () => store.listAccounts(),
    () => ({
      intervalSec: tracker.isPollingPaused() ? 0 : tracker.intervalMin() * 60,
      manualHolds: store.listActiveManualHolds(),
      advisoryCooldowns,
      idleSkipConfirmedAt: tracker.getIdleSkipConfirmedAt(),
    })
  );

  const apiToken = 'api-token-123456789012345678901234';
  const localIngestToken = 'ingest-token-12345678901234567890';
  const server = createApp(
    {
      adminPassword: 'strong-test-password-1234',
      appSecret: 'a'.repeat(32),
      apiToken,
      localIngestToken,
      secureCookies: false,
      trustProxy: false,
      webDir: dir,
    },
    { store, tracker, quotaCache, advisoryCooldowns }
  );

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 2. Manual <-> Auto interval preservation
    tracker.setIntervalMin(30);
    assert.equal(tracker.intervalMin(), 30);
    assert.equal(tracker.isPollingPaused(), false);
    tracker.setPollingMode('manual');
    assert.equal(tracker.isPollingPaused(), true);
    assert.equal(tracker.intervalMin(), 30, 'Manual mode must preserve saved 30m interval');
    tracker.setPollingMode('auto');
    assert.equal(tracker.isPollingPaused(), false);
    assert.equal(tracker.intervalMin(), 30, 'Switching back to auto restores 30m interval');

    // 3. Seed one CPA/native-like account and one local_linux account
    await tracker.ingestLocalSnapshot({
      linuxUser: 'fqd-worker',
      linuxHost: 'dev-host-01',
      providerType: 'claude',
      email: 'local@example.com',
      plan: 'Max',
      activeAt: new Date().toISOString(),
      snapshot: {
        accountId: 'local:dev-host-01:fqd-worker:claude',
        providerType: 'claude',
        planName: 'Max',
        status: 'ok',
        fetchedAt: new Date().toISOString(),
        buckets: [makeBucket('five_hour', '5h', 'session_5h', 85, null)],
        email: 'local@example.com',
      },
    });
    store.upsertAccount({
      id: 'cpa-claude-1',
      name: 'CPA Claude',
      providerType: 'claude',
      email: 'cpa@example.com',
      plan: 'Max',
      isActive: true,
      orderIndex: 0,
      createdAt: new Date().toISOString(),
      lastStatus: 'ok',
      lastSyncAt: new Date().toISOString(),
      latestSnapshot: {
        accountId: 'cpa-claude-1',
        providerType: 'claude',
        planName: 'Max',
        status: 'ok',
        fetchedAt: new Date().toISOString(),
        buckets: [makeBucket('five_hour', '5h', 'session_5h', 10, null)],
      },
    });
    quotaCache.invalidateImmediate();

    // 4. Recommend ranking: CPA (90%, guidance undefined -> normal=1) beats local_linux (15%) and excludes local_linux when linuxHost/source not specified
    const recDefault = await fetch(`${base}/api/quota/recommend?provider=claude&limit=5`, {
      headers: { Authorization: `Bearer ${apiToken}` },
    });
    assert.equal(recDefault.status, 200);
    const recJson = (await recDefault.json()) as any;
    assert.equal(recJson.recommended.id, 'cpa-claude-1');
    assert.equal(recJson.candidatesCount, 1, 'local_linux excluded unless source/host/user matches');

    const recLocal = await fetch(`${base}/api/quota/recommend?provider=claude&linuxHost=dev-host-01&limit=5`, {
      headers: { Authorization: `Bearer ${apiToken}` },
    });
    const recLocalJson = (await recLocal.json()) as any;
    assert.equal(recLocalJson.candidatesCount, 1);
    assert.equal(recLocalJson.recommended.id, 'local:dev-host-01:fqd-worker:claude');

    // 5. Node token lifecycle + auth isolation
    const tokCreate = await fetch(`${base}/api/nodes/tokens`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiToken}` },
      body: JSON.stringify({ label: 'test-node-162' }),
    });
    assert.equal(tokCreate.status, 201);
    const { token: nodeToken, record: tokRec } = (await tokCreate.json()) as any;
    assert.ok(nodeToken.startsWith('fqd_node_'));

    const nodeQuota = await fetch(`${base}/api/quota/recommend?provider=claude`, {
      headers: { Authorization: `Bearer ${nodeToken}` },
    });
    assert.equal(nodeQuota.status, 200);

    // 6. Advisory-only report-error hides CPA account from recommend without writing manual holds
    const repErr = await fetch(`${base}/api/quota/report-error`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${nodeToken}` },
      body: JSON.stringify({ accountId: 'cpa-claude-1', statusCode: 429, ttlSeconds: 120 }),
    });
    assert.equal(repErr.status, 200);
    assert.equal(store.listActiveManualHolds().length, 0, 'report-error must NOT create cpa_manual_holds');

    const recAfterErr = await fetch(`${base}/api/quota/recommend?provider=claude&linuxHost=dev-host-01`, {
      headers: { Authorization: `Bearer ${nodeToken}` },
    });
    const recAfterErrJson = (await recAfterErr.json()) as any;
    assert.equal(recAfterErrJson.recommended.id, 'local:dev-host-01:fqd-worker:claude');

    // Revoke node token -> 401
    const revResp = await fetch(`${base}/api/nodes/tokens/${tokRec.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${apiToken}` },
    });
    assert.equal(revResp.status, 200);
    const revokedQuota = await fetch(`${base}/api/quota`, {
      headers: { Authorization: `Bearer ${nodeToken}` },
    });
    assert.equal(revokedQuota.status, 401);

    // 7. IP Allowlist: off -> 401; allowlist 127.0.0.1 -> GET 200, cross-origin POST 403, JSON same-origin POST 200, invalid Bearer -> 401
    const unauthBefore = await fetch(`${base}/api/quota`);
    assert.equal(unauthBefore.status, 401);

    const setAllow = await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiToken}` },
      body: JSON.stringify({ unauthenticatedQuotaRead: { mode: 'allowlist', allowlist: ['127.0.0.1'] } }),
    });
    assert.equal(setAllow.status, 200);

    const unauthAfter = await fetch(`${base}/api/quota/recommend?provider=claude`);
    assert.equal(unauthAfter.status, 200);

    const invalidBearerOnAllowlist = await fetch(`${base}/api/quota`, {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    assert.equal(invalidBearerOnAllowlist.status, 401, 'Invalid bearer must not fall back to IP allowlist');

    const csrfPost = await fetch(`${base}/api/quota/report-error`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', Origin: 'https://evil.example' },
      body: JSON.stringify({ accountId: 'cpa-claude-1', statusCode: 429 }),
    });
    assert.equal(csrfPost.status, 403, 'Cross-origin non-JSON POST must be blocked');

    // 8. Timed hold on local_linux via /api/accounts/:id/hold reflects in /api/local/usage
    const holdLocal = await fetch(`${base}/api/accounts/${encodeURIComponent('local:dev-host-01:fqd-worker:claude')}/hold`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiToken}` },
      body: JSON.stringify({ hold: 'airgap', ttlSeconds: 300, reason: 'Testing local hold' }),
    });
    assert.equal(holdLocal.status, 200);

    const usagePush = await fetch(`${base}/api/local/usage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${localIngestToken}` },
      body: JSON.stringify({ linuxUser: 'fqd-worker', linuxHost: 'dev-host-01', provider: 'claude', events: [] }),
    });
    assert.equal(usagePush.status, 200);
    const usagePushJson = (await usagePush.json()) as any;
    assert.equal(usagePushJson.paused, true);
    assert.ok(usagePushJson.holdExpiresAt);
    assert.equal(usagePushJson.netDebounceSec, 300);

    console.log('✓ All unified_quota_control_tests passed!');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore Windows SQLite file lock on temp cleanup
    }
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
