// Cost estimates at Anthropic API list prices. Pure (no Node / VS Code dependency): used by
// the data layer, the host and the tests. These are estimates of what the tokens would cost
// on the Claude API (first party). Subscription plans, Bedrock / Vertex pricing, batch
// discounts and negotiated rates are not modelled.
import type { CostEstimate, CostParts, ModelCost, TokenUsage } from './protocol';
import { addTokens } from './protocol';

/** USD per million tokens. */
export interface Rates {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
}

export interface ModelPrice extends Rates {
  /** Higher rates for requests whose prompt (input + cache read + cache write) exceeds `threshold` tokens. */
  long?: { threshold: number; rates: Rates };
  /** Multiplier on every category when the response reports `speed: "fast"`. */
  fast?: number;
}

/** Keyed by normalized model id (see normalizeModelId). */
export type PriceTable = Record<string, ModelPrice>;

/** One API response's usage, already extracted from the transcript record. */
export interface UsageRecord {
  model?: string;
  input: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  output: number;
  /** Part of `output` spent on thinking (informational; billed as output). */
  thinking: number;
  webSearches: number;
  speed?: string;
  geo?: string;
}

/** Web search tool: $10 per 1,000 searches. */
export const WEB_SEARCH_USD = 0.01;
/** `inference_geo: "us"` multiplies every token category (Claude 4.6 and later; earlier models reject the parameter). */
export const US_GEO_MULTIPLIER = 1.1;

const r = (input: number, output: number, cacheRead: number, cacheWrite5m: number, cacheWrite1h: number, extra?: Partial<ModelPrice>): ModelPrice => ({
  input,
  output,
  cacheRead,
  cacheWrite5m,
  cacheWrite1h,
  ...extra,
});

// Claude API list prices, USD per MTok: input, output, cache read (hits and refreshes),
// 5-minute cache write, 1-hour cache write.
// Source: the claude-api skill's model table (cached 2026-11-03) and the pricing page it
// links to, https://platform.claude.com/docs/en/about-claude/pricing, fetched 2026-12-09
// (model pricing, fast mode, data residency, long context and web search sections).
// The opus-5-5 and sonnet-5 rows reproduce Claude Code's own `cost-state` records exactly.
// Users can override or extend this table with the workflowLens.pricing setting.
const OPUS_45 = r(5, 25, 0.5, 6.25, 10);
const OPUS_4 = r(15, 75, 1.5, 18.75, 30);
const SONNET_4 = r(3, 15, 0.3, 3.75, 6);
const FABLE_52 = r(8, 40, 0.2, 10, 16, { fast: 2 }); // fast: $16 / $80
const FABLE_51 = r(10, 50, 0.25, 12.5, 20);
const FABLE_5 = r(10, 50, 1, 12.5, 20);
export const DEFAULT_PRICES: PriceTable = {
  'claude-fable-5-2': FABLE_52,
  'claude-mythos-5-2': FABLE_52,
  'claude-fable-5-1': FABLE_51,
  'claude-mythos-5-1': FABLE_51,
  'claude-fable-5': FABLE_5,
  'claude-mythos-5': FABLE_5,
  'claude-opus-5-5': r(4, 20, 0.2, 5, 8, { fast: 2 }), // fast: $8 / $40
  'claude-opus-5': r(5, 25, 0.5, 6.25, 10, { fast: 2 }), // fast (research preview): $10 / $50
  'claude-opus-4-8': OPUS_45,
  'claude-opus-4-7': OPUS_45,
  'claude-opus-4-6': OPUS_45,
  'claude-opus-4-5': OPUS_45,
  'claude-opus-4-1': OPUS_4,
  'claude-opus-4': OPUS_4,
  'claude-sonnet-5-5': r(2, 10, 0.1, 2.5, 4),
  'claude-sonnet-5': r(2, 10, 0.2, 2.5, 4),
  'claude-sonnet-4-6': SONNET_4,
  'claude-sonnet-4-5': SONNET_4,
  'claude-sonnet-4': SONNET_4,
  // Haiku 5.5 is priced per request by prompt length (input + cache read + cache write).
  'claude-haiku-5-5': r(0.1, 0.5, 0.01, 0.125, 0.2, { long: { threshold: 100_000, rates: r(0.5, 2.5, 0.05, 0.625, 1) } }),
  'claude-haiku-4-5': r(1, 5, 0.1, 1.25, 2),
};

