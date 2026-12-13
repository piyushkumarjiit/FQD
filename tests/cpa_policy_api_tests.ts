import assert from 'node:assert/strict';
import fs from 'node:fs';
import { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import yaml from 'yaml';
import { createApp } from '../server/src/app';
import {
  computeWatermarkTargets,
  type EngineState,
  type WatermarkPolicyConfig,
  type WatermarkSnapshot,
} from '../server/src/cpaWatermarkEngine';
import {
  CpaPolicyLoader,
  DEFAULT_WATERMARK_POLICY,
  serializePolicyToYaml,
  validateWatermarkPolicy,
} from '../server/src/cpaWatermarkPolicy';
import { Store, type ServerAccount } from '../server/src/store';
import { Tracker } from '../server/src/tracker';

async function runTests(): Promise<void> {
  let passed = 0;
  const test = async (name: string, fn: () => void | Promise<void>) => {
    await fn();
    console.log(`  ✓ [PASS] ${name}`);
    passed++;
  };

  console.log('========================================');
  console.log('  CPA POLICY SAVE & ROUND-TRIP TESTS    ');
  console.log('========================================');

  await test('serializePolicyToYaml round-trips ban-safe burn_urgency policy', () => {
    const policy = structuredClone(DEFAULT_WATERMARK_POLICY);
    policy.intervalSec = 60;
    policy.pro.rotationStrategy = 'burn_urgency';
    policy.pro.drainPct = 20;
    policy.pro.drainRecoveryPct = 25;
    policy.pro.hardStopPct = 5;
    policy.pro.hardStopRecoveryPct = 8;
    policy.pro.urgencyFloorPct = 21;
    policy.pro.terminalFloorPct = 6;
    policy.providers = {
      claude: { mode: 'enforce', pro: { ...policy.pro } },
      antigravity: { mode: 'shadow' },
      gemini: { mode: 'shadow' },
    };
    const yml = serializePolicyToYaml(policy);
    const parsed = yaml.parse(yml);
    const validated = validateWatermarkPolicy(parsed);
    assert.equal(validated.ok, true);
    if (validated.ok) {
      assert.equal(validated.policy.intervalSec, 60);
      assert.equal(validated.policy.pro.rotationStrategy, 'burn_urgency');
      assert.equal(validated.policy.providers?.claude?.mode, 'enforce');
      assert.equal(validated.policy.providers?.antigravity?.mode, 'shadow');
      assert.equal(validated.policy.providers?.gemini?.mode, 'shadow');
    }
  });

  await test('CpaPolicyLoader.savePolicy writes atomically and hot-reloads immediately', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fqd-policy-save-'));
    try {
      const policyPath = path.join(tmpDir, 'watermark-policy.yaml');
      let notified = 0;
      const loader = new CpaPolicyLoader({
        customFilePath: policyPath,
        allowedRoots: [tmpDir],
        onPolicyChange: () => {
          notified++;
        },
      });
      loader.loadPolicy();
      assert.equal(loader.getWritablePath(), path.resolve(policyPath));

      const next = structuredClone(loader.getRawPolicy());
      next.intervalSec = 60;
      next.pro.rotationStrategy = 'burn_urgency';
      next.pro.drainPct = 15;
      next.pro.drainRecoveryPct = 20;
      next.pro.hardStopPct = 4;
      next.pro.hardStopRecoveryPct = 6;
      next.pro.urgencyFloorPct = 16;
      next.pro.terminalFloorPct = 5;
      next.providers = { claude: { mode: 'enforce' }, antigravity: { mode: 'shadow' } };

      const res = loader.savePolicy(next);
      assert.equal(res.ok, true);
      assert.equal(notified, 1);
      assert.equal(fs.existsSync(policyPath), true);
      assert.equal(loader.getRawPolicy().pro.drainPct, 15);
      assert.equal(loader.getRawPolicy().pro.hardStopPct, 4);
      assert.equal(loader.getRawPolicy().pro.rotationStrategy, 'burn_urgency');
      assert.equal(loader.getRawPolicy().providers?.claude?.mode, 'enforce');

      // Re-reading from disk with a fresh loader produces the same values
      const loader2 = new CpaPolicyLoader({
        customFilePath: policyPath,
        allowedRoots: [tmpDir],
      });
      loader2.loadPolicy();
      assert.equal(loader2.getRawPolicy().pro.drainPct, 15);
      assert.equal(loader2.getRawPolicy().providers?.antigravity?.mode, 'shadow');
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  await test('CpaPolicyLoader.savePolicy rejects invalid bounds without touching disk', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fqd-policy-invalid-'));
    try {
      const policyPath = path.join(tmpDir, 'watermark-policy.yaml');
      const loader = new CpaPolicyLoader({
        customFilePath: policyPath,
        allowedRoots: [tmpDir],
      });
      loader.loadPolicy();

      const bad = structuredClone(loader.getRawPolicy());
      bad.pro.hardStopPct = 25;
      bad.pro.drainPct = 20; // invalid: hardStopPct >= drainPct
      const res = loader.savePolicy(bad);
      assert.equal(res.ok, false);
      assert.equal(fs.existsSync(policyPath), false);
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  await test('usage_window_history buckets jittered window_end_ts into 1 row with MAX metrics', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fqd-window-jitter-'));
    try {
      const store = new Store(tmpDir, 'test.db', 'policy-api-test-secret-0123456789');
      const now = Date.now();
      const bucketEnd = Math.ceil((now + 2 * 3600_000) / 300_000) * 300_000;
      const jitter1 = bucketEnd + 18_250; // rounds to bucketEnd
      const jitter2 = bucketEnd - 42_100; // also rounds to bucketEnd

      const acc: ServerAccount = {
        id: 'acc-jitter-1',
        name: 'claude-jitter@example.com',
        providerType: 'claude',
        plan: 'pro',
        email: 'claude-jitter@example.com',
        orderIndex: 0,
        isActive: true,
        lastStatus: 'ok',
        createdAt: new Date(now).toISOString(),
        latestSnapshot: {
          accountId: 'acc-jitter-1',
          providerType: 'claude',
          planName: 'pro',
          status: 'ok',
          fetchedAt: new Date(now).toISOString(),
          buckets: [
            {
              id: 'five_hour',
              label: '5h session',
              windowType: 'session_5h',
              utilizationPercent: 35,
              remainingPercent: 65,
              resetsAt: new Date(jitter1).toISOString(),
              isExhausted: false,
              severity: 'normal',
            },
          ],
        },
      };

      store.addCpaUsage([
        {
          requestId: 'r-1',
          ts: now - 600_000,
          email: 'claude-jitter@example.com',
          model: 'claude-sonnet-4',
          inputTokens: 1000,
          outputTokens: 500,
          totalTokens: 1500,
          failed: false,
        },
      ]);
      store.upsertAccount(acc);

      // Second poll with jittered resetsAt + additional usage
      store.addCpaUsage([
        {
          requestId: 'r-2',
          ts: now - 60_000,
          email: 'claude-jitter@example.com',
          model: 'claude-sonnet-4',
          inputTokens: 2000,
          outputTokens: 1000,
          totalTokens: 3000,
          failed: false,
        },
      ]);
      store.upsertAccount({
        ...acc,
        latestSnapshot: {
          ...acc.latestSnapshot!,
          buckets: [
            {
              id: 'five_hour',
              label: '5h session',
              windowType: 'session_5h',
              utilizationPercent: 62,
              remainingPercent: 38,
              resetsAt: new Date(jitter2).toISOString(),
              isExhausted: false,
              severity: 'normal',
            },
          ],
        },
      });

      const hist = store.listWindowHistory('acc-jitter-1');
      assert.equal(hist.length, 1);
      assert.equal(hist[0].windowEndTs, bucketEnd);
      assert.equal(hist[0].windowStartTs, bucketEnd - 5 * 3600_000);
      assert.equal(hist[0].requests, 2);
      assert.equal(hist[0].totalTokens, 4500);
      assert.equal(hist[0].maxUsedPct, 62);
      store.close();
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  await test('Store init migration collapses duplicate jittered usage_window_history rows using MAX/MIN', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fqd-window-mig-'));
    try {
      const store1 = new Store(tmpDir, 'test.db', 'policy-api-test-secret-0123456789');
      store1.close();

      const bucketEnd = Math.round(1_760_000_000_000 / 300_000) * 300_000;
      const db = new DatabaseSync(path.join(tmpDir, 'test.db'));
      const insert = db.prepare(
        `INSERT INTO usage_window_history
         (account_id, window_type, window_start_ts, window_end_ts, requests, input_tokens, output_tokens, cache_read_tokens, total_tokens, max_used_pct, exhausted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      insert.run('acc-1', '5h', bucketEnd + 11_000 - 18_000_000, bucketEnd + 11_000, 4, 100, 50, 20, 170, 55, bucketEnd - 5000);
      insert.run('acc-1', '5h', bucketEnd - 29_000 - 18_000_000, bucketEnd - 29_000, 9, 80, 90, 10, 180, 100, bucketEnd - 9000);
      insert.run('acc-1', '5h', bucketEnd + 44_000 - 18_000_000, bucketEnd + 44_000, 7, 120, 40, 30, 190, null, null);
      db.close();

      // Re-opening Store runs deduplication migration idempotently
      const store2 = new Store(tmpDir, 'test.db', 'policy-api-test-secret-0123456789');
      const hist = store2.listWindowHistory('acc-1');
      assert.equal(hist.length, 1);
      assert.equal(hist[0].windowEndTs, bucketEnd);
      assert.equal(hist[0].windowStartTs, bucketEnd - 5 * 3600_000);
      assert.equal(hist[0].requests, 9);
      assert.equal(hist[0].inputTokens, 120);
      assert.equal(hist[0].outputTokens, 90);
      assert.equal(hist[0].cacheReadTokens, 30);
      assert.equal(hist[0].totalTokens, 190);
      assert.equal(hist[0].maxUsedPct, 100);
      assert.equal(hist[0].exhaustedAt, bucketEnd - 9000);
      store2.close();

      // Re-opening again stays idempotent
      const store3 = new Store(tmpDir, 'test.db', 'policy-api-test-secret-0123456789');
      assert.equal(store3.listWindowHistory('acc-1').length, 1);
      store3.close();
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {}
    }
  });

  await test('GET /api/cpa/policy returns linkedProviders from active cpa_links', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fqd-policy-linked-'));
    const secret = 'policy-api-test-secret-0123456789';
    const token = 'policy-api-test-token-0123456789abcdef';
    const store = new Store(tmpDir, 'test.db', secret);
    const tracker = new Tracker(store);
    const loader = new CpaPolicyLoader({
      customFilePath: path.join(tmpDir, 'watermark-policy.yaml'),
      allowedRoots: [tmpDir],
    });
    loader.loadPolicy();

    store.upsertAccount({
      id: 'acc-claude',
      name: 'claude-1',
      providerType: 'claude',
      orderIndex: 0,
      isActive: true,
      plan: 'pro',
      lastStatus: 'ok',
      createdAt: new Date(0).toISOString(),
    });
    store.upsertCpaLink({
      accountId: 'acc-claude',
      identityKey: 'claude:1',
      cpaName: 'claude-seat-1.json',
      authIndex: 'idx-1',
      state: 'linked',
      lastSeenAt: Date.now(),
      unlinkedAt: null,
      routingJson: null,
    });
    store.upsertAccount({
      id: 'acc-codex',
      name: 'codex-1',
      providerType: 'chatgpt',
      orderIndex: 1,
      isActive: true,
      plan: 'pro',
      lastStatus: 'ok',
      createdAt: new Date(0).toISOString(),
    });
    store.upsertCpaLink({
      accountId: 'acc-codex',
      identityKey: 'codex:1',
      cpaName: 'codex-seat-1.json',
      authIndex: 'idx-2',
      state: 'linked',
      lastSeenAt: Date.now(),
      unlinkedAt: null,
      routingJson: null,
    });

    const app = createApp(
      { adminPassword: 'x'.repeat(40), appSecret: secret, apiToken: token, secureCookies: false, trustProxy: false, webDir: tmpDir },
      { store, tracker, policyLoader: loader }
    );
    await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
    try {
      const res = await fetch(`${base}/api/cpa/policy`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { linkedProviders?: string[] };
      assert.deepEqual((body.linkedProviders ?? []).sort(), ['claude', 'codex']);
    } finally {
      await new Promise<void>((resolve) => app.close(() => resolve()));
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await test('drain_one policy validates hardStopPct=0, minStandbyWeight=1, and YAML round-trips', () => {
    const policy = structuredClone(DEFAULT_WATERMARK_POLICY);
    policy.mode = 'enforce';
    policy.intervalSec = 60;
    policy.pro.rotationStrategy = 'drain_one';
    policy.pro.drainPct = 20;
    policy.pro.drainRecoveryPct = 25;
    policy.pro.hardStopPct = 0;
    policy.pro.hardStopRecoveryPct = 3;
    policy.pro.urgencyFloorPct = 21;
    policy.pro.terminalFloorPct = 1;
    policy.pro.minStandbyWeight = 1;
    policy.pro.weightMinDwellSec = 600;

    const yml = serializePolicyToYaml(policy);
    const parsed = yaml.parse(yml);
    const validated = validateWatermarkPolicy(parsed);
    assert.equal(validated.ok, true);
    if (validated.ok) {
      assert.equal(validated.policy.pro.rotationStrategy, 'drain_one');
      assert.equal(validated.policy.pro.hardStopPct, 0);
      assert.equal(validated.policy.pro.hardStopRecoveryPct, 3);
      assert.equal(validated.policy.pro.terminalFloorPct, 1);
      assert.equal(validated.policy.pro.minStandbyWeight, 1);
    }

    // Also test snake_case validation directly
    const snakeRes = validateWatermarkPolicy({
      pro: {
        rotation_strategy: 'drain_one',
        drain_pct: 20,
        drain_recovery_pct: 25,
        hard_stop_pct: 0,
        hard_stop_recovery_pct: 3,
        urgency_floor_pct: 21,
        terminal_floor_pct: 1,
        min_standby_weight: 1,
      },
    });
    assert.equal(snakeRes.ok, true);
  });

  await test('drain_one computeWatermarkTargets picks 1 Primary W=100, standby W=1, spills to #2 at <=20%, and finishes #1 to >0%', () => {
    const now = 1_700_000_000_000;
    const HOUR = 3_600_000;
    const policy: WatermarkPolicyConfig = {
      mode: 'enforce',
      pro: {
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
      },
    };
    const makeSnap = (
      name: string,
      quotaEff: number,
      hoursToReset: number,
      extra: Partial<WatermarkSnapshot> = {}
    ): WatermarkSnapshot => ({
      cpaName: name,
      accountId: `acc-${name}`,
      provider: 'claude',
      tier: 'pro',
      modality: 'subscription_pool',
      quotaEffectivePct: quotaEff,
      burnRatePerMin: 0,
      stalenessSec: 10,
      isCooldown: false,
      currentWeight: 1,
      managed: true,
      weeklyRemainingPct: quotaEff,
      weeklyResetsAtMs: now + hoursToReset * HOUR,
      sessionRemainingPct: 90,
      ...extra,
    });

    // Step 1: 3 healthy accounts -> highest urgency (#1: 80% / 24h = 2.46) gets W=100, standbys get W=1
    let state: EngineState = { mode: 'enforce', tierStates: {}, accountStates: {}, generation: 0 };
    const r1 = computeWatermarkTargets(
      [
        makeSnap('acct-1', 80, 24),
        makeSnap('acct-2', 80, 72),
        makeSnap('acct-3', 80, 120),
      ],
      policy,
      state,
      now
    );
    assert.equal(r1.targets.get('acct-1')?.targetWeight, 100);
    assert.equal(r1.targets.get('acct-2')?.targetWeight, 1);
    assert.equal(r1.targets.get('acct-3')?.targetWeight, 1);
    state = r1.nextState;

    // Step 2: Within 600s dwell, acct-1 stays Primary even if acct-2 urgency becomes higher
    const r2 = computeWatermarkTargets(
      [
        makeSnap('acct-1', 40, 48, { currentWeight: 100 }),
        makeSnap('acct-2', 90, 24, { currentWeight: 1 }),
        makeSnap('acct-3', 80, 120, { currentWeight: 1 }),
      ],
      policy,
      state,
      now + 120_000
    );
    assert.equal(r2.targets.get('acct-1')?.targetWeight, 100);
    assert.equal(r2.targets.get('acct-2')?.targetWeight, 1);
    state = r2.nextState;

    // Step 3: Within dwell, acct-1 drops to <= 20% -> enters drain (W=1) and acct-2 is immediately promoted to W=100!
    const r3 = computeWatermarkTargets(
      [
        makeSnap('acct-1', 18, 24, { currentWeight: 100 }),
        makeSnap('acct-2', 90, 24, { currentWeight: 1 }),
        makeSnap('acct-3', 80, 120, { currentWeight: 1 }),
      ],
      policy,
      state,
      now + 180_000
    );
    assert.equal(r3.targets.get('acct-1')?.targetWeight, 1);
    assert.equal(r3.nextState.accountStates['acct-1']?.state, 'drain');
    assert.equal(r3.targets.get('acct-2')?.targetWeight, 100);
    assert.equal(r3.targets.get('acct-3')?.targetWeight, 1);
    state = r3.nextState;

    // Step 4: acct-1 burns down to 2% with high burnRate (projected < 0%), hardStopPct=0 -> stays in drain (W=1), NOT hard_stop
    const r4 = computeWatermarkTargets(
      [
        makeSnap('acct-1', 2, 24, { currentWeight: 1, burnRatePerMin: 10 }),
        makeSnap('acct-2', 85, 24, { currentWeight: 100 }),
        makeSnap('acct-3', 80, 120, { currentWeight: 1 }),
      ],
      policy,
      state,
      now + 240_000
    );
    assert.equal(r4.targets.get('acct-1')?.targetWeight, 1);
    assert.equal(r4.nextState.accountStates['acct-1']?.state, 'drain');
    assert.equal(r4.targets.get('acct-2')?.targetWeight, 100);
    state = r4.nextState;

    // Step 5: acct-1 hits 0% -> enters hard_stop (W=0)
    const r5 = computeWatermarkTargets(
      [
        makeSnap('acct-1', 0, 24, { currentWeight: 1 }),
        makeSnap('acct-2', 80, 24, { currentWeight: 100 }),
        makeSnap('acct-3', 80, 120, { currentWeight: 1 }),
      ],
      policy,
      state,
      now + 300_000
    );
    assert.equal(r5.targets.get('acct-1')?.targetWeight, 0);
    assert.equal(r5.nextState.accountStates['acct-1']?.state, 'hard_stop');
    assert.equal(r5.targets.get('acct-2')?.targetWeight, 100);

    // Step 6: 2-account pool (collective_fallback when #1 drains) still promotes #2 to W=100 and keeps #1 at W=1
    const rTwo = computeWatermarkTargets(
      [
        makeSnap('pair-1', 15, 24, { currentWeight: 100 }),
        makeSnap('pair-2', 80, 72, { currentWeight: 1 }),
      ],
      policy,
      {
        mode: 'enforce',
        tierStates: {},
        accountStates: {
          'pair-1': { state: 'healthy', enteredAt: now, targetWeight: 100, weightChangedAt: now },
          'pair-2': { state: 'healthy', enteredAt: now, targetWeight: 1, weightChangedAt: now },
        },
        generation: 1,
      },
      now + 60_000
    );
    assert.equal(rTwo.targets.get('pair-1')?.targetWeight, 1);
    assert.equal(rTwo.nextState.accountStates['pair-1']?.state, 'drain');
    assert.equal(rTwo.targets.get('pair-2')?.targetWeight, 100);
  });

  await test('30m quotaSyncIntervalSec keeps 19m-old healthy accounts out of stale drain and collective_fallback', () => {
    const now = 1_700_000_000_000;
    const HOUR = 3_600_000;
    const policy: WatermarkPolicyConfig = {
      mode: 'enforce',
      intervalSec: 60,
      quotaSyncIntervalSec: 1800,
      pro: {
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
      },
    };
    const makeSnap = (
      name: string,
      quotaEff: number,
      stalenessSec: number,
      hoursToReset: number,
      currentWeight: number
    ): WatermarkSnapshot => ({
      cpaName: name,
      accountId: `acc-${name}`,
      provider: 'claude',
      tier: 'pro',
      modality: 'subscription_pool',
      quotaEffectivePct: quotaEff,
      burnRatePerMin: 0,
      stalenessSec,
      isCooldown: false,
      currentWeight,
      managed: true,
      weeklyRemainingPct: quotaEff,
      weeklyResetsAtMs: now + hoursToReset * HOUR,
      sessionRemainingPct: 95,
    });

    const prevState: EngineState = {
      mode: 'enforce',
      tierStates: { 'claude:pro': 'normal' },
      accountStates: {
        'healthy-94': { state: 'healthy', enteredAt: now - 600_000, targetWeight: 100, weightChangedAt: now - 600_000 },
        'healthy-87': { state: 'healthy', enteredAt: now - 600_000, targetWeight: 1, weightChangedAt: now - 600_000 },
        'healthy-78': { state: 'healthy', enteredAt: now - 600_000, targetWeight: 1, weightChangedAt: now - 600_000 },
        'low-8': { state: 'drain', enteredAt: now - 600_000, targetWeight: 1, weightChangedAt: now - 600_000 },
      },
      generation: 1,
    };

    const res = computeWatermarkTargets(
      [
        makeSnap('healthy-94', 94, 1140, 24, 100),
        makeSnap('healthy-87', 87, 1140, 48, 1),
        makeSnap('healthy-78', 78, 1140, 72, 1),
        makeSnap('low-8', 8, 0, 120, 1),
      ],
      policy,
      prevState,
      now
    );

    assert.equal(res.nextState.tierStates['claude:pro'], 'normal');
    for (const name of ['healthy-94', 'healthy-87', 'healthy-78']) {
      assert.equal(res.nextState.accountStates[name]?.state, 'healthy');
      assert.notEqual(res.targets.get(name)?.reason, 'stale_telemetry_drain');
      assert.notEqual(res.targets.get(name)?.reason, 'collective_fallback');
    }
    // Weekly urgency telemetry at 19m remains valid and picks healthy-94 as primary (W=100)
    assert.equal(res.targets.get('healthy-94')?.targetWeight, 100);
    assert.equal(res.nextState.accountStates['low-8']?.state, 'drain');
    assert.notEqual(res.targets.get('low-8')?.targetWeight, 100);
    assert.equal(res.targets.get('low-8')?.targetWeight, 1);
  });

  console.log(`SUMMARY: Total: ${passed} | Passed: ${passed} | Failed: 0`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
