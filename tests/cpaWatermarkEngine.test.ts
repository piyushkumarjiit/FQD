import {
  computeWatermarkTargets,
  type WatermarkSnapshot,
  type WatermarkPolicyConfig,
  type EngineState,
} from '../server/src/cpaWatermarkEngine';

let totalTests = 0;
let passedTests = 0;
let failedTests = 0;

function assert(condition: boolean, testName: string, extraInfo?: string) {
  totalTests++;
  if (condition) {
    passedTests++;
    console.log(`  ✓ [PASS] ${testName}`);
  } else {
    failedTests++;
    console.error(`  ✗ [FAIL] ${testName} ${extraInfo ? `-> ${extraInfo}` : ''}`);
  }
}

function makeInitialState(mode: 'off' | 'shadow' | 'enforce' = 'enforce'): EngineState {
  return {
    mode,
    tierStates: {},
    accountStates: {},
    generation: 0,
  };
}

function makeProSnapshot(
  name: string,
  quotaEff: number,
  options: Partial<WatermarkSnapshot> = {}
): WatermarkSnapshot {
  return {
    cpaName: name,
    accountId: `acc-${name}`,
    provider: 'claude',
    tier: 'pro',
    modality: 'subscription_pool',
    quotaEffectivePct: quotaEff,
    burnRatePerMin: 0,
    stalenessSec: 10,
    isCooldown: false,
    currentWeight: 100,
    managed: true,
    ...options,
  };
}

function makeNonProSnapshot(
  name: string,
  quotaEff: number,
  options: Partial<WatermarkSnapshot> = {}
): WatermarkSnapshot {
  return {
    cpaName: name,
    accountId: `acc-${name}`,
    provider: 'antigravity',
    tier: 'non_pro',
    modality: 'subscription_pool',
    quotaEffectivePct: quotaEff,
    burnRatePerMin: 0,
    stalenessSec: 10,
    isCooldown: false,
    currentWeight: 0,
    managed: true,
    ...options,
  };
}

console.log('\n========================================');
console.log('  CPA WATERMARK ENGINE UNIT TESTS (WP-1)');
console.log('========================================\n');

// -----------------------------------------------------------------------------
// Suite 1: Pure Determinism & Zero I/O Side Effects
// -----------------------------------------------------------------------------
console.log('Suite 1: Determinism & Purity');
{
  const policy: WatermarkPolicyConfig = { mode: 'enforce' };
  const state = makeInitialState();
  const snaps = [
    makeProSnapshot('c1', 80, { burnRatePerMin: 0.5 }),
    makeProSnapshot('c2', 15, { burnRatePerMin: 1.0 }),
  ];

  const now = 1700000000000;
  const res1 = computeWatermarkTargets(snaps, policy, state, now);
  const res2 = computeWatermarkTargets(snaps, policy, state, now);

  assert(
    res1.targets.get('c1')?.targetWeight === res2.targets.get('c1')?.targetWeight,
    'Determinism: c1 weight identical across calls'
  );
  assert(
    res1.targets.get('c2')?.targetWeight === res2.targets.get('c2')?.targetWeight,
    'Determinism: c2 weight identical across calls'
  );
  assert(
    res1.nextState.generation === res2.nextState.generation,
    'Determinism: next generation identical'
  );
  assert(
    JSON.stringify(res1.writeBatch) === JSON.stringify(res2.writeBatch),
    'Determinism: writeBatch identical across invocations'
  );
}

// -----------------------------------------------------------------------------
// Suite 2: Multi-Window Projection Formula with Clamped Burn Rate
// -----------------------------------------------------------------------------
console.log('\nSuite 2: Multi-Window Projection Formula');
{
  const policy: WatermarkPolicyConfig = { mode: 'enforce' };
  const state = makeInitialState();

  // Account has nominal 25% quota, but burnRate is 6%/min.
  // Horizon = 65s, staleness = 15s -> total delta t = 80s = 80/60 = 1.333 min.
  // Projection delta = 6 * (80/60) = 8%.
  // Projected quota = 25 - 8 = 17% <= 20% drain threshold!
  // Therefore, it should enter drain (targetWeight = 1) even though nominal is 25% > 20%.
  const snaps = [
    makeProSnapshot('c1', 90), // healthy peer to avoid collective fallback
    makeProSnapshot('c2', 90), // healthy peer to avoid collective fallback
    makeProSnapshot('c3', 25, { burnRatePerMin: 6, stalenessSec: 15, currentWeight: 100 }),
  ];

  const res = computeWatermarkTargets(snaps, policy, state, 1700000000000);
  assert(res.targets.get('c3')?.targetWeight === 1, 'Velocity projection triggers drain at nominal 25%');
  assert(res.targets.get('c3')?.reason === 'drain', 'Reason is drain');

  // Burn rate clamp test: burn rate of 25%/min should be clamped to 15%/min
  // With nominal 35%, horizon 65s, staleness 0s: clamped delta = 15 * (65/60) = 16.25%
  // Projected = 35 - 16.25 = 18.75% <= 20% -> drain
  const snapClamp = [
    makeProSnapshot('c1', 90),
    makeProSnapshot('c2', 90),
    makeProSnapshot('c4', 35, { burnRatePerMin: 25, stalenessSec: 0, currentWeight: 100 }),
  ];
  const resClamp = computeWatermarkTargets(snapClamp, policy, state, 1700000000000);
  assert(resClamp.targets.get('c4')?.targetWeight === 1, 'Burn rate clamped at 15%/min properly projects quota');
}

// -----------------------------------------------------------------------------
// Suite 3: Two-Stage Watermark & Hysteresis Checks
// -----------------------------------------------------------------------------
console.log('\nSuite 3: Two-Stage Watermark & Hysteresis');
{
  // Explicit Pro levels so the hysteresis steps below do not depend on the shipped defaults.
  const policy: WatermarkPolicyConfig = { mode: 'enforce', pro: { hardStopPct: 5, hardStopRecoveryPct: 8 } };
  let state = makeInitialState();
  const now = 1700000000000;

  // Step 1: Account drops into drain (18% <= 20%)
  const snaps1 = [
    makeProSnapshot('p1', 80),
    makeProSnapshot('p2', 80),
    makeProSnapshot('p3', 18, { currentWeight: 100 }),
  ];
  const res1 = computeWatermarkTargets(snaps1, policy, state, now);
  assert(res1.targets.get('p3')?.targetWeight === 1, 'p3 enters drain at 18%');
  state = res1.nextState;

  // Step 2: Account rises slightly to 22% (between 20% drain and 24% recovery)
  // Must stay in drain due to hysteresis!
  const snaps2 = [
    makeProSnapshot('p1', 80),
    makeProSnapshot('p2', 80),
    makeProSnapshot('p3', 22, { currentWeight: 1 }),
  ];
  const res2 = computeWatermarkTargets(snaps2, policy, state, now + 60000);
  assert(res2.targets.get('p3')?.targetWeight === 1, 'p3 stays in drain at 22% (< 24% recovery threshold)');
  state = res2.nextState;

  // Step 3: Account recovers to 25% (>= 24% recovery)
  const snaps3 = [
    makeProSnapshot('p1', 80),
    makeProSnapshot('p2', 80),
    makeProSnapshot('p3', 25, { currentWeight: 1 }),
  ];
  const res3 = computeWatermarkTargets(snaps3, policy, state, now + 120000);
  assert(res3.targets.get('p3')?.targetWeight === 100, 'p3 recovers to healthy (W=100) at 25%');
  state = res3.nextState;

  // Step 4: Hard floor breach (4% <= 5%) -> W = 0
  const snaps4 = [
    makeProSnapshot('p1', 80),
    makeProSnapshot('p2', 80),
    makeProSnapshot('p3', 4, { currentWeight: 100 }),
  ];
  const res4 = computeWatermarkTargets(snaps4, policy, state, now + 180000);
  assert(res4.targets.get('p3')?.targetWeight === 0, 'p3 enters hard_stop (W=0) at 4%');
  assert(res4.targets.get('p3')?.reason === 'hard_stop', 'p3 reason is hard_stop');
  state = res4.nextState;

  // Step 5: Hard floor hysteresis: rises to 7% (between 5% and 8% recovery)
  // Must stay in hard_stop (W = 0)
  const snaps5 = [
    makeProSnapshot('p1', 80),
    makeProSnapshot('p2', 80),
    makeProSnapshot('p3', 7, { currentWeight: 0 }),
  ];
  const res5 = computeWatermarkTargets(snaps5, policy, state, now + 240000);
  assert(res5.targets.get('p3')?.targetWeight === 0, 'p3 stays in hard_stop at 7% (< 8% recovery threshold)');
  state = res5.nextState;

  // Step 6: Hard floor recovery: rises to 10% (>= 8%)
  // Recovers to drain (10% < 24%)
  const snaps6 = [
    makeProSnapshot('p1', 80),
    makeProSnapshot('p2', 80),
    makeProSnapshot('p3', 10, { currentWeight: 0 }),
  ];
  const res6 = computeWatermarkTargets(snaps6, policy, state, now + 300000);
  assert(res6.targets.get('p3')?.targetWeight === 1, 'p3 exits hard_stop into drain (W=1) at 10% (>= 8% recovery)');
}