const normCache = new Map<string, string | undefined>();

/**
 * Maps the model ids found in transcripts and settings to price-table keys:
 * `claude-sonnet-5[1m]` -> `claude-sonnet-5`, `us.anthropic.claude-opus-4-5-20251101-v1:0` ->
 * `claude-opus-4-5`, `claude-opus-4-5@20251101` -> `claude-opus-4-5`. Returns undefined for
 * placeholders such as `<synthetic>`. Lookups must be exact: `claude-opus-4` must not price
 * `claude-opus-4-8`.
 */
export function normalizeModelId(id: unknown): string | undefined {
  if (typeof id !== 'string') return undefined;
  const hit = normCache.get(id);
  if (hit !== undefined || normCache.has(id)) return hit;
  let s = id.trim().toLowerCase();
  let out: string | undefined;
  if (s && !s.startsWith('<') && s.length <= 200) {
    s = s.replace(/\[[^\]]*\]$/, ''); // [1m]
    s = s.replace(/^(?:[a-z]{2,6}(?:-[a-z]+)?\.)?anthropic\./, ''); // us. / eu. / global. / apac. + anthropic.
    s = s.replace(/^(?:us|eu|global|apac|jp|au)\./, '');
    s = s.replace(/-v\d+(?::\d+)?$/, ''); // Bedrock -v1:0
    s = s.replace(/@[\w.-]*$/, ''); // Vertex @20251101
    s = s.replace(/-\d{8}$/, ''); // -20251101
    out = s || undefined;
  }
  if (normCache.size > 500) normCache.clear();
  normCache.set(id, out);
  return out;
}

export const zeroParts = (): CostParts => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0, webSearch: 0 });

export const sumParts = (p: CostParts) => p.input + p.cacheRead + p.cacheWrite + p.output + p.webSearch;

export function addParts(a: CostParts, b: CostParts, sign = 1): CostParts {
  a.input += sign * b.input;
  a.cacheRead += sign * b.cacheRead;
  a.cacheWrite += sign * b.cacheWrite;
  a.output += sign * b.output;
  a.webSearch += sign * b.webSearch;
  return a;
}

/** Cost of one API response. `priced` is false when the model is not in the table. */
export function messageCost(u: UsageRecord, table: PriceTable): { parts: CostParts; priced: boolean } {
  const parts = zeroParts();
  parts.webSearch = u.webSearches * WEB_SEARCH_USD;
  const id = normalizeModelId(u.model);
  const p = id ? table[id] : undefined;
  if (!p) return { parts, priced: false };
  const prompt = u.input + u.cacheRead + u.cacheWrite5m + u.cacheWrite1h;
  const rates: Rates = p.long && prompt > p.long.threshold ? p.long.rates : p;
  let k = 1;
  if (u.speed === 'fast' && p.fast) k *= p.fast;
  if (u.geo === 'us') k *= US_GEO_MULTIPLIER;
  const usd = (tokens: number, rate: number) => (tokens * rate * k) / 1e6;
  parts.input = usd(u.input, rates.input);
  parts.cacheRead = usd(u.cacheRead, rates.cacheRead);
  parts.cacheWrite = usd(u.cacheWrite5m, rates.cacheWrite5m) + usd(u.cacheWrite1h, rates.cacheWrite1h);
  parts.output = usd(u.output, rates.output);
  return { parts, priced: true };
}

// ---------------------------------------------------------------- overrides

const RATE_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h'] as const;
const MAX_RATE = 100_000;

/**
 * Merges the workflowLens.pricing setting over the defaults. Each entry is keyed by model id
 * and may give any of input / output / cacheRead / cacheWrite5m / cacheWrite1h (USD per MTok).
 * A model missing from the defaults needs input and output; missing cache rates derive from
 * input (0.1x read, 1.25x 5m write, 2x 1h write), as they do when an entry overrides input.
 * `null` removes a model (its tokens become unpriced). Invalid entries are ignored and reported.
 */
