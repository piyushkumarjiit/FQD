import {
  severityOf,
  resolveRingWindows,
  dualRingData,
} from '../src/services/capacity';
import { QuotaBucket } from '../src/models/types';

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

console.log('\n========================================');
console.log('  CAPACITY & DUAL-RING UNIT TESTS (P0)  ');
console.log('========================================\n');

// ----------------------------------------------------
// Suite 1: Severity thresholds & rank
// ----------------------------------------------------
console.log('Suite 1: Severity thresholds & rank');
{
  assert(severityOf(100) === 'healthy', 'severityOf: 100 -> healthy');
  assert(severityOf(50) === 'healthy', 'severityOf: 50 -> healthy');
  // Default levels are the policy's Pro tier: tight at 20%, exhausted at 2%.
  assert(severityOf(36) === 'healthy', 'severityOf: 36 -> healthy');
  assert(severityOf(21) === 'healthy', 'severityOf: 21 -> healthy');
  assert(severityOf(20) === 'warning', 'severityOf: 20 -> warning (policy drain level)');
  assert(severityOf(10) === 'warning', 'severityOf: 10 -> warning');
  assert(severityOf(3) === 'warning', 'severityOf: 3 -> warning');
  assert(severityOf(2) === 'exhausted', 'severityOf: 2 -> exhausted (policy hard stop)');
  assert(severityOf(0) === 'exhausted', 'severityOf: 0 -> exhausted');
  // Explicit levels (e.g. a Non-Pro account) are honoured.
  assert(severityOf(40, { tightPct: 40, exhaustedPct: 5 }) === 'warning', 'severityOf: 40 with Non-Pro levels -> warning');
  assert(severityOf(5, { tightPct: 40, exhaustedPct: 5 }) === 'exhausted', 'severityOf: 5 with Non-Pro levels -> exhausted');
  assert(severityOf(-5) === 'exhausted', 'severityOf: negative -> exhausted');
  assert(severityOf(null) === 'unknown', 'severityOf: null -> unknown');
  assert(severityOf(undefined as any) === 'unknown', 'severityOf: undefined -> unknown');
  assert(severityOf(NaN) === 'unknown', 'severityOf: NaN -> unknown');

}

// ----------------------------------------------------
// Suite 2: Dual-ring resolution & binding
// ----------------------------------------------------
console.log('\nSuite 2: Dual-ring resolution & binding');
{
  const b5h: QuotaBucket = {
    id: 'b5h',
    label: '5-hour',
    windowType: 'session_5h',
    windowSeconds: 18000,
    utilizationPercent: 10,
    remainingPercent: 90,
  };
  const bWeekly: QuotaBucket = {
    id: 'b7d',
    label: 'Weekly',
    windowType: 'weekly_7d',
    windowSeconds: 604800,
    utilizationPercent: 65,
    remainingPercent: 35,
  };

  // 5h=90, weekly=35 -> binding=weekly (35%), outer=weekly, inner=5h, severity=healthy (above the 20% drain level)
  const res = resolveRingWindows([b5h, bWeekly]);
  assert(res.inner?.remaining === 90, 'Dual-ring: inner is 5h (90%)');
  assert(res.outer?.remaining === 35, 'Dual-ring: outer is weekly (35%)');
  assert(res.binding === res.outer, 'Dual-ring: binding is weekly');
  assert(res.effectiveRemaining === 35, 'Dual-ring: effectiveRemaining is 35%');
  assert(res.severity === 'healthy', 'Dual-ring: severity is healthy at 35%');

  // Case with weekly=40 -> healthy
  const bWeekly40: QuotaBucket = { ...bWeekly, remainingPercent: 40, utilizationPercent: 60 };
  const resWeekly40 = resolveRingWindows([b5h, bWeekly40]);
  assert(resWeekly40.effectiveRemaining === 40, 'Dual-ring: 5h=90, weekly=40 -> effective is 40%');
  assert(resWeekly40.binding === resWeekly40.outer, 'Dual-ring: 5h=90, weekly=40 -> binding=weekly');
  assert(resWeekly40.outer?.remaining === 40, 'Dual-ring: outer is weekly (40%)');
  assert(resWeekly40.inner?.remaining === 90, 'Dual-ring: inner is 5h (90%)');
  assert(resWeekly40.severity === 'healthy', 'Dual-ring: 40% is healthy under >35 scale');

  // Case where 5h is lower: 5h=15, weekly=80 -> binding=5h (15%), severity=warning
  const b5hLow: QuotaBucket = { ...b5h, remainingPercent: 15, utilizationPercent: 85 };
  const res2 = resolveRingWindows([b5hLow, bWeekly]);
  assert(res2.binding === res2.inner, 'Dual-ring: binding is 5h when 5h is lower');
  assert(res2.effectiveRemaining === 15, 'Dual-ring: effectiveRemaining is 15%');
  assert(res2.severity === 'warning', 'Dual-ring: severity is warning at 15%');
}