// -----------------------------------------------------------------------------
// Suite 4: Collective Degraded Fallback & Anti-Thundering Herd Recovery
// -----------------------------------------------------------------------------
console.log('\nSuite 4: Collective Degraded Fallback');
{
  const policy: WatermarkPolicyConfig = { mode: 'enforce' };
  let state = makeInitialState();
  let now = 1700000000000;

  // 3 Pro accounts: N = 3, K = max(2, ceil(3/3)) = 2.
  // If healthy accounts < 2, collective degraded fallback triggers: all non-hard_stop accounts get W = 100.
  const snaps1 = [
    makeProSnapshot('p1', 15), // drain
    makeProSnapshot('p2', 12), // drain
    makeProSnapshot('p3', 80), // healthy -> only 1 healthy < K (2)
  ];

  const res1 = computeWatermarkTargets(snaps1, policy, state, now);
  assert(
    res1.nextState.tierStates['claude:pro'] === 'collective_fallback',
    'Tier enters collective_fallback when healthy < K'
  );
  assert(res1.targets.get('p1')?.targetWeight === 100, 'p1 elevated to W=100 in collective fallback');
  assert(res1.targets.get('p2')?.targetWeight === 100, 'p2 elevated to W=100 in collective fallback');
  assert(res1.targets.get('p3')?.targetWeight === 100, 'p3 remains W=100 in collective fallback');
  state = res1.nextState;

  // Even if accounts recover to >= 24%, fallback must not exit before minimum dwell time (10 mins = 600s)
  now += 300000; // 5 minutes later
  const snaps2 = [
    makeProSnapshot('p1', 50),
    makeProSnapshot('p2', 50),
    makeProSnapshot('p3', 80),
  ];
  const res2 = computeWatermarkTargets(snaps2, policy, state, now);
  assert(
    res2.nextState.tierStates['claude:pro'] === 'collective_fallback',
    'Tier stays in collective fallback before 10 min dwell time elapses'
  );
  state = res2.nextState;

  // After 10 mins (600s), fallback exits
  now += 350000; // Total 650s elapsed
  const res3 = computeWatermarkTargets(snaps2, policy, state, now);
  assert(
    res3.nextState.tierStates['claude:pro'] === 'normal',
    'Tier exits collective fallback after 10 min dwell time with >= K recovered accounts'
  );
}

// -----------------------------------------------------------------------------
// Suite 5: Telemetry Staleness Table & Fail-Static Pool Freezing
// -----------------------------------------------------------------------------
console.log('\nSuite 5: Telemetry Staleness Table');
{
  const policy: WatermarkPolicyConfig = { mode: 'enforce' };
  const now = 1700000000000;

  // Stale healthy transitions to drain (W = 1)
  const stateWithHealthy: EngineState = {
    mode: 'enforce',
    generation: 1,
    tierStates: {},
    accountStates: {
      p1: { state: 'healthy', enteredAt: now - 500000, targetWeight: 100 },
      p2: { state: 'healthy', enteredAt: now - 500000, targetWeight: 100 },
    },
  };

  const snaps = [
    makeProSnapshot('p1', 90, { stalenessSec: 350, currentWeight: 100 }), // stale > 300s
    makeProSnapshot('p2', 90, { stalenessSec: 20, currentWeight: 100 }),  // fresh
    makeProSnapshot('p3', 90, { stalenessSec: 20, currentWeight: 100 }),  // fresh (2 fresh >= K=2 so normal tier state)
  ];

  const res = computeWatermarkTargets(snaps, policy, stateWithHealthy, now);
  assert(res.targets.get('p1')?.targetWeight === 1, 'Stale healthy account transitions to drain W=1');
  assert(res.targets.get('p1')?.reason === 'stale_telemetry_drain', 'Reason is stale_telemetry_drain');
  assert(res.targets.get('p2')?.targetWeight === 100, 'Fresh peer remains healthy W=100');

  // When ALL accounts in pool are stale (>300s), pool enters fail_static
  const allStaleSnaps = [
    makeProSnapshot('p1', 90, { stalenessSec: 350, currentWeight: 100 }),
    makeProSnapshot('p2', 90, { stalenessSec: 400, currentWeight: 50 }),
  ];
  const resFailStatic = computeWatermarkTargets(allStaleSnaps, policy, stateWithHealthy, now);
  assert(
    resFailStatic.nextState.tierStates['claude:pro'] === 'fail_static',
    'Pool enters fail_static when all accounts in pool are stale'
  );
  assert(
    resFailStatic.targets.get('p1')?.targetWeight === 100,
    'fail_static freezes p1 weight at previous target'
  );
}

