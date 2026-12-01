import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yaml from 'yaml';
import {
  CpaPolicyLoader,
  DEFAULT_WATERMARK_POLICY,
  classifyAccount,
  matchGlob,
  MAX_GLOB_STRING_LENGTH,
  validateWatermarkPolicy,
  resolveProviderMode,
  type ClassificationRule,
  type FullWatermarkPolicy,
} from '../server/src/cpaWatermarkPolicy';
import { CpaWatermarkStore } from '../server/src/cpaWatermarkStore';
import { Store } from '../server/src/store';
import type { EngineState } from '../server/src/cpaWatermarkEngine';

let totalTests = 0;
let passedTests = 0;
let failedTests = 0;

function pass(name: string) {
  totalTests++;
  passedTests++;
  console.log(`  [PASS] ${name}`);
}

function fail(name: string, error: unknown) {
  totalTests++;
  failedTests++;
  console.error(`  [FAIL] ${name}`);
  console.error(error);
}

function assert(condition: boolean, msg: string) {
  if (!condition) {
    throw new Error(`Assertion failed: ${msg}`);
  }
}

function assertEquals<T>(actual: T, expected: T, msg: string) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `Assertion failed: ${msg} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`
    );
  }
}

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function run() {
  console.log('\n======================================================');
  console.log('  CPA WATERMARK POLICY & STORAGE TESTS (WP-2)');
  console.log('======================================================\n');

  // --------------------------------------------------------------------------
  // Suite 1: Glob Wildcard Matching & Credential Pattern Classification
  // --------------------------------------------------------------------------
  console.log('Suite 1: Glob Matching & Credential Pattern Classification');
  try {
    assert(matchGlob('*antigravity*', 'acc-antigravity-01.json'), 'Antigravity glob matches');
    assert(matchGlob('claude-*-pro', 'claude-east-pro'), 'Wildcard middle matches');
    assert(!matchGlob('claude-*-pro', 'claude-east-team'), 'Wildcard mismatch returns false');
    assert(matchGlob('codex-?.json', 'codex-1.json'), 'Question mark matches single char');
    assert(!matchGlob('codex-?.json', 'codex-10.json'), 'Question mark fails multi char');
    // Unicode case expansion safety (Sonnet review condition)
    assert(!matchGlob('i?a', 'İab'), 'Unicode case expansion does not cause false positive on trailing char');
    assert(matchGlob('ABC*', 'abcdef'), 'Case-insensitive prefix match works');
    // Complex backtracking and wildcard collapses
    assert(matchGlob('a*b*c', 'aXbYbZc'), 'Multiple wildcards backtrack correctly');
    assert(matchGlob('*a*a*a*b', 'aaaaaaaaab'), 'Pathological repeated wildcard tokens resolve correctly');
    assert(matchGlob('**', 'anything'), 'Consecutive asterisks match arbitrary strings');
    // Edge cases
    assert(matchGlob('', ''), 'Empty pattern matches empty string');
    assert(!matchGlob('', 'nonempty'), 'Empty pattern does not match non-empty string');
    assert(matchGlob('*', ''), 'Single star matches empty string');
    assert(matchGlob('***', ''), 'Multiple stars match empty string');
    assert(!matchGlob('?', ''), 'Question mark does not match empty string');
    // Wildcard * vs literal * in input (Sonnet review condition)
    assert(matchGlob('*a', '*ba'), 'Wildcard * matches preceding literal * in input');
    assert(matchGlob('a*', 'a*'), 'Wildcard * matches trailing literal *');
    assert(matchGlob('*', '*'), 'Single wildcard matches single literal *');
    assert(matchGlob('*-pro', '*x-pro'), 'Wildcard prefix matches literal * token prefix');
    // Single-line identifier isolation (all ECMA-262 line terminators rejected)
    assert(!matchGlob('foo*', 'foo\nbar'), 'Glob rejects newline in input to preserve single-line token semantics');
    assert(!matchGlob('foo\n*', 'foo\nbar'), 'Glob rejects newline in pattern');
    assert(!matchGlob('foo*', 'foo\rbar'), 'Glob rejects carriage return in input');
    assert(!matchGlob('foo*', 'foo\u2028bar'), 'Glob rejects Unicode line separator U+2028');
    assert(!matchGlob('foo*', 'foo\u2029bar'), 'Glob rejects Unicode paragraph separator U+2029');
    // Length bounding guards
    assert(!matchGlob('a'.repeat(MAX_GLOB_STRING_LENGTH + 1), 'a'), 'Pattern exceeding length cap is safely rejected');
    assert(!matchGlob('a', 'a'.repeat(MAX_GLOB_STRING_LENGTH + 1)), 'Input exceeding length cap is safely rejected');
    pass('Glob pattern matcher supports * and ? correctly');
  } catch (err) {
    fail('Glob pattern matcher supports * and ? correctly', err);
  }

  try {
    const rules: ClassificationRule[] = [
      {
        pattern: '*antigravity*',
        provider: 'antigravity',
        tier: 'pro',
        modality: 'subscription_pool',
        managed: true,
      },
      {
        pattern: '*claude-pro*',
        provider: 'claude',
        tier: 'pro',
        modality: 'subscription_pool',
        managed: true,
      },
      {
        pattern: '*claude-free*',
        provider: 'claude',
        tier: 'non_pro',
        modality: 'subscription_pool',
        managed: true,
      },
      {
        pattern: '*budgeted*',
        provider: 'codex',
        tier: 'pro',
        modality: 'budgeted_allowance',
        managed: false,
      },
    ];

    const match1 = classifyAccount('acc-antigravity-slot1.json', rules);
    assertEquals(match1.provider, 'antigravity', 'Match 1 provider');
    assertEquals(match1.tier, 'pro', 'Match 1 tier');
    assertEquals(match1.modality, 'subscription_pool', 'Match 1 modality');
    assertEquals(match1.managed, true, 'Match 1 managed');

    const match2 = classifyAccount('my-claude-free-02.json', rules);
    assertEquals(match2.provider, 'claude', 'Match 2 provider');
    assertEquals(match2.tier, 'non_pro', 'Match 2 tier');

    const match3 = classifyAccount('deepseek-unrecognized.json', rules);
    assertEquals(match3.provider, 'unknown', 'Unmatched provider defaults to unknown');
    assertEquals(match3.tier, 'pro', 'Unmatched tier defaults to pro');
    assertEquals(match3.modality, 'subscription_pool', 'Unmatched modality defaults to subscription_pool');
    assertEquals(match3.managed, false, 'Unmatched managed defaults to false');

    pass('classifyAccount applies first-match rules and defaults unmatched to safe unmanaged unknown');
  } catch (err) {
    fail('classifyAccount applies first-match rules and defaults unmatched to safe unmanaged unknown', err);
  }

  // --------------------------------------------------------------------------
  // Suite 2: YAML Policy Validation & Boundary Sanity Checks
  // --------------------------------------------------------------------------
  console.log('\nSuite 2: Policy Validation & Boundary Sanity Checks');
  try {
    const validRaw = {
      mode: 'enforce',
      interval_sec: 45,
      apply_latency_sec: 10,
      burn_rate_max: 20,
      pro: {
        drain_pct: 25,
        drain_recovery_pct: 28,
        hard_stop_pct: 6,
        hard_stop_recovery_pct: 9,
        fallback_min_dwell_sec: 300,
        recovery_dwell_sec: 400,
      },
      non_pro: {
        drain_pct: 45,
        drain_recovery_pct: 50,
        hard_stop_pct: 3,
        hard_stop_recovery_pct: 6,
      },
      classification_rules: [
        {
          pattern: 'ag-*',
          provider: 'antigravity',
          tier: 'pro',
          modality: 'subscription_pool',
          managed: true,
        },
      ],
    };

    const res = validateWatermarkPolicy(validRaw);
    assert(res.ok, 'Validation should succeed for valid policy');
    if (res.ok) {
      assertEquals(res.policy.mode, 'enforce', 'Policy mode enforce');
      assertEquals(res.policy.intervalSec, 45, 'Policy intervalSec');
      assertEquals(res.policy.pro.drainPct, 25, 'pro drainPct');
      assertEquals(res.policy.pro.drainRecoveryPct, 28, 'pro drainRecoveryPct');
      assertEquals(res.policy.pro.hardStopPct, 6, 'pro hardStopPct');
      assertEquals(res.policy.pro.hardStopRecoveryPct, 9, 'pro hardStopRecoveryPct');
      assertEquals(res.policy.classificationRules.length, 1, 'classification rules length');
    }
    pass('validateWatermarkPolicy correctly normalizes snake_case nested YAML input');
  } catch (err) {
    fail('validateWatermarkPolicy correctly normalizes snake_case nested YAML input', err);
  }

  try {
    const invalidMode = validateWatermarkPolicy({ mode: 'invalid_mode' });
    assert(!invalidMode.ok, 'Invalid mode rejected');

    const invertedHardStopDrain = validateWatermarkPolicy({
      pro: {
        drain_pct: 10,
        hard_stop_pct: 15, // hardStop > drain -> invalid!
      },
    });
    assert(!invertedHardStopDrain.ok, 'hardStopPct >= drainPct rejected');

    const invalidRecovery = validateWatermarkPolicy({
      pro: {
        drain_pct: 20,
        drain_recovery_pct: 18, // recovery <= drain -> invalid!
      },
    });
    assert(!invalidRecovery.ok, 'drainRecoveryPct <= drainPct rejected');

    const invalidHardStopRecovery = validateWatermarkPolicy({
      pro: {
        drain_pct: 20,
        hard_stop_pct: 5,
        hard_stop_recovery_pct: 22, // hardStopRecovery >= drain -> invalid!
      },
    });
    assert(!invalidHardStopRecovery.ok, 'hardStopRecoveryPct >= drainPct rejected');

    const negativeInterval = validateWatermarkPolicy({
      interval_sec: -10,
    });
    assert(!negativeInterval.ok, 'Negative interval rejected');

    const defaultValidated = validateWatermarkPolicy({});
    assert(defaultValidated.ok, 'Empty raw policy validates');
    if (defaultValidated.ok) {
      assertEquals(defaultValidated.policy, DEFAULT_WATERMARK_POLICY, 'Default validated policy matches DEFAULT_WATERMARK_POLICY');
    }

    // Parse ramp_step_min_sec from dwell section as deprecated ignored key
    const dwellParsed = validateWatermarkPolicy({
      dwell: {
        ramp_step_min_sec: 240,
      },
    });
    assert(dwellParsed.ok, 'dwell.ramp_step_min_sec parses successfully');
    assert(
      dwellParsed.warnings?.some((w) => w.includes('deprecated and ignored')),
      'Deprecation warning emitted for dwell.ramp_step_min_sec'
    );
    if (dwellParsed.ok && defaultValidated.ok) {
      assertEquals(
        dwellParsed.policy,
        defaultValidated.policy,
        'Policy containing dwell.ramp_step_min_sec has same effective values as one without it'
      );
    }

    // Fallback to pro section also warns and validates
    const proParsed = validateWatermarkPolicy({
      pro: {
        ramp_step_min_sec: 300,
      },
    });
    assert(proParsed.ok, 'pro.ramp_step_min_sec parses successfully');
    assert(
      proParsed.warnings?.some((w) => w.includes('deprecated and ignored')),
      'Deprecation warning emitted for pro.ramp_step_min_sec'
    );
    if (proParsed.ok && defaultValidated.ok) {
      assertEquals(
        proParsed.policy,
        defaultValidated.policy,
        'Policy containing pro.ramp_step_min_sec has same effective values as one without it'
      );
    }

    // Existing configs with various values remain valid and ignore deprecated ramp_step_min_sec
    const zeroRampStep = validateWatermarkPolicy({
      dwell: {
        ramp_step_min_sec: 0,
      },
    });
    assert(zeroRampStep.ok, 'ramp_step_min_sec: 0 remains valid');
    if (zeroRampStep.ok && defaultValidated.ok) {
      assertEquals(zeroRampStep.policy, defaultValidated.policy, 'ramp_step_min_sec: 0 yields default effective policy');
    }

    const maxRampStep = validateWatermarkPolicy({
      dwell: {
        ramp_step_min_sec: 3600,
      },
    });
    assert(maxRampStep.ok, 'ramp_step_min_sec: 3600 remains valid');
    if (maxRampStep.ok && defaultValidated.ok) {
      assertEquals(maxRampStep.policy, defaultValidated.policy, 'ramp_step_min_sec: 3600 yields default effective policy');
    }

    const defaultRampStep = validateWatermarkPolicy({
      dwell: {
        ramp_step_min_sec: 180,
      },
    });
    assert(defaultRampStep.ok, 'ramp_step_min_sec: 180 remains valid');
    if (defaultRampStep.ok && defaultValidated.ok) {
      assertEquals(defaultRampStep.policy, defaultValidated.policy, 'ramp_step_min_sec: 180 yields default effective policy');
    }

    // B4: managed strictly boolean validation
    const nonBooleanManaged = validateWatermarkPolicy({
      classification_rules: [
        {
          pattern: 'test-*',
          provider: 'test',
          tier: 'pro',
          modality: 'subscription_pool',
          managed: 'not_a_boolean',
        },
      ],
    });
    assert(!nonBooleanManaged.ok, 'Non-boolean managed field must be rejected');

    // B4: omission defaults to false
    const omittedManaged = validateWatermarkPolicy({
      classification_rules: [
        {
          pattern: 'test-*',
          provider: 'test',
          tier: 'pro',
          modality: 'subscription_pool',
        },
      ],
    });
    assert(omittedManaged.ok, 'Omitted managed field should be accepted');
    if (omittedManaged.ok) {
      assertEquals(omittedManaged.policy.classificationRules[0].managed, false, 'Omitted managed defaults strictly to false');
    }

    // R2-B2: non-string pattern or provider rejected
    const nonStringPattern = validateWatermarkPolicy({
      classification_rules: [{ pattern: 12345, provider: 'antigravity', tier: 'pro', modality: 'subscription_pool' }],
    });
    assert(!nonStringPattern.ok, 'Non-string pattern rejected');

    const nonStringProvider = validateWatermarkPolicy({
      classification_rules: [{ pattern: 'ag-*', provider: { name: 'antigravity' }, tier: 'pro', modality: 'subscription_pool' }],
    });
    assert(!nonStringProvider.ok, 'Non-string provider rejected');

    // Validation tests for pattern length cap and line terminators
    const overlongPattern = validateWatermarkPolicy({
      classification_rules: [{ pattern: 'a'.repeat(MAX_GLOB_STRING_LENGTH + 1), provider: 'test', tier: 'pro', modality: 'subscription_pool' }],
    });
    assert(!overlongPattern.ok, 'Pattern exceeding MAX_GLOB_STRING_LENGTH rejected in validation');

    const newlinePattern = validateWatermarkPolicy({
      classification_rules: [{ pattern: 'test\n*', provider: 'test', tier: 'pro', modality: 'subscription_pool' }],
    });
    assert(!newlinePattern.ok, 'Pattern containing newline rejected in validation');

    const unicodeLineSepPattern = validateWatermarkPolicy({
      classification_rules: [{ pattern: 'test\u2028*', provider: 'test', tier: 'pro', modality: 'subscription_pool' }],
    });
    assert(!unicodeLineSepPattern.ok, 'Pattern containing Unicode line separator U+2028 rejected in validation');

    pass('validateWatermarkPolicy enforces mode, ordering invariants, non-negative durations, and strict managed boolean');
  } catch (err) {
    fail('validateWatermarkPolicy enforces mode, ordering invariants, non-negative durations, and strict managed boolean', err);
  }

  // --------------------------------------------------------------------------
  // Suite 3: Policy Loader Priority & Safe Shadow Fallback
  // --------------------------------------------------------------------------
  console.log('\nSuite 3: Policy Loader Priority & Safe Shadow Fallback');
  try {
    // When no file exists, defaults to safe shadow mode
    const emptyLoader = new CpaPolicyLoader({ customFilePath: '/tmp/nonexistent-policy-fqd-xyz.yaml' });
    const policy = emptyLoader.loadPolicy();
    assertEquals(policy.mode, 'shadow', 'Nonexistent policy defaults to shadow mode');
    assertEquals(policy.burnRateMax, 15, 'Default burn rate 15');
    pass('PolicyLoader safely defaults to shadow mode when no config file exists');
  } catch (err) {
    fail('PolicyLoader safely defaults to shadow mode when no config file exists', err);
  }

  try {
    const tempDir = createTempDir('cpa-policy-test-');
    const invalidYamlPath = path.join(tempDir, 'invalid.yaml');
    fs.writeFileSync(invalidYamlPath, 'mode: [unclosed brackets', 'utf8');

    let errorReported = false;
    const loader = new CpaPolicyLoader({
      customFilePath: invalidYamlPath,
      onError: () => {
        errorReported = true;
      },
    });

    const fallbackPolicy = loader.loadPolicy();
    assert(errorReported, 'Error callback fired on corrupted YAML');
    assertEquals(fallbackPolicy.mode, 'shadow', 'Corrupted YAML falls back to shadow mode safely');

    fs.rmSync(tempDir, { recursive: true, force: true });
    pass('PolicyLoader catches syntax errors and gracefully falls back to shadow mode without crashing');
  } catch (err) {
    fail('PolicyLoader catches syntax errors and gracefully falls back to shadow mode without crashing', err);
  }

  try {
    const tempDir = createTempDir('cpa-policy-prio-');
    const customPath = path.join(tempDir, 'custom.yaml');
    const envPath = path.join(tempDir, 'env.yaml');

    fs.writeFileSync(
      customPath,
      yaml.stringify({ mode: 'enforce', pro: { drain_pct: 22, drain_recovery_pct: 26, hard_stop_pct: 5, hard_stop_recovery_pct: 8 } }),
      'utf8'
    );
    fs.writeFileSync(
      envPath,
      yaml.stringify({ mode: 'shadow', pro: { drain_pct: 19, drain_recovery_pct: 23, hard_stop_pct: 5, hard_stop_recovery_pct: 8 } }),
      'utf8'
    );

    const oldEnv = process.env.CPA_WATERMARK_POLICY_FILE;
    try {
      process.env.CPA_WATERMARK_POLICY_FILE = envPath;
      const loader = new CpaPolicyLoader({ customFilePath: customPath });
      const loaded = loader.loadPolicy();
      assertEquals(loaded.mode, 'enforce', 'customFilePath takes priority over CPA_WATERMARK_POLICY_FILE');
      assertEquals(loader.getResolvedPath(), customPath, 'resolvedPath matches customFilePath');
    } finally {
      if (oldEnv) {
        process.env.CPA_WATERMARK_POLICY_FILE = oldEnv;
      } else {
        delete process.env.CPA_WATERMARK_POLICY_FILE;
      }
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    pass('PolicyLoader resolves file candidates in strict priority order');
  } catch (err) {
    fail('PolicyLoader resolves file candidates in strict priority order', err);
  }

  // --------------------------------------------------------------------------
  // Suite 4: Hot-Reload File Watching & SHA-256 Debouncing (including Atomic Replace B2/B3)
  // --------------------------------------------------------------------------
  console.log('\nSuite 4: Hot-Reload File Watching & SHA-256 Debouncing');
  try {
    const tempDir = createTempDir('cpa-policy-watch-');
    const policyFile = path.join(tempDir, 'active-policy.yaml');

    fs.writeFileSync(
      policyFile,
      yaml.stringify({
        mode: 'shadow',
        interval_sec: 60,
        pro: { drain_pct: 20, drain_recovery_pct: 24, hard_stop_pct: 5, hard_stop_recovery_pct: 8 },
      }),
      'utf8'
    );

    let reloadCount = 0;
    let latestMode = '';

    const loader = new CpaPolicyLoader({
      customFilePath: policyFile,
      debounceMs: 50,
      onPolicyChange: (newPol) => {
        reloadCount++;
        latestMode = newPol.mode;
      },
    });

    loader.loadPolicy();
    loader.startWatcher();

    // Spurious touch without content change
    fs.writeFileSync(
      policyFile,
      yaml.stringify({
        mode: 'shadow',
        interval_sec: 60,
        pro: { drain_pct: 20, drain_recovery_pct: 24, hard_stop_pct: 5, hard_stop_recovery_pct: 8 },
      }),
      'utf8'
    );
    await sleep(150);
    assertEquals(reloadCount, 0, 'Spurious write with identical SHA-256 does not trigger onPolicyChange');

    // Real change to enforce mode
    fs.writeFileSync(
      policyFile,
      yaml.stringify({
        mode: 'enforce',
        interval_sec: 30,
        pro: { drain_pct: 20, drain_recovery_pct: 24, hard_stop_pct: 5, hard_stop_recovery_pct: 8 },
      }),
      'utf8'
    );
    await sleep(200);

    assertEquals(reloadCount, 1, 'Content change triggers hot-reload callback');
    assertEquals(latestMode, 'enforce', 'Hot reloaded policy has new enforce mode');

    // B2: Atomic file replacement (write to temp file then rename over target)
    const atomicTempFile = path.join(tempDir, 'temp-replace.yaml');
    fs.writeFileSync(
      atomicTempFile,
      yaml.stringify({
        mode: 'off',
        interval_sec: 120,
        pro: { drain_pct: 25, drain_recovery_pct: 30, hard_stop_pct: 5, hard_stop_recovery_pct: 8 },
      }),
      'utf8'
    );
    fs.renameSync(atomicTempFile, policyFile);
    await sleep(250);

    assertEquals(reloadCount, 2, 'Atomic rename replace triggers hot-reload callback without unbinding watcher');
    assertEquals(latestMode, 'off', 'Atomic replace loaded mode off');

    loader.stopWatcher();
    fs.rmSync(tempDir, { recursive: true, force: true });

    // B3: onPolicyChange and onError throwing does not crash process and subsequent reload works
    const tempDirB3 = createTempDir('cpa-policy-b3-');
    const policyFileB3 = path.join(tempDirB3, 'policy.yaml');
    fs.writeFileSync(policyFileB3, yaml.stringify({ mode: 'shadow' }), 'utf8');

    let b3ChangeInvoked = false;
    let b3ErrorInvoked = false;
    const crashingLoader = new CpaPolicyLoader({
      customFilePath: policyFileB3,
      debounceMs: 20,
      onPolicyChange: () => {
        b3ChangeInvoked = true;
        throw new Error('Explosion in onPolicyChange');
      },
      onError: () => {
        b3ErrorInvoked = true;
        throw new Error('Explosion in onError');
      },
    });

    crashingLoader.loadPolicy();
    crashingLoader.startWatcher();

    // Trigger policy change which invokes onPolicyChange (which throws) and onError (which also throws)
    fs.writeFileSync(policyFileB3, yaml.stringify({ mode: 'enforce' }), 'utf8');
    await sleep(150);

    assert(b3ChangeInvoked, 'onPolicyChange was invoked and threw');
    assert(b3ErrorInvoked, 'onError was invoked and threw without crashing process');
    assertEquals(crashingLoader.getPolicy().mode, 'enforce', 'Policy was updated despite throwing callbacks');

    // Subsequent reload still works
    fs.writeFileSync(policyFileB3, yaml.stringify({ mode: 'off' }), 'utf8');
    await sleep(150);
    assertEquals(crashingLoader.getPolicy().mode, 'off', 'Subsequent reload works cleanly without process crash');

    crashingLoader.stopWatcher();
    fs.rmSync(tempDirB3, { recursive: true, force: true });

    // Error deduplication: repeated read/stat errors on unreadable file are deduplicated (hermetic via fs.readFileSync stub)
    const tempDirHermetic = createTempDir('cpa-policy-hermetic-');
    const hermeticFile = path.join(tempDirHermetic, 'hermetic.yaml');
    fs.writeFileSync(hermeticFile, yaml.stringify({ mode: 'enforce' }), 'utf8');

    const origReadFileSync = fs.readFileSync;
    let stubShouldThrow = true;
    (fs as any).readFileSync = function (p: any, ...args: any[]) {
      if (typeof p === 'string' && path.resolve(p) === path.resolve(hermeticFile) && stubShouldThrow) {
        throw Object.assign(new Error('EACCES: permission denied, open ' + p), { code: 'EACCES' });
      }
      return origReadFileSync.apply(fs, [p, ...args] as any);
    };

    try {
      let hermeticErrors = 0;
      const hermeticLoader = new CpaPolicyLoader({
        customFilePath: hermeticFile,
        pollIntervalMs: 50,
        debounceMs: 20,
        onError: () => {
          hermeticErrors++;
        },
      });

      const hermeticPolicy = hermeticLoader.loadPolicy();
      assertEquals(hermeticPolicy.mode, 'shadow', 'Unreadable policy falls back to shadow mode');
      assertEquals(hermeticErrors, 1, 'Error emitted once on initial read');

      // Polling-path deduplication: checkFileForChanges() repeatedly does not re-emit
      hermeticLoader.checkFileForChanges();
      hermeticLoader.checkFileForChanges();
      assertEquals(hermeticErrors, 1, 'Error deduplicated across repeated polling checks');

      // Watch-path deduplication: handleFileChange() repeatedly on erroring file does not re-emit
      hermeticLoader.handleFileChange();
      await sleep(50);
      hermeticLoader.handleFileChange();
      await sleep(50);
      assertEquals(hermeticErrors, 1, 'Error deduplicated across repeated handleFileChange invocations');

      // Restore readability and verify recovery clears error signature
      stubShouldThrow = false;
      const recoveredPolicy = hermeticLoader.loadPolicy();
      assertEquals(recoveredPolicy.mode, 'enforce', 'Recovered policy successfully loaded');
    } finally {
      (fs as any).readFileSync = origReadFileSync;
      fs.rmSync(tempDirHermetic, { recursive: true, force: true });
    }

    // Transient failure recovery & second outage detection
    const tempDirTransient = createTempDir('cpa-policy-transient-');
    const transientFile = path.join(tempDirTransient, 'transient.yaml');
    fs.writeFileSync(transientFile, yaml.stringify({ mode: 'enforce' }), 'utf8');

    let transientStubThrow = false;
    const origReadTransient = fs.readFileSync;
    (fs as any).readFileSync = function (p: any, ...args: any[]) {
      if (typeof p === 'string' && path.resolve(p) === path.resolve(transientFile) && transientStubThrow) {
        throw Object.assign(new Error('EACCES: permission denied, open ' + p), { code: 'EACCES' });
      }
      return origReadTransient.apply(fs, [p, ...args] as any);
    };

    try {
      let transientErrors = 0;
      const transientLoader = new CpaPolicyLoader({
        customFilePath: transientFile,
        pollIntervalMs: 50,
        debounceMs: 20,
        onError: () => {
          transientErrors++;
        },
      });

      // 1. Load valid file
      const initialPolicy = transientLoader.loadPolicy();
      assertEquals(initialPolicy.mode, 'enforce', 'Valid file loaded');
      assertEquals(transientErrors, 0, 'No errors on initial load');

      // 2. Stub read to throw EACCES, call checkFileForChanges() -> assert errors === 1
      transientStubThrow = true;
      transientLoader.checkFileForChanges();
      assertEquals(transientErrors, 1, 'Error emitted on first outage');

      // Repeated polling during same outage is suppressed
      transientLoader.checkFileForChanges();
      assertEquals(transientErrors, 1, 'Error suppressed during continued outage');

      // 3. Un-stub read, call checkFileForChanges() -> successful read clears lastErrorSignature
      transientStubThrow = false;
      transientLoader.checkFileForChanges();
      assertEquals(transientErrors, 1, 'No new error on recovery');

      // 4. Re-stub read to throw EACCES, call checkFileForChanges() -> assert errors === 2
      transientStubThrow = true;
      transientLoader.checkFileForChanges();
      assertEquals(transientErrors, 2, 'Second outage correctly observed and not suppressed');
    } finally {
      (fs as any).readFileSync = origReadTransient;
      fs.rmSync(tempDirTransient, { recursive: true, force: true });
    }

    // R2-B2: Oversize policy file (>256 KB) is rejected without crashing or looping
    const tempDirOversize = createTempDir('cpa-policy-oversize-');
    const oversizeFile = path.join(tempDirOversize, 'huge.yaml');
    // 300 KB file
    const hugeContent = 'mode: enforce\n# ' + 'x'.repeat(300 * 1024);
    fs.writeFileSync(oversizeFile, hugeContent, 'utf8');

    let oversizeErrors = 0;
    const oversizeLoader = new CpaPolicyLoader({
      customFilePath: oversizeFile,
      pollIntervalMs: 50,
      debounceMs: 20,
      onError: (err) => {
        if (err.message.includes('exceeds maximum allowed size')) {
          oversizeErrors++;
        }
      },
    });

    const oversizePolicy = oversizeLoader.loadPolicy();
    assertEquals(oversizePolicy.mode, 'shadow', 'Oversize policy falls back to shadow mode');
    assertEquals(oversizeErrors, 1, 'Error emitted once for oversize file');

    // Start watcher/polling and verify no infinite error loop
    oversizeLoader.startWatcher();
    await sleep(150);

    // Call checkFileForChanges directly to simulate polling ticks
    oversizeLoader.checkFileForChanges();
    oversizeLoader.checkFileForChanges();
    await sleep(100);

    assertEquals(oversizeErrors, 1, 'Error is NOT re-emitted infinitely on subsequent poll cycles');
    assertEquals(oversizeLoader.getPolicy().mode, 'shadow', 'Policy remains safely in shadow mode');

    oversizeLoader.stopWatcher();
    fs.rmSync(tempDirOversize, { recursive: true, force: true });

    pass('Hot-reload watcher debounces updates and detects SHA-256 content changes across atomic renames');
  } catch (err) {
    fail('Hot-reload watcher debounces updates and detects SHA-256 content changes across atomic renames', err);
  }

  // --------------------------------------------------------------------------
  // Suite 5: SQLite Watermark Store Persistence (node:sqlite DatabaseSync)
  // --------------------------------------------------------------------------
  console.log('\nSuite 5: SQLite Watermark Store Persistence (node:sqlite)');
  try {
    const db = new DatabaseSync(':memory:');
    const store = new CpaWatermarkStore(db);

    const initial = store.loadState();
    assertEquals(initial, null, 'Initial state is null');

    const dummyState: EngineState = {
      mode: 'shadow',
      generation: 1,
      tierStates: {
        antigravity_pro: 'normal',
      },
      accountStates: {
        'acc-ag-1': {
          state: 'healthy',
          enteredAt: 1000,
          targetWeight: 100,
        },
      },
    };

    const nonDefaultPolicy: FullWatermarkPolicy = {
      mode: 'enforce',
      intervalSec: 42,
      applyLatencySec: 7,
      burnRateMax: 18,
      pro: {
        drainPct: 22,
        drainRecoveryPct: 27,
        hardStopPct: 4,
        hardStopRecoveryPct: 7,
        fallbackMinDwellSec: 350,
        recoveryDwellSec: 450,
        rotationStrategy: 'balanced',
        urgencyFloorPct: 23,
        terminalFloorPct: 5,
        extractionWindowHours: 24,
        minStandbyWeight: 10,
        weightSteps: [10, 25, 50, 75, 100],
        weightMinDwellSec: 600,
      },
      nonPro: {
        drainPct: 42,
        drainRecoveryPct: 48,
        hardStopPct: 3,
        hardStopRecoveryPct: 6,
      },
      classificationRules: [
        {
          pattern: 'custom-*',
          provider: 'custom_prov',
          tier: 'pro',
          modality: 'subscription_pool',
          managed: true,
        },
      ],
    };

    store.saveState(dummyState, 'init_tick', nonDefaultPolicy);

    const loaded = store.loadState();
    assert(loaded !== null, 'Loaded state should not be null');
    if (loaded) {
      assertEquals(loaded.generation, 1, 'Generation matches');
      assertEquals(loaded.state.mode, 'shadow', 'Engine mode matches');
      assertEquals(loaded.state.tierStates.antigravity_pro, 'normal', 'Tier state matches');
      assertEquals(loaded.state.accountStates['acc-ag-1'].targetWeight, 100, 'Account weight matches');
      assertEquals(loaded.policy, nonDefaultPolicy, 'Non-default FullWatermarkPolicy roundtrips identically');
    }

    const history = store.getHistory(10);
    assertEquals(history.length, 1, 'Audit history has 1 record');
    assertEquals(history[0].eventType, 'init_tick', 'Event type matches');
    assertEquals(history[0].generation, 1, 'Audit history generation matches');

    // Update state to generation 2
    dummyState.generation = 2;
    dummyState.accountStates['acc-ag-1'].targetWeight = 1;
    dummyState.accountStates['acc-ag-1'].state = 'drain';
    store.saveState(dummyState, 'drain_transition');

    const updated = store.loadState();
    assert(updated !== null, 'Updated state exists');
    if (updated) {
      assertEquals(updated.generation, 2, 'Updated generation 2');
      assertEquals(updated.state.accountStates['acc-ag-1'].state, 'drain', 'Updated account state drain');
    }

    const updatedHistory = store.getHistory(10);
    assertEquals(updatedHistory.length, 2, 'Audit history contains 2 entries in reverse chronological order');
    assertEquals(updatedHistory[0].generation, 2, 'Newest history entry is generation 2');

    // B1: Test savepoint release on error injection
    let saveFailed = false;
    try {
      // Intentionally cause failure during saveState by corrupting table schema with conflicting trigger
      db.exec(`
        CREATE TRIGGER fail_trigger BEFORE INSERT ON cpa_watermark_history
        BEGIN
          SELECT RAISE(FAIL, 'simulated store failure');
        END;
      `);
      dummyState.generation = 999;
      store.saveState(dummyState, 'failing_tick');
    } catch {
      saveFailed = true;
    }
    assert(saveFailed, 'Injected failure properly threw');

    // Strengthened B1: assert generation is still 2 (not 999), and verify no savepoint leaked via BEGIN/ROLLBACK
    assertEquals(store.loadState()?.generation, 2, 'Generation is still 2 after rollback (not 999)');
    assertEquals(store.getHistory().length, 2, 'Audit history rolled back to length 2');
    db.exec('BEGIN');
    db.exec('ROLLBACK');

    // Remove trigger and verify store can continue using savepoints without transaction leak
    db.exec('DROP TRIGGER fail_trigger;');
    dummyState.generation = 3;
    store.saveState(dummyState, 'recovered_tick');
    const recovered = store.loadState();
    assertEquals(recovered?.generation, 3, 'Savepoint succeeded after failure without transaction leak');

    // R2-B1 / C-7: Roundtrip persistence of EngineState with tierStateEnteredAt and rampStep
    const stateWithC7: EngineState = {
      mode: 'enforce',
      generation: 10,
      tierStates: {
        antigravity_pro: 'normal',
      },
      accountStates: {
        'acc-ag-1': {
          state: 'healthy',
          enteredAt: 1000,
          targetWeight: 100,
        },
      },
      tierStateEnteredAt: {
        antigravity_pro: 2500,
      },
      rampStep: {
        'acc-ag-1': 2,
      },
      rampStepEnteredAt: {
        'acc-ag-1': 2000,
      },
    };
    store.saveState(stateWithC7, 'c7_persistence');
    const loadedC7 = store.loadState();
    assert(loadedC7 !== null, 'Loaded state with C-7 fields exists');
    assertEquals(loadedC7?.generation, 10, 'C-7 generation matches');
    assertEquals(loadedC7?.state.tierStateEnteredAt?.antigravity_pro, 2500, 'tierStateEnteredAt roundtrips correctly');
    assertEquals(loadedC7?.state.rampStep?.['acc-ag-1'], 2, 'rampStep roundtrips correctly');
    assertEquals(loadedC7?.state.rampStepEnteredAt?.['acc-ag-1'], 2000, 'rampStepEnteredAt roundtrips correctly');

    // R2-B1 / B5: loadState() returns null on corrupt JSON in cpa_watermark_state table
    db.prepare("UPDATE cpa_watermark_state SET state_json = '{ corrupted JSON invalid!' WHERE id = 1").run();
    const corruptLoaded = store.loadState();
    assertEquals(corruptLoaded, null, 'loadState() returns null on corrupt JSON');

    // R2-B1 / B5: loadState() returns null on invalid shape in state_json
    db.prepare("UPDATE cpa_watermark_state SET state_json = ? WHERE id = 1").run(
      JSON.stringify({ mode: 'invalid_mode', generation: 1, tierStates: {}, accountStates: {} })
    );
    assertEquals(store.loadState(), null, 'loadState() returns null on bad mode');

    db.prepare("UPDATE cpa_watermark_state SET state_json = ? WHERE id = 1").run(
      JSON.stringify({ mode: 'shadow', generation: 'not_a_finite_number', tierStates: {}, accountStates: {} })
    );
    assertEquals(store.loadState(), null, 'loadState() returns null on non-finite generation');

    db.prepare("UPDATE cpa_watermark_state SET state_json = ? WHERE id = 1").run(
      JSON.stringify({ mode: 'shadow', generation: 1, tierStates: 'not_an_object', accountStates: {} })
    );
    assertEquals(store.loadState(), null, 'loadState() returns null on non-object tierStates');

    pass('CpaWatermarkStore atomically saves, loads, appends audit history, and cleans savepoints on failure');
  } catch (err) {
    fail('CpaWatermarkStore atomically saves, loads, appends audit history, and cleans savepoints on failure', err);
  }

  // --------------------------------------------------------------------------
  // Suite 6: Store History Pruning & Clear
  // --------------------------------------------------------------------------
  console.log('\nSuite 6: History Pruning & Clear Operations');
  try {
    const db = new DatabaseSync(':memory:');
    const store = new CpaWatermarkStore(db);

    const dummyState: EngineState = {
      mode: 'shadow',
      generation: 1,
      tierStates: {},
      accountStates: {},
    };

    store.saveState(dummyState, 'tick_1');
    store.saveState(dummyState, 'tick_2');
    assertEquals(store.getHistory().length, 2, 'Two records present');

    // Prune with future cutoff
    const pruned = store.pruneHistory(-1000); // cutoff in future deletes all
    assert(pruned >= 2, 'Pruned at least 2 records');
    assertEquals(store.getHistory().length, 0, 'History empty after pruning');

    store.saveState(dummyState, 'tick_3');
    store.clear();
    assertEquals(store.loadState(), null, 'State cleared');
    assertEquals(store.getHistory().length, 0, 'History cleared');

    pass('History pruning and store clear execute successfully');
  } catch (err) {
    fail('History pruning and store clear execute successfully', err);
  }

  // --------------------------------------------------------------------------
  // Suite 7: Integration with Main Server Store
  // --------------------------------------------------------------------------
  console.log('\nSuite 7: Integration with Main Server Store');
  try {
    const tempDir = createTempDir('fqd-store-test-');
    const secret = '0123456789abcdef0123456789abcdef';
    const mainStore = new Store(tempDir, 'test.db', secret);

    assert(Boolean(mainStore.watermarkStore), 'mainStore exposes watermarkStore instance');

    const dummyState: EngineState = {
      mode: 'shadow',
      generation: 5,
      tierStates: {
        codex_pro: 'normal',
      },
      accountStates: {},
    };

    mainStore.watermarkStore.saveState(dummyState, 'server_init');
    const retrieved = mainStore.watermarkStore.loadState();
    assert(retrieved !== null, 'Retrieved watermark state from server store');
    if (retrieved) {
      assertEquals(retrieved.generation, 5, 'Retrieved generation 5');
    }

    mainStore.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
    pass('Server Store exposes watermarkStore seamlessly');
  } catch (err) {
    fail('Server Store exposes watermarkStore seamlessly', err);
  }

  // --------------------------------------------------------------------------
  // Suite 8: EngineState Shape Integrity Tests (loadState schema validation)
  // --------------------------------------------------------------------------
  console.log('\nSuite 8: EngineState Shape Integrity Tests (loadState schema validation)');
  try {
    const db = new DatabaseSync(':memory:');
    const store = new CpaWatermarkStore(db);

    const validState: EngineState = {
      mode: 'shadow',
      generation: 1,
      tierStates: { ag: 'normal' },
      accountStates: { 'acc-1': { state: 'healthy', enteredAt: 100, targetWeight: 100 } },
    };
    store.saveState(validState, 'init');

    // Invalid accountStates shapes: string, array, null
    for (const badAccountStates of ['not_an_object', [1, 2, 3], null]) {
      db.prepare('UPDATE cpa_watermark_state SET state_json = ? WHERE id = 1').run(
        JSON.stringify({ ...validState, accountStates: badAccountStates })
      );
      assertEquals(store.loadState(), null, `loadState() returns null when accountStates is ${JSON.stringify(badAccountStates)}`);
    }

    // Invalid tierStateEnteredAt shapes: string, array, null
    for (const badTierStateEnteredAt of ['not_an_object', [1, 2, 3], null]) {
      db.prepare('UPDATE cpa_watermark_state SET state_json = ? WHERE id = 1').run(
        JSON.stringify({ ...validState, tierStateEnteredAt: badTierStateEnteredAt })
      );
      assertEquals(store.loadState(), null, `loadState() returns null when tierStateEnteredAt is ${JSON.stringify(badTierStateEnteredAt)}`);
    }

    // Invalid rampStep shapes: string, array, null
    for (const badRampStep of ['not_an_object', [1, 2, 3], null]) {
      db.prepare('UPDATE cpa_watermark_state SET state_json = ? WHERE id = 1').run(
        JSON.stringify({ ...validState, rampStep: badRampStep })
      );
      assertEquals(store.loadState(), null, `loadState() returns null when rampStep is ${JSON.stringify(badRampStep)}`);
    }

    // Invalid rampStepEnteredAt shapes: string, array, null
    for (const badRampStepEnteredAt of ['not_an_object', [1, 2, 3], null]) {
      db.prepare('UPDATE cpa_watermark_state SET state_json = ? WHERE id = 1').run(
        JSON.stringify({ ...validState, rampStepEnteredAt: badRampStepEnteredAt })
      );
      assertEquals(store.loadState(), null, `loadState() returns null when rampStepEnteredAt is ${JSON.stringify(badRampStepEnteredAt)}`);
    }

    // Invalid policy_json validation check in loadState()
    db.prepare('UPDATE cpa_watermark_state SET state_json = ?, policy_json = ? WHERE id = 1').run(
      JSON.stringify(validState),
      JSON.stringify({ mode: 'invalid_policy_mode' })
    );
    const withInvalidPolicy = store.loadState();
    assert(withInvalidPolicy !== null, 'State loads even if policy_json is invalid');
    assertEquals(withInvalidPolicy?.policy, undefined, 'Invalid policy_json in DB results in policy === undefined');

    pass('loadState() strictly validates EngineState and policy_json shapes and returns null/undefined on corruption');
  } catch (err) {
    fail('loadState() strictly validates EngineState and policy_json shapes and returns null/undefined on corruption', err);
  }

  // --------------------------------------------------------------------------
  // 8. Burn-Urgency Policy Validation
  // --------------------------------------------------------------------------
  try {
    const defPolicy = validateWatermarkPolicy({});
    assert(defPolicy.ok, 'Default policy validates cleanly');
    if (defPolicy.ok) {
      assertEquals(defPolicy.policy.pro.rotationStrategy, 'balanced', 'Default rotationStrategy is balanced');
      assertEquals(defPolicy.policy.pro.urgencyFloorPct, 21, 'Default urgencyFloorPct is 21');
      assertEquals(defPolicy.policy.pro.terminalFloorPct, 3, 'Default terminalFloorPct is hardStopPct + 1 (3)');
    }

    const liveHardStopDefault = validateWatermarkPolicy({
      pro: { hard_stop_pct: 5, drain_pct: 20, drain_recovery_pct: 24, hard_stop_recovery_pct: 8, rotation_strategy: 'burn_urgency' },
    });
    assert(liveHardStopDefault.ok, 'Live hard_stop_pct=5 with omitted terminalFloorPct defaults cleanly');
    if (liveHardStopDefault.ok) {
      assertEquals(liveHardStopDefault.policy.pro.rotationStrategy, 'burn_urgency', 'snake_case rotation_strategy parsed');
      assertEquals(liveHardStopDefault.policy.pro.terminalFloorPct, 6, 'Omitted terminalFloorPct defaults to proHardStopPct + 1 (6)');
    }

    const badStrategy = validateWatermarkPolicy({ pro: { rotationStrategy: 'invalid_strat' } });
    assert(!badStrategy.ok, 'Invalid rotationStrategy rejected');

    const badTerminal = validateWatermarkPolicy({ pro: { hardStopPct: 5, terminalFloorPct: 5 } });
    assert(!badTerminal.ok, 'terminalFloorPct <= hardStopPct rejected');

    const badUrgencyFloor = validateWatermarkPolicy({ pro: { drainPct: 20, urgencyFloorPct: 20 } });
    assert(!badUrgencyFloor.ok, 'urgencyFloorPct <= drainPct rejected');

    const badWindow = validateWatermarkPolicy({ pro: { extractionWindowHours: 200 } });
    assert(!badWindow.ok, 'extractionWindowHours > 168 rejected');

    const badSteps = validateWatermarkPolicy({ pro: { weightSteps: [50, 25] } });
    assert(!badSteps.ok, 'Non-ascending weightSteps rejected');

    pass('Burn-urgency policy fields parse, default, and validate strictly');
  } catch (err) {
    fail('Burn-urgency policy fields parse, default, and validate strictly', err);
  }

  // Test 14: Per-provider overrides & advisory validation + resolveProviderMode ceiling
  console.log('\n[Test 14] Per-provider overrides, advisory validation, and mode precedence');
  try {
    const validProv = validateWatermarkPolicy({
      mode: 'shadow',
      advisory: { enabled: true, maximize_min_remaining_pct: 65, conserve_max_remaining_pct: 20, extraction_window_hours: 24, short_window_extraction_hours: 2 },
      providers: {
        claude: { mode: 'enforce', pro: { drainPct: 15, drainRecoveryPct: 20, rotation_strategy: 'burn_urgency' } },
        agy: { mode: 'off', advisory: { maximizeMinRemainingPct: 70, shortWindowExtractionHours: 1.5 } },
        codex: { non_pro: { drainPct: 35, drainRecoveryPct: 40, hardStopPct: 4, hardStopRecoveryPct: 7 } },
      },
    });
    assert(validProv.ok, 'Valid per-provider overrides and snake_case advisory parse cleanly');
    if (validProv.ok) {
      assertEquals(validProv.policy.providers?.claude?.mode, 'enforce', 'claude mode is enforce');
      assertEquals(validProv.policy.providers?.antigravity?.mode, 'off', 'agy normalized to antigravity');
      assertEquals(validProv.policy.providers?.claude?.pro?.rotationStrategy, 'burn_urgency', 'claude rotationStrategy merged');
      assertEquals(validProv.policy.providers?.codex?.nonPro?.drainPct, 35, 'codex non_pro merged');

      // Round-trip via JSON.parse(JSON.stringify(...))
      const roundTrip = validateWatermarkPolicy(JSON.parse(JSON.stringify(validProv.policy)));
      assert(roundTrip.ok, 'Per-provider policy round-trips cleanly through JSON serialization');

      // resolveProviderMode ceiling rules
      assertEquals(resolveProviderMode(validProv.policy, 'claude', null, false), 'enforce', 'No override -> YAML provider mode enforce');
      assertEquals(resolveProviderMode(validProv.policy, 'claude', 'shadow', false), 'shadow', 'Global shadow override blocks provider enforce');
      assertEquals(resolveProviderMode(validProv.policy, 'antigravity', 'shadow', false), 'off', 'Global shadow does not promote provider off');
      assertEquals(resolveProviderMode(validProv.policy, 'claude', 'off', false), 'off', 'Global off kills all providers');
      assertEquals(resolveProviderMode(validProv.policy, 'claude', 'enforce', true), 'shadow', 'Fallback shadow overrides everything');
      assertEquals(resolveProviderMode(validProv.policy, 'codex', 'enforce', false), 'enforce', 'Global enforce applies when provider has no mode');
    }

    // Reject duplicate canonical keys, unknown providers, prototype pollution, bad cross-field merge
    const dupAlias = validateWatermarkPolicy({ providers: { chatgpt: { mode: 'shadow' }, codex: { mode: 'enforce' } } });
    assert(!dupAlias.ok, 'Duplicate canonical alias chatgpt + codex rejected');

    const unknownProv = validateWatermarkPolicy({ providers: { bogus: { mode: 'shadow' } } });
    assert(!unknownProv.ok, 'Unknown provider key rejected');

    const protoKey = validateWatermarkPolicy(JSON.parse('{"providers":{"__proto__":{"mode":"enforce"}}}'));
    assert(!protoKey.ok, 'Prototype pollution key __proto__ rejected');

    const badPartialPro = validateWatermarkPolicy({ providers: { claude: { pro: { drainPct: 30 } } } });
    assert(!badPartialPro.ok, 'Partial provider pro.drainPct=30 failing global drainRecoveryPct=24 rejected');

    const badAdvisory = validateWatermarkPolicy({ advisory: { conserveMaxRemainingPct: 70, maximizeMinRemainingPct: 60 } });
    assert(!badAdvisory.ok, 'Advisory conserve >= maximize rejected');

    pass('Per-provider overrides, advisory validation, and mode precedence');
  } catch (err) {
    fail('Per-provider overrides, advisory validation, and mode precedence', err);
  }

  // --------------------------------------------------------------------------
  // Summary
  // --------------------------------------------------------------------------
  console.log('\n======================================================');
  console.log(`SUMMARY: Total: ${totalTests} | Passed: ${passedTests} | Failed: ${failedTests}`);
  console.log('======================================================\n');

  if (failedTests > 0) {
    process.exit(1);
  }
}

run().catch((e) => {
  console.error('Fatal test runner error:', e);
  process.exit(1);
});
