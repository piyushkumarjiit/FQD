import {
  validateRoutingConfig,
  headroom,
} from '../src/services/cpa/routingPlanner';
import type { UsageSnapshot, QuotaBucket } from '../src/models/types';
import type { StatPoint } from '../src/services/stats';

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

function approxEqual(a: number, b: number, eps = 0.05): boolean {
  return Math.abs(a - b) <= eps;
}

function makeSnapshot(
  accountId: string,
  providerType: any,
  planName: string,
  buckets: QuotaBucket[],
  options: { status?: any; isStale?: boolean } = {}
): UsageSnapshot {
  return {
    accountId,
    providerType,
    planName,
    status: options.status ?? 'ok',
    isStale: options.isStale ?? false,
    fetchedAt: new Date().toISOString(),
    buckets,
  };
}

function makeBucket(
  id: string,
  label: string,
  windowType: any,
  remainingPercent: number | null,
  resetsAt: string | null = null,
  isExhausted = false
): QuotaBucket {
  const used = remainingPercent !== null ? 100 - remainingPercent : null;
  return {
    id,
    label,
    windowType,
    remainingPercent,
    utilizationPercent: used,
    resetsAt,
    isExhausted,
    severity: (used ?? 0) >= 100 ? 'exhausted' : (used ?? 0) >= 90 ? 'critical' : 'normal',
  };
}

console.log('\n========================================');
console.log('  CPA ROUTING PLANNER UNIT TESTS (WP4)  ');
console.log('========================================\n');

// ----------------------------------------------------
// Suite 1: Config Validation
// ----------------------------------------------------
console.log('Suite 1: Config Validation');
{
  // Default routing valid
  const defaultCfg = validateRoutingConfig({});
  assert(defaultCfg.mode === 'shadow', 'validateRoutingConfig defaults mode to shadow');
  assert(defaultCfg.wBase === 100, 'validateRoutingConfig defaults wBase to 100');
  assert(defaultCfg.gamma === 1.5, 'validateRoutingConfig defaults gamma to 1.5');
  assert(defaultCfg.coolRemainingPct === 3, 'validateRoutingConfig defaults coolRemainingPct to 3');
  assert(defaultCfg.coolExhaustHours === 0.25, 'validateRoutingConfig defaults coolExhaustHours to 0.25');
  assert(defaultCfg.releaseRemainingPct === 10, 'validateRoutingConfig defaults releaseRemainingPct to 10');
  assert(defaultCfg.minDeltaRatio === 0.25, 'validateRoutingConfig defaults minDeltaRatio to 0.25');
  assert(defaultCfg.minWriteIntervalSec === 300, 'validateRoutingConfig defaults minWriteIntervalSec to 300');
  assert(defaultCfg.maxWritesPerMin === 30, 'validateRoutingConfig defaults maxWritesPerMin to 30');

  // Custom valid config
  const custom = validateRoutingConfig({
    mode: 'enforce',
    wBase: 200,
    gamma: 2.0,
    coolRemainingPct: 5,
    coolExhaustHours: 0.5,
    releaseRemainingPct: 15,
    minDeltaRatio: 0.2,
    minWriteIntervalSec: 60,
    maxWritesPerMin: 10,
  });
  assert(custom.mode === 'enforce' && custom.wBase === 200 && custom.gamma === 2.0, 'Accepts valid custom config');

  // Throws on bad input
  let threw = false;
  try {
    validateRoutingConfig(null);
  } catch (e) {
    threw = true;
  }
  assert(threw, 'Throws on null config');

  threw = false;
  try {
    validateRoutingConfig({ mode: 'invalid' as any });
  } catch (e) {
    threw = true;
  }
  assert(threw, 'Throws on invalid mode');

  threw = false;
  try {
    validateRoutingConfig({ wBase: 0 });
  } catch (e) {
    threw = true;
  }
  assert(threw, 'Throws on wBase < 1');

  threw = false;
  try {
    validateRoutingConfig({ gamma: 0.2 });
  } catch (e) {
    threw = true;
  }
  assert(threw, 'Throws on gamma < 0.5');

  threw = false;
  try {
    validateRoutingConfig({ coolRemainingPct: -1 });
  } catch (e) {
    threw = true;
  }
  assert(threw, 'Throws on negative coolRemainingPct');

  threw = false;
  try {
    validateRoutingConfig({ releaseRemainingPct: 60 });
  } catch (e) {
    threw = true;
  }
  assert(threw, 'Throws on releaseRemainingPct > 50');

  threw = false;
  try {
    validateRoutingConfig({ minDeltaRatio: 1.5 });
  } catch (e) {
    threw = true;
  }
  assert(threw, 'Throws on minDeltaRatio > 1');

  threw = false;
  try {
    validateRoutingConfig({ minWriteIntervalSec: -10 });
  } catch (e) {
    threw = true;
  }
  assert(threw, 'Throws on minWriteIntervalSec < 0');

  threw = false;
  try {
    validateRoutingConfig({ maxWritesPerMin: 0 });
  } catch (e) {
    threw = true;
  }
  assert(threw, 'Throws on maxWritesPerMin < 1');
}