// -----------------------------------------------------------------------------
// Suite 6: Cross-Tier Activation (Non-Pro Activates Only When Pro Depleted)
// -----------------------------------------------------------------------------
console.log('\nSuite 6: Cross-Tier Activation');
{
  const policy: WatermarkPolicyConfig = { mode: 'enforce' };
  let state = makeInitialState();
  const now = 1700000000000;

  // Scenario 1: Pro account is healthy -> Non-Pro accounts remain on standby W = 0
  const snaps1 = [
    makeProSnapshot('ag-pro', 80, { provider: 'antigravity' }),
    makeNonProSnapshot('ag-free-1', 90),
    makeNonProSnapshot('ag-free-2', 90),
  ];
  const res1 = computeWatermarkTargets(snaps1, policy, state, now);
  assert(res1.targets.get('ag-pro')?.targetWeight === 100, 'Pro account is active at W=100');
  assert(res1.targets.get('ag-free-1')?.targetWeight === 0, 'Non-pro 1 is on standby W=0 while Pro is active');
  assert(res1.targets.get('ag-free-2')?.targetWeight === 0, 'Non-pro 2 is on standby W=0 while Pro is active');
  state = res1.nextState;

  // Scenario 2: Pro account hits hard_stop (0%) -> Non-Pro activates sequentially!
  const snaps2 = [
    makeProSnapshot('ag-pro', 0, { provider: 'antigravity', isCooldown: true }),
    makeNonProSnapshot('ag-free-1', 90),
    makeNonProSnapshot('ag-free-2', 90),
  ];
  const res2 = computeWatermarkTargets(snaps2, policy, state, now + 60000);
  assert(res2.targets.get('ag-pro')?.targetWeight === 0, 'Pro account is evicted W=0');
  assert(res2.targets.get('ag-free-1')?.targetWeight === 100, 'Non-pro 1 sequentially activated at W=100');
  assert(res2.targets.get('ag-free-2')?.targetWeight === 0, 'Non-pro 2 remains standby W=0 (sticky fill-first)');
  state = res2.nextState;

  // Scenario 3: Pro recovers -> Non-pro remains active during 10-minute recovery dwell
  // Before recovery dwell (e.g. at +120s < 600s), Non-Pro remains active!
  const snaps3 = [
    makeProSnapshot('ag-pro', 85, { provider: 'antigravity', isCooldown: false }),
    makeNonProSnapshot('ag-free-1', 90, { currentWeight: 100 }),
    makeNonProSnapshot('ag-free-2', 90),
  ];
  const res3 = computeWatermarkTargets(snaps3, policy, state, now + 120000);
  assert(res3.targets.get('ag-pro')?.targetWeight === 100, 'Pro account recovers to W=100');
  assert(
    res3.targets.get('ag-free-1')?.targetWeight === 100,
    'Non-pro 1 remains active during 10-min Pro recovery dwell'
  );
  state = res3.nextState;

  // Scenario 4: After Pro recovery dwell (>= 600s, e.g. at +600s dwell), Non-pro steps down through drain (W=1)
  const res4 = computeWatermarkTargets(snaps3, policy, state, now + 120000 + 600000);
  assert(
    res4.targets.get('ag-free-1')?.targetWeight === 1,
    'Non-pro 1 steps down through drain (W=1) after 10-min recovery dwell'
  );
}

// -----------------------------------------------------------------------------
// Suite 7: Precedence Hierarchy (Operator Override & Cooldown)
// -----------------------------------------------------------------------------
console.log('\nSuite 7: Precedence Hierarchy');
{
  const policy: WatermarkPolicyConfig = { mode: 'enforce' };
  const state = makeInitialState();
  const now = 1700000000000;

  // 1. Operator manual override (managed: false)
  const unmanagedSnap = makeProSnapshot('c1', 1, { managed: false, currentWeight: 42 });
  const resUnmanaged = computeWatermarkTargets([unmanagedSnap], policy, state, now);
  assert(
    resUnmanaged.targets.get('c1')?.targetWeight === 42,
    'Operator override (managed: false) preserves human weight even at 1% quota'
  );
  assert(resUnmanaged.targets.get('c1')?.reason === 'unmanaged', 'Reason is unmanaged');
  assert(resUnmanaged.writeBatch.length === 0, 'Never writes to unmanaged account');

  // 2. Active Cooldown / HTTP 429 forces W = 0 even with 99% quota
  const cooldownSnap = makeProSnapshot('c2', 99, { isCooldown: true });
  const resCooldown = computeWatermarkTargets([cooldownSnap], policy, state, now);
  assert(resCooldown.targets.get('c2')?.targetWeight === 0, 'Active cooldown forces W=0 regardless of quota');
  assert(resCooldown.targets.get('c2')?.reason === 'cooldown', 'Reason is cooldown');
}

// -----------------------------------------------------------------------------
// Suite 8: Make-Before-Break Ordering & Emergency Bypass
// -----------------------------------------------------------------------------
console.log('\nSuite 8: Make-Before-Break & Emergency Bypass');
{
  const policy: WatermarkPolicyConfig = { mode: 'enforce' };
  const state = makeInitialState();
  const now = 1700000000000;

  // Scenario 1: Standard transition where one account drains (W drops 100 -> 1) and another promotes (W increases 1 -> 100)
  // Increases must appear before decreases!
  const snaps = [
    makeProSnapshot('p1', 80, { currentWeight: 1 }),   // W will increase 1 -> 100
    makeProSnapshot('p2', 15, { currentWeight: 100 }), // W will decrease 100 -> 1
    makeProSnapshot('p3', 80, { currentWeight: 100 }),
  ];

  const res = computeWatermarkTargets(snaps, policy, state, now);
  const writeBatch = res.writeBatch;

  const idxIncrease = writeBatch.findIndex((w) => w.name === 'p1');
  const idxDecrease = writeBatch.findIndex((w) => w.name === 'p2');
  assert(
    idxIncrease < idxDecrease && idxIncrease !== -1 && idxDecrease !== -1,
    'Make-before-break: write increases (W up) execute before write decreases (W down)'
  );

  // Scenario 2: Emergency demotion with promotion candidate present:
  // Spec Section 4.2 #5: Emergency demotions bypass make-before-break ONLY when NO promotion candidate exists.
  // If promotion candidates exist, promotions (W up) execute before demotions (W down).
  const snapsEmergencyWithPromo = [
    makeProSnapshot('p1', 80, { currentWeight: 1 }), // promotion candidate (1 -> 100)
    makeProSnapshot('p2', 2, { currentWeight: 100 }), // hard stop breach <= 5% -> emergency demotion (100 -> 0)
    makeProSnapshot('p3', 80, { currentWeight: 100 }),
  ];

  const resPromo = computeWatermarkTargets(snapsEmergencyWithPromo, policy, state, now);
  const batchPromo = resPromo.writeBatch;
  const p2Op = batchPromo.find((w) => w.name === 'p2');
  assert(p2Op?.isEmergency === true, 'Hard floor eviction marked as emergency write');
  assert(
    batchPromo[0].name === 'p1',
    'With promotion candidates present, promotion (W up) executes before emergency demotion'
  );
  assert(
    batchPromo[1].name === 'p2',
    'Emergency demotion follows promotions when promotion candidates exist'
  );

  // Scenario 3: Emergency demotion WITHOUT promotion candidates:
  // Emergency demotion executes first (bypasses make-before-break).
  const snapsEmergencyNoPromo = [
    makeProSnapshot('p1', 80, { currentWeight: 100 }), // no change
    makeProSnapshot('p2', 2, { currentWeight: 100 }),  // hard stop breach -> emergency demotion (100 -> 0)
    makeProSnapshot('p3', 15, { currentWeight: 100 }), // normal decrease (100 -> 100 in fallback? No, N=3, K=2, healthy=1 -> collective fallback elevated to 100!)
    makeProSnapshot('p4', 80, { currentWeight: 100 }),
    makeProSnapshot('p5', 80, { currentWeight: 100 }),
    makeProSnapshot('p6', 80, { currentWeight: 100 }),
  ];

  const resNoPromo = computeWatermarkTargets(snapsEmergencyNoPromo, policy, state, now);
  const batchNoPromo = resNoPromo.writeBatch;
  assert(
    batchNoPromo[0].name === 'p2',
    'Emergency demotion executes first when no promotion candidate exists'
  );
  // Scenario 4: Cross-provider batch ordering independence (Spec Section 2.1)
  // A promotion in 'claude' must NOT delay an emergency demotion in 'antigravity'!
  const snapsCrossProvider = [
    makeProSnapshot('claude-promo', 80, { provider: 'claude', currentWeight: 1 }), // claude promotion (1 -> 100)
    makeProSnapshot('ag-emergency', 2, { provider: 'antigravity', currentWeight: 100 }), // antigravity emergency demotion (100 -> 0)
    makeProSnapshot('ag-stable', 80, { provider: 'antigravity', currentWeight: 100 }),
  ];

  const resCross = computeWatermarkTargets(snapsCrossProvider, policy, state, now);
  const batchCross = resCross.writeBatch;
  const agOp = batchCross.find((w) => w.name === 'ag-emergency');
  assert(agOp?.isEmergency === true, 'ag-emergency marked as emergency write');
  // In antigravity pool: no promotion candidates exist, so emergency demotion is at the front of antigravity pool!
  // Since pools are evaluated independently, antigravity emergency demotion executes without being blocked by claude promotion logic.
  const agIndex = batchCross.findIndex((w) => w.name === 'ag-emergency');
  assert(agIndex !== -1, 'ag-emergency present in writeBatch');
  assert(
    agOp?.isEmergency === true && batchCross.filter((w) => w.name.startsWith('ag-'))[0].name === 'ag-emergency',
    'Per-pool ordering: provider A promotion does not delay provider B emergency demotion'
  );
}

