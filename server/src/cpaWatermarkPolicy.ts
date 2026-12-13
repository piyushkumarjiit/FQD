import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yaml from 'yaml';
import type { WatermarkPolicyConfig } from './cpaWatermarkEngine';
import { DEFAULT_STATUS_LEVELS, type TieredStatusLevels } from '../../src/constants/statusLevels';

/**
 * Maximum allowed YAML policy file size in bytes (256 KB) to prevent DoS.
 */
export const MAX_POLICY_FILE_SIZE = 256 * 1024;

/**
 * Classification rule defining glob pattern matching on account credentials or CPA names,
 * assigning provider, tier, modality, and managed status.
 */
export type CanonicalProvider = 'claude' | 'codex' | 'antigravity' | 'gemini' | 'deepseek';

const CANONICAL_PROVIDERS = new Set<CanonicalProvider>([
  'claude',
  'codex',
  'antigravity',
  'gemini',
  'deepseek',
]);

/** Normalizes provider aliases ('chatgpt' -> 'codex', 'agy' -> 'antigravity') to canonical names. */
export function canonicalProvider(raw?: string | null): CanonicalProvider | null {
  if (typeof raw !== 'string') return null;
  const lower = raw.toLowerCase().trim();
  if (!lower) return null;
  if (lower === 'chatgpt') return 'codex';
  if (lower === 'agy') return 'antigravity';
  return CANONICAL_PROVIDERS.has(lower as CanonicalProvider) ? (lower as CanonicalProvider) : null;
}

export interface AdvisoryPolicyConfig {
  enabled: boolean;
  maximizeMinRemainingPct: number;
  conserveMaxRemainingPct: number;
  extractionWindowHours: number;
  shortWindowExtractionHours: number;
}

export interface ProviderPolicyOverride {
  mode?: 'off' | 'shadow' | 'enforce';
  pro?: Partial<FullWatermarkPolicy['pro']>;
  nonPro?: Partial<FullWatermarkPolicy['nonPro']>;
  advisory?: Partial<AdvisoryPolicyConfig>;
}

export interface ClassificationRule {
  /**
   * Glob pattern supporting '*' (multi-character) and '?' (single-character) wildcards.
   * Must not contain ECMA-262 line terminators and must not exceed MAX_GLOB_STRING_LENGTH (1024 chars).
   */
  pattern: string;
  provider: string;
  tier: 'pro' | 'non_pro';
  modality: 'subscription_pool' | 'budgeted_allowance' | 'direct_api';
  managed: boolean;
}

/**
 * Complete Watermark Policy configuration including operational mode, thresholds,
 * intervals, dwell durations, and pattern classification rules.
 */
export interface FullWatermarkPolicy extends WatermarkPolicyConfig {
  mode: 'off' | 'shadow' | 'enforce';
  intervalSec: number;
  applyLatencySec: number;
  burnRateMax: number;
  pro: {
    drainPct: number;
    drainRecoveryPct: number;
    hardStopPct: number;
    hardStopRecoveryPct: number;
    fallbackMinDwellSec: number;
    recoveryDwellSec: number;
    rotationStrategy: 'balanced' | 'burn_urgency' | 'drain_one';
    urgencyFloorPct: number;
    terminalFloorPct: number;
    extractionWindowHours: number;
    minStandbyWeight: number;
    weightSteps: number[];
    weightMinDwellSec: number;
  };
  nonPro: {
    drainPct: number;
    drainRecoveryPct: number;
    hardStopPct: number;
    hardStopRecoveryPct: number;
  };
  advisory?: AdvisoryPolicyConfig;
  providers?: Partial<Record<CanonicalProvider, ProviderPolicyOverride>>;
  classificationRules: ClassificationRule[];
}

/**
 * Catch-all rule used when a policy file does not list its own classification rules:
 * every CLIProxy account is a managed Pro account, so enforce mode covers the whole
 * pool out of the box. A policy file with its own rules replaces this list entirely.
 */
export const DEFAULT_CLASSIFICATION_RULES: ClassificationRule[] = [
  { pattern: '*', provider: 'auto', tier: 'pro', modality: 'subscription_pool', managed: true },
];

/**
 * Safe default watermark policy defaulting to 'shadow' mode. The tight and exhausted
 * levels come from constants/statusLevels so the UI and alerts use the same numbers.
 */
export const DEFAULT_WATERMARK_POLICY: FullWatermarkPolicy = {
  mode: 'shadow',
  intervalSec: 60,
  applyLatencySec: 5,
  burnRateMax: 15,
  pro: {
    drainPct: DEFAULT_STATUS_LEVELS.pro.tightPct,
    drainRecoveryPct: 24,
    hardStopPct: DEFAULT_STATUS_LEVELS.pro.exhaustedPct,
    hardStopRecoveryPct: 5,
    fallbackMinDwellSec: 600,
    recoveryDwellSec: 600,
    rotationStrategy: 'balanced',
    urgencyFloorPct: 21,
    terminalFloorPct: DEFAULT_STATUS_LEVELS.pro.exhaustedPct + 1,
    extractionWindowHours: 24,
    minStandbyWeight: 10,
    weightSteps: [10, 25, 50, 75, 100],
    weightMinDwellSec: 600,
  },
  nonPro: {
    drainPct: DEFAULT_STATUS_LEVELS.nonPro.tightPct,
    drainRecoveryPct: 44,
    hardStopPct: DEFAULT_STATUS_LEVELS.nonPro.exhaustedPct,
    hardStopRecoveryPct: 8,
  },
  classificationRules: DEFAULT_CLASSIFICATION_RULES,
};

/** The tight / exhausted levels a policy implies, per tier. */
export function statusLevelsOf(policy: FullWatermarkPolicy): TieredStatusLevels {
  return {
    pro: { tightPct: policy.pro.drainPct, exhaustedPct: policy.pro.hardStopPct },
    nonPro: { tightPct: policy.nonPro.drainPct, exhaustedPct: policy.nonPro.hardStopPct },
  };
}

/**
 * Routing mode in effect: a persisted runtime override wins when set,
 * otherwise CPA_ROUTING_MODE from the environment, otherwise the policy file's mode.
 */
export function effectiveRoutingMode(
  policyMode: 'off' | 'shadow' | 'enforce',
  env: Record<string, string | undefined> = process.env,
  overrideMode?: 'off' | 'shadow' | 'enforce' | null
): 'off' | 'shadow' | 'enforce' {
  if (overrideMode === 'off' || overrideMode === 'shadow' || overrideMode === 'enforce') {
    return overrideMode;
  }
  const raw = env.CPA_ROUTING_MODE?.trim();
  return raw === 'off' || raw === 'shadow' || raw === 'enforce' ? raw : policyMode;
}

export function defaultAdvisoryConfig(proDrainPct: number = DEFAULT_STATUS_LEVELS.pro.tightPct, extractionWindowHours: number = 24): AdvisoryPolicyConfig {
  return {
    enabled: true,
    maximizeMinRemainingPct: 60,
    conserveMaxRemainingPct: proDrainPct,
    extractionWindowHours,
    shortWindowExtractionHours: 1.5,
  };
}

/**
 * Resolves the effective routing mode for a specific provider pool, respecting
 * global safety ceilings ('off' and 'shadow') and broken-policy shadow fallback.
 */
export function resolveProviderMode(
  rawPolicy: Pick<FullWatermarkPolicy, 'mode' | 'providers'>,
  provider?: string | null,
  globalOverride?: 'off' | 'shadow' | 'enforce' | null,
  isFallback: boolean = false
): 'off' | 'shadow' | 'enforce' {
  if (isFallback) return 'shadow';
  const canon = canonicalProvider(provider);
  const providerMode = canon ? rawPolicy.providers?.[canon]?.mode : undefined;
  if (globalOverride === 'off') return 'off';
  if (globalOverride === 'shadow') return providerMode === 'off' ? 'off' : 'shadow';
  return providerMode ?? globalOverride ?? rawPolicy.mode ?? 'shadow';
}

/** Resolves merged Pro or Non-Pro tier thresholds for a provider. */
export function resolveProviderTierConfig(
  policy: Pick<FullWatermarkPolicy, 'pro' | 'nonPro' | 'providers'>,
  provider: string | null | undefined,
  tier: 'pro'
): FullWatermarkPolicy['pro'];
export function resolveProviderTierConfig(
  policy: Pick<FullWatermarkPolicy, 'pro' | 'nonPro' | 'providers'>,
  provider: string | null | undefined,
  tier: 'non_pro'
): FullWatermarkPolicy['nonPro'];
export function resolveProviderTierConfig(
  policy: Pick<FullWatermarkPolicy, 'pro' | 'nonPro' | 'providers'>,
  provider: string | null | undefined,
  tier: 'pro' | 'non_pro'
): FullWatermarkPolicy['pro'] | FullWatermarkPolicy['nonPro'] {
  const canon = canonicalProvider(provider);
  const ov = canon ? policy.providers?.[canon] : undefined;
  if (tier === 'non_pro') {
    return ov?.nonPro ? { ...policy.nonPro, ...ov.nonPro } : policy.nonPro;
  }
  return ov?.pro ? { ...policy.pro, ...ov.pro } : policy.pro;
}