// ----------------------------------------------------
// Suite 2: Full capacity gives weight proportional to plan
// ----------------------------------------------------
console.log('\nSuite 2: Full capacity plan weighting (Max 20x 2000 vs Pro 100)');
{
  const now = Date.now();
  const resetIso = new Date(now + 4 * 3600000).toISOString();

  // 100% capacity on session & weekly
  const proBuckets = [
    makeBucket('b1', 'Session', 'session_5h', 100, resetIso),
    makeBucket('b2', 'Weekly', 'weekly_7d', 100, new Date(now + 48 * 3600000).toISOString()),
  ];
  const maxBuckets = [
    makeBucket('b1', 'Session', 'session_5h', 100, resetIso),
    makeBucket('b2', 'Weekly', 'weekly_7d', 100, new Date(now + 48 * 3600000).toISOString()),
  ];

  const snapPro = makeSnapshot('acc-pro', 'anthropic', 'Pro', proBuckets);
  const snapMax = makeSnapshot('acc-max', 'anthropic', 'Max 20x', maxBuckets);

  const hPro = headroom(snapPro, [], now);
  const hMax = headroom(snapMax, [], now);

  assert(approxEqual(hPro, 1.0), 'Headroom at full capacity is 1.0 for Pro');
  assert(approxEqual(hMax, 1.0), 'Headroom at full capacity is 1.0 for Max 20x');

}

// ----------------------------------------------------
// Suite 3: Burn rate pace factor & reduced weights
// ----------------------------------------------------
console.log('\nSuite 3: Remaining 50% with burn exhausting before reset gives reduced weight');
{
  const now = 10000000;
  // Window resets in 4 hours (h = 4)
  const resetIso = new Date(now + 4 * 3600000).toISOString();
  const buckets = [makeBucket('b1', 'Session', 'session_5h', 50, resetIso)];
  const snap = makeSnapshot('acc-burn', 'anthropic', 'Pro', buckets);

  // 1. History with heavy burn: used grew from 30% to 50% in 1 hour -> burn = 20%/h
  // At remaining = 50% and burn = 20%/h, time to exhaust e = 50 / 20 = 2.5h.
  // Since e (2.5h) < h (4.0h), paceFactor = e / h = 2.5 / 4 = 0.625.
  // Headroom score = (50 / 100) * 0.625 = 0.5 * 0.625 = 0.3125.
  const history: StatPoint[] = [
    { accountId: 'acc-burn', t: now - 3600000, session: 30, weekly: null },
    { accountId: 'acc-burn', t: now, session: 50, weekly: null },
  ];

  const hScore = headroom(snap, history, now);
  assert(approxEqual(hScore, 0.3125, 0.01), `Pace factor reduces headroom to ~0.3125 (got ${hScore.toFixed(4)})`);

}


// ----------------------------------------------------
// Suite 9: Determinism & Antigravity provider remaining
// ----------------------------------------------------
console.log('\nSuite 9: Determinism & Antigravity provider remaining (no burn rate)');
{
  const now = 10000000;
  const resetIso = new Date(now + 4 * 3600000).toISOString();

  // Antigravity buckets
  const agyBuckets = [
    makeBucket('gemini_session_5h', 'Gemini Flash', 'session_5h', 80, resetIso),
    makeBucket('argon_session_5h', 'Claude 3.5 Sonnet', 'session_5h', 40, resetIso),
  ];
  const agySnap = makeSnapshot('acc-agy', 'antigravity', 'Free', agyBuckets);

  // Binding is the minimum remaining (40%)
  const h = headroom(agySnap, [], now);
  assert(approxEqual(h, 0.4), `Antigravity headroom matches binding remaining 40% (got ${h})`);

}



console.log(`\n========================================`);
console.log(`SUMMARY: Total: ${totalTests} | Passed: ${passedTests} | Failed: ${failedTests}`);
console.log(`========================================\n`);

if (failedTests > 0) {
  process.exit(1);
}