// -----------------------------------------------------------------------------
// Suite 9: Invariant Guards (No-Blackout & Hard Floor)
// -----------------------------------------------------------------------------
console.log('\nSuite 9: Invariant Guard Rails');
{
  const policy: WatermarkPolicyConfig = { mode: 'enforce' };
  const state = makeInitialState();
  const now = 1700000000000;

  // Invariant 3: No-Accidental-Blackout Invariant (sum W > 0 unless all accounts hard-stopped)
  // If an account is not in hard stop but all ended up at 0, no-blackout preserves W=1 on best account
  const snaps = [
    makeProSnapshot('p1', 12, { currentWeight: 0 }),
  ];
  // With 1 account at 12%, normal drain might assign W=1. Let's verify sum W > 0
  const res = computeWatermarkTargets(snaps, policy, state, now);
  let totalW = 0;
  for (const [, target] of res.targets) {
    totalW += target.targetWeight;
  }
  assert(totalW > 0, 'No accidental blackout: sum of weights > 0 when accounts are above hard floor');

  // When ALL managed accounts are hard-stopped (e.g. 2%), sum W = 0 is allowed and expected
  const snapsAllDead = [
    makeProSnapshot('p1', 2, { currentWeight: 100 }),
    makeProSnapshot('p2', 1, { currentWeight: 100 }),
  ];
  const resAllDead = computeWatermarkTargets(snapsAllDead, policy, state, now);
  let totalWDead = 0;
  for (const [, target] of resAllDead.targets) {
    totalWDead += target.targetWeight;
  }
  assert(totalWDead === 0, 'All accounts hard-stopped: sum of weights is 0 (CLIProxy returns 503 for LiteLLM failover)');
}

// -----------------------------------------------------------------------------
// Suite 10: Shadow Mode Write Batch Suppression
// -----------------------------------------------------------------------------
console.log('\nSuite 10: Shadow Mode Write Batch Suppression');
{
  const policy: WatermarkPolicyConfig = { mode: 'shadow' };
  const state = makeInitialState('shadow');
  const now = 1700000000000;
  const snaps = [
    makeProSnapshot('p1', 80, { currentWeight: 0 }),
    makeProSnapshot('p2', 2, { currentWeight: 100 }),
  ];
  const res = computeWatermarkTargets(snaps, policy, state, now);
  assert(res.writeBatch.length === 0, 'Shadow mode produces empty writeBatch');
  assert(res.targets.get('p1')?.targetWeight === 100, 'Shadow mode computes targets for observability');
  assert(res.targets.get('p2')?.targetWeight === 0, 'Shadow mode evaluates hard stop target');
}

