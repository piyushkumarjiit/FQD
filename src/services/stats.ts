/* Copyright (c) Caldvik LLC. Usage analytics, streak calculation, and burn-rate forecasting. */
export type StatPoint = {
  accountId: string; t: number;
  session: number | null; weekly: number | null;
};
export type AccountStats = {
  accountId: string; activityShare: number;
  avgSession: number | null; peakSession: number | null;
  limitHits: number; redZoneMinutes: number; activeDays: number;
};
export type UsageStats = {
  currentStreak: number; longestStreak: number;
  activeDays: number; totalDays: number; calendar: Record<string, number>;
  limitHits: number; redZoneMinutes: number;
  byHour: number[]; byWeekday: number[];
  busiestHour: number | null; busiestWeekday: number | null;
  perAccount: AccountStats[]; measurements: number;
};
export type Forecast = {
  burnRatePerHour: number | null; exhaustAt: number | null; safeUntilReset: boolean;
};
type StatsOptions = { timeZone?: string; now?: number; days?: number };
type ForecastSample = { t: number; value: number | null };
type ForecastOptions = { now?: number; lookbackMs?: number };
type LocalStamp = { dateKey: string; hour: number; weekday: number };
type ActivityContribution = { stamp: LocalStamp; amount: number };
type AccountAnalysis = {
  stats: AccountStats;
  limitHits: number;
  redZoneMs: number;
  totalActivity: number;
  contributions: ActivityContribution[];
};
const RED_ZONE_PCT = 80;
const MAX_CONTIGUOUS_SAMPLE_GAP_MS = 30 * 60 * 1000;
const DEFAULT_LOOKBACK_MS = 90 * 60 * 1000;
const MS_IN_MINUTE = 60_000;
const MS_IN_HOUR = 3_600_000;
const MIN_FORECAST_BURN_RATE = 0.5;
const round1 = (n: number): number => Math.round(n * 10) / 10;
const makeLocalTimeResolver = (timeZone?: string): ((epochMs: number) => LocalStamp) => {
  const fmtOpts: Intl.DateTimeFormatOptions = { hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', timeZone };
  const formatter = new Intl.DateTimeFormat('en-US', fmtOpts);
  return (epochMs: number): LocalStamp => {
    let year = 1970;
    let month = 1;
    let day = 1;
    let hour = 0;
    for (const part of formatter.formatToParts(new Date(epochMs))) {
      if (part.type === 'year') year = Number(part.value);
      else if (part.type === 'month') month = Number(part.value);
      else if (part.type === 'day') day = Number(part.value);
      else if (part.type === 'hour') hour = Number(part.value) % 24;
    }
    const mm = String(month).padStart(2, '0');
    const dd = String(day).padStart(2, '0');
    const utcDay = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    return { dateKey: `${year}-${mm}-${dd}`, hour, weekday: (utcDay + 6) % 7 };
  };
};
function shiftDateKey(dateKey: string, deltaDays: number): string {
  const [y, m, d] = dateKey.split('-').map(Number);
  const shifted = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = shifted.getUTCFullYear();
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(shifted.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}
const windowDelta = (before: number | null, after: number | null): number =>
  before === null || after === null ? 0 : after >= before ? after - before : after;
const isPointExhausted = (pt: StatPoint): boolean =>
  (pt.session ?? 0) >= 100 || (pt.weekly ?? 0) >= 100;
function analyzeAccountSeries(
  accountId: string,
  rawPoints: StatPoint[],
  resolveLocal: (epochMs: number) => LocalStamp,
): AccountAnalysis {
  const ordered = [...rawPoints].sort((a, b) => a.t - b.t);
  let sessionSum = 0;
  let sessionCount = 0;
  let peakSession: number | null = null;
  let limitHits = 0;
  let redZoneMs = 0;
  let totalActivity = 0;
  const activeDates = new Set<string>();
  const contributions: ActivityContribution[] = [];
  for (let idx = 0; idx < ordered.length; idx++) {
    const curr = ordered[idx];
    if (curr.session !== null) {
      sessionSum += curr.session;
      sessionCount += 1;
      peakSession = peakSession === null ? curr.session : Math.max(peakSession, curr.session);
    }
    if (idx === 0) continue;
    const prev = ordered[idx - 1];
    if (isPointExhausted(curr) && !isPointExhausted(prev)) limitHits += 1;
    const gapMs = curr.t - prev.t;
    if (gapMs <= MAX_CONTIGUOUS_SAMPLE_GAP_MS && (prev.session ?? 0) >= RED_ZONE_PCT) {
      redZoneMs += gapMs;
    }
    const growth = Math.max(
      windowDelta(prev.session, curr.session),
      windowDelta(prev.weekly, curr.weekly),
    );
    if (growth > 0) {
      const stamp = resolveLocal(curr.t);
      activeDates.add(stamp.dateKey);
      totalActivity += growth;
      contributions.push({ stamp, amount: growth });
    }
  }
  const stats: AccountStats = Object.assign(
    { accountId, avgSession: sessionCount > 0 ? round1(sessionSum / sessionCount) : null },
    { peakSession, limitHits, redZoneMinutes: Math.round(redZoneMs / MS_IN_MINUTE), activeDays: activeDates.size, activityShare: 0 },
  );
  return { stats, limitHits, redZoneMs, totalActivity, contributions }; };;
const measureStreaks = (calendar: Record<string, number>, todayKey: string) => {
  const activeKeys = Object.keys(calendar).sort();
  const activeSet = new Set(activeKeys);
  let longestStreak = 0;
  for (const key of activeKeys) {
    // Only start counting from the beginning of a contiguous run.
    if (activeSet.has(shiftDateKey(key, -1))) continue;
    let runLength = 1;
    let cursor = shiftDateKey(key, 1);
    while (activeSet.has(cursor)) {
      runLength += 1;
      cursor = shiftDateKey(cursor, 1);
    }
    if (runLength > longestStreak) longestStreak = runLength;
  }
  let currentStreak = 0;
  let probe = calendar[todayKey] ? todayKey : shiftDateKey(todayKey, -1);
  while (calendar[probe]) {
    currentStreak += 1;
    probe = shiftDateKey(probe, -1);
  }
  return { currentStreak, longestStreak, activeDays: activeKeys.length }; };
const peakBucketIndex = (buckets: number[]): number | null => {
  let bestIdx: number | null = null;
  let bestVal = 0;
  buckets.forEach((val, idx) => {
    if (val > bestVal) {
      bestVal = val;
      bestIdx = idx;
    }
  });
  return bestIdx; };
export const computeStats = (
  ...[points, accountIds, options = {}]: [StatPoint[], string[], StatsOptions?]
): UsageStats => {
  const nowMs = options.now ?? Date.now();
  const resolveLocal = makeLocalTimeResolver(options.timeZone);
  const grouped = new Map<string, StatPoint[]>(accountIds.map((id) => [id, []]));
  for (const pt of points) { const existing = grouped.get(pt.accountId); if (existing) existing.push(pt); else grouped.set(pt.accountId, [pt]); }
  const dailyTotals: Record<string, number> = {};
  const hourlyTotals = new Array<number>(24).fill(0);
  const weekdayTotals = new Array<number>(7).fill(0);
  let totalLimitHits = 0;
  let totalRedZoneMs = 0;
  let grandTotalActivity = 0;
  const analyses: AccountAnalysis[] = [];
  for (const [accountId, series] of grouped) {
    const analysis = analyzeAccountSeries(accountId, series, resolveLocal);
    analyses.push(analysis);
    totalLimitHits += analysis.limitHits;
    totalRedZoneMs += analysis.redZoneMs;
    grandTotalActivity += analysis.totalActivity;
    for (const { stamp, amount } of analysis.contributions) { dailyTotals[stamp.dateKey] = (dailyTotals[stamp.dateKey] ?? 0) + amount; hourlyTotals[stamp.hour] += amount; weekdayTotals[stamp.weekday] += amount; } }
  const perAccount = analyses.map((entry) =>
    Object.assign({}, entry.stats, {
      activityShare:
        grandTotalActivity > 0 ? Math.round((entry.totalActivity / grandTotalActivity) * 100) : 0,
    }),
  );
  const streaks = measureStreaks(dailyTotals, resolveLocal(nowMs).dateKey);
  return Object.assign(
    {
      currentStreak: streaks.currentStreak,
      longestStreak: streaks.longestStreak,
      activeDays: streaks.activeDays,
      totalDays: options.days ?? 0,
      calendar: dailyTotals,
    },
    {
      limitHits: totalLimitHits,
      redZoneMinutes: Math.round(totalRedZoneMs / MS_IN_MINUTE),
      byHour: hourlyTotals.map(round1),
      byWeekday: weekdayTotals.map(round1),
      busiestHour: peakBucketIndex(hourlyTotals),
      busiestWeekday: peakBucketIndex(weekdayTotals),
      perAccount,
      measurements: points.length,
    },
  );
};
const emptyForecast = (burnRatePerHour: number | null = null): Forecast => ({
  burnRatePerHour,
  exhaustAt: null,
  safeUntilReset: true,
});
function latestMonotonicSegment(samples: Array<{ t: number; value: number }>): Array<{ t: number; value: number }> {
  let startIdx = 0;
  for (let i = 1; i < samples.length; i++) {
    if (samples[i].value < samples[i - 1].value) startIdx = i;
  }
  return samples.slice(startIdx);
}
export const forecastWindow = (
  ...[points, current, resetsAt, options = {}]: [
    ForecastSample[],
    number | null,
    string | null,
    ForecastOptions?,
  ]
): Forecast => {
  const nowMs = options.now ?? Date.now();
  const lookbackMs = options.lookbackMs ?? DEFAULT_LOOKBACK_MS;
  const resetMs = resetsAt ? new Date(resetsAt).getTime() : null;
  const recentValid = points
    .filter((pt): pt is { t: number; value: number } => pt.value !== null && pt.t >= nowMs - lookbackMs)
    .sort((a, b) => a.t - b.t);
  if (current === null || recentValid.length < 2) return emptyForecast();
  const segment = latestMonotonicSegment(recentValid);
  if (segment.length < 2) return emptyForecast();
  const earliest = segment[0];
  const latest = segment[segment.length - 1];
  const elapsedHours = (latest.t - earliest.t) / MS_IN_HOUR;
  const ratePerHour = elapsedHours > 0 ? (latest.value - earliest.value) / elapsedHours : 0;
  if (ratePerHour <= MIN_FORECAST_BURN_RATE) {
    return emptyForecast(ratePerHour > 0 ? round1(ratePerHour) : 0);
  }
  const exhaustAt = current >= 100 ? nowMs : nowMs + ((100 - current) / ratePerHour) * MS_IN_HOUR;
  const safeUntilReset = resetMs !== null && resetMs <= exhaustAt;
  return { burnRatePerHour: round1(ratePerHour), exhaustAt, safeUntilReset };
};