/** Resolves merged advisory configuration for a provider. */
export function resolveAdvisoryConfig(
  policy: Pick<FullWatermarkPolicy, 'pro' | 'advisory' | 'providers'> | undefined | null,
  provider?: string | null
): AdvisoryPolicyConfig {
  const pro = policy ? resolveProviderTierConfig(policy as FullWatermarkPolicy, provider, 'pro') : DEFAULT_WATERMARK_POLICY.pro;
  const base = defaultAdvisoryConfig(pro.drainPct, pro.extractionWindowHours);
  const canon = canonicalProvider(provider);
  const globalAdv = policy?.advisory;
  const provAdv = canon ? policy?.providers?.[canon]?.advisory : undefined;
  return {
    enabled: provAdv?.enabled ?? globalAdv?.enabled ?? base.enabled,
    maximizeMinRemainingPct: provAdv?.maximizeMinRemainingPct ?? globalAdv?.maximizeMinRemainingPct ?? base.maximizeMinRemainingPct,
    conserveMaxRemainingPct: provAdv?.conserveMaxRemainingPct ?? globalAdv?.conserveMaxRemainingPct ?? base.conserveMaxRemainingPct,
    extractionWindowHours: provAdv?.extractionWindowHours ?? globalAdv?.extractionWindowHours ?? base.extractionWindowHours,
    shortWindowExtractionHours: provAdv?.shortWindowExtractionHours ?? globalAdv?.shortWindowExtractionHours ?? base.shortWindowExtractionHours,
  };
}

export interface AccountClassification {
  provider: string;
  tier: 'pro' | 'non_pro';
  modality: 'subscription_pool' | 'budgeted_allowance' | 'direct_api';
  managed: boolean;
}

export const DEFAULT_ACCOUNT_CLASSIFICATION: AccountClassification = {
  provider: 'unknown',
  tier: 'pro',
  modality: 'subscription_pool',
  managed: false,
};

/**
 * Maximum allowed pattern or input length for glob matching (1024 chars) to bound execution time.
 */
export const MAX_GLOB_STRING_LENGTH = 1024;

/**
 * Hardcoded literal regex matching all ECMA-262 line terminators (\n, \r, U+2028, U+2029).
 * Hardcoded literal regexes are fully static and safe from ReDoS / Semgrep non-literal warnings.
 */
export const LINE_TERMINATOR_REGEX = /[\n\r\u2028\u2029]/;

/**
 * Match a string against a glob pattern supporting '*' and '?'.
 * Implements an iterative wildcard matcher without dynamic RegExp construction
 * to eliminate ReDoS vulnerabilities and non-literal RegExp alerts (CodeQL / Semgrep).
 * Preserves single-line identifier semantics (rejects all ECMA-262 line terminators),
 * handles Unicode case-folding expansions safely by computing lengths after lowercasing
 * (matching single UTF-16 code units for '?'), and tests for wildcard '*' before literal
 * equality so literal '*' characters in inputs do not prematurely consume pattern wildcards.
 *
 * @param pattern - Glob pattern containing '*' or '?' wildcards, length <= MAX_GLOB_STRING_LENGTH
 * @param input - Candidate string to match, length <= MAX_GLOB_STRING_LENGTH
 * @returns true if input matches pattern; false otherwise or if bounds/terminator guards fail
 */
export function matchGlob(pattern: string, input: string): boolean {
  if (pattern.length > MAX_GLOB_STRING_LENGTH || input.length > MAX_GLOB_STRING_LENGTH) {
    return false;
  }
  // Preserve single-line semantics (globs do not match any line terminators)
  if (LINE_TERMINATOR_REGEX.test(pattern) || LINE_TERMINATOR_REGEX.test(input)) {
    return false;
  }

  const pLower = pattern.toLowerCase();
  const sLower = input.toLowerCase();
  const pLen = pLower.length;
  const sLen = sLower.length;

  let pIdx = 0;
  let sIdx = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (sIdx < sLen) {
    if (pIdx < pLen && pLower[pIdx] === '*') {
      starIdx = pIdx;
      matchIdx = sIdx;
      pIdx++;
    } else if (pIdx < pLen && (pLower[pIdx] === '?' || pLower[pIdx] === sLower[sIdx])) {
      pIdx++;
      sIdx++;
    } else if (starIdx !== -1) {
      pIdx = starIdx + 1;
      matchIdx++;
      sIdx = matchIdx;
    } else {
      return false;
    }
  }

  while (pIdx < pLen && pLower[pIdx] === '*') {
    pIdx++;
  }

  return pIdx === pLen;
}

/**
 * Classifies an account filename or CPA identifier against classification rules.
 * Uses first-match semantics. If no rule matches, returns safe defaults.
 */
export function classifyAccount(
  authFilenameOrCpaName: string,
  rules: ClassificationRule[] = []
): AccountClassification {
  for (const rule of rules) {
    if (matchGlob(rule.pattern, authFilenameOrCpaName)) {
      return {
        provider: rule.provider,
        tier: rule.tier,
        modality: rule.modality,
        managed: rule.managed,
      };
    }
  }
  return { ...DEFAULT_ACCOUNT_CLASSIFICATION };
}

export interface PolicyValidationSuccess {
  ok: true;
  policy: FullWatermarkPolicy;
  warnings?: string[];
}

export interface PolicyValidationFailure {
  ok: false;
  errors: string[];
}

export type PolicyValidationResult = PolicyValidationSuccess | PolicyValidationFailure;

function isObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function getProp(obj: Record<string, unknown>, camelKey: string, snakeKey: string): unknown {
  return obj[camelKey] !== undefined ? obj[camelKey] : obj[snakeKey];
}

/**
 * Validates raw object structure against FullWatermarkPolicy schema and invariants.
 * Supports both camelCase and snake_case keys for YAML friendliness.
 */