// -------------------------------------------------------------
// Suite 11: Direct Recovery (0 -> 100) Sequence & Cooldown Stale Regression
// -------------------------------------------------------------
console.log('\nSuite 11: Direct Recovery (0 -> 100) Sequence & Cooldown Stale Regression');
{
  const policy: WatermarkPolicyConfig = { mode: 'enforce' };
  let state = makeInitialState();
  const now = 1700000000000;

  // 1. Hard stop direct recovery:
  // Step 0: Account p1 is hard-stopped at 2%, p2 and p3 are healthy at 80% (N=3, K=2, tier normal)
  const snapHard = [
    makeProSnapshot('p1', 2, { currentWeight: 0 }),
    makeProSnapshot('p2', 80, { currentWeight: 100 }),
    makeProSnapshot('p3', 80, { currentWeight: 100 }),
  ];
  let res = computeWatermarkTargets(snapHard, policy, state, now);
  state = res.nextState;
  assert(res.targets.get('p1')?.targetWeight === 0, 'Hard stop: p1 hard-stopped at 0');
  assert(state.accountStates['p1']?.state === 'hard_stop', 'Hard stop: p1 state is hard_stop');

  // Step 1: p1 recovers to 50% with a fresh probe (above recovery threshold) -> direct recovery to W=100
  const snapRecov = [
    makeProSnapshot('p1', 50, { currentWeight: 0 }),
    makeProSnapshot('p2', 80, { currentWeight: 100 }),
    makeProSnapshot('p3', 80, { currentWeight: 100 }),
  ];
  res = computeWatermarkTargets(snapRecov, policy, state, now + 1000);
  state = res.nextState;
  assert(res.targets.get('p1')?.targetWeight === 100, 'Direct recovery: p1 recovers directly to W=100 (no 25% ramp)');
  assert(state.accountStates['p1']?.state === 'healthy', 'Direct recovery: state is healthy');
  assert(res.targets.get('p1')?.reason === 'healthy', 'Direct recovery: reason is healthy');
  assert(state.rampStep === undefined || Object.keys(state.rampStep).length === 0, 'Direct recovery: rampStep is not written');
  assert(state.rampStepEnteredAt === undefined || Object.keys(state.rampStepEnteredAt).length === 0, 'Direct recovery: rampStepEnteredAt is not written');

  // 2. 429 Cooldown direct recovery:
  const snapCooldown = [
    makeProSnapshot('p1', 50, { currentWeight: 100, isCooldown: true }),
    makeProSnapshot('p2', 80, { currentWeight: 100 }),
    makeProSnapshot('p3', 80, { currentWeight: 100 }),
  ];
  res = computeWatermarkTargets(snapCooldown, policy, state, now + 2000);
  state = res.nextState;
  assert(res.targets.get('p1')?.targetWeight === 0, 'Cooldown: p1 forced to W=0');
  assert(state.accountStates['p1']?.state === 'cooldown', 'Cooldown: p1 state is cooldown');

  // Fresh probe after cooldown expires: recovers directly to W=100
  const snapCooldownRecovered = [
    makeProSnapshot('p1', 80, { currentWeight: 0, isCooldown: false, stalenessSec: 10 }),
    makeProSnapshot('p2', 80, { currentWeight: 100 }),
    makeProSnapshot('p3', 80, { currentWeight: 100 }),
  ];
  res = computeWatermarkTargets(snapCooldownRecovered, policy, state, now + 3000);
  state = res.nextState;
  assert(res.targets.get('p1')?.targetWeight === 100, 'Cooldown recovery: p1 recovers directly to W=100');
  assert(state.accountStates['p1']?.state === 'healthy', 'Cooldown recovery: p1 state is healthy');
  assert(res.targets.get('p1')?.reason === 'healthy', 'Cooldown recovery: p1 reason is healthy');

  // 3. Fallback exit direct recovery:
  // Setup 3 accounts in collective fallback
  const snapsFallback = [
    makeProSnapshot('f1', 15, { currentWeight: 100 }),
    makeProSnapshot('f2', 15, { currentWeight: 100 }),
    makeProSnapshot('f3', 15, { currentWeight: 100 }),
  ];
  let fbState = makeInitialState();
  res = computeWatermarkTargets(snapsFallback, policy, fbState, now);
  fbState = res.nextState;
  assert(fbState.tierStates['claude:pro'] === 'collective_fallback', 'Fallback exit: tier in collective_fallback');

  // Now all 3 recover to 80% after 600s dwell time
  const snapsRecovered = [
    makeProSnapshot('f1', 80, { currentWeight: 100 }),
    makeProSnapshot('f2', 80, { currentWeight: 100 }),
    makeProSnapshot('f3', 80, { currentWeight: 100 }),
  ];
  const exitNow = now + 650000; // > 600s
  res = computeWatermarkTargets(snapsRecovered, policy, fbState, exitNow);
  fbState = res.nextState;
  assert(fbState.tierStates['claude:pro'] === 'normal', 'Fallback exit: tier exited to normal');
  assert(res.targets.get('f1')?.targetWeight === 100, 'Fallback exit: f1 recovers directly to W=100 (no ramp)');
  assert(res.targets.get('f2')?.targetWeight === 100, 'Fallback exit: f2 recovers directly to W=100 (no ramp)');
  assert(res.targets.get('f3')?.targetWeight === 100, 'Fallback exit: f3 recovers directly to W=100 (no ramp)');
  assert(fbState.accountStates['f1']?.state === 'healthy', 'Fallback exit: state is healthy');
  assert(fbState.rampStep === undefined || Object.keys(fbState.rampStep).length === 0, 'Fallback exit: rampStep is not written');

  // 4. Regression test: Cooldown expiry with stale snapshot remains at W=0 until fresh probe arrives (§5.1)
  let cdRegressionState = makeInitialState();
  const snapActiveCooldown = [
    makeProSnapshot('cd-1', 50, { currentWeight: 0, isCooldown: true, stalenessSec: 60 }),
    makeProSnapshot('cd-2', 80, { currentWeight: 100 }),
    makeProSnapshot('cd-3', 80, { currentWeight: 100 }),
    makeProSnapshot('cd-4', 80, { currentWeight: 100 }),
  ];
  res = computeWatermarkTargets(snapActiveCooldown, policy, cdRegressionState, now);
  cdRegressionState = res.nextState;
  assert(res.targets.get('cd-1')?.targetWeight === 0, 'Cooldown regression: active cooldown is W=0');
  assert(cdRegressionState.accountStates['cd-1']?.state === 'cooldown', 'Cooldown regression: state is cooldown');

  // Cooldown expired in proxy/breaker, BUT probe has not yet succeeded -> snapshot is STALE (stalenessSec > 300)
  const snapCooldownExpiredStale = [
    makeProSnapshot('cd-1', 50, { currentWeight: 0, isCooldown: false, stalenessSec: 360 }),
    makeProSnapshot('cd-2', 80, { currentWeight: 100 }),
    makeProSnapshot('cd-3', 80, { currentWeight: 100 }),
    makeProSnapshot('cd-4', 80, { currentWeight: 100 }),
  ];
  res = computeWatermarkTargets(snapCooldownExpiredStale, policy, cdRegressionState, now + 360000);
  cdRegressionState = res.nextState;
  assert(res.targets.get('cd-1')?.targetWeight === 0, 'Cooldown regression: expired cooldown with stale snapshot remains at W=0');
  assert(cdRegressionState.accountStates['cd-1']?.state === 'cooldown', 'Cooldown regression: state remains cooldown while stale');

  // Now fresh probe arrives (stalenessSec: 5, quota: 80%) -> recovers directly to W=100
  const snapFreshProbe = [
    makeProSnapshot('cd-1', 80, { currentWeight: 0, isCooldown: false, stalenessSec: 5 }),
    makeProSnapshot('cd-2', 80, { currentWeight: 100 }),
    makeProSnapshot('cd-3', 80, { currentWeight: 100 }),
    makeProSnapshot('cd-4', 80, { currentWeight: 100 }),
  ];
  res = computeWatermarkTargets(snapFreshProbe, policy, cdRegressionState, now + 370000);
  cdRegressionState = res.nextState;
  assert(res.targets.get('cd-1')?.targetWeight === 100, 'Cooldown regression: fresh probe triggers direct recovery to W=100');
  assert(cdRegressionState.accountStates['cd-1']?.state === 'healthy', 'Cooldown regression: state transitions to healthy');
  assert(res.targets.get('cd-1')?.reason === 'healthy', 'Cooldown regression: reason is healthy');

  // 5. Prior legacy state migration: older persisted state with state: 'ramping' and rampStep set
  let legacyState = makeInitialState();
  legacyState.accountStates['p1'] = { state: 'ramping' as any, enteredAt: now - 5000, targetWeight: 25 };
  legacyState.rampStep = { p1: 1 };
  legacyState.rampStepEnteredAt = { p1: now - 5000 };
  res = computeWatermarkTargets(snapRecov, policy, legacyState, now);
  assert(res.targets.get('p1')?.targetWeight === 100, 'Legacy state migration: recovers directly to W=100');
  assert(res.nextState.accountStates['p1']?.state === 'healthy', 'Legacy state migration: state is healthy');
  assert(res.nextState.rampStep === undefined, 'Legacy state migration: rampStep is not written');
  assert(res.nextState.rampStepEnteredAt === undefined, 'Legacy state migration: rampStepEnteredAt is not written');

  // 6. Hard stop forces W=0 and does not write rampStep
  res = computeWatermarkTargets(snapHard, policy, state, now + 4000);
  assert(res.targets.get('p1')?.targetWeight === 0, 'Hard stop forces W=0');
  assert(res.nextState.rampStep === undefined, 'Hard stop does not write rampStep');

  // 7. Cooldown forces W=0 and does not write rampStep
  res = computeWatermarkTargets(snapCooldown, policy, state, now + 5000);
  assert(res.targets.get('p1')?.targetWeight === 0, 'Cooldown forces W=0');
  assert(res.nextState.rampStep === undefined, 'Cooldown does not write rampStep');
}

