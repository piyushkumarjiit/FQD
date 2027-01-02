import { useEffect, useState } from 'react';
import { api, type UnifiedUsage } from '../../api';
import type { UsageReport } from '../../../../src/services/liteLlmUsage';

export type UsageRangeKey = '5h' | '24h' | '7d' | '30d';
export const USAGE_RANGE_LABEL: Record<UsageRangeKey, string> = {
  '5h': '5 hours',
  '24h': 'Today (24h)',
  '7d': '7 days',
  '30d': '30 days',
};

export type UsageReportWithUnified = UsageReport & { unified?: UnifiedUsage };

/**
 * Unified usage for a range; preserves last-good report on refresh failure and exposes error + retry.
 * Reloads every 5 minutes and whenever refreshKey changes.
 */
export function useUsageState(
  range: UsageRangeKey | number,
  refreshKey = 0,
): { report: UsageReportWithUnified | null; error: string | null; retry: () => void } {
  const [reportState, setReportState] = useState<{ range: UsageRangeKey | number; report: UsageReportWithUnified } | null>(null);
  const [errorState, setErrorState] = useState<{ range: UsageRangeKey | number; message: string } | null>(null);
  const [retryTick, setRetryTick] = useState(0);

  useEffect(() => {
    let live = true;
    const load = () =>
      api
        .usage(range)
        .then((r) => {
          if (!live) return;
          setReportState({ range, report: r });
          setErrorState(null);
        })
        .catch((err) => {
          if (!live) return;
          setErrorState({
            range,
            message: err instanceof Error && err.message ? err.message : 'Failed to load usage data.',
          });
        });
    load();
    const t = setInterval(load, 5 * 60 * 1000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [range, refreshKey, retryTick]);

  const retry = () => {
    setErrorState(null);
    setRetryTick((n) => n + 1);
  };

  return {
    report: reportState && reportState.range === range ? reportState.report : null,
    error: errorState && errorState.range === range ? errorState.message : null,
    retry,
  };
}

/**
 * Unified usage for a range; null while loading or before first successful load.
 */
export function useUsage(range: UsageRangeKey | number, refreshKey = 0): UsageReportWithUnified | null {
  return useUsageState(range, refreshKey).report;
}