export function validateWatermarkPolicy(raw: unknown): PolicyValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!isObject(raw)) {
    return { ok: false, errors: ['Policy configuration must be a non-null object'] };
  }

  // 1. Mode check
  const rawMode = raw.mode !== undefined ? raw.mode : 'shadow';
  if (rawMode !== 'off' && rawMode !== 'shadow' && rawMode !== 'enforce') {
    errors.push(`Invalid mode '${String(rawMode)}': must be 'off', 'shadow', or 'enforce'`);
  }
  const mode = (errors.length === 0 ? rawMode : 'shadow') as 'off' | 'shadow' | 'enforce';

  // Read nested sections or flat properties
  const thresholds = isObject(raw.thresholds) ? raw.thresholds : {};
  const proObj = isObject(raw.pro) ? raw.pro : thresholds;
  const nonProObj = isObject(raw.nonPro)
    ? raw.nonPro
    : isObject(raw.non_pro)
    ? raw.non_pro
    : thresholds;
  const intervals = isObject(raw.intervals) ? raw.intervals : {};
  const dwell = isObject(raw.dwell) ? raw.dwell : {};

  // Numeric helper with finite number validation (H2)
  const readNumber = (
    camelName: string,
    snakeName: string,
    defaultValue: number,
    sourceObj: Record<string, unknown> = raw
  ): number => {
    // Check nested source first, then root
    const val = getProp(sourceObj, camelName, snakeName) !== undefined
      ? getProp(sourceObj, camelName, snakeName)
      : getProp(raw, camelName, snakeName);

    if (val === undefined || val === null) {
      return defaultValue;
    }
    const n = Number(val);
    if (typeof val !== 'number' || !Number.isFinite(n) || Number.isNaN(n)) {
      errors.push(`Property '${camelName}' must be a valid finite number, got ${typeof val === 'number' ? val : typeof val}`);
      return defaultValue;
    }
    return n;
  };

  const proDrainPct = readNumber(
    'drainPct',
    'drain_pct',
    readNumber('proDrainPct', 'pro_drain_pct', DEFAULT_WATERMARK_POLICY.pro.drainPct, proObj),
    proObj
  );
  const proDrainRecoveryPct = readNumber(
    'drainRecoveryPct',
    'drain_recovery_pct',
    readNumber('proDrainRecoveryPct', 'pro_drain_recovery_pct', DEFAULT_WATERMARK_POLICY.pro.drainRecoveryPct, proObj),
    proObj
  );
  const proHardStopPct = readNumber(
    'hardStopPct',
    'hard_stop_pct',
    readNumber('proHardStopPct', 'pro_hard_stop_pct', DEFAULT_WATERMARK_POLICY.pro.hardStopPct, proObj),
    proObj
  );
  const proHardStopRecoveryPct = readNumber(
    'hardStopRecoveryPct',
    'hard_stop_recovery_pct',
    readNumber('proHardStopRecoveryPct', 'pro_hard_stop_recovery_pct', DEFAULT_WATERMARK_POLICY.pro.hardStopRecoveryPct, proObj),
    proObj
  );

  const nonProDrainPct = readNumber(
    'drainPct',
    'drain_pct',
    readNumber('nonProDrainPct', 'non_pro_drain_pct', DEFAULT_WATERMARK_POLICY.nonPro.drainPct, nonProObj),
    nonProObj
  );
  const nonProDrainRecoveryPct = readNumber(
    'drainRecoveryPct',
    'drain_recovery_pct',
    readNumber('nonProDrainRecoveryPct', 'non_pro_drain_recovery_pct', DEFAULT_WATERMARK_POLICY.nonPro.drainRecoveryPct, nonProObj),
    nonProObj
  );
  const nonProHardStopPct = readNumber(
    'hardStopPct',
    'hard_stop_pct',
    readNumber('nonProHardStopPct', 'non_pro_hard_stop_pct', DEFAULT_WATERMARK_POLICY.nonPro.hardStopPct, nonProObj),
    nonProObj
  );
  const nonProHardStopRecoveryPct = readNumber(
    'hardStopRecoveryPct',
    'hard_stop_recovery_pct',
    readNumber('nonProHardStopRecoveryPct', 'non_pro_hard_stop_recovery_pct', DEFAULT_WATERMARK_POLICY.nonPro.hardStopRecoveryPct, nonProObj),
    nonProObj
  );

  const burnRateMax = readNumber('burnRateMax', 'burn_rate_max', DEFAULT_WATERMARK_POLICY.burnRateMax, intervals);
  const intervalSec = readNumber('intervalSec', 'interval_sec', DEFAULT_WATERMARK_POLICY.intervalSec, intervals);
  const applyLatencySec = readNumber('applyLatencySec', 'apply_latency_sec', DEFAULT_WATERMARK_POLICY.applyLatencySec, intervals);
  const fallbackMinDwellSec = readNumber(
    'fallbackMinDwellSec',
    'fallback_min_dwell_sec',
    readNumber('fallbackMinDwellSec', 'fallback_min_dwell_sec', DEFAULT_WATERMARK_POLICY.pro.fallbackMinDwellSec, proObj),
    dwell
  );
  const recoveryDwellSec = readNumber(
    'recoveryDwellSec',
    'recovery_dwell_sec',
    readNumber('recoveryDwellSec', 'recovery_dwell_sec', DEFAULT_WATERMARK_POLICY.pro.recoveryDwellSec, proObj),
    dwell
  );
  const rawRampStep =
    getProp(dwell, 'rampStepMinSec', 'ramp_step_min_sec') ??
    getProp(proObj, 'rampStepMinSec', 'ramp_step_min_sec') ??
    getProp(raw, 'rampStepMinSec', 'ramp_step_min_sec');
  if (rawRampStep !== undefined) {
    const warnMsg =
      "Property 'ramp_step_min_sec' / 'rampStepMinSec' is deprecated and ignored; recovery to 100% is now direct.";
    warnings.push(warnMsg);
    console.warn(`[cpaWatermarkPolicy] ${warnMsg}`);
  }

  // Burn-urgency routing options (pro)
  const rawRotationStrategy =
    getProp(proObj, 'rotationStrategy', 'rotation_strategy') ??
    getProp(raw, 'rotationStrategy', 'rotation_strategy') ??
    DEFAULT_WATERMARK_POLICY.pro.rotationStrategy;
  if (rawRotationStrategy !== 'balanced' && rawRotationStrategy !== 'burn_urgency' && rawRotationStrategy !== 'drain_one') {
    errors.push(
      `Invalid rotationStrategy '${String(rawRotationStrategy)}': must be 'balanced', 'burn_urgency', or 'drain_one'`
    );
  }
  const rotationStrategy = (
    rawRotationStrategy === 'burn_urgency' || rawRotationStrategy === 'drain_one'
      ? rawRotationStrategy
      : 'balanced'
  ) as 'balanced' | 'burn_urgency' | 'drain_one';

  const urgencyFloorPct = readNumber(
    'urgencyFloorPct',
    'urgency_floor_pct',
    Math.min(100, Math.max(DEFAULT_WATERMARK_POLICY.pro.urgencyFloorPct, proDrainPct + 1)),
    proObj
  );
  const terminalFloorPct = readNumber(
    'terminalFloorPct',
    'terminal_floor_pct',
    proHardStopPct + 1,
    proObj
  );
  const extractionWindowHours = readNumber(
    'extractionWindowHours',
    'extraction_window_hours',
    DEFAULT_WATERMARK_POLICY.pro.extractionWindowHours,
    proObj
  );
  const minStandbyWeight = readNumber(
    'minStandbyWeight',
    'min_standby_weight',
    DEFAULT_WATERMARK_POLICY.pro.minStandbyWeight,
    proObj
  );
  const weightMinDwellSec = readNumber(
    'weightMinDwellSec',
    'weight_min_dwell_sec',
    DEFAULT_WATERMARK_POLICY.pro.weightMinDwellSec,
    proObj
  );

  const rawWeightSteps =
    getProp(proObj, 'weightSteps', 'weight_steps') ??
    getProp(raw, 'weightSteps', 'weight_steps');
  let weightSteps: number[] = [...DEFAULT_WATERMARK_POLICY.pro.weightSteps];
  if (rawWeightSteps !== undefined && rawWeightSteps !== null) {
    if (!Array.isArray(rawWeightSteps) || rawWeightSteps.length === 0) {
      errors.push("Property 'weightSteps' must be a non-empty array of ascending integers in [2, 100]");
    } else {
      const parsedSteps: number[] = [];
      for (let i = 0; i < rawWeightSteps.length; i++) {
        const s = rawWeightSteps[i];
        if (typeof s !== 'number' || !Number.isInteger(s) || s < 2 || s > 100) {
          errors.push(`Property 'weightSteps[${i}]' must be an integer in [2, 100], got ${String(s)}`);
        } else if (i > 0 && s <= rawWeightSteps[i - 1]) {
          errors.push(`Property 'weightSteps' must be strictly ascending (index ${i}: ${s} <= ${rawWeightSteps[i - 1]})`);
        } else {
          parsedSteps.push(s);
        }
      }
      if (parsedSteps.length === rawWeightSteps.length) {
        weightSteps = parsedSteps;
      }
    }
  }

  // 2. Percentage bounds [0, 100]
  const pctValues: [string, number][] = [
    ['proDrainPct', proDrainPct],
    ['proDrainRecoveryPct', proDrainRecoveryPct],
    ['proHardStopPct', proHardStopPct],
    ['proHardStopRecoveryPct', proHardStopRecoveryPct],
    ['nonProDrainPct', nonProDrainPct],
    ['nonProDrainRecoveryPct', nonProDrainRecoveryPct],
    ['nonProHardStopPct', nonProHardStopPct],
    ['nonProHardStopRecoveryPct', nonProHardStopRecoveryPct],
  ];
  for (const [name, val] of pctValues) {
    if (val < 0 || val > 100) {
      errors.push(`Percentage '${name}' must be between 0 and 100, got ${val}`);
    }
  }

  // 3. Percentage sanity checks: hardStop < drain and recovery > threshold
  if (proHardStopPct >= proDrainPct) {
    errors.push(`proHardStopPct (${proHardStopPct}) must be strictly less than proDrainPct (${proDrainPct})`);
  }
  if (proDrainRecoveryPct <= proDrainPct) {
    errors.push(
      `proDrainRecoveryPct (${proDrainRecoveryPct}) must be strictly greater than proDrainPct (${proDrainPct})`
    );
  }
  if (proHardStopRecoveryPct <= proHardStopPct) {
    errors.push(
      `proHardStopRecoveryPct (${proHardStopRecoveryPct}) must be strictly greater than proHardStopPct (${proHardStopPct})`
    );
  }
  if (proHardStopRecoveryPct >= proDrainPct) {
    errors.push(
      `proHardStopRecoveryPct (${proHardStopRecoveryPct}) must be strictly less than proDrainPct (${proDrainPct})`
    );
  }
  if (urgencyFloorPct <= proDrainPct || urgencyFloorPct > 100) {
    errors.push(
      `urgencyFloorPct (${urgencyFloorPct}) must be > proDrainPct (${proDrainPct}) and <= 100`
    );
  }
  if (terminalFloorPct <= proHardStopPct || terminalFloorPct >= urgencyFloorPct) {
    errors.push(
      `terminalFloorPct (${terminalFloorPct}) must satisfy proHardStopPct (${proHardStopPct}) < terminalFloorPct < urgencyFloorPct (${urgencyFloorPct})`
    );
  }
  if (extractionWindowHours <= 0 || extractionWindowHours > 168) {
    errors.push(
      `extractionWindowHours (${extractionWindowHours}) must be > 0 and <= 168`
    );
  }
  if (!Number.isInteger(minStandbyWeight) || minStandbyWeight < 1 || minStandbyWeight > 100) {
    errors.push(
      `minStandbyWeight (${minStandbyWeight}) must be an integer in [1, 100]`
    );
  }
  if (weightMinDwellSec < 0) {
    errors.push(
      `weightMinDwellSec (${weightMinDwellSec}) must be >= 0`
    );
  }

  if (nonProHardStopPct >= nonProDrainPct) {
    errors.push(
      `nonProHardStopPct (${nonProHardStopPct}) must be strictly less than nonProDrainPct (${nonProDrainPct})`
    );
  }
  if (nonProDrainRecoveryPct <= nonProDrainPct) {
    errors.push(
      `nonProDrainRecoveryPct (${nonProDrainRecoveryPct}) must be strictly greater than nonProDrainPct (${nonProDrainPct})`
    );
  }
  if (nonProHardStopRecoveryPct <= nonProHardStopPct) {
    errors.push(
      `nonProHardStopRecoveryPct (${nonProHardStopRecoveryPct}) must be strictly greater than nonProHardStopPct (${nonProHardStopPct})`
    );
  }
  if (nonProHardStopRecoveryPct >= nonProDrainPct) {
    errors.push(
      `nonProHardStopRecoveryPct (${nonProHardStopRecoveryPct}) must be strictly less than nonProDrainPct (${nonProDrainPct})`
    );
  }

  // 4. Interval and dwell checks (H2: intervalSec > 0 and <= 86400)
  if (intervalSec <= 0 || intervalSec > 86400) {
    errors.push(`intervalSec must be strictly positive and at most 86400 seconds (24h), got ${intervalSec}`);
  }
  const nonNegatives: [string, number][] = [
    ['burnRateMax', burnRateMax],
    ['applyLatencySec', applyLatencySec],
    ['fallbackMinDwellSec', fallbackMinDwellSec],
    ['recoveryDwellSec', recoveryDwellSec],
  ];
  for (const [name, val] of nonNegatives) {
    if (val < 0) {
      errors.push(`Duration/rate '${name}' must be non-negative, got ${val}`);
    }
  }

  // 5. Classification rules validation (B4: strict boolean check and default false)
  const rawRules = getProp(raw, 'classificationRules', 'classification_rules');
  // A file without classification rules keeps the default catch-all rule.
  const classificationRules: ClassificationRule[] = rawRules === undefined ? structuredClone(DEFAULT_CLASSIFICATION_RULES) : [];
  if (rawRules !== undefined) {
    if (!Array.isArray(rawRules)) {
      errors.push(`classificationRules must be an array, got ${typeof rawRules}`);
    } else {
      for (let idx = 0; idx < rawRules.length; idx++) {
        const item = rawRules[idx];
        if (!isObject(item)) {
          errors.push(`Classification rule at index ${idx} must be an object`);
          continue;
        }
        if (typeof item.pattern !== 'string' || !item.pattern.trim()) {
          errors.push(`Classification rule at index ${idx} pattern must be a non-empty string`);
        } else if (item.pattern.length > MAX_GLOB_STRING_LENGTH) {
          errors.push(
            `Classification rule at index ${idx} pattern exceeds maximum allowed length of ${MAX_GLOB_STRING_LENGTH} characters`
          );
        } else if (LINE_TERMINATOR_REGEX.test(item.pattern)) {
          errors.push(
            `Classification rule at index ${idx} pattern must not contain line terminators`
          );
        }
        if (typeof item.provider !== 'string' || !item.provider.trim()) {
          errors.push(`Classification rule at index ${idx} provider must be a non-empty string`);
        }
        const pattern = typeof item.pattern === 'string' ? item.pattern.trim() : '';
        const provider = typeof item.provider === 'string' ? item.provider.trim() : '';
        const tier = item.tier;
        if (tier !== 'pro' && tier !== 'non_pro') {
          errors.push(`Classification rule at index ${idx} tier must be 'pro' or 'non_pro', got '${String(tier)}'`);
        }
        const modality = item.modality;
        if (
          modality !== 'subscription_pool' &&
          modality !== 'budgeted_allowance' &&
          modality !== 'direct_api'
        ) {
          errors.push(
            `Classification rule at index ${idx} modality must be 'subscription_pool', 'budgeted_allowance', or 'direct_api', got '${String(modality)}'`
          );
        }

        // B4: Rule-level managed defaults (fail-safe false; reject non-boolean types)
        let managed = false;
        if (item.managed === undefined) {
          managed = false;
        } else if (typeof item.managed === 'boolean') {
          managed = item.managed;
        } else {
          errors.push(
            `Classification rule at index ${idx} 'managed' must be a boolean (true/false), got ${typeof item.managed}`
          );
        }

        if (
          typeof item.pattern === 'string' &&
          typeof item.provider === 'string' &&
          pattern &&
          provider &&
          (tier === 'pro' || tier === 'non_pro') &&
          (modality === 'subscription_pool' || modality === 'budgeted_allowance' || modality === 'direct_api') &&
          typeof managed === 'boolean'
        ) {
          classificationRules.push({
            pattern,
            provider,
            tier,
            modality,
            managed,
          });
        }
      }
    }
  }

  const basePro: FullWatermarkPolicy['pro'] = {
    drainPct: proDrainPct,
    drainRecoveryPct: proDrainRecoveryPct,
    hardStopPct: proHardStopPct,
    hardStopRecoveryPct: proHardStopRecoveryPct,
    fallbackMinDwellSec,
    recoveryDwellSec,
    rotationStrategy,
    urgencyFloorPct,
    terminalFloorPct,
    extractionWindowHours,
    minStandbyWeight,
    weightSteps,
    weightMinDwellSec,
  };
  const baseNonPro: FullWatermarkPolicy['nonPro'] = {
    drainPct: nonProDrainPct,
    drainRecoveryPct: nonProDrainRecoveryPct,
    hardStopPct: nonProHardStopPct,
    hardStopRecoveryPct: nonProHardStopRecoveryPct,
  };

  const parseAdvisoryBlock = (
    rawAdv: unknown,
    fallback: AdvisoryPolicyConfig,
    ctxLabel: string
  ): AdvisoryPolicyConfig | undefined => {
    if (rawAdv === undefined || rawAdv === null) return undefined;
    if (typeof rawAdv !== 'object' || Array.isArray(rawAdv)) {
      errors.push(`Property '${ctxLabel}' must be a mapping/object`);
      return undefined;
    }
    const advObj = rawAdv as Record<string, unknown>;
    const enabledRaw = getProp(advObj, 'enabled', 'enabled');
    let enabled = fallback.enabled;
    if (enabledRaw !== undefined) {
      if (typeof enabledRaw !== 'boolean') {
        errors.push(`Property '${ctxLabel}.enabled' must be a boolean`);
      } else {
        enabled = enabledRaw;
      }
    }
    const maxRem = readNumber('maximizeMinRemainingPct', 'maximize_min_remaining_pct', fallback.maximizeMinRemainingPct, advObj);
    const minConserve = readNumber('conserveMaxRemainingPct', 'conserve_max_remaining_pct', fallback.conserveMaxRemainingPct, advObj);
    const extH = readNumber('extractionWindowHours', 'extraction_window_hours', fallback.extractionWindowHours, advObj);
    const shortExtH = readNumber('shortWindowExtractionHours', 'short_window_extraction_hours', fallback.shortWindowExtractionHours, advObj);
    if (minConserve < 0 || minConserve > 100 || maxRem < 0 || maxRem > 100) {
      errors.push(`Advisory percentages in '${ctxLabel}' must be between 0 and 100`);
    }
    if (minConserve >= maxRem) {
      errors.push(`'${ctxLabel}.conserveMaxRemainingPct' (${minConserve}) must be strictly less than 'maximizeMinRemainingPct' (${maxRem})`);
    }
    if (extH <= 0 || extH > 168) {
      errors.push(`'${ctxLabel}.extractionWindowHours' must be in (0, 168], got ${extH}`);
    }
    if (shortExtH <= 0 || shortExtH > 24) {
      errors.push(`'${ctxLabel}.shortWindowExtractionHours' must be in (0, 24], got ${shortExtH}`);
    }
    return {
      enabled,
      maximizeMinRemainingPct: maxRem,
      conserveMaxRemainingPct: minConserve,
      extractionWindowHours: extH,
      shortWindowExtractionHours: shortExtH,
    };
  };

  const baseAdvisoryDefault = defaultAdvisoryConfig(proDrainPct, extractionWindowHours);
  const rawAdvisory = getProp(raw, 'advisory', 'advisory');
  const parsedAdvisory = parseAdvisoryBlock(rawAdvisory, baseAdvisoryDefault, 'advisory');
  const resolvedBaseAdvisory = parsedAdvisory ?? baseAdvisoryDefault;

  let providers: Partial<Record<CanonicalProvider, ProviderPolicyOverride>> | undefined;
  const rawProviders = getProp(raw, 'providers', 'providers');
  if (rawProviders !== undefined && rawProviders !== null) {
    if (typeof rawProviders !== 'object' || Array.isArray(rawProviders)) {
      errors.push("Property 'providers' must be a mapping/object");
    } else {
      const seenCanonical = new Map<CanonicalProvider, string>();
      const outProviders: Partial<Record<CanonicalProvider, ProviderPolicyOverride>> = {};
      for (const [rawKey, rawOverride] of Object.entries(rawProviders as Record<string, unknown>)) {
        if (rawKey === '__proto__' || rawKey === 'constructor' || rawKey === 'prototype') {
          errors.push(`Unsafe provider key '${rawKey}' is forbidden`);
          continue;
        }
        const canon = canonicalProvider(rawKey);
        if (!canon) {
          errors.push(`Unknown provider '${rawKey}' in 'providers' (allowed: claude, codex, antigravity, gemini, deepseek)`);
          continue;
        }
        if (seenCanonical.has(canon)) {
          errors.push(`Duplicate canonical provider '${canon}' in 'providers' (keys '${seenCanonical.get(canon)}' and '${rawKey}')`);
          continue;
        }
        seenCanonical.set(canon, rawKey);
        if (rawOverride === null || rawOverride === undefined) {
          outProviders[canon] = {};
          continue;
        }
        if (typeof rawOverride !== 'object' || Array.isArray(rawOverride)) {
          errors.push(`Property 'providers.${rawKey}' must be a mapping/object`);
          continue;
        }
        const ovObj = rawOverride as Record<string, unknown>;
        const provOverride: ProviderPolicyOverride = {};

        const ovMode = ovObj.mode;
        if (ovMode !== undefined) {
          if (ovMode !== 'off' && ovMode !== 'shadow' && ovMode !== 'enforce') {
            errors.push(`Invalid 'providers.${rawKey}.mode' '${String(ovMode)}': must be 'off', 'shadow', or 'enforce'`);
          } else {
            provOverride.mode = ovMode;
          }
        }

        const ovProRaw = getProp(ovObj, 'pro', 'pro');
        if (ovProRaw !== undefined && ovProRaw !== null) {
          if (typeof ovProRaw !== 'object' || Array.isArray(ovProRaw)) {
            errors.push(`Property 'providers.${rawKey}.pro' must be a mapping/object`);
          } else {
            const pObj = ovProRaw as Record<string, unknown>;
            const dp = readNumber('drainPct', 'drain_pct', basePro.drainPct, pObj);
            const drp = readNumber('drainRecoveryPct', 'drain_recovery_pct', basePro.drainRecoveryPct, pObj);
            const hsp = readNumber('hardStopPct', 'hard_stop_pct', basePro.hardStopPct, pObj);
            const hsrp = readNumber('hardStopRecoveryPct', 'hard_stop_recovery_pct', basePro.hardStopRecoveryPct, pObj);
            const fmds = readNumber('fallbackMinDwellSec', 'fallback_min_dwell_sec', basePro.fallbackMinDwellSec, pObj);
            const rds = readNumber('recoveryDwellSec', 'recovery_dwell_sec', basePro.recoveryDwellSec, pObj);
            const rawStrat = getProp(pObj, 'rotationStrategy', 'rotation_strategy') ?? basePro.rotationStrategy;
            if (rawStrat !== 'balanced' && rawStrat !== 'burn_urgency' && rawStrat !== 'drain_one') {
              errors.push(`Invalid 'providers.${rawKey}.pro.rotationStrategy' '${String(rawStrat)}'`);
            }
            const ufp = readNumber('urgencyFloorPct', 'urgency_floor_pct', Math.min(100, Math.max(basePro.urgencyFloorPct, dp + 1)), pObj);
            const tfp = readNumber('terminalFloorPct', 'terminal_floor_pct', hsp + 1, pObj);
            const ewh = readNumber('extractionWindowHours', 'extraction_window_hours', basePro.extractionWindowHours, pObj);
            const msw = readNumber('minStandbyWeight', 'min_standby_weight', basePro.minStandbyWeight, pObj);
            const wmds = readNumber('weightMinDwellSec', 'weight_min_dwell_sec', basePro.weightMinDwellSec, pObj);

            for (const [fn, fv] of [['drainPct', dp], ['drainRecoveryPct', drp], ['hardStopPct', hsp], ['hardStopRecoveryPct', hsrp]] as const) {
              if (fv < 0 || fv > 100) errors.push(`Percentage 'providers.${rawKey}.pro.${fn}' must be between 0 and 100, got ${fv}`);
            }
            if (hsp >= dp) errors.push(`'providers.${rawKey}.pro.hardStopPct' (${hsp}) must be strictly less than drainPct (${dp})`);
            if (dp >= drp) errors.push(`'providers.${rawKey}.pro.drainRecoveryPct' (${drp}) must be strictly greater than drainPct (${dp})`);
            if (hsp >= hsrp) errors.push(`'providers.${rawKey}.pro.hardStopRecoveryPct' (${hsrp}) must be strictly greater than hardStopPct (${hsp})`);
            if (ufp <= dp || ufp > 100) errors.push(`'providers.${rawKey}.pro.urgencyFloorPct' (${ufp}) must be > drainPct (${dp}) and <= 100`);
            if (tfp <= hsp || tfp > 100) errors.push(`'providers.${rawKey}.pro.terminalFloorPct' (${tfp}) must be > hardStopPct (${hsp}) and <= 100`);

            let ws = basePro.weightSteps;
            const rawWs = getProp(pObj, 'weightSteps', 'weight_steps');
            if (rawWs !== undefined && rawWs !== null) {
              if (!Array.isArray(rawWs) || rawWs.length === 0) {
                errors.push(`Property 'providers.${rawKey}.pro.weightSteps' must be a non-empty array`);
              } else {
                const parsedWs: number[] = [];
                for (let i = 0; i < rawWs.length; i++) {
                  const s = rawWs[i];
                  if (typeof s !== 'number' || !Number.isInteger(s) || s < 2 || s > 100 || (i > 0 && s <= rawWs[i - 1])) {
                    errors.push(`Invalid 'providers.${rawKey}.pro.weightSteps[${i}]': ${String(s)}`);
                  } else {
                    parsedWs.push(s);
                  }
                }
                if (parsedWs.length === rawWs.length) ws = parsedWs;
              }
            }

            provOverride.pro = {
              drainPct: dp,
              drainRecoveryPct: drp,
              hardStopPct: hsp,
              hardStopRecoveryPct: hsrp,
              fallbackMinDwellSec: fmds,
              recoveryDwellSec: rds,
              rotationStrategy:
                rawStrat === 'burn_urgency' || rawStrat === 'drain_one' ? rawStrat : 'balanced',
              urgencyFloorPct: ufp,
              terminalFloorPct: tfp,
              extractionWindowHours: ewh,
              minStandbyWeight: msw,
              weightSteps: ws,
              weightMinDwellSec: wmds,
            };
          }
        }

        const ovNonProRaw = getProp(ovObj, 'nonPro', 'non_pro');
        if (ovNonProRaw !== undefined && ovNonProRaw !== null) {
          if (typeof ovNonProRaw !== 'object' || Array.isArray(ovNonProRaw)) {
            errors.push(`Property 'providers.${rawKey}.nonPro' must be a mapping/object`);
          } else {
            const npObj = ovNonProRaw as Record<string, unknown>;
            const dp = readNumber('drainPct', 'drain_pct', baseNonPro.drainPct, npObj);
            const drp = readNumber('drainRecoveryPct', 'drain_recovery_pct', baseNonPro.drainRecoveryPct, npObj);
            const hsp = readNumber('hardStopPct', 'hard_stop_pct', baseNonPro.hardStopPct, npObj);
            const hsrp = readNumber('hardStopRecoveryPct', 'hard_stop_recovery_pct', baseNonPro.hardStopRecoveryPct, npObj);
            for (const [fn, fv] of [['drainPct', dp], ['drainRecoveryPct', drp], ['hardStopPct', hsp], ['hardStopRecoveryPct', hsrp]] as const) {
              if (fv < 0 || fv > 100) errors.push(`Percentage 'providers.${rawKey}.nonPro.${fn}' must be between 0 and 100, got ${fv}`);
            }
            if (hsp >= dp) errors.push(`'providers.${rawKey}.nonPro.hardStopPct' (${hsp}) must be strictly less than drainPct (${dp})`);
            if (dp >= drp) errors.push(`'providers.${rawKey}.nonPro.drainRecoveryPct' (${drp}) must be strictly greater than drainPct (${dp})`);
            if (hsp >= hsrp) errors.push(`'providers.${rawKey}.nonPro.hardStopRecoveryPct' (${hsrp}) must be strictly greater than hardStopPct (${hsp})`);
            provOverride.nonPro = {
              drainPct: dp,
              drainRecoveryPct: drp,
              hardStopPct: hsp,
              hardStopRecoveryPct: hsrp,
            };
          }
        }

        const ovAdvRaw = getProp(ovObj, 'advisory', 'advisory');
        const ovAdvBase = provOverride.pro
          ? defaultAdvisoryConfig(provOverride.pro.drainPct ?? basePro.drainPct, provOverride.pro.extractionWindowHours ?? basePro.extractionWindowHours)
          : resolvedBaseAdvisory;
        const parsedOvAdv = parseAdvisoryBlock(ovAdvRaw, ovAdvBase, `providers.${rawKey}.advisory`);
        if (parsedOvAdv) {
          provOverride.advisory = parsedOvAdv;
        }

        outProviders[canon] = provOverride;
      }
      if (Object.keys(outProviders).length > 0) {
        providers = outProviders;
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    warnings: warnings.length > 0 ? warnings : undefined,
    policy: {
      mode,
      intervalSec,
      applyLatencySec,
      burnRateMax,
      pro: basePro,
      nonPro: baseNonPro,
      ...(parsedAdvisory ? { advisory: parsedAdvisory } : {}),
      ...(providers ? { providers } : {}),
      classificationRules,
    },
  };
}

const MAX_POLICY_PATH_LENGTH = 4096;

/** Default directories from which a policy file may be loaded. */
export function defaultAllowedPolicyRoots(): string[] {
  return [
    '/app/config',
    '/opt/agentic-services/tracker',
    process.cwd(),
    os.tmpdir(),
    '/tmp',
  ];
}

/**
 * Validates and canonicalizes policy file paths to eliminate CodeQL js/path-injection.
 * Enforces no null bytes and verifies the resolved path resides strictly within one of the authorized allowed roots.
 */
export function sanitizePolicyPath(raw: unknown, roots: readonly string[] = defaultAllowedPolicyRoots()): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_POLICY_PATH_LENGTH || raw.includes('\0')) {
    return null;
  }
  const resolved = path.resolve(raw);
  for (const root of roots) {
    const rootResolved = path.resolve(root);
    if (resolved === rootResolved) {
      return rootResolved;
    }
    if (resolved.startsWith(rootResolved + path.sep)) {
      return resolved;
    }
  }
  return null;
}

