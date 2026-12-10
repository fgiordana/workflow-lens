// The API requests of one agent, read from its transcript on demand (the Requests tab). Not part
// of the normal refresh path: the accumulators skip these records, and nothing here runs until
// someone opens the tab for an agent.
//
// What the transcript holds (internal to Claude Code; read defensively, may change):
//   {"type":"api-request", id, timestamp, querySource, shapeHash, base?, keep, tail:[hash…],
//    params:{model, betas, max_tokens, thinking, context_management, output_config}, cacheControl, …}
//       A request is not stored whole. Its message list is the first `keep` messages of the
//       previous request's list (of the request `base`, when named) followed by the `tail`
//       messages, each named by a hash.
//   {"type":"api-request-blob", hash, message:{role, content}}
//       The body of a tail message the transcript has no other record of (injected context,
//       system reminders, a typed prompt). Written once, before the first request that uses it.
//       The hash scheme is not known, so a hash cannot be checked against a body.
//   {"type":"api-request-shape", shapeHash, shape:{system:[…], tools:[…]}}
//       The system prompt and the tool definitions, once per distinct shape; requests name theirs.
//   assistant records carry `requestRef` (= the request's id), message.id, usage, stop_reason.
//
// A tail message without a blob is the previous response (an assistant message) or the tool
// results that answered it: both are in the transcript as ordinary assistant / user records. They
// are matched to such tail slots in order, and only when the counts agree; otherwise the message
// is reported as unresolved. No VS Code dependency.
import * as fs from 'node:fs';
import type { RequestBlock, RequestMessage, RequestResponse, RequestRow, RequestSettings, RequestShape, RequestsSummary, RequestsView, TokenUsage } from '../shared/protocol';
import { emptyTokens } from '../shared/protocol';
import { DEFAULT_PRICES, messageCost, normalizeModelId, type PriceTable } from '../shared/pricing';
import { clipText } from './clip';
import { toUsageRecord } from './cost';
import { JsonlTail } from './jsonl';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Only the last this-many bytes of a transcript are read. */
export const REQUESTS_WINDOW_BYTES = 128 * 1024 * 1024;
/** Bytes read per step (a step is one synchronous slice of work). */
export const REQUESTS_STEP_BYTES = 8 * 1024 * 1024;
/** Rows kept (and the most the list can show); older requests only count in the summary. */
export const MAX_REQUEST_ROWS = 400;
export const REQUEST_PAGE_ROWS = 25;
const MAX_BLOB_CHARS = 24_000_000;
const MAX_SHAPES = 16;
const MAX_BETWEEN = 200;
/** Display bounds per message and per string. */
const MAX_BLOCKS = 24;
const MAX_TEXT = 6000;
const MAX_RESP_BLOCKS = 40;
const MAX_RESP_TEXT = 8000;
const MAX_ADDED = 12;
const MAX_SYSTEM_TEXT = 20_000;
const MAX_SYSTEM_BLOCKS = 8;
const MAX_TOOLS = 300;
/** A cache write this big, larger than the cache read, after the first call: the prefix was not read from the cache. */
export const CACHE_MISS_MIN_WRITE = 10_000;
const NORMAL_STOPS = new Set(['end_turn', 'tool_use', 'stop_sequence']);

/** Clamps an untrusted row count for the Requests tab (a page up to the cap). */
export function parseRequestLimit(x: unknown): number {
  return typeof x === 'number' && isFinite(x) ? Math.min(MAX_REQUEST_ROWS, Math.max(REQUEST_PAGE_ROWS, Math.floor(x))) : REQUEST_PAGE_ROWS;
}

const str = (v: unknown, n = 200): string | undefined => (typeof v === 'string' && v ? v.slice(0, n) : undefined);
const tsOf = (v: unknown): number | undefined => {
  if (typeof v !== 'string') return undefined;
  const t = Date.parse(v);
  return isFinite(t) ? t : undefined;
};

// ---------------------------------------------------------------- blocks

