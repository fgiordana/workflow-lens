// Spend dashboard and budgets: the view sent to the webview and the pure date, pricing and budget
// helpers behind it (used by the data layer, the host, the webview and the tests). Amounts are
// estimates at the price table's API list prices (see pricing.ts), not an invoice.
import { US_GEO_MULTIPLIER, WEB_SEARCH_USD, type PriceTable, type Rates } from './pricing';

export type SpendRange = 7 | 30 | 90;
export const SPEND_RANGES: readonly SpendRange[] = [7, 30, 90];
/** What spent it: a session's main conversation, a workflow run (its agents), or an agent outside workflows. */
export type SpendKind = 'main' | 'workflow' | 'agent';
export type BudgetPeriod = 'daily' | 'weekly' | 'monthly';
export const BUDGET_PERIODS: readonly BudgetPeriod[] = ['daily', 'weekly', 'monthly'];
/** Budget notifications go out at these fractions of the limit. */
export const BUDGET_THRESHOLDS: readonly number[] = [0.8, 1];

export interface SpendDay {
  /** Local date, YYYY-MM-DD. */
  day: string;
  usd: number;
  main: number;
  workflow: number;
  agent: number;
  unpricedTokens: number;
}

export interface SpendRow {
  key: string;
  label: string;
  /** Tooltip text (a full path, an id). */
  detail?: string;
  usd: number;
  tokens: number;
  unpricedTokens: number;
}

export interface SpendItemRow extends SpendRow {
  sessionId: string;
  project: string;
  /** The project's working folder name (when known). */
  projectLabel?: string;
  runId?: string;
  agentId?: string;
  lastAt?: number;
}

export interface BudgetStatus {
  period: BudgetPeriod;
  limit: number;
  spent: number;
  /** "Today", "This week", "December". */
  label: string;
}

export interface SpendView {
  range: SpendRange;
  /** Every day of the range, oldest first (days without spend included). */
  days: SpendDay[];
  total: { usd: number; unpricedTokens: number; tokens: number };
  today: number;
  /** Calendar week (from Monday) and month to date. */
  week: number;
  month: number;
  /** Average daily spend over the last 7 and 30 complete days (from the first day with data). */
  avg7?: number;
  avg30?: number;
  byProject: SpendRow[];
  byModel: SpendRow[];
  byKind: SpendRow[];
  topRuns: SpendItemRow[];
  topSessions: SpendItemRow[];
  budgets: BudgetStatus[];
  /** workflowLens.budget.perRun and the runs / agents in the range that went over it. */
  perRun?: { limit: number; over: SpendItemRow[] };
  /** Today is more than twice the trailing 14-day average. */
  anomaly?: { today: number; average: number };
  /** Transcripts are still being read: figures are partial. */
  loading: boolean;
  readBytes: number;
  totalBytes: number;
  files: number;
  firstDay?: string;
  now: number;
}

// ---------------------------------------------------------------- dates (local time)

const pad = (n: number) => String(n).padStart(2, '0');

/** The local date of a time, YYYY-MM-DD. */
export function localDay(t: number): string {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Local midnight of a YYYY-MM-DD day. */
export function dayStart(day: string): Date {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d);
}

/** The day `n` days after `day` (negative: before), DST-safe. */
export function addDays(day: string, n: number): string {
  const d = dayStart(day);
  d.setDate(d.getDate() + n);
  return localDay(d.getTime());
}

/** The Monday of a day's week. */
export function weekStart(day: string): string {
  const dow = (dayStart(day).getDay() + 6) % 7; // Monday = 0
  return addDays(day, -dow);
}

/** YYYY-MM of a day. */
export const monthOf = (day: string) => day.slice(0, 7);

/** The `n` days ending with `today`, oldest first. */
export function rangeDays(today: string, n: number): string[] {
  const out: string[] = [];
  for (let i = n - 1; i >= 0; i--) out.push(addDays(today, -i));
  return out;
}

/** The current period key of a budget: the day, the week's Monday, or the month. */
export function periodKey(period: BudgetPeriod, today: string): string {
  return period === 'daily' ? today : period === 'weekly' ? weekStart(today) : monthOf(today);
}

/** True when `day` falls in the budget period that contains `today`. */
export function inPeriod(period: BudgetPeriod, day: string, today: string): boolean {
  if (day > today) return false;
  if (period === 'daily') return day === today;
  if (period === 'weekly') return day >= weekStart(today);
  return monthOf(day) === monthOf(today);
}

export function periodLabel(period: BudgetPeriod, today: string): string {
  if (period === 'daily') return 'Today';
  if (period === 'weekly') return 'This week';
  return dayStart(today).toLocaleDateString([], { month: 'long' });
}

// ---------------------------------------------------------------- budgets and averages

/** A budget setting: a finite USD amount above 0, else 0 (off). */
export function parseBudget(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(v, 1e9) : 0;
}

export function parseSpendRange(v: unknown): SpendRange | undefined {
  return v === 7 || v === 30 || v === 90 ? v : undefined;
}