/**
 * Guarded fs.statSync where CodeQL's barrier guard dominates the sink directly.
 */
export function safeStat(
  raw: string,
  allowedRoots: readonly string[],
): { safe: string; stat: fs.Stats } | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_POLICY_PATH_LENGTH || raw.includes('\0')) {
    return null;
  }
  const resolved = path.resolve(raw);
  for (const root of allowedRoots) {
    const rootResolved = path.resolve(root);
    if (resolved === rootResolved) {
      return { safe: rootResolved, stat: fs.statSync(rootResolved) };
    }
    if (resolved.startsWith(rootResolved + path.sep)) {
      return { safe: resolved, stat: fs.statSync(resolved) };
    }
  }
  return null;
}

/**
 * Guarded fs.readFileSync where CodeQL's barrier guard dominates the sink directly.
 */
export function safeReadFile(
  raw: string,
  allowedRoots: readonly string[],
): { safe: string; content: string } | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_POLICY_PATH_LENGTH || raw.includes('\0')) {
    return null;
  }
  const resolved = path.resolve(raw);
  for (const root of allowedRoots) {
    const rootResolved = path.resolve(root);
    if (resolved === rootResolved) {
      return { safe: rootResolved, content: fs.readFileSync(rootResolved, 'utf8') };
    }
    if (resolved.startsWith(rootResolved + path.sep)) {
      return { safe: resolved, content: fs.readFileSync(resolved, 'utf8') };
    }
  }
  return null;
}