// -------------------------------------------------------------
// Suite 12: Non-Pro Stickiness & Standby Stability
// -------------------------------------------------------------
console.log('\nSuite 12: Non-Pro Stickiness & Standby Stability');
{
  const policy: WatermarkPolicyConfig = { mode: 'enforce' };
  let state = makeInitialState();
  const now = 1700000000000;

  // Same provider 'antigravity' across all snapshots for this pool
  // Pro accounts are exhausted (0 Pro eligible), Non-Pro active
  // NonPro-B was already active (targetWeight = 100).
  // NonPro-A is healthy. Alphabetically NonPro-A comes first, but stickiness must keep NonPro-B!
  state.accountStates['np-b'] = { state: 'healthy', enteredAt: now, targetWeight: 100 };
  state.accountStates['np-a'] = { state: 'healthy', enteredAt: now, targetWeight: 0 };

  const snaps = [
    makeProSnapshot('pro1', 2, { provider: 'antigravity', currentWeight: 0 }),
    makeNonProSnapshot('np-a', 80, { currentWeight: 0 }),
    makeNonProSnapshot('np-b', 75, { currentWeight: 100 }),
  ];

  let res = computeWatermarkTargets(snaps, policy, state, now);
  state = res.nextState;
  assert(res.targets.get('np-b')?.targetWeight === 100, 'Non-Pro Stickiness: np-b stays active W=100 (not preempted by np-a)');
  assert(res.targets.get('np-a')?.targetWeight === 0, 'Non-Pro Stickiness: np-a stays on standby W=0');

  // Standby stability when Pro recovers:
  // Pro1 recovers to 90%.
  // Before 10-minute Pro recovery dwell has elapsed, Non-Pro remains active at W=100.
  // After 10-minute dwell (>= 600s), active np-b must step down to W=1 (cross_tier_drain_stepdown).
  // Standby np-a must stay at W=0 (standby_pro_active) and NOT oscillate!
  const snapsProBack = [
    makeProSnapshot('pro1', 90, { provider: 'antigravity', currentWeight: 0 }),
    makeNonProSnapshot('np-a', 80, { currentWeight: 0 }),
    makeNonProSnapshot('np-b', 75, { currentWeight: 100 }),
  ];

  // At +1000ms (< 600s dwell), np-b remains active W=100
  const resDwell = computeWatermarkTargets(snapsProBack, policy, state, now + 1000);
  assert(resDwell.targets.get('np-b')?.targetWeight === 100, 'Standby Stability: np-b remains active before recovery dwell');
  state = resDwell.nextState;

  // Tick 1 after dwell (now + 601s): active np-b steps down to W=1
  res = computeWatermarkTargets(snapsProBack, policy, state, now + 601000);
  state = res.nextState;
  assert(res.targets.get('np-b')?.targetWeight === 1, 'Standby Stability: active np-b steps down to W=1 after dwell');
  assert(res.targets.get('np-a')?.targetWeight === 0, 'Standby Stability: standby np-a stays at W=0');

  // Tick 2: Both non-pro should be at W=0, no oscillation
  res = computeWatermarkTargets(snapsProBack, policy, state, now + 602000);
  state = res.nextState;
  assert(res.targets.get('np-b')?.targetWeight === 0, 'Standby Stability: np-b steps down to W=0 on tick 2');
  assert(res.targets.get('np-a')?.targetWeight === 0, 'Standby Stability: np-a stays at W=0 on tick 2');

  // Tick 3: Both non-pro remain at W=0
  res = computeWatermarkTargets(snapsProBack, policy, state, now + 603000);
  assert(res.targets.get('np-b')?.targetWeight === 0, 'Standby Stability: np-b stable at W=0 on tick 3');
  assert(res.targets.get('np-a')?.targetWeight === 0, 'Standby Stability: np-a stable at W=0 on tick 3');
}

// -----------------------------------------------------------------------------
// Suite 13: Invariant 3 Safety & Violation Observability
// -----------------------------------------------------------------------------
console.log('\nSuite 13: Invariant 3 Safety & Violation Observability');
{
  const policy: WatermarkPolicyConfig = { mode: 'enforce', pro: { hardStopPct: 5, hardStopRecoveryPct: 8 } };
  const state = makeInitialState();
  const now = 1700000000000;

  // Pool with 2 accounts: both breached hard stop (3% and 1%)
  const snaps = [
    makeProSnapshot('dead1', 3, { currentWeight: 100 }),
    makeProSnapshot('dead2', 1, { currentWeight: 100 }),
  ];

  const res = computeWatermarkTargets(snaps, policy, state, now);
  assert(res.targets.get('dead1')?.targetWeight === 0, 'Invariant 3: dead1 is W=0');
  assert(res.targets.get('dead2')?.targetWeight === 0, 'Invariant 3: dead2 is W=0');

  let totalW = 0;
  for (const [, t] of res.targets) {
    totalW += t.targetWeight;
  }
  assert(totalW === 0, 'Invariant 3 Safety: sum(W) === 0, never promotes hard-stopped accounts');
  assert(Array.isArray(res.invariantViolations), 'Invariant Violations: array present on result');
}

// -----------------------------------------------------------------------------
// Suite 14: Staleness Precedence in Fallback & Modality Bypass & Mode Off State Preservation
// -----------------------------------------------------------------------------
console.log('\nSuite 14: Staleness Precedence in Fallback & Modality Bypass & Mode Off');
{
  const policy: WatermarkPolicyConfig = { mode: 'enforce' };
  let state = makeInitialState();
  const now = 1700000000000;

  // 1. Staleness Precedence Over Fallback (Spec Section 4.1: Staleness #4 outranks Fallback #5)
  // In collective fallback:
  // - Stale account with no prior state ('unknown') must stay W=0
  // - Stale account holding drain (state 'drain', reason 'stale_telemetry_drain' or 'stale_telemetry_drain_hold') must hold W=1 and NOT be elevated to W=100
  // - Fresh account in fallback gets elevated to W=100
  state.accountStates['stale-drain'] = { state: 'drain', enteredAt: now, targetWeight: 1 };
  const snapsFallbackStale = [
    makeProSnapshot('fresh-pro', 15, { provider: 'antigravity', currentWeight: 100 }), // drain eligible -> triggers collective fallback! (healthy < K)
    makeProSnapshot('stale-pro-drain', 15, { provider: 'antigravity', cpaName: 'stale-drain', stalenessSec: 350, currentWeight: 1 }), // stale with prior drain
    makeProSnapshot('stale-pro-unknown', 80, { provider: 'antigravity', stalenessSec: 350, currentWeight: 0 }), // stale unknown (no prior state)
  ];

  const resFallback = computeWatermarkTargets(snapsFallbackStale, policy, state, now);
  assert(resFallback.nextState.tierStates['antigravity:pro'] === 'collective_fallback', 'Tier entered collective fallback');
  assert(
    resFallback.targets.get('fresh-pro')?.targetWeight === 100,
    'Fresh account elevated to W=100 in collective fallback'
  );
  assert(
    resFallback.targets.get('stale-drain')?.targetWeight === 1,
    'Stale account holding drain holds W=1 in collective fallback (staleness outranks fallback)'
  );
  assert(
    resFallback.targets.get('stale-pro-unknown')?.targetWeight === 0,
    'Stale account with no prior state stays W=0 in collective fallback'
  );

  // 2. Direct API & Budgeted Allowance Modality Bypass
  const snapsModality = [
    makeProSnapshot('direct-1', 50, { modality: 'direct_api', currentWeight: 100 }),
    makeProSnapshot('budget-1', 50, { modality: 'budgeted_allowance', currentWeight: 80 }),
    makeProSnapshot('managed-pro', 80, { currentWeight: 100 }),
  ];

  const resModality = computeWatermarkTargets(snapsModality, policy, state, now);
  assert(
    resModality.targets.get('direct-1')?.targetWeight === 100,
    'direct_api modality account preserves weight'
  );
  assert(
    resModality.targets.get('budget-1')?.targetWeight === 80,
    'budgeted_allowance modality account preserves weight'
  );
  const modalityWrites = resModality.writeBatch.filter(
    (w) => w.name === 'direct-1' || w.name === 'budget-1'
  );
  assert(modalityWrites.length === 0, 'Zero writes generated for direct_api and budgeted_allowance');

  // 3. Mode 'off' State Preservation
  const prevStateToPreserve = resFallback.nextState;
  const offPolicy: WatermarkPolicyConfig = { mode: 'off' };
  const resOff = computeWatermarkTargets(snapsFallbackStale, offPolicy, prevStateToPreserve, now + 10000);
  assert(resOff.writeBatch.length === 0, 'Mode off produces empty write batch');
  assert(
    resOff.nextState.tierStates['antigravity:pro'] === 'collective_fallback',
    'Mode off preserves prior tierStates'
  );
  assert(
    resOff.nextState.accountStates['stale-drain']?.targetWeight === 1,
    'Mode off preserves prior accountStates'
  );
  // 4. Invariant 3: Subscription blackout protection against budgeted accounts
  // Subscription accounts are hard-stopped (W=0) and a budgeted account has W=80.
  // poolSumW must only sum weights of isWatermarkManaged accounts so the budgeted account
  // cannot mask a subscription pool blackout! (Safe zero sum / blackout reported)
  const snapsBudgetedWithDeadSubs = [
    makeProSnapshot('sub-dead-1', 2, { modality: 'subscription_pool', currentWeight: 100 }),
    makeProSnapshot('sub-dead-2', 1, { modality: 'subscription_pool', currentWeight: 100 }),
    makeProSnapshot('budget-active', 90, { modality: 'budgeted_allowance', currentWeight: 80 }),
  ];

  const resBudgetBlackout = computeWatermarkTargets(snapsBudgetedWithDeadSubs, policy, state, now);
  // Subscription accounts must remain W=0 and not be elevated, and poolSumW for subscription pool is 0
  assert(resBudgetBlackout.targets.get('sub-dead-1')?.targetWeight === 0, 'sub-dead-1 is W=0');
  assert(resBudgetBlackout.targets.get('sub-dead-2')?.targetWeight === 0, 'sub-dead-2 is W=0');
  assert(
    resBudgetBlackout.targets.get('budget-active')?.targetWeight === 80,
    'budget-active preserves weight W=80'
  );
  // Managed subscription pool weight sum is 0 (safe zero state, not masked by budgeted account)
  const subSumW = ['sub-dead-1', 'sub-dead-2'].reduce(
    (sum, id) => sum + (resBudgetBlackout.targets.get(id)?.targetWeight ?? 0),
    0
  );
  assert(
    subSumW === 0,
    'Invariant 3: Budgeted account does not mask subscription pool blackout; sub sum W === 0'
  );
}