/** The notification thresholds `spent` reached that were not notified yet for this period (keys in `notified`). */
export function newThresholds(spent: number, limit: number, notifiedKeys: ReadonlySet<string>, keyOf: (threshold: number) => string): number[] {
  if (!(limit > 0) || !Number.isFinite(spent)) return [];
  // Several at once (100% reached between two checks): the caller notifies the highest and marks all.
  return BUDGET_THRESHOLDS.filter((t) => spent >= limit * t && !notifiedKeys.has(keyOf(t)));
}

export const budgetNoticeKey = (period: BudgetPeriod, key: string, threshold: number) => `${period}:${key}:${Math.round(threshold * 100)}`;

/**
 * Average daily spend over the `n` complete days before `today`, counting days without spend as 0
 * but starting no earlier than `firstDay` (the first day with data); undefined without a full day.
 */
export function trailingAverage(usdByDay: ReadonlyMap<string, number>, today: string, n: number, firstDay?: string): number | undefined {
  if (!firstDay || firstDay >= today) return undefined;
  let sum = 0;
  let days = 0;
  for (let i = 1; i <= n; i++) {
    const d = addDays(today, -i);
    if (d < firstDay) break;
    sum += usdByDay.get(d) ?? 0;
    days++;
  }
  return days ? sum / days : undefined;
}

/** Days of the trailing window that must have data before an anomaly is reported. */
export const ANOMALY_MIN_DAYS = 7;
/** Below this daily average (USD) a doubling is not worth a note. */
export const ANOMALY_MIN_AVERAGE = 0.5;

/**
 * Today's spend when it is more than twice the average of the 14 days before it, with enough
 * history: at least ANOMALY_MIN_DAYS of those days have spend, and the average is not trivial.
 */
export function anomalyOf(usdByDay: ReadonlyMap<string, number>, today: string): { today: number; average: number } | undefined {
  let sum = 0;
  let withData = 0;
  for (let i = 1; i <= 14; i++) {
    const v = usdByDay.get(addDays(today, -i)) ?? 0;
    sum += v;
    if (v > 0) withData++;
  }
  const average = sum / 14;
  const t = usdByDay.get(today) ?? 0;
  if (withData < ANOMALY_MIN_DAYS || average < ANOMALY_MIN_AVERAGE || t <= 2 * average) return undefined;
  return { today: t, average };
}

// ---------------------------------------------------------------- pricing aggregated usage

/** Token sums of the responses that share a model, a day and the price modifiers (see bucketKey). */
export interface BucketTokens {
  input: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  output: number;
  thinking: number;
  webSearches: number;
}

export const emptyBucket = (): BucketTokens => ({ input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, thinking: 0, webSearches: 0 });

/** Price modifiers of one response: fast mode, US-only inference, and the long-prompt tier. */
export interface BucketFlags {
  fast: boolean;
  us: boolean;
  long: boolean;
}

/** `model\tflags`: responses whose cost is linear in the same rates. */
export const bucketKey = (model: string, f: BucketFlags) => `${model}\t${f.fast ? 'f' : ''}${f.us ? 'u' : ''}${f.long ? 'l' : ''}`;

export function parseBucketKey(key: string): { model: string; flags: BucketFlags } {
  const i = key.lastIndexOf('\t');
  const fl = i >= 0 ? key.slice(i + 1) : '';
  return { model: i >= 0 ? key.slice(0, i) : key, flags: { fast: fl.includes('f'), us: fl.includes('u'), long: fl.includes('l') } };
}

export const bucketTokenTotal = (t: BucketTokens) => t.input + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h + t.output;

/**
 * Estimated cost of a bucket: the same arithmetic as messageCost (pricing.ts) applied to summed
 * tokens, with the long-prompt tier decided per response when it was recorded. `priced` is false
 * when the model has no price (only web searches are counted then).
 */
export function bucketUsd(model: string, f: BucketFlags, t: BucketTokens, table: PriceTable): { usd: number; priced: boolean } {
  const web = t.webSearches * WEB_SEARCH_USD;
  const p = table[model];
  if (!p) return { usd: web, priced: false };
  const rates: Rates = f.long && p.long ? p.long.rates : p;
  let k = 1;
  if (f.fast && p.fast) k *= p.fast;
  if (f.us) k *= US_GEO_MULTIPLIER;
  const usd = ((t.input * rates.input + t.cacheRead * rates.cacheRead + t.cacheWrite5m * rates.cacheWrite5m + t.cacheWrite1h * rates.cacheWrite1h + t.output * rates.output) * k) / 1e6;
  return { usd: usd + web, priced: true };
}

export const KIND_LABEL: Record<SpendKind, string> = { main: 'Main conversations', workflow: 'Workflows', agent: 'Agents' };

/** The stored budget notices worth keeping: those of the current day, week and month. */
export function currentBudgetNotices(keys: unknown, today: string): string[] {
  if (!Array.isArray(keys)) return [];
  const current = BUDGET_PERIODS.map((p) => `${p}:${periodKey(p, today)}@`);
  return keys.filter((k): k is string => typeof k === 'string' && current.some((c) => k.startsWith(c)));
}