/**
 * Guarded fs.watch where CodeQL's barrier guard dominates the sink directly.
 */
export function safeWatchDir(
  rawDir: string,
  allowedRoots: readonly string[],
  listener: fs.WatchListener<string>,
): fs.FSWatcher | null {
  if (typeof rawDir !== 'string' || rawDir.length === 0 || rawDir.length > MAX_POLICY_PATH_LENGTH || rawDir.includes('\0')) {
    return null;
  }
  const resolved = path.resolve(rawDir);
  for (const root of allowedRoots) {
    const rootResolved = path.resolve(root);
    if (resolved === rootResolved) {
      return fs.watch(rootResolved, listener);
    }
    if (resolved.startsWith(rootResolved + path.sep)) {
      return fs.watch(resolved, listener);
    }
  }
  return null;
}

/**
 * Serializes a validated FullWatermarkPolicy to clean snake_case YAML.
 */
export function serializePolicyToYaml(policy: FullWatermarkPolicy): string {
  const serializePro = (p: Partial<FullWatermarkPolicy['pro']>) => {
    const out: Record<string, unknown> = {};
    if (p.drainPct !== undefined) out.drain_pct = p.drainPct;
    if (p.drainRecoveryPct !== undefined) out.drain_recovery_pct = p.drainRecoveryPct;
    if (p.hardStopPct !== undefined) out.hard_stop_pct = p.hardStopPct;
    if (p.hardStopRecoveryPct !== undefined) out.hard_stop_recovery_pct = p.hardStopRecoveryPct;
    if (p.fallbackMinDwellSec !== undefined) out.fallback_min_dwell_sec = p.fallbackMinDwellSec;
    if (p.recoveryDwellSec !== undefined) out.recovery_dwell_sec = p.recoveryDwellSec;
    if (p.rotationStrategy !== undefined) out.rotation_strategy = p.rotationStrategy;
    if (p.urgencyFloorPct !== undefined) out.urgency_floor_pct = p.urgencyFloorPct;
    if (p.terminalFloorPct !== undefined) out.terminal_floor_pct = p.terminalFloorPct;
    if (p.extractionWindowHours !== undefined) out.extraction_window_hours = p.extractionWindowHours;
    if (p.minStandbyWeight !== undefined) out.min_standby_weight = p.minStandbyWeight;
    if (p.weightSteps !== undefined) out.weight_steps = p.weightSteps;
    if (p.weightMinDwellSec !== undefined) out.weight_min_dwell_sec = p.weightMinDwellSec;
    return out;
  };
  const serializeNonPro = (np: Partial<FullWatermarkPolicy['nonPro']>) => {
    const out: Record<string, unknown> = {};
    if (np.drainPct !== undefined) out.drain_pct = np.drainPct;
    if (np.drainRecoveryPct !== undefined) out.drain_recovery_pct = np.drainRecoveryPct;
    if (np.hardStopPct !== undefined) out.hard_stop_pct = np.hardStopPct;
    if (np.hardStopRecoveryPct !== undefined) out.hard_stop_recovery_pct = np.hardStopRecoveryPct;
    return out;
  };
  const doc: Record<string, unknown> = {
    mode: policy.mode,
    interval_sec: policy.intervalSec,
    apply_latency_sec: policy.applyLatencySec,
    burn_rate_max: policy.burnRateMax,
    pro: serializePro(policy.pro),
    non_pro: serializeNonPro(policy.nonPro),
  };
  if (policy.advisory) {
    doc.advisory = {
      enabled: policy.advisory.enabled,
      maximize_min_remaining_pct: policy.advisory.maximizeMinRemainingPct,
      conserve_max_remaining_pct: policy.advisory.conserveMaxRemainingPct,
      extraction_window_hours: policy.advisory.extractionWindowHours,
      short_window_extraction_hours: policy.advisory.shortWindowExtractionHours,
    };
  }
  if (policy.providers && Object.keys(policy.providers).length > 0) {
    const provs: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(policy.providers)) {
      if (!v) continue;
      const entry: Record<string, unknown> = {};
      if (v.mode !== undefined) entry.mode = v.mode;
      if (v.pro && Object.keys(v.pro).length > 0) entry.pro = serializePro(v.pro);
      if (v.nonPro && Object.keys(v.nonPro).length > 0) entry.non_pro = serializeNonPro(v.nonPro);
      if (v.advisory && Object.keys(v.advisory).length > 0) {
        const adv: Record<string, unknown> = {};
        if (v.advisory.enabled !== undefined) adv.enabled = v.advisory.enabled;
        if (v.advisory.maximizeMinRemainingPct !== undefined) adv.maximize_min_remaining_pct = v.advisory.maximizeMinRemainingPct;
        if (v.advisory.conserveMaxRemainingPct !== undefined) adv.conserve_max_remaining_pct = v.advisory.conserveMaxRemainingPct;
        if (v.advisory.extractionWindowHours !== undefined) adv.extraction_window_hours = v.advisory.extractionWindowHours;
        if (v.advisory.shortWindowExtractionHours !== undefined) adv.short_window_extraction_hours = v.advisory.shortWindowExtractionHours;
        entry.advisory = adv;
      }
      provs[k] = entry;
    }
    if (Object.keys(provs).length > 0) doc.providers = provs;
  }
  doc.classification_rules = policy.classificationRules.map((r) => ({
    pattern: r.pattern,
    provider: r.provider,
    tier: r.tier,
    modality: r.modality,
    managed: r.managed,
  }));
  return yaml.stringify(doc, { indent: 2 });
}

