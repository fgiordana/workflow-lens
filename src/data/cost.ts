// Incremental token + cost accounting for one transcript. One API response can be split
// across several transcript entries that repeat (or progressively update) the same usage, so
// contributions are keyed by message id and a later entry replaces the earlier one: O(1) per
// entry, with a full reprice only when the price table changes.
import type { CostEstimate, CostParts, ModelCost, TokenUsage } from '../shared/protocol';
import { emptyTokens } from '../shared/protocol';
import { DEFAULT_PRICES, addParts, messageCost, normalizeModelId, sortModels, sumParts, zeroParts, type PriceTable, type UsageRecord } from '../shared/pricing';

export type { UsageRecord } from '../shared/pricing';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const num = (v: unknown) => (typeof v === 'number' && isFinite(v) && v > 0 ? v : 0);

/** Extracts a UsageRecord from an assistant message's `usage` object (defensive: internal format). */
export function toUsageRecord(model: string | undefined, u: Json): UsageRecord {
  const total = num(u?.cache_creation_input_tokens);
  const cc = u?.cache_creation;
  let w5 = total;
  let w1 = 0;
  if (cc && typeof cc === 'object' && ('ephemeral_5m_input_tokens' in cc || 'ephemeral_1h_input_tokens' in cc)) {
    w5 = num(cc.ephemeral_5m_input_tokens);
    w1 = num(cc.ephemeral_1h_input_tokens);
    // A split that doesn't add up: bill the remainder at the (cheaper, default) 5m rate.
    if (total > w5 + w1) w5 += total - w5 - w1;
  }
  return {
    model,
    input: num(u?.input_tokens),
    cacheRead: num(u?.cache_read_input_tokens),
    cacheWrite5m: w5,
    cacheWrite1h: w1,
    output: num(u?.output_tokens),
    thinking: num(u?.output_tokens_details?.thinking_tokens),
    webSearches: num(u?.server_tool_use?.web_search_requests),
    speed: typeof u?.speed === 'string' ? u.speed.toLowerCase() : undefined,
    geo: typeof u?.inference_geo === 'string' ? u.inference_geo.toLowerCase() : undefined,
  };
}

interface Contribution {
  rec: UsageRecord;
  model: string;
  parts: CostParts;
  priced: boolean;
}

interface ModelAgg {
  model: string;
  priced: boolean;
  count: number;
  tokens: TokenUsage;
  parts: CostParts;
}

const sameUsage = (a: UsageRecord, b: UsageRecord) =>
  a.model === b.model &&
  a.input === b.input &&
  a.cacheRead === b.cacheRead &&
  a.cacheWrite5m === b.cacheWrite5m &&
  a.cacheWrite1h === b.cacheWrite1h &&
  a.output === b.output &&
  a.thinking === b.thinking &&
  a.webSearches === b.webSearches &&
  a.speed === b.speed &&
  a.geo === b.geo;

const isEmpty = (u: UsageRecord) => !u.input && !u.cacheRead && !u.cacheWrite5m && !u.cacheWrite1h && !u.output && !u.webSearches;

export class CostAccumulator {
  private msgs = new Map<string, Contribution>();
  private models = new Map<string, ModelAgg>();
  private anon = 0;

  constructor(private table: PriceTable = DEFAULT_PRICES) {}

  /** Records (or replaces) the usage of one API response. */
  add(msgId: string | undefined, rec: UsageRecord): void {
    const id = msgId ?? `\0anon-${this.anon++}`;
    const prev = this.msgs.get(id);
    if (prev && sameUsage(prev.rec, rec)) return;
    if (prev) {
      this.apply(prev, -1);
      this.msgs.delete(id);
    }
    if (isEmpty(rec)) return;
    const c = this.contribution(rec);
    this.msgs.set(id, c);
    this.apply(c, 1);
  }

  /** Re-prices every recorded message with a new table. */
  reprice(table: PriceTable): void {
    this.table = table;
    this.models.clear();
    for (const [id, c] of this.msgs) {
      const next = this.contribution(c.rec);
      this.msgs.set(id, next);
      this.apply(next, 1);
    }
  }

  get messages(): number {
    return this.msgs.size;
  }

  get tokens(): TokenUsage {
    const t = emptyTokens();
    for (const m of this.models.values()) {
      t.input += m.tokens.input;
      t.cacheRead += m.tokens.cacheRead;
      t.cacheWrite += m.tokens.cacheWrite;
      t.output += m.tokens.output;
      t.thinking += m.tokens.thinking;
    }
    return t;
  }

  estimate(): CostEstimate {
    const parts = zeroParts();
    const byModel: ModelCost[] = [];
    let unpriced = 0;
    for (const m of this.models.values()) {
      const p = clampParts(m.parts);
      addParts(parts, p);
      if (!m.priced) unpriced += m.tokens.input + m.tokens.cacheRead + m.tokens.cacheWrite + m.tokens.output;
      byModel.push({ model: m.model, usd: m.priced ? sumParts(p) : undefined, tokens: { ...m.tokens } });
    }
    return { usd: sumParts(parts), parts, unpricedTokens: unpriced, byModel: sortModels(byModel) };
  }

  private contribution(rec: UsageRecord): Contribution {
    const { parts, priced } = messageCost(rec, this.table);
    const model = normalizeModelId(rec.model) ?? (rec.model ? rec.model.slice(0, 80) : 'unknown');
    return { rec, model, parts, priced };
  }

  private apply(c: Contribution, sign: 1 | -1) {
    let m = this.models.get(c.model);
    if (!m) {
      if (sign < 0) return;
      m = { model: c.model, priced: c.priced, count: 0, tokens: emptyTokens(), parts: zeroParts() };
      this.models.set(c.model, m);
    }
    m.count += sign;
    if (m.count <= 0) {
      this.models.delete(c.model);
      return;
    }
    const u = c.rec;
    m.tokens.input += sign * u.input;
    m.tokens.cacheRead += sign * u.cacheRead;
    m.tokens.cacheWrite += sign * (u.cacheWrite5m + u.cacheWrite1h);
    m.tokens.output += sign * u.output;
    m.tokens.thinking += sign * u.thinking;
    addParts(m.parts, c.parts, sign);
  }
}

// Replacing a contribution subtracts floats; never show a tiny negative residue.
const clampParts = (p: CostParts): CostParts => ({
  input: Math.max(0, p.input),
  cacheRead: Math.max(0, p.cacheRead),
  cacheWrite: Math.max(0, p.cacheWrite),
  output: Math.max(0, p.output),
  webSearch: Math.max(0, p.webSearch),
});