export function buildPriceTable(defaults: PriceTable, overrides: unknown): { table: PriceTable; warnings: string[] } {
  const table: PriceTable = { ...defaults };
  const warnings: string[] = [];
  if (overrides === undefined || overrides === null) return { table, warnings };
  if (typeof overrides !== 'object' || Array.isArray(overrides)) {
    warnings.push('workflowLens.pricing must be an object keyed by model id');
    return { table, warnings };
  }
  for (const [rawId, v] of Object.entries(overrides as Record<string, unknown>)) {
    const id = normalizeModelId(rawId);
    if (!id) {
      warnings.push(`"${rawId.slice(0, 60)}": not a model id`);
      continue;
    }
    if (v === null) {
      delete table[id];
      continue;
    }
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      warnings.push(`"${id}": expected an object of rates or null`);
      continue;
    }
    const o = v as Record<string, unknown>;
    const bad = Object.keys(o).filter((k) => !(RATE_KEYS as readonly string[]).includes(k));
    const nums: Partial<Rates> = {};
    let invalid = bad.length ? `unknown field ${bad.map((k) => `"${k.slice(0, 30)}"`).join(', ')}` : '';
    for (const k of RATE_KEYS) {
      if (o[k] === undefined) continue;
      const n = o[k];
      if (typeof n !== 'number' || !isFinite(n) || n < 0 || n > MAX_RATE) invalid ||= `"${k}" must be a number between 0 and ${MAX_RATE}`;
      else nums[k] = n;
    }
    const base = defaults[id];
    const input = nums.input ?? base?.input;
    const output = nums.output ?? base?.output;
    if (!invalid && (input === undefined || output === undefined)) invalid = 'input and output are required for a model without default prices';
    if (invalid) {
      warnings.push(`"${id}": ${invalid}`);
      continue;
    }
    const derive = nums.input !== undefined || !base;
    table[id] = {
      input: input!,
      output: output!,
      cacheRead: nums.cacheRead ?? (derive ? input! * 0.1 : base!.cacheRead),
      cacheWrite5m: nums.cacheWrite5m ?? (derive ? input! * 1.25 : base!.cacheWrite5m),
      cacheWrite1h: nums.cacheWrite1h ?? (derive ? input! * 2 : base!.cacheWrite1h),
      // A custom input rate invalidates the long-prompt tier; the fast multiplier still applies.
      ...(base?.long && !derive ? { long: base.long } : {}),
      ...(base?.fast ? { fast: base.fast } : {}),
    };
  }
  return { table, warnings };
}

// ---------------------------------------------------------------- estimates

export const emptyCost = (): CostEstimate => ({ usd: 0, parts: zeroParts(), unpricedTokens: 0, byModel: [] });

/** Sum of several estimates (a run is the sum of its agents). */
export function sumCosts(list: Iterable<CostEstimate | undefined>): CostEstimate {
  const out = emptyCost();
  const models = new Map<string, ModelCost>();
  for (const c of list) {
    if (!c) continue;
    addParts(out.parts, c.parts);
    out.unpricedTokens += c.unpricedTokens;
    for (const m of c.byModel) {
      const prev = models.get(m.model);
      if (!prev) models.set(m.model, { model: m.model, usd: m.usd, tokens: { ...m.tokens } });
      else {
        prev.tokens = addTokens(prev.tokens, m.tokens);
        prev.usd = prev.usd === undefined || m.usd === undefined ? undefined : prev.usd + m.usd;
      }
    }
  }
  out.usd = sumParts(out.parts);
  out.byModel = sortModels([...models.values()]);
  return out;
}

export function sortModels(list: ModelCost[]): ModelCost[] {
  const tot = (t: TokenUsage) => t.input + t.cacheRead + t.cacheWrite + t.output;
  return list.sort((a, b) => (b.usd ?? -1) - (a.usd ?? -1) || tot(b.tokens) - tot(a.tokens) || a.model.localeCompare(b.model));
}