/**
 * Guarded atomic write where allowedRoots check dominates the filesystem sink.
 */
export function safeWriteFileAtomic(
  rawPath: string,
  content: string,
  allowedRoots: readonly string[]
): string | null {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.length > MAX_POLICY_PATH_LENGTH || rawPath.includes('\0')) {
    return null;
  }
  if (Buffer.byteLength(content, 'utf8') > MAX_POLICY_FILE_SIZE) {
    return null;
  }
  const resolved = path.resolve(rawPath);
  for (const root of allowedRoots) {
    const rootResolved = path.resolve(root);
    if (resolved.startsWith(rootResolved + path.sep)) {
      const dir = path.dirname(resolved);
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${resolved}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o644 });
      fs.renameSync(tmp, resolved);
      return resolved;
    }
  }
  return null;
}

export interface CpaPolicyLoaderOptions {
  customFilePath?: string;
  debounceMs?: number;
  pollIntervalMs?: number;
  /** Directories from which policy files may be loaded. Defaults to defaultAllowedPolicyRoots(). */
  allowedRoots?: string[];
  onPolicyChange?: (newPolicy: FullWatermarkPolicy, oldPolicy: FullWatermarkPolicy) => void;
  onError?: (error: Error) => void;
}

/**
 * Policy loader and hot-reload watcher with SHA-256 change detection,
 * directory-level watching for atomic renames, polling fallback, safe shadow fallback,
 * and CodeQL-hardened path injection and TOCTOU race protections.
 */
