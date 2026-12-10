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
 * Unified usage for a range; null while loading or when the request fails.
 * Reloads every 5 minutes and whenever refreshKey changes.
 */
export function useUsage(range: UsageRangeKey | number, refreshKey = 0): UsageReportWithUnified | null {
  const [report, setReport] = useState<UsageReportWithUnified | null>(null);
  useEffect(() => {
    let live = true;
    const load = () =>
      api
        .usage(range)
        .then((r) => live && setReport(r))
        .catch(() => live && setReport(null));
    load();
    const t = setInterval(load, 5 * 60 * 1000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [range, refreshKey]);
  return report;
}