// ----------------------------------------------------
// Suite 3: Single-ring fallbacks
// ----------------------------------------------------
console.log('\nSuite 3: Single-ring fallbacks');
{
  // Sliding window (Cursor / Copilot recipes)
  const sliding: QuotaBucket = {
    id: 'slide',
    label: 'Sliding limit',
    windowType: 'sliding_window',
    windowSeconds: 86400,
    utilizationPercent: 30,
    remainingPercent: 70,
  };
  const resSliding = resolveRingWindows([sliding]);
  assert(resSliding.outer?.remaining === 70, 'Single sliding: outer has remaining 70%');
  assert(resSliding.outer?.short === 'limit', 'Single sliding: outer short is limit');
  assert(resSliding.inner === null, 'Single sliding: inner is null');
  assert(resSliding.binding === resSliding.outer, 'Single sliding: binding is outer');
  assert(resSliding.effectiveRemaining === 70, 'Single sliding: effective is 70%');

  // Single session_5h
  const single5h: QuotaBucket = {
    id: 's5h',
    label: 'Session',
    windowType: 'session_5h',
    windowSeconds: 18000,
    utilizationPercent: 45,
    remainingPercent: 55,
  };
  const res5h = resolveRingWindows([single5h]);
  assert(res5h.outer?.remaining === 55, 'Single 5h: outer has remaining 55%');
  assert(res5h.outer?.short === '5h', 'Single 5h: outer short is 5h');
  assert(res5h.inner === null, 'Single 5h: inner is null');

  // Single weekly_7d
  const single7d: QuotaBucket = {
    id: 's7d',
    label: 'Weekly',
    windowType: 'weekly_7d',
    windowSeconds: 604800,
    utilizationPercent: 80,
    remainingPercent: 20,
  };
  const res7d = resolveRingWindows([single7d]);
  assert(res7d.outer?.remaining === 20, 'Single weekly: outer has remaining 20%');
  assert(res7d.outer?.short === '7d', 'Single weekly: outer short is 7d');
  assert(res7d.inner === null, 'Single weekly: inner is null');

  // Single monthly_30d
  const singleMo: QuotaBucket = {
    id: 'sMo',
    label: 'Monthly Extra',
    windowType: 'monthly_30d',
    windowSeconds: 2592000,
    utilizationPercent: 15,
    remainingPercent: 85,
  };
  const resMo = resolveRingWindows([singleMo]);
  assert(resMo.outer?.remaining === 85, 'Single monthly: outer has remaining 85%');
  assert(resMo.outer?.short === 'mo', 'Single monthly: outer short is mo');
  assert(resMo.inner === null, 'Single monthly: inner is null');
  assert(resMo.effectiveRemaining === 85, 'Single monthly: effective is 85%');

  // Single balance
  const singleBal: QuotaBucket = {
    id: 'sBal',
    label: 'Cursor Credits',
    windowType: 'balance',
    utilizationPercent: 50,
    remainingPercent: 50,
  };
  const resBal = resolveRingWindows([singleBal]);
  assert(resBal.outer?.remaining === 50, 'Single balance: outer has remaining 50%');
  assert(resBal.outer?.short === 'limit', 'Single balance: outer short is limit');
  assert(resBal.inner === null, 'Single balance: inner is null');

  // Empty / undefined buckets
  const emptyRes = resolveRingWindows([]);
  assert(emptyRes.outer === null && emptyRes.inner === null, 'Empty buckets: null rings');
  assert(emptyRes.effectiveRemaining === null, 'Empty buckets: effective null');
  assert(emptyRes.severity === 'unknown', 'Empty buckets: severity unknown');
}