export class CpaPolicyLoader {
  private currentPolicy: FullWatermarkPolicy = structuredClone(DEFAULT_WATERMARK_POLICY);
  private resolvedPath: string | null = null;
  private lastFileHash: string | null = null;
  private lastErrorSignature: string | null = null;
  private customFilePath?: string;
  private allowedRoots: string[];
  private debounceMs: number;
  private pollIntervalMs: number;
  private onPolicyChange?: (newPolicy: FullWatermarkPolicy, oldPolicy: FullWatermarkPolicy) => void;
  private onError?: (error: Error) => void;
  private watcher: fs.FSWatcher | null = null;
  private pollInterval: NodeJS.Timeout | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;

  constructor(options: CpaPolicyLoaderOptions = {}) {
    this.customFilePath = options.customFilePath;
    this.allowedRoots = options.allowedRoots ?? defaultAllowedPolicyRoots();
    this.debounceMs = options.debounceMs ?? 150;
    this.pollIntervalMs = options.pollIntervalMs ?? 5000;
    this.onPolicyChange = options.onPolicyChange;
    this.onError = options.onError;
  }

  /**
   * Search candidates in priority order:
   * 1. customFilePath (constructor option)
   * 2. CPA_WATERMARK_POLICY_FILE (environment variable)
   * 3. /app/config/policy.yaml
   * 4. /opt/agentic-services/tracker/watermark-policy.yaml
   * 5. ./watermark-policy.yaml
   */
  public resolveCandidatePaths(): string[] {
    const list: string[] = [];
    if (this.customFilePath) {
      list.push(this.customFilePath);
    }
    const envPath = process.env.CPA_WATERMARK_POLICY_FILE;
    if (envPath) {
      list.push(envPath);
    }
    list.push('/app/config/policy.yaml');
    list.push('/opt/agentic-services/tracker/watermark-policy.yaml');
    list.push(path.resolve(process.cwd(), 'watermark-policy.yaml'));
    return list;
  }

  /**
   * Resolves the first existing file path among candidates, sanitized against allowed roots.
   */
  public resolvePolicyFile(): string | null {
    const candidates = this.resolveCandidatePaths();
    for (const rawCandidate of candidates) {
      try {
        const hit = safeStat(rawCandidate, this.allowedRoots);
        if (hit && hit.stat.isFile()) {
          return hit.safe;
        }
      } catch {
        // Ignore unreadable paths and continue search
      }
    }
    return null;
  }

  /**
   * Computes SHA-256 hash of a string content.
   */
  public computeHash(content: string): string {
    return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
  }

  private errorSignature(err: any): string {
    return `err:${err?.code || err?.message || String(err)}`;
  }

  private modeOverride: 'off' | 'shadow' | 'enforce' | null = null;

  public setModeOverride(mode: 'off' | 'shadow' | 'enforce' | null): void {
    this.modeOverride = mode;
  }

  public getModeOverride(): 'off' | 'shadow' | 'enforce' | null {
    return this.modeOverride;
  }

  public getGlobalModeOverride(): 'off' | 'shadow' | 'enforce' | null {
    if (this.modeOverride === 'off' || this.modeOverride === 'shadow' || this.modeOverride === 'enforce') {
      return this.modeOverride;
    }
    const raw = process.env.CPA_ROUTING_MODE?.trim();
    return raw === 'off' || raw === 'shadow' || raw === 'enforce' ? raw : null;
  }

  public isFallbackShadow(): boolean {
    return this.lastErrorSignature !== null;
  }

  /** Raw loaded policy without effectiveRoutingMode() overwriting policy.mode. */
  public getRawPolicy(): FullWatermarkPolicy {
    return structuredClone(this.currentPolicy);
  }

  /**
   * Current active policy (deep clone to prevent mutation of internal state).
   */
  public getPolicy(): FullWatermarkPolicy {
    const policy = structuredClone(this.currentPolicy);
    // Runtime override / CPA_ROUTING_MODE overrides the file's mode, except while a broken policy file
    // has forced the safe shadow fallback.
    if (this.lastErrorSignature === null) {
      policy.mode = effectiveRoutingMode(policy.mode, process.env, this.modeOverride);
    }
    return policy;
  }

  /**
   * Currently resolved file path, or null if no policy file was found.
   */
  public getResolvedPath(): string | null {
    return this.resolvedPath;
  }

  /**
   * Current file content SHA-256 hash.
   */
  public getLastFileHash(): string | null {
    return this.lastFileHash;
  }

  /**
   * Resolves the target policy file path for writing, if allowed by allowedRoots.
   */
  public getWritablePath(): string | null {
    const candidate =
      this.resolvedPath ||
      this.customFilePath ||
      process.env.CPA_WATERMARK_POLICY_FILE ||
      path.resolve(process.env.DATA_DIR || 'data', 'watermark-policy.yaml');
    if (typeof candidate !== 'string' || candidate.length === 0 || candidate.length > MAX_POLICY_PATH_LENGTH || candidate.includes('\0')) {
      return null;
    }
    const resolved = path.resolve(candidate);
    for (const root of this.allowedRoots) {
      const rootResolved = path.resolve(root);
      if (resolved.startsWith(rootResolved + path.sep)) {
        return resolved;
      }
    }
    return null;
  }

  /**
   * Validates, atomically writes, and immediately reloads a policy update.
   */
  public savePolicy(
    candidatePolicy: unknown
  ): { ok: true; policy: FullWatermarkPolicy; path: string } | { ok: false; errors: string[] } {
    const validation = validateWatermarkPolicy(candidatePolicy);
    if (!validation.ok) {
      return { ok: false, errors: validation.errors };
    }
    const targetPath = this.getWritablePath();
    if (!targetPath) {
      return { ok: false, errors: ['Policy file path is not writable or outside allowed directories'] };
    }
    const yamlContent = serializePolicyToYaml(validation.policy);
    // Re-parse serialized YAML to guarantee round-trip validity before touching disk.
    const roundTrip = validateWatermarkPolicy(yaml.parse(yamlContent));
    if (!roundTrip.ok) {
      return { ok: false, errors: roundTrip.errors };
    }
    const oldPolicy = structuredClone(this.currentPolicy);
    let writtenPath: string | null;
    try {
      writtenPath = safeWriteFileAtomic(targetPath, yamlContent, this.allowedRoots);
    } catch (err) {
      return {
        ok: false,
        errors: [`Failed to write policy file: ${err instanceof Error ? err.message : String(err)}`],
      };
    }
    if (!writtenPath) {
      return { ok: false, errors: ['Policy file path rejected by allowed roots guard'] };
    }
    this.resolvedPath = writtenPath;
    this.currentPolicy = roundTrip.policy;
    this.lastFileHash = this.computeHash(yamlContent);
    this.lastErrorSignature = null;
    const effective = this.getPolicy();
    this.notifyChange(effective, oldPolicy);
    return { ok: true, policy: effective, path: writtenPath };
  }

