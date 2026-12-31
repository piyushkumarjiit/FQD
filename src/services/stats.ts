// Pure TypeScript usage analytics and pace forecasting derived from historical
// quota-utilization snapshots across sessions and weekly windows.
export type StatPoint = {
  accountId: string; // owning account identifier
  t: number; // measurement timestamp in epoch ms
  session: number | null; // 5-hour session window % used
  weekly: number | null; // weekly window % used
};
export type AccountStats = {
  accountId: string; // owning account identifier
  avgSession: number | null; // mean non-null session % used
  peakSession: number | null; // maximum non-null session % used
  limitHits: number; // transitions into >=100% on either window
  redZoneMinutes: number; // minutes spent at >=80% session utilization
  activeDays: number; // distinct local dates with positive activity
  activityShare: number; // rounded 0-100% share of total activity
};
export type UsageStats = {
  currentStreak: number; // consecutive active days ending today or yesterday
  longestStreak: number; // longest run of consecutive active days
  activeDays: number; // total distinct active local dates
  totalDays: number; // requested window length in days
  calendar: Record<string, number>; // YYYY-MM-DD -> activity total
  limitHits: number; // sum of limitHits across accounts
  redZoneMinutes: number; // sum of redZoneMinutes across accounts
  byHour: number[]; // 24-element hourly activity totals
  byWeekday: number[]; // 7-element weekday totals (0=Mon..6=Sun)
  busiestHour: number | null; // index of peak hourly activity
  busiestWeekday: number | null; // index of peak weekday activity
  perAccount: AccountStats[]; // per-account breakdown
  measurements: number; // total input StatPoint count
};
export type Forecast = {
  burnRatePerHour: number | null; // %/hour growth rate or null
  exhaustAt: number | null; // projected epoch ms of 100% utilization
  safeUntilReset: boolean; // true if reset precedes projected exhaustion
};
type StatsOptions = { timeZone?: string; now?: number; days?: number };
type ForecastPoint = { t: number; value: number | null };
type ForecastOptions = { now?: number; lookbackMs?: number };
const RED_ZONE_THRESHOLD = 80;
const CONTINUOUS_GAP_LIMIT_MS = 30 * 60 * 1000;
const DEFAULT_FORECAST_LOOKBACK_MS = 90 * 60 * 1000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_MINUTE = 60_000;
const MON_FIRST_WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;
const getLocalTimeParts = (epochMs: number, timeZone?: string) => {
  const fmtOpts: Intl.DateTimeFormatOptions = { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', weekday: 'short' };
  const formatter = new Intl.DateTimeFormat('en-CA', fmtOpts);
  const tokens: Record<string, string> = {};
  for (const part of formatter.formatToParts(new Date(epochMs))) tokens[part.type] = part.value;
  const weekdayIdx = MON_FIRST_WEEKDAYS.indexOf(tokens.weekday as (typeof MON_FIRST_WEEKDAYS)[number]);
  return { dateKey: `${tokens.year}-${tokens.month}-${tokens.day}`, hour: Number(tokens.hour) % 24, weekday: weekdayIdx >= 0 ? weekdayIdx : 0 };
};
const addDaysToDateKey = (dateKey: string, deltaDays: number): string => {
  const utcMidday = new Date(`${dateKey}T12:00:00Z`);
  utcMidday.setUTCDate(utcMidday.getUTCDate() + deltaDays);
  return utcMidday.toISOString().slice(0, 10);
};
const positiveDelta = (previous: number | null, current: number | null): number => {
  if (previous === null || current === null) return 0;
  // A decrease indicates the quota window reset; count usage accumulated since reset.
  return current >= previous ? current - previous : current;
};
const roundOneDecimal = (value: number): number => Math.round(value * 10) / 10;
const indexOfMaxPositive = (values: number[]): number | null => {
  let maxVal = 0;
  let maxIdx: number | null = null;
  for (let i = 0; i < values.length; i++) { if (values[i] > maxVal) { maxVal = values[i]; maxIdx = i; } }
  return maxIdx;
};
const computeStreaks = (calendar: Record<string, number>, nowMs: number, timeZone?: string) => {
  const sortedDates = Object.keys(calendar).sort();
  let longestStreak = 0;
  let currentRun = 0;
  let lastDate: string | null = null;
  for (const dateKey of sortedDates) {
    currentRun = lastDate !== null && addDaysToDateKey(lastDate, 1) === dateKey ? currentRun + 1 : 1;
    if (currentRun > longestStreak) longestStreak = currentRun;
    lastDate = dateKey; }
  const todayKey = getLocalTimeParts(nowMs, timeZone).dateKey;
  let currentStreak = 0;
  // Preserve active streak when today has no activity yet but yesterday did.
  let probeKey = calendar[todayKey] ? todayKey : addDaysToDateKey(todayKey, -1);
  while (calendar[probeKey]) { currentStreak++; probeKey = addDaysToDateKey(probeKey, -1); }
  return { currentStreak, longestStreak, activeDays: sortedDates.length };
};
const summarizeAccountSeries = (
  accountId: string,
  series: StatPoint[],
  tz: string | undefined,
  calendar: Record<string, number>,
  hourBuckets: number[],
  weekdayBuckets: number[]
) => {
  series.sort((a, b) => a.t - b.t);
  let sessionSum = 0, sessionCount = 0, hitCount = 0, redZoneMs = 0, activityTotal = 0;
  let peakSession: number | null = null;
  const activeDateSet = new Set<string>();
  for (let i = 0; i < series.length; i++) {
    const curr = series[i];
    if (curr.session !== null) {
      sessionSum += curr.session;
      sessionCount++;
      peakSession = peakSession === null ? curr.session : Math.max(peakSession, curr.session); }
    if (i > 0) {
      const prev = series[i - 1];
      const wasAtLimit = (prev.session ?? 0) >= 100 || (prev.weekly ?? 0) >= 100;
      const isAtLimit = (curr.session ?? 0) >= 100 || (curr.weekly ?? 0) >= 100;
      if (isAtLimit && !wasAtLimit) hitCount++;
      const elapsedMs = curr.t - prev.t;
      if (elapsedMs <= CONTINUOUS_GAP_LIMIT_MS && (prev.session ?? 0) >= RED_ZONE_THRESHOLD) redZoneMs += elapsedMs;
      const growth = Math.max(positiveDelta(prev.session, curr.session), positiveDelta(prev.weekly, curr.weekly));
      if (growth > 0) {
        const local = getLocalTimeParts(curr.t, tz);
        calendar[local.dateKey] = (calendar[local.dateKey] ?? 0) + growth;
        hourBuckets[local.hour] += growth;
        weekdayBuckets[local.weekday] += growth;
        activeDateSet.add(local.dateKey);
        activityTotal += growth; } } }
  const stats: AccountStats = {
    accountId, avgSession: sessionCount > 0 ? roundOneDecimal(sessionSum / sessionCount) : null,
    peakSession, limitHits: hitCount, redZoneMinutes: Math.round(redZoneMs / MS_PER_MINUTE),
    activeDays: activeDateSet.size, activityShare: 0 };
  return { stats, hitCount, redZoneMs, activityTotal };
};
export const computeStats = (points: StatPoint[], accountIds: string[], options: StatsOptions = {}): UsageStats => {
  const nowMs = options.now ?? Date.now();
  const timeZone = options.timeZone;
  const grouped = new Map<string, StatPoint[]>();
  for (const id of accountIds) grouped.set(id, []);
  for (const pt of points) {
    const existing = grouped.get(pt.accountId);
    if (existing) existing.push(pt);
    else grouped.set(pt.accountId, [pt]); }
  const calendarMap: Record<string, number> = {};
  const hourBuckets = new Array<number>(24).fill(0);
  const weekdayBuckets = new Array<number>(7).fill(0);
  const accountList: AccountStats[] = [];
  const accountActivities = new Map<string, number>();
  let totalLimitHits = 0, totalRedZoneMs = 0, overallActivity = 0;
  for (const [accountId, series] of grouped) {
    const summary = summarizeAccountSeries(accountId, series, timeZone, calendarMap, hourBuckets, weekdayBuckets);
    totalLimitHits += summary.hitCount;
    totalRedZoneMs += summary.redZoneMs;
    overallActivity += summary.activityTotal;
    accountActivities.set(accountId, summary.activityTotal);
    accountList.push(summary.stats); }
  for (const entry of accountList) {
    const share = overallActivity > 0 ? ((accountActivities.get(entry.accountId) ?? 0) / overallActivity) * 100 : 0;
    entry.activityShare = Math.round(share); }
  const streaks = computeStreaks(calendarMap, nowMs, timeZone);
  const statsResult: UsageStats = {
    currentStreak: streaks.currentStreak, longestStreak: streaks.longestStreak, activeDays: streaks.activeDays,
    totalDays: options.days ?? 0, calendar: calendarMap, limitHits: totalLimitHits,
    redZoneMinutes: Math.round(totalRedZoneMs / MS_PER_MINUTE), byHour: hourBuckets.map(roundOneDecimal),
    byWeekday: weekdayBuckets.map(roundOneDecimal), busiestHour: indexOfMaxPositive(hourBuckets),
    busiestWeekday: indexOfMaxPositive(weekdayBuckets), perAccount: accountList, measurements: points.length };
  return statsResult;
};
// Estimates burn rate (%/hour) from recent measurements and projects when the
// window will reach 100% if that pace holds.
export const forecastWindow = (points: ForecastPoint[], current: number | null, resetsAt: string | null, options: ForecastOptions = {}): Forecast => {
  const nowMs = options.now ?? Date.now();
  const lookbackMs = options.lookbackMs ?? DEFAULT_FORECAST_LOOKBACK_MS;
  const resetMs = resetsAt ? new Date(resetsAt).getTime() : null;
  const recent = points.filter((pt) => pt.value !== null && pt.t >= nowMs - lookbackMs).sort((a, b) => a.t - b.t);
  if (current === null || recent.length < 2) return { burnRatePerHour: null, exhaustAt: null, safeUntilReset: true };
  // Discard points before the most recent window reset.
  let segmentStart = 0;
  for (let i = 1; i < recent.length; i++) { if (recent[i].value! < recent[i - 1].value!) segmentStart = i; }
  const segment = recent.slice(segmentStart);
  if (segment.length < 2) return { burnRatePerHour: null, exhaustAt: null, safeUntilReset: true };
  const first = segment[0];
  const last = segment[segment.length - 1];
  const elapsedHours = (last.t - first.t) / MS_PER_HOUR;
  const ratePerHour = elapsedHours > 0 ? (last.value! - first.value!) / elapsedHours : 0;
  if (ratePerHour <= 0.5) { return { burnRatePerHour: ratePerHour > 0 ? roundOneDecimal(ratePerHour) : 0, exhaustAt: null, safeUntilReset: true }; }
  const projectedExhaustAt = nowMs + ((100 - current) / ratePerHour) * MS_PER_HOUR;
  const exhaustAt = current >= 100 ? nowMs : projectedExhaustAt;
  return { burnRatePerHour: roundOneDecimal(ratePerHour), exhaustAt, safeUntilReset: resetMs !== null && resetMs <= exhaustAt };
};
