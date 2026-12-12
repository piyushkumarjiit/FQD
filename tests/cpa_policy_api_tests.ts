import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yaml from 'yaml';
import {
  CpaPolicyLoader,
  DEFAULT_WATERMARK_POLICY,
  serializePolicyToYaml,
  validateWatermarkPolicy,
} from '../server/src/cpaWatermarkPolicy';

function runTests(): void {
  let passed = 0;
  const test = (name: string, fn: () => void) => {
    fn();
    console.log(`  ✓ [PASS] ${name}`);
    passed++;
  };

  console.log('========================================');
  console.log('  CPA POLICY SAVE & ROUND-TRIP TESTS    ');
  console.log('========================================');

  test('serializePolicyToYaml round-trips ban-safe burn_urgency policy', () => {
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

  test('CpaPolicyLoader.savePolicy writes atomically and hot-reloads immediately', () => {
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
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('CpaPolicyLoader.savePolicy rejects invalid bounds without touching disk', () => {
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
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  console.log(`SUMMARY: Total: ${passed} | Passed: ${passed} | Failed: 0`);
}

runTests();