function clipBlockText(s: string, n: number): { text: string; truncated?: boolean } {
  return s.length > n ? { text: clipText(s, n), truncated: true } : { text: s };
}

function resultText(c: unknown): string {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c
      .map((b: Json) => (typeof b === 'string' ? b : b?.type === 'text' && typeof b.text === 'string' ? b.text : b?.type === 'image' ? '[image]' : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/** Message content as display blocks: text clipped, at most `maxBlocks` of them. */
export function toBlocks(content: unknown, maxBlocks: number, maxText: number): { blocks: RequestBlock[]; more: number } {
  if (typeof content === 'string') return { blocks: [{ kind: 'text', ...clipBlockText(content, maxText) }], more: 0 };
  if (!Array.isArray(content)) return { blocks: [], more: 0 };
  const blocks: RequestBlock[] = [];
  for (const b of content) {
    if (blocks.length >= maxBlocks) break;
    if (typeof b === 'string') blocks.push({ kind: 'text', ...clipBlockText(b, maxText) });
    else if (!b || typeof b !== 'object') continue;
    else if (b.type === 'text' && typeof b.text === 'string') blocks.push({ kind: 'text', ...clipBlockText(b.text, maxText) });
    else if (b.type === 'thinking') blocks.push({ kind: 'thinking', ...clipBlockText(typeof b.thinking === 'string' ? b.thinking : '', maxText) });
    else if (b.type === 'redacted_thinking') blocks.push({ kind: 'thinking', text: '(redacted)' });
    else if (b.type === 'tool_use') {
      let input = '';
      try {
        input = typeof b.input?.command === 'string' && b.name === 'Bash' ? b.input.command : JSON.stringify(b.input ?? {}, null, 2);
      } catch {
        input = '';
      }
      blocks.push({ kind: 'tool_use', name: str(b.name, 100) ?? 'tool', toolId: str(b.id, 100), ...clipBlockText(input ?? '', maxText) });
    } else if (b.type === 'tool_result') {
      blocks.push({ kind: 'tool_result', toolId: str(b.tool_use_id, 100), isError: b.is_error === true || undefined, ...clipBlockText(resultText(b.content), maxText) });
    } else if (b.type === 'image') blocks.push({ kind: 'image', text: '[image]' });
    else blocks.push({ kind: 'other', text: `[${str(b.type, 40) ?? 'block'}]` });
  }
  return { blocks, more: Math.max(0, content.length - blocks.length) };
}

/**
 * Identifies a message by the tool calls it makes or answers (the first few ids), else by the
 * start of its first text. Computed from the display blocks, so a stored body and a transcript
 * record of the same message agree even when the record was split in several lines.
 */
export function signature(role: string, blocks: RequestBlock[]): string {
  const ids: string[] = [];
  let text = '';
  for (const b of blocks) {
    if (b.toolId && (b.kind === 'tool_use' || b.kind === 'tool_result')) {
      if (ids.length < 8) ids.push(b.toolId);
    } else if (!text && (b.kind === 'text' || b.kind === 'thinking') && b.text) text = b.text.slice(0, 60);
  }
  return ids.length ? `${role}|${ids.join(',')}` : text ? `${role}|${text}` : '';
}

// ---------------------------------------------------------------- reader state

interface Msg {
  role: string;
  blocks: RequestBlock[];
  more: number;
}

/** One API response as the transcript records it (several records can share a message id). */
interface Resp {
  messageId?: string;
  model?: string;
  stopReason?: string;
  usage?: Json;
  blocks: RequestBlock[];
  more: number;
  firstAt?: number;
  lastAt?: number;
}

/** Transcript records since the last request, as the messages they make up: responses and (merged) user records. */
type Between = { kind: 'assistant'; resp: Resp } | { kind: 'user'; msg: Msg };

interface Row {
  id: string;
  n: number;
  at?: number;
  querySource?: string;
  settings: RequestSettings;
  model?: string;
  effort?: string;
  thinking?: string;
  resp?: Resp;
  added: RequestMessage[];
  addedNote?: string;
  moreAdded: number;
  total: number;
}

interface Totals {
  calls: number;
  noResponse: number;
  tokens: TokenUsage;
  usd: number;
  unpriced: number;
  models: Map<string, number>;
  firstAt?: number;
  lastAt?: number;
}

const newTotals = (): Totals => ({ calls: 0, noResponse: 0, tokens: emptyTokens(), usd: 0, unpriced: 0, models: new Map() });

export class RequestsReader {
  private tail: JsonlTail;
  private prices: PriceTable;
  private rows: Row[] = [];
  private byId = new Map<string, Row>();
  private blobs = new Map<string, Msg>();
  private blobChars = 0;
  private shapes = new Map<string, RequestShape>();
  private between: Between[] = [];
  private count = 0;
  private dropped: Totals = newTotals();
  private droppedRows = 0;
  private lastSize = 0;
  private more = false;
  private error?: string;
  /** The first request read is not the transcript's first: its earlier messages are not known. */
  private partialStart = false;

  constructor(
    readonly file: string,
    prices: PriceTable = DEFAULT_PRICES,
    private readonly opts: { windowBytes?: number; stepBytes?: number; maxRows?: number } = {},
  ) {
    this.prices = prices;
    this.tail = this.newTail();
  }

  private newTail(): JsonlTail {
    return new JsonlTail(this.file, {
      prefilter: ['"type":"api-request', '"type":"assistant"', '"type":"user"'],
      initialTailBytes: this.opts.windowBytes ?? REQUESTS_WINDOW_BYTES,
    });
  }

  private get maxRows() {
    return this.opts.maxRows ?? MAX_REQUEST_ROWS;
  }

  reprice(prices: PriceTable) {
    this.prices = prices;
  }

  /** The file still has bytes to read (a step stopped at its budget). */
  get loading(): boolean {
    return this.more;
  }

  /** Reads the next slice of the transcript (at most one step's bytes); true when anything was read. */
  step(): boolean {
    let size = 0;
    try {
      size = fs.statSync(this.file).size;
    } catch (e) {
      this.error = (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'The transcript file is gone.' : `Could not read the transcript: ${(e as Error).message}`;
      this.more = false;
      return false;
    }
    if (size < this.lastSize) this.reset(); // truncated or replaced
    this.lastSize = size;
    this.error = undefined;
    const r = this.tail.readNew({ maxBytes: this.opts.stepBytes ?? REQUESTS_STEP_BYTES });
    this.more = r.more;
    if (r.error) this.error = `Could not read the transcript (${r.error}).`;
    if (this.tail.skippedBytes > 0 && this.count === 0) this.partialStart = true;
    for (const e of r.entries) this.ingest(e as Json);
    return r.entries.length > 0;
  }

  private reset() {
    this.rows = [];
    this.byId.clear();
    this.blobs.clear();
    this.blobChars = 0;
    this.shapes.clear();
    this.between = [];
    this.count = 0;
    this.dropped = newTotals();
    this.droppedRows = 0;
    this.partialStart = false;
    this.tail = this.newTail();
  }

  // ------------------------------------------------------------ ingest

  ingest(e: Json): void {
    if (!e || typeof e !== 'object') return;
    try {
      switch (e.type) {
        case 'api-request-blob':
          return this.onBlob(e);
        case 'api-request-shape':
          return this.onShape(e);
        case 'api-request':
          return this.onRequest(e);
        case 'assistant':
          return this.onAssistant(e);
        case 'user':
          return this.onUser(e);
      }
    } catch {
      /* unexpected shape: skip the record */
    }
  }

  private onBlob(e: Json) {
    const hash = str(e.hash, 200);
    const m = e.message;
    if (!hash || !m || typeof m !== 'object') return;
    const role = str(m.role, 20) ?? 'unknown';
    const { blocks, more } = toBlocks(m.content, MAX_BLOCKS, MAX_TEXT);
    this.blobs.delete(hash);
    this.blobs.set(hash, { role, blocks, more });
    this.blobChars += blocks.reduce((n, b) => n + (b.text?.length ?? 0) + 40, 0);
    while (this.blobChars > MAX_BLOB_CHARS && this.blobs.size > 1) {
      const [k, v] = this.blobs.entries().next().value as [string, Msg];
      this.blobs.delete(k);
      this.blobChars -= v.blocks.reduce((n, b) => n + (b.text?.length ?? 0) + 40, 0);
    }
  }

  private onShape(e: Json) {
    const hash = str(e.shapeHash, 200);
    const shape = e.shape;
    if (!hash || !shape || typeof shape !== 'object') return;
    const system: RequestShape['system'] = [];
    for (const b of Array.isArray(shape.system) ? shape.system : []) {
      if (system.length >= MAX_SYSTEM_BLOCKS) break;
      const text = typeof b === 'string' ? b : typeof b?.text === 'string' ? b.text : '';
      const c = clipBlockText(text, MAX_SYSTEM_TEXT);
      system.push({ text: c.text, chars: text.length, ...(c.truncated ? { truncated: true } : {}) });
    }
    const tools: RequestShape['tools'] = [];
    const list: Json[] = Array.isArray(shape.tools) ? shape.tools : [];
    for (const t of list.slice(0, MAX_TOOLS)) {
      let chars = 0;
      try {
        chars = JSON.stringify(t).length;
      } catch {
        chars = 0;
      }
      tools.push({ name: str(t?.name, 120) ?? '(unnamed)', chars });
    }
    this.shapes.delete(hash);
    this.shapes.set(hash, { hash, system, tools, ...(list.length > MAX_TOOLS ? { moreTools: list.length - MAX_TOOLS } : {}) });
    if (this.shapes.size > MAX_SHAPES) this.shapes.delete(this.shapes.keys().next().value!);
  }

  private onAssistant(e: Json) {
    const msg = e.message;
    if (!msg || typeof msg !== 'object') return;
    const at = tsOf(e.timestamp);
    const id = str(msg.id, 200);
    let entry: Resp | undefined;
    const last = this.between[this.between.length - 1];
    if (last?.kind === 'assistant' && id !== undefined && last.resp.messageId === id) entry = last.resp;
    if (!entry) {
      entry = { messageId: id, blocks: [], more: 0, firstAt: at };
      this.between.push({ kind: 'assistant', resp: entry });
      if (this.between.length > MAX_BETWEEN) this.between.shift();
    }
    const { blocks, more } = toBlocks(msg.content, MAX_RESP_BLOCKS, MAX_RESP_TEXT);
    const room = MAX_RESP_BLOCKS - entry.blocks.length;
    entry.blocks.push(...blocks.slice(0, Math.max(0, room)));
    entry.more += more + Math.max(0, blocks.length - Math.max(0, room));
    if (msg.usage && typeof msg.usage === 'object') entry.usage = msg.usage;
    if (typeof msg.model === 'string' && msg.model) entry.model = msg.model;
    if (typeof msg.stop_reason === 'string' && msg.stop_reason) entry.stopReason = msg.stop_reason;
    if (at !== undefined) entry.lastAt = Math.max(entry.lastAt ?? 0, at);
    // Link it to its request: by the id the record carries, else (older transcripts) to the latest request without a response.
    const ref = str(e.requestRef, 200);
    if (ref) {
      const row = this.byId.get(ref);
      if (row) row.resp = entry;
    } else {
      const row = this.rows[this.rows.length - 1];
      if (row && (!row.resp || row.resp === entry)) row.resp = entry;
    }
  }

  private onUser(e: Json) {
    const msg = e.message;
    if (!msg || typeof msg !== 'object') return;
    const { blocks, more } = toBlocks(msg.content, MAX_BLOCKS, MAX_TEXT);
    const last = this.between[this.between.length - 1];
    if (last?.kind === 'user') {
      // Consecutive user records are one message in the request.
      const room = MAX_BLOCKS - last.msg.blocks.length;
      last.msg.blocks.push(...blocks.slice(0, Math.max(0, room)));
      last.msg.more += more + Math.max(0, blocks.length - Math.max(0, room));
      return;
    }
    this.between.push({ kind: 'user', msg: { role: 'user', blocks, more } });
    if (this.between.length > MAX_BETWEEN) this.between.shift();
  }

  private onRequest(e: Json) {
    const id = str(e.id, 200);
    if (!id) return;
    const p = e.params && typeof e.params === 'object' ? e.params : {};
    const tail: string[] = Array.isArray(e.tail) ? e.tail.filter((h: unknown): h is string => typeof h === 'string') : [];
    const keep = typeof e.keep === 'number' && isFinite(e.keep) && e.keep >= 0 ? Math.floor(e.keep) : undefined;
    const base = str(e.base, 200);
    const prev = (base ? this.byId.get(base) : undefined) ?? this.rows[this.rows.length - 1];
    const effort = str(p.output_config?.effort, 40);
    const thinkingType = str(p.thinking?.type, 40);
    const settings: RequestSettings = {
      model: str(p.model, 120),
      betas: Array.isArray(p.betas) ? p.betas.filter((b: unknown): b is string => typeof b === 'string').slice(0, 40) : [],
      maxTokens: typeof p.max_tokens === 'number' ? p.max_tokens : undefined,
      thinking: thinkingType ? `${thinkingType}${str(p.thinking?.display, 40) ? ` (${p.thinking.display})` : ''}${typeof p.thinking?.budget_tokens === 'number' ? `, ${p.thinking.budget_tokens} tokens` : ''}` : undefined,
      effort,
      contextEdits: (Array.isArray(p.context_management?.edits) ? p.context_management.edits : []).slice(0, 10).map((x: unknown) => compactJson(x)),
      cacheBreakpoints: (Array.isArray(e.cacheControl) ? e.cacheControl : []).slice(0, 12).map(describeBreakpoint).filter(Boolean) as string[],
      threadType: str(e.thread?.type, 40),
      shapeHash: str(e.shapeHash, 200),
      keep,
      added: tail.length,
      messages: (keep ?? 0) + tail.length,
      rewritten: keep !== undefined && prev ? keep < prev.total || undefined : undefined,
    };
    const row: Row = {
      id,
      n: ++this.count,
      at: tsOf(e.timestamp),
      querySource: str(e.querySource, 120),
      settings,
      model: settings.model,
      effort,
      thinking: thinkingType,
      added: [],
      moreAdded: 0,
      total: settings.messages,
    };
    this.resolveAdded(row, tail, this.partialStart && this.count === 1);
    this.between = [];
    this.rows.push(row);
    this.byId.set(id, row);
    while (this.rows.length > this.maxRows) {
      const old = this.rows.shift()!;
      this.byId.delete(old.id);
      this.droppedRows++;
      this.fold(this.dropped, old, this.stats(old));
    }
  }

  /** Fills `row.added` from the tail hashes, the blobs and the records since the previous request. */
  private resolveAdded(row: Row, tail: string[], windowStart: boolean) {
    const slots: Array<Msg | undefined> = tail.map((h) => this.blobs.get(h));
    const open = slots.filter((s) => !s).length;
    let derived: Msg[] = [];
    let reason: string | undefined;
    if (open > 0) {
      const known = new Set(slots.filter((s): s is Msg => !!s).map((s) => signature(s.role, s.blocks)).filter(Boolean));
      derived = this.between
        .map((b): Msg => (b.kind === 'assistant' ? { role: 'assistant', blocks: b.resp.blocks, more: b.resp.more } : b.msg))
        // A tail message that has a stored body is not also a record of its own.
        .filter((m) => {
          const sig = signature(m.role, m.blocks);
          return !(sig && known.has(sig));
        });
      if (windowStart) reason = 'the transcript was read from the middle, so the messages before the first request read cannot be matched';
      else if (row.settings.rewritten) reason = 'this request came after the history was rewritten (compaction or a new branch): it re-sent earlier messages whose bodies the transcript does not store again';
      else if (derived.length !== open) reason = `${open} of the messages this request added have no stored body, and ${derived.length} matching records were found in the transcript, so they cannot be matched with certainty`;
    }
    const added: RequestMessage[] = [];
    let di = 0;
    let unresolved = 0;
    for (const s of slots) {
      let m: Msg | undefined = s;
      let source: RequestMessage['source'] = 'blob';
      if (!m) {
        source = 'transcript';
        m = !reason ? derived[di++] : undefined;
        if (!m) {
          unresolved++;
          source = 'unresolved';
        }
      }
      if (added.length >= MAX_ADDED) {
        row.moreAdded++;
        continue;
      }
      added.push(m ? { role: m.role, source, blocks: m.blocks, ...(m.more ? { moreBlocks: m.more } : {}) } : { role: 'unknown', source: 'unresolved', blocks: [] });
    }
    row.added = added;
    if (unresolved) row.addedNote = reason ?? `${unresolved} message(s) have no stored body`;
  }

  // ------------------------------------------------------------ views

  private stats(r: Row) {
    const resp = r.resp;
    const model = resp?.model ?? r.model;
    const rec = resp?.usage ? toUsageRecord(model, resp.usage) : undefined;
    const cost = rec ? messageCost(rec, this.prices) : undefined;
    const tokens: TokenUsage = rec ? { input: rec.input, cacheRead: rec.cacheRead, cacheWrite: rec.cacheWrite5m + rec.cacheWrite1h, output: rec.output, thinking: rec.thinking } : emptyTokens();
    const usd = cost?.priced ? cost.parts.input + cost.parts.cacheRead + cost.parts.cacheWrite + cost.parts.output + cost.parts.webSearch : undefined;
    return { model, tokens, usd, priced: cost?.priced ?? false, hasUsage: !!rec };
  }

  private fold(t: Totals, r: Row, s: ReturnType<RequestsReader['stats']>) {
    t.calls++;
    if (!r.resp) t.noResponse++;
    t.tokens.input += s.tokens.input;
    t.tokens.cacheRead += s.tokens.cacheRead;
    t.tokens.cacheWrite += s.tokens.cacheWrite;
    t.tokens.output += s.tokens.output;
    t.tokens.thinking += s.tokens.thinking;
    if (s.usd !== undefined) t.usd += s.usd;
    else if (s.hasUsage) t.unpriced += s.tokens.input + s.tokens.cacheRead + s.tokens.cacheWrite + s.tokens.output;
    const name = normalizeModelId(s.model) ?? s.model;
    if (name) t.models.set(name, (t.models.get(name) ?? 0) + 1);
    if (r.at !== undefined) {
      t.firstAt = Math.min(t.firstAt ?? r.at, r.at);
      t.lastAt = Math.max(t.lastAt ?? r.at, r.at);
    }
  }

  /** The rows, newest first (at most `limit`), with the summary of every request read. */
  view(limit: number): RequestsView {
    const lim = Math.max(1, Math.min(this.maxRows, Math.floor(limit) || REQUEST_PAGE_ROWS));
    const totals: Totals = { ...this.dropped, tokens: { ...this.dropped.tokens }, models: new Map(this.dropped.models) };
    const out: RequestRow[] = [];
    const perRow = new Map<Row, ReturnType<RequestsReader['stats']>>();
    for (const r of this.rows) {
      const s = this.stats(r);
      perRow.set(r, s);
      this.fold(totals, r, s);
    }
    const shown = this.rows.slice(-lim).reverse();
    const shapeHashes = new Set<string>();
    for (const r of shown) {
      const s = perRow.get(r)!;
      out.push(this.rowView(r, s));
      if (r.settings.shapeHash) shapeHashes.add(r.settings.shapeHash);
    }
    const prompt = totals.tokens.input + totals.tokens.cacheRead + totals.tokens.cacheWrite;
    const summary: RequestsSummary = {
      calls: totals.calls,
      noResponse: totals.noResponse,
      tokens: totals.tokens,
      usd: totals.usd,
      unpricedTokens: totals.unpriced,
      cacheHitRate: prompt > 0 ? totals.tokens.cacheRead / prompt : undefined,
      models: [...totals.models].sort((a, b) => b[1] - a[1]).map(([model, calls]) => ({ model, calls })),
      firstAt: totals.firstAt,
      lastAt: totals.lastAt,
    };
    let fileBytes = 0;
    try {
      fileBytes = fs.statSync(this.file).size;
    } catch {
      fileBytes = 0;
    }
    return {
      rows: out,
      summary,
      total: this.count,
      olderUnlisted: this.droppedRows,
      maxRows: this.maxRows,
      skippedBytes: this.tail.skippedBytes,
      fileBytes,
      loading: this.more,
      shapes: [...shapeHashes].map((h) => this.shapes.get(h)).filter((s): s is RequestShape => !!s),
      error: this.error,
    };
  }

  private rowView(r: Row, s: ReturnType<RequestsReader['stats']>): RequestRow {
    const resp = r.resp;
    const flags: string[] = [];
    let response: RequestResponse | undefined;
    if (resp) {
      response = {
        messageId: resp.messageId,
        stopReason: resp.stopReason,
        model: resp.model,
        tokens: s.tokens,
        usd: s.usd,
        durationMs: r.at !== undefined && resp.lastAt !== undefined ? Math.max(0, resp.lastAt - r.at) : undefined,
        blocks: resp.blocks,
        ...(resp.more ? { moreBlocks: resp.more } : {}),
      };
      if (resp.stopReason && !NORMAL_STOPS.has(resp.stopReason)) flags.push(resp.stopReason);
      if (r.n > 1 && s.tokens.cacheWrite >= CACHE_MISS_MIN_WRITE && s.tokens.cacheWrite > s.tokens.cacheRead) flags.push('cache miss');
    } else flags.push('no response');
    if (r.settings.rewritten) flags.push('history rewritten');
    return {
      id: r.id,
      n: r.n,
      at: r.at,
      model: resp?.model ?? r.model,
      effort: r.effort,
      thinking: r.thinking,
      querySource: r.querySource,
      settings: r.settings,
      response,
      flags,
      added: r.added,
      ...(r.addedNote ? { addedNote: r.addedNote } : {}),
      ...(r.moreAdded ? { moreAdded: r.moreAdded } : {}),
    };
  }
}

function compactJson(v: unknown): string {
  try {
    return (JSON.stringify(v) ?? '').slice(0, 300);
  } catch {
    return '';
  }
}

/** `["messages", 1, "content", 0]` + `{type:'ephemeral', ttl:'1h'}` -> `messages[1].content[0] (ephemeral, 1h)`. */
export function describeBreakpoint(c: Json): string {
  if (!c || typeof c !== 'object' || !Array.isArray(c.path)) return '';
  let where = '';
  for (const p of c.path.slice(0, 8)) where += typeof p === 'number' ? `[${p}]` : `${where ? '.' : ''}${String(p).slice(0, 40)}`;
  const v = c.value && typeof c.value === 'object' ? c.value : {};
  const detail = [str(v.type, 20), str(v.ttl, 10)].filter(Boolean).join(', ');
  return detail ? `${where} (${detail})` : where;
}

/** Reads a transcript to its end (tests and scripts): steps until nothing is left. */
export function readAllRequests(file: string, prices?: PriceTable, opts?: ConstructorParameters<typeof RequestsReader>[2], limit = MAX_REQUEST_ROWS): RequestsView {
  const r = new RequestsReader(file, prices, opts);
  for (let i = 0; i < 10_000; i++) {
    r.step();
    if (!r.loading) break;
  }
  return r.view(limit);
}