// ----------------------------------------------------
// Suite 4: Claude multi-weekly buckets
// ----------------------------------------------------
console.log('\nSuite 4: Claude multi-weekly buckets');
{
  const b5h: QuotaBucket = {
    id: 'claude_5h',
    label: '5-hour',
    windowType: 'session_5h',
    windowSeconds: 18000,
    utilizationPercent: 8,
    remainingPercent: 92,
  };
  const bWeeklyAll: QuotaBucket = {
    id: 'claude_weekly',
    label: 'Weekly',
    windowType: 'weekly_7d',
    windowSeconds: 604800,
    utilizationPercent: 60,
    remainingPercent: 40,
  };
  const bWeeklyOpus: QuotaBucket = {
    id: 'claude_opus',
    label: 'Weekly · Opus',
    windowType: 'weekly_7d',
    windowSeconds: 604800,
    utilizationPercent: 75,
    remainingPercent: 25,
  };
  const bWeeklySonnet: QuotaBucket = {
    id: 'claude_sonnet',
    label: 'Weekly · Sonnet',
    windowType: 'weekly_7d',
    windowSeconds: 604800,
    utilizationPercent: 50,
    remainingPercent: 50,
  };

  // Outer ring should pick the lowest remaining weekly bucket (Opus at 25%)
  const res = resolveRingWindows([b5h, bWeeklyAll, bWeeklyOpus, bWeeklySonnet]);
  assert(res.outer?.remaining === 25, 'Claude multi-weekly: outer picks lowest remaining (25%)');
  assert(res.outer?.bucket.id === 'claude_opus', 'Claude multi-weekly: outer bucket is Opus');
  assert(res.inner?.remaining === 92, 'Claude multi-weekly: inner is 5h (92%)');
  assert(res.effectiveRemaining === 25, 'Claude multi-weekly: effective is 25% (binding on Opus)');
  assert(res.binding?.bucket.id === 'claude_opus', 'Claude multi-weekly: binding is Opus');
}

// ----------------------------------------------------
// Suite 5: Antigravity multi-family resolution
// ----------------------------------------------------
console.log('\nSuite 5: Antigravity multi-family resolution');
{
  const gemini5h: QuotaBucket = {
    id: 'gemini_5h',
    label: 'Gemini · 5-hour',
    windowType: 'session_5h',
    windowSeconds: 18000,
    remainingPercent: 60,
    details: { family: 'gemini' },
  };
  const geminiWeekly: QuotaBucket = {
    id: 'gemini_weekly',
    label: 'Gemini · Weekly',
    windowType: 'weekly_7d',
    windowSeconds: 604800,
    remainingPercent: 85,
    details: { family: 'gemini' },
  };
  const p3Weekly: QuotaBucket = {
    id: '3p_weekly',
    label: '3P · Weekly',
    windowType: 'weekly_7d',
    windowSeconds: 604800,
    remainingPercent: 62,
    details: { family: '3p' },
  };
  const argonWeekly: QuotaBucket = {
    id: 'argon_weekly',
    label: 'Argon · Weekly',
    windowType: 'weekly_7d',
    windowSeconds: 604800,
    remainingPercent: 90,
    details: { family: 'argon' },
  };

  const res = resolveRingWindows([gemini5h, geminiWeekly, p3Weekly, argonWeekly]);
  assert(res.inner?.remaining === 60, 'Antigravity: inner is gemini 5h (60%)');
  assert(res.outer?.remaining === 85, 'Antigravity: outer is gemini weekly (85%)');
  assert(res.effectiveRemaining === 60, 'Antigravity: effective is 60% (binding on 5h)');
  assert(res.extras.length === 2, 'Antigravity: exactly 2 extra families extracted');
  assert(res.extras[0].short === '3P' && res.extras[0].remaining === 62, 'Antigravity: extra 0 is 3P 62%');
  assert(res.extras[1].short === 'Argon' && res.extras[1].remaining === 90, 'Antigravity: extra 1 is Argon 90%');
}


console.log(`\n========================================`);
console.log(`SUMMARY: Total: ${totalTests} | Passed: ${passedTests} | Failed: ${failedTests}`);
console.log(`========================================\n`);

if (failedTests > 0) {
  process.exit(1);
}