// ============================================================================
// Suite 12: Burn-Urgency Proportion Routing (Spec v2)
// ============================================================================
{
  console.log('\nSuite 12: Burn-Urgency Proportion Routing');
  const now = 1_700_000_000_000;
  const HOUR = 3_600_000;
  const urgencyPolicy: WatermarkPolicyConfig = {
    mode: 'enforce',
    pro: {
      drainPct: 20,
      drainRecoveryPct: 24,
      hardStopPct: 5,
      hardStopRecoveryPct: 8,
      rotationStrategy: 'burn_urgency',
      urgencyFloorPct: 21,
      terminalFloorPct: 6,
      extractionWindowHours: 24,
      minStandbyWeight: 10,
      weightSteps: [10, 25, 50, 75, 100],
      weightMinDwellSec: 600,
    },
  };

  // 1. S1: Mid-week preservation (A near 21% floor, B has headroom)
  const s1Snaps = [
    makeProSnapshot('a', 22, {
      provider: 'claude',
      weeklyRemainingPct: 22,
      weeklyResetsAtMs: now + 48 * HOUR,
      sessionRemainingPct: 60,
    }),
    makeProSnapshot('b', 80, {
      provider: 'claude',
      weeklyRemainingPct: 80,
      weeklyResetsAtMs: now + 120 * HOUR,
      sessionRemainingPct: 90,
    }),
  ];
  const s1Res = computeWatermarkTargets(s1Snaps, urgencyPolicy, undefined, now);
  assert(s1Res.targets.get('b')?.targetWeight === 100, 'S1: Account B with higher urgency gets W=100');
  assert(s1Res.targets.get('a')?.targetWeight === 10, 'S1: Account A near floor gets W=10');

  // 2. S1 parked at 21% -> U=0 -> W=1
  const s1ParkedSnaps = [
    makeProSnapshot('a', 21, {
      provider: 'claude',
      weeklyRemainingPct: 21,
      weeklyResetsAtMs: now + 48 * HOUR,
      sessionRemainingPct: 60,
    }),
    makeProSnapshot('b', 80, {
      provider: 'claude',
      weeklyRemainingPct: 80,
      weeklyResetsAtMs: now + 120 * HOUR,
      sessionRemainingPct: 90,
    }),
  ];
  const s1Parked = computeWatermarkTargets(s1ParkedSnaps, urgencyPolicy, undefined, now);
  assert(s1Parked.targets.get('a')?.targetWeight === 1, 'S1: Account at 21% floor parks at W=1');
  assert(s1Parked.nextState.accountStates['a']?.state === 'healthy', 'S1: Parked account stays healthy');

  // 3. S2: Final 24h extraction bypass (below 20% drainPct stays healthy and burns toward 6%)
  const s2Snaps = [
    makeProSnapshot('a', 15, {
      provider: 'claude',
      weeklyRemainingPct: 15,
      weeklyResetsAtMs: now + 12 * HOUR, // floor = 6 + 15*0.5 = 13.5, usable = 1.5, U = 0.125
      sessionRemainingPct: 70,
    }),
    makeProSnapshot('b', 75, {
      provider: 'claude',
      weeklyRemainingPct: 75,
      weeklyResetsAtMs: now + 160 * HOUR, // floor = 21, usable = 54, U = 0.3375
      sessionRemainingPct: 90,
    }),
  ];
  const s2Res = computeWatermarkTargets(s2Snaps, urgencyPolicy, undefined, now);
  assert(s2Res.nextState.accountStates['a']?.state === 'healthy', 'S2: Extraction bypass keeps A healthy at 15%');
  assert(s2Res.targets.get('a')?.reason === 'extraction_window', 'S2: Reason is extraction_window');

  // 4. Guard failures disable extraction bypass (session low <= 20%, session binding, hardStop <= 5%)
  const guardSessionLow = [
    makeProSnapshot('a', 15, {
      provider: 'claude',
      weeklyRemainingPct: 18,
      weeklyResetsAtMs: now + 12 * HOUR,
      sessionRemainingPct: 15, // session binding & <= drainPct
    }),
    makeProSnapshot('b', 75, {
      provider: 'claude',
      weeklyRemainingPct: 75,
      weeklyResetsAtMs: now + 160 * HOUR,
      sessionRemainingPct: 90,
    }),
  ];
  const guardRes = computeWatermarkTargets(guardSessionLow, urgencyPolicy, undefined, now);
  assert(guardRes.nextState.accountStates['a']?.state === 'drain', 'Guard: Low session falls back to drain');
  assert(guardRes.targets.get('a')?.targetWeight === 1, 'Guard: Drained account gets W=1 even in N=2 fallback (Option a)');
  assert(guardRes.targets.get('b')?.targetWeight === 100, 'Guard: Healthy peer keeps W=100 in N=2 fallback');

  const hardStopInWindow = [
    makeProSnapshot('a', 5, {
      provider: 'claude',
      weeklyRemainingPct: 5,
      weeklyResetsAtMs: now + 6 * HOUR,
      sessionRemainingPct: 70,
    }),
    makeProSnapshot('b', 75, {
      provider: 'claude',
      weeklyRemainingPct: 75,
      weeklyResetsAtMs: now + 160 * HOUR,
      sessionRemainingPct: 90,
    }),
  ];
  const hsRes = computeWatermarkTargets(hardStopInWindow, urgencyPolicy, undefined, now);
  assert(hsRes.nextState.accountStates['a']?.state === 'hard_stop', 'Hard stop still fires at 5% inside extraction window');
  assert(hsRes.targets.get('a')?.targetWeight === 0, 'Hard stop sets W=0 inside extraction window');

  // 5. Neutral accounts (missing, stale, or past reset) get W=100 and are excluded from Umax
  const neutralSnaps = [
    makeProSnapshot('ag', 80, { provider: 'claude', weeklyRemainingPct: null, weeklyResetsAtMs: null }),
    makeProSnapshot('past', 80, { provider: 'claude', weeklyRemainingPct: 80, weeklyResetsAtMs: now - 1000 }),
    makeProSnapshot('valid-fast', 80, {
      provider: 'claude',
      weeklyRemainingPct: 80,
      weeklyResetsAtMs: now + 24 * HOUR,
      sessionRemainingPct: 90,
    }),
    makeProSnapshot('valid-slow', 80, {
      provider: 'claude',
      weeklyRemainingPct: 80,
      weeklyResetsAtMs: now + 120 * HOUR,
      sessionRemainingPct: 90,
    }),
  ];
  const neutralRes = computeWatermarkTargets(neutralSnaps, urgencyPolicy, undefined, now);
  assert(neutralRes.targets.get('ag')?.targetWeight === 100, 'Missing weekly telemetry gets neutral W=100');
  assert(neutralRes.targets.get('past')?.targetWeight === 100, 'Past resetsAt gets neutral W=100');
  assert(neutralRes.targets.get('valid-fast')?.targetWeight === 100, 'Valid fast-reset account still gets W=100');
  assert(neutralRes.targets.get('valid-slow')?.targetWeight === 25, 'Valid slow-reset account quantized to W=25');

  // 6. Session cap reduces usable quota
  const sessionCapSnaps = [
    makeProSnapshot('a', 30, {
      provider: 'claude',
      weeklyRemainingPct: 80,
      weeklyResetsAtMs: now + 24 * HOUR, // weeklyHeadroom = 59
      sessionRemainingPct: 30, // sessionHeadroom = 30 - 20 = 10 -> usable=10, U=10/24=0.4167
    }),
    makeProSnapshot('b', 80, {
      provider: 'claude',
      weeklyRemainingPct: 80,
      weeklyResetsAtMs: now + 60 * HOUR, // weeklyHeadroom = 59, sessionHeadroom = 70 -> usable=59, U=0.983
      sessionRemainingPct: 90,
    }),
  ];
  const capRes = computeWatermarkTargets(sessionCapSnaps, urgencyPolicy, undefined, now);
  assert(capRes.targets.get('b')?.targetWeight === 100, 'Session cap: B becomes lead (W=100)');
  assert(capRes.targets.get('a')?.targetWeight === 50, 'Session cap: A scaled down by session headroom (W=50)');

  // 7. Churn & Dwell: steady-state weight changes held for 10m; emergency drain/hard_stop bypasses dwell
  let churnState: EngineState | undefined = undefined;
  let weightWrites = 0;
  for (let step = 0; step < 24 * 60; step++) {
    const t = now + step * 60_000;
    const wRemA = Math.max(25, 85 - step * 0.04);
    const stepSnaps = [
      makeProSnapshot('a', wRemA, {
        provider: 'claude',
        weeklyRemainingPct: wRemA,
        weeklyResetsAtMs: now + 72 * HOUR,
        sessionRemainingPct: 90,
        currentWeight: churnState?.accountStates['a']?.targetWeight ?? 100,
      }),
      makeProSnapshot('b', 80, {
        provider: 'claude',
        weeklyRemainingPct: 80,
        weeklyResetsAtMs: now + 96 * HOUR,
        sessionRemainingPct: 90,
        currentWeight: churnState?.accountStates['b']?.targetWeight ?? 100,
      }),
    ];
    const r = computeWatermarkTargets(stepSnaps, urgencyPolicy, churnState, t);
    weightWrites += r.writeBatch.length;
    churnState = r.nextState;
  }
  assert(weightWrites <= 144, `24h churn stays bounded (writes=${weightWrites} <= 144)`);

  // Emergency drain bypasses dwell immediately
  const dwellStart = computeWatermarkTargets(s1Snaps, urgencyPolicy, undefined, now);
  const emergencyNext = computeWatermarkTargets(
    [
      makeProSnapshot('a', 18, {
        provider: 'claude',
        weeklyRemainingPct: 18,
        weeklyResetsAtMs: now + 48 * HOUR,
        sessionRemainingPct: 60,
        currentWeight: 10,
      }),
      makeProSnapshot('b', 80, {
        provider: 'claude',
        weeklyRemainingPct: 80,
        weeklyResetsAtMs: now + 120 * HOUR,
        sessionRemainingPct: 90,
        currentWeight: 100,
      }),
    ],
    urgencyPolicy,
    dwellStart.nextState,
    now + 60_000
  );
  assert(emergencyNext.targets.get('a')?.targetWeight === 1, 'Drain W=1 bypasses 10m dwell immediately');
}