  private fallbackToShadow(): void {
    this.currentPolicy = structuredClone(DEFAULT_WATERMARK_POLICY);
    this.currentPolicy.mode = 'shadow';
  }

  /**
   * Loads the watermark policy from file or falls back to shadow defaults.
   * On validation failure or file cap excess, falls back safely to shadow mode without crashing.
   * Direct read eliminates TOCTOU race conditions (CWE-367).
   */
  public loadPolicy(): FullWatermarkPolicy {
    const filePath = this.resolvePolicyFile();
    this.resolvedPath = filePath;

    if (!filePath) {
      // No file is not an error: run on the built-in defaults.
      this.fallbackToShadow();
      this.lastFileHash = null;
      this.lastErrorSignature = null;
      return this.getPolicy();
    }

    try {
      // Direct atomic read with no prior statSync check avoids TOCTOU race condition (js/file-system-race)
      const readResult = safeReadFile(filePath, this.allowedRoots);
      if (!readResult) {
        this.fallbackToShadow();
        this.lastFileHash = null;
        return this.getPolicy();
      }

      const { safe: safePath, content: rawContent } = readResult;
      const byteLength = Buffer.byteLength(rawContent, 'utf8');

      // M2: Cap file size at 256 KB
      if (byteLength > MAX_POLICY_FILE_SIZE) {
        const oversizeSentinel = `oversize:${byteLength}`;
        const err = new Error(
          `Policy file at ${safePath} exceeds maximum allowed size of 256 KB (${byteLength} bytes)`
        );
        this.emitError(err, oversizeSentinel);
        this.fallbackToShadow();
        this.lastFileHash = oversizeSentinel;
        return this.getPolicy();
      }

      const hash = this.computeHash(rawContent);

      let parsed: unknown;
      try {
        parsed = yaml.parse(rawContent);
      } catch (parseErr) {
        const err = new Error(
          `Failed to parse YAML policy at ${safePath}: ${
            parseErr instanceof Error ? parseErr.message : String(parseErr)
          }`
        );
        this.emitError(err, `yaml_parse:${hash}`);
        this.fallbackToShadow();
        this.lastFileHash = hash;
        return this.getPolicy();
      }

      const validation = validateWatermarkPolicy(parsed);
      if (!validation.ok) {
        const err = new Error(
          `Policy validation failed at ${safePath}:\n${validation.errors.join('\n')}`
        );
        this.emitError(err, `validation:${hash}`);
        this.fallbackToShadow();
        this.lastFileHash = hash;
        return this.getPolicy();
      }

      this.currentPolicy = validation.policy;
      this.lastFileHash = hash;
      this.lastErrorSignature = null;
      return this.getPolicy();
    } catch (readErr) {
      // M3: Set this.lastFileHash = null on read error
      this.lastFileHash = null;
      const errMsg = readErr instanceof Error ? readErr.message : String(readErr);
      const err = new Error(
        `Failed to read policy file at ${filePath}: ${errMsg}`
      );
      this.emitError(err, this.errorSignature(readErr));
      this.fallbackToShadow();
      return this.getPolicy();
    }
  }

  public emitError(err: Error, signature?: string): void {
    if (signature) {
      if (this.lastErrorSignature === signature) {
        return;
      }
      this.lastErrorSignature = signature;
    }
    if (this.onError) {
      try {
        this.onError(err);
      } catch {
        // Prevent onError callback exceptions from crashing the process
      }
    }
  }

  /**
   * Reload handler invoked when file change is detected.
   * Debounces notifications and handles atomic replaces (B2 & B3).
   */
  public handleFileChange(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      // B3: Wrap entire debounce execution in try/catch to protect Node process
      try {
        const target = this.resolvedPath || this.resolvePolicyFile();
        if (!target) {
          return;
        }

        let readResult: { safe: string; content: string } | null;
        try {
          readResult = safeReadFile(target, this.allowedRoots);
        } catch (err: any) {
          if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
            const newlyResolved = this.resolvePolicyFile();
            if (newlyResolved !== this.resolvedPath) {
              const oldPolicy = structuredClone(this.currentPolicy);
              this.loadPolicy();
              this.notifyChange(this.getPolicy(), oldPolicy);
            }
            return;
          }
          throw err;
        }

        if (!readResult) {
          const newlyResolved = this.resolvePolicyFile();
          if (newlyResolved !== this.resolvedPath) {
            const oldPolicy = structuredClone(this.currentPolicy);
            this.loadPolicy();
            this.notifyChange(this.getPolicy(), oldPolicy);
          }
          return;
        }

        const { content } = readResult;
        const byteLength = Buffer.byteLength(content, 'utf8');
        if (byteLength > MAX_POLICY_FILE_SIZE) {
          const oversizeSentinel = `oversize:${byteLength}`;
          if (this.lastFileHash !== oversizeSentinel) {
            const oldPolicy = structuredClone(this.currentPolicy);
            this.loadPolicy();
            this.notifyChange(this.getPolicy(), oldPolicy);
          }
          return;
        }

        this.lastErrorSignature = null;
        const hash = this.computeHash(content);
        if (hash === this.lastFileHash) {
          // Content unchanged (spurious notification)
          return;
        }

        const oldPolicy = structuredClone(this.currentPolicy);
        this.loadPolicy();
        this.notifyChange(this.getPolicy(), oldPolicy);
      } catch (err) {
        this.emitError(err instanceof Error ? err : new Error(String(err)), this.errorSignature(err));
      }
    }, this.debounceMs);
  }

  private notifyChange(newPolicy: FullWatermarkPolicy, oldPolicy: FullWatermarkPolicy): void {
    if (JSON.stringify(newPolicy) === JSON.stringify(oldPolicy)) {
      return;
    }
    if (this.onPolicyChange) {
      try {
        this.onPolicyChange(newPolicy, oldPolicy);
      } catch (err) {
        this.emitError(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  /**
   * Checks policy file directly for changes (used by periodic polling fallback).
   */
  public checkFileForChanges(): void {
    try {
      const targetPath = this.resolvedPath || this.resolvePolicyFile();
      if (!targetPath) {
        if (this.lastFileHash !== null) {
          this.handleFileChange();
        }
        return;
      }

      let readResult: { safe: string; content: string } | null;
      try {
        readResult = safeReadFile(targetPath, this.allowedRoots);
      } catch (err: any) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
          if (this.lastFileHash !== null) {
            this.handleFileChange();
          }
          return;
        }
        throw err;
      }

      if (!readResult) {
        if (this.lastFileHash !== null) {
          this.handleFileChange();
        }
        return;
      }

      const { content } = readResult;
      const byteLength = Buffer.byteLength(content, 'utf8');
      if (byteLength > MAX_POLICY_FILE_SIZE) {
        const oversizeSentinel = `oversize:${byteLength}`;
        if (this.lastFileHash !== oversizeSentinel) {
          this.lastFileHash = oversizeSentinel;
          this.handleFileChange();
        }
        return;
      }

      this.lastErrorSignature = null;
      const hash = this.computeHash(content);
      if (hash !== this.lastFileHash) {
        this.handleFileChange();
      }
    } catch (err) {
      this.emitError(err instanceof Error ? err : new Error(String(err)), this.errorSignature(err));
    }
  }

  /**
   * Starts hot-reload file watching on directory of resolvedPolicyFile (B2)
   * with atomic replace resilience and periodic polling fallback.
   */
  public startWatcher(): void {
    this.stopWatcher();

    const filePath = this.resolvedPath || this.resolvePolicyFile();
    if (!filePath) {
      return;
    }

    const dir = path.dirname(filePath);
    const targetFile = path.basename(filePath);

    try {
      // B2: Watch parent directory to survive inode rebinding on atomic mv
      this.watcher = safeWatchDir(dir, this.allowedRoots, (_eventType, filename) => {
        if (!filename || filename === targetFile) {
          this.handleFileChange();
        }
      });
      if (!this.watcher) {
        return;
      }
      this.watcher.on('error', (err) => {
        this.emitError(err instanceof Error ? err : new Error(String(err)));
      });
    } catch (err) {
      this.emitError(err instanceof Error ? err : new Error(String(err)));
    }

    // B2: Periodic polling fallback for Docker mounts / network storage
    if (this.pollIntervalMs > 0) {
      this.pollInterval = setInterval(() => {
        this.checkFileForChanges();
      }, this.pollIntervalMs);
    }
  }

  public stopWatcher(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // Ignore watcher close error
      }
      this.watcher = null;
    }
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
  }
}