// Per-provider mode & threshold overrides in computeWatermarkTargets
console.log('\nSuite 11: Per-provider mode & threshold overrides');
{
  const now = 1_700_000_000_000;
  const multiSnaps = [
    makeProSnapshot('claude-1', 80, { provider: 'claude', currentWeight: 1 }),
    makeProSnapshot('codex-1', 80, { provider: 'codex', currentWeight: 1 }),
    makeProSnapshot('agy-1', 0, { provider: 'antigravity', currentWeight: 50 }),
  ];
  const multiPolicy = {
    mode: 'shadow' as const,
    providers: {
      claude: { mode: 'enforce' as const },
      codex: { mode: 'shadow' as const },
      antigravity: { mode: 'off' as const },
    },
  };
  const prev = {
    mode: 'shadow' as const,
    tierStates: {},
    tierStateEnteredAt: {},
    accountStates: {
      'agy-1': { state: 'healthy' as const, enteredAt: now - 60_000, targetWeight: 50 },
    },
    generation: 1,
  };
  const res = computeWatermarkTargets(multiSnaps, multiPolicy, prev, now);
  assert(
    res.writeBatch.length === 1 && res.writeBatch[0].name === 'claude-1' && res.writeBatch[0].weight === 100,
    'Only enforce provider (claude) emits writeBatch entries'
  );
  assert(
    res.targets.get('codex-1')?.targetWeight === 100,
    'Shadow provider (codex) still computes targetWeight=100'
  );
  assert(
    res.targets.get('agy-1')?.reason === 'mode_off' && res.targets.get('agy-1')?.targetWeight === 50,
    'Off provider (antigravity) keeps currentWeight=50 with reason=mode_off and does not crash Invariants 1-3'
  );
  assert(
    res.nextState.accountStates['agy-1']?.state === 'healthy',
    'Off provider preserves prevState accountState'
  );
}

console.log('\n========================================');
console.log(`SUMMARY: Total: ${totalTests} | Passed: ${passedTests} | Failed: ${failedTests}`);
console.log('========================================\n');

if (failedTests > 0) {
  process.exit(1);
}
