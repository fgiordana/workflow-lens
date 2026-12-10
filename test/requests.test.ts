import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { CACHE_MISS_MIN_WRITE, MAX_REQUEST_ROWS, REQUEST_PAGE_ROWS, RequestsReader, describeBreakpoint, parseRequestLimit, readAllRequests, signature, toBlocks } from '../src/data/requests';
import { toUsageRecord } from '../src/data/cost';
import { DEFAULT_PRICES, messageCost, buildPriceTable } from '../src/shared/pricing';
import { JsonlTail } from '../src/data/jsonl';
import { parseAgentRef } from '../src/data/store';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wflens-req-'));
const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const ts = (s: number) => new Date(T0 + s * 1000).toISOString();
const SID = '11111111-2222-4333-8444-555555555555';

const params = (extra: object = {}) => ({ model: 'claude-opus-5-5', betas: ['b1', 'b2'], max_tokens: 64000, thinking: { type: 'adaptive', display: 'summarized' }, context_management: { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }] }, output_config: { effort: 'high' }, ...extra });
const req = (id: string, s: number, keep: number, tail: string[], extra: object = {}) => ({
  type: 'api-request', sessionId: SID, agentId: 'a1', id, timestamp: ts(s), querySource: 'agent:builtin:Explore', shapeHash: 'shape1', params: params(), keep, tail,
  cacheControl: [{ path: ['system', 0], value: { type: 'ephemeral' } }, { path: ['messages', 1, 'content', 0], value: { type: 'ephemeral', ttl: '1h' } }], ...extra,
});
const blob = (hash: string, role: string, content: unknown) => ({ type: 'api-request-blob', sessionId: SID, hash, message: { role, content } });
const shape = () => ({ type: 'api-request-shape', shapeHash: 'shape1', shape: { system: [{ type: 'text', text: 'You are an agent' }], tools: [{ name: 'Bash', description: 'run', input_schema: {} }, { name: 'Read' }] } });
const usage = (input: number, cr: number, cw: number, out: number) => ({ input_tokens: input, cache_read_input_tokens: cr, cache_creation_input_tokens: cw, output_tokens: out });
const asst = (s: number, msgId: string, ref: string | undefined, content: unknown[], extra: { usage?: object; stop?: string | null; model?: string } = {}) => ({
  type: 'assistant', timestamp: ts(s), requestRef: ref, message: { id: msgId, role: 'assistant', model: extra.model ?? 'claude-opus-5-5', content, usage: extra.usage ?? usage(5, 1000, 200, 50), stop_reason: extra.stop ?? null },
});
const toolUse = (id: string, name = 'Bash', input: object = { command: 'ls' }) => ({ type: 'tool_use', id, name, input });
const toolResult = (id: string, text: string) => ({ type: 'tool_result', tool_use_id: id, content: text });
const userRec = (s: number, content: unknown) => ({ type: 'user', timestamp: ts(s), message: { role: 'user', content } });
const write = (file: string, lines: unknown[]) => fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

/** A three-call agent: call 1 (prompt + a stored system message), call 2 (tool result), call 3 (typed text stored as a blob). */
function threeCalls(file: string) {
  write(file, [
    userRec(0, 'the prompt'),
    shape(),
    blob('h-prompt', 'user', [{ type: 'text', text: '<system-reminder>ctx</system-reminder>' }, { type: 'text', text: 'the prompt' }]),
    blob('h-sys1', 'system', [{ type: 'text', text: 'deferred tools list' }]),
    req('r1', 1, 0, ['h-prompt', 'h-sys1']),
    asst(2, 'msg_a', 'r1', [{ type: 'thinking', thinking: 'let me look' }], { usage: usage(10, 0, 3000, 40) }),
    asst(2.5, 'msg_a', 'r1', [toolUse('toolu_1', 'Bash', { command: 'ls -la' })], { usage: usage(10, 0, 3000, 40), stop: 'tool_use' }),
    userRec(4, [toolResult('toolu_1', 'file1\nfile2')]),
    req('r2', 5, 2, ['t-asst-1', 't-user-1']),
    asst(7, 'msg_b', 'r2', [{ type: 'text', text: 'done: **two files**' }], { usage: usage(2, 3000, 100, 20), stop: 'end_turn' }),
    blob('h-typed', 'user', [{ type: 'text', text: 'now the second question' }]),
    req('r3', 10, 5, ['t-asst-2', 'h-typed']),
    asst(12, 'msg_c', 'r3', [{ type: 'text', text: 'cut off' }], { usage: usage(2, 500, 20000, 4000), stop: 'max_tokens' }),
  ]);
}

test('RequestsReader: lists calls with settings, tokens, cost, duration, flags and pairs each response with its request', () => {
  const dir = tmp();
  const f = path.join(dir, 'agent-a1.jsonl');
  threeCalls(f);
  const v = readAllRequests(f);
  assert.equal(v.total, 3);
  assert.deepEqual(v.rows.map((r) => r.n), [3, 2, 1], 'newest first');
  const [r3, r2, r1] = v.rows;
  // settings
  assert.equal(r1.settings.model, 'claude-opus-5-5');
  assert.deepEqual(r1.settings.betas, ['b1', 'b2']);
  assert.equal(r1.settings.maxTokens, 64000);
  assert.equal(r1.settings.effort, 'high');
  assert.equal(r1.settings.thinking, 'adaptive (summarized)');
  assert.deepEqual(r1.settings.contextEdits, ['{"type":"clear_thinking_20251015","keep":"all"}']);
  assert.deepEqual(r1.settings.cacheBreakpoints, ['system[0] (ephemeral)', 'messages[1].content[0] (ephemeral, 1h)']);
  assert.equal(r1.querySource, 'agent:builtin:Explore');
  // pairing: by requestRef, the several records of one message are one response
  assert.equal(r1.response?.messageId, 'msg_a');
  assert.deepEqual(r1.response?.blocks.map((b) => b.kind), ['thinking', 'tool_use']);
  assert.equal(r1.response?.blocks[1].name, 'Bash');
  assert.equal(r1.response?.blocks[1].text, 'ls -la');
  assert.equal(r1.response?.stopReason, 'tool_use');
  assert.equal(r2.response?.messageId, 'msg_b');
  assert.equal(r3.response?.messageId, 'msg_c');
  // tokens and cost per call: the same pricing as the agent accumulator
  assert.deepEqual(r1.response?.tokens, { input: 10, cacheRead: 0, cacheWrite: 3000, output: 40, thinking: 0 });
  const expected = messageCost(toUsageRecord('claude-opus-5-5', usage(10, 0, 3000, 40)), DEFAULT_PRICES).parts;
  assert.ok(Math.abs(r1.response!.usd! - (expected.input + expected.cacheRead + expected.cacheWrite + expected.output)) < 1e-12);
  assert.ok(r1.response!.usd! > 0);
  // duration: request -> last record of the response
  assert.equal(r1.response?.durationMs, 1500);
  assert.equal(r2.response?.durationMs, 2000);
  // flags: cache miss on a big write that is not the first call, and a stop reason that is not normal
  assert.deepEqual(r1.flags, [], 'the first call always writes the cache: not a miss');
  assert.deepEqual(r2.flags, []);
  assert.ok(20000 >= CACHE_MISS_MIN_WRITE);
  assert.deepEqual(r3.flags, ['max_tokens', 'cache miss']);
  // summary
  assert.equal(v.summary.calls, 3);
  assert.equal(v.summary.tokens.input, 14);
  assert.equal(v.summary.tokens.cacheRead, 3500);
  assert.equal(v.summary.tokens.cacheWrite, 23100);
  assert.equal(v.summary.tokens.output, 4060);
  assert.deepEqual(v.summary.models, [{ model: 'claude-opus-5-5', calls: 3 }]);
  assert.ok(Math.abs(v.summary.cacheHitRate! - 3500 / (14 + 3500 + 23100)) < 1e-12);
  assert.ok(v.summary.usd > r1.response!.usd!);
  assert.equal(v.summary.unpricedTokens, 0);
  fs.rmSync(dir, { recursive: true });
});

test('RequestsReader: the messages a request added come from stored bodies and the records in between, in order', () => {
  const dir = tmp();
  const f = path.join(dir, 'agent-a1.jsonl');
  threeCalls(f);
  const [r3, r2, r1] = readAllRequests(f).rows;
  // call 1: two stored bodies
  assert.deepEqual(r1.added.map((m) => [m.role, m.source]), [['user', 'blob'], ['system', 'blob']]);
  assert.equal(r1.added[0].blocks[1].text, 'the prompt');
  assert.equal(r1.addedNote, undefined);
  // call 2: the previous response (assistant) and the tool results that answered it come from the transcript records
  assert.deepEqual(r2.added.map((m) => [m.role, m.source]), [['assistant', 'transcript'], ['user', 'transcript']]);
  assert.deepEqual(r2.added[0].blocks.map((b) => b.kind), ['thinking', 'tool_use']);
  assert.equal(r2.added[1].blocks[0].kind, 'tool_result');
  assert.equal(r2.added[1].blocks[0].toolId, 'toolu_1');
  assert.equal(r2.added[1].blocks[0].text, 'file1\nfile2');
  assert.equal(r2.settings.keep, 2);
  assert.equal(r2.settings.added, 2);
  assert.equal(r2.settings.messages, 4);
  // call 3: the assistant message from the records, the typed text from its blob
  assert.deepEqual(r3.added.map((m) => [m.role, m.source]), [['assistant', 'transcript'], ['user', 'blob']]);
  assert.equal(r3.added[0].blocks[0].text, 'done: **two files**');
  assert.equal(r3.added[1].blocks[0].text, 'now the second question');
  assert.equal(r3.settings.rewritten, undefined, 'keep 5 is all of what the previous request carried plus its response');
  fs.rmSync(dir, { recursive: true });
});

test('RequestsReader: a stored assistant body is not also matched with its record, and mismatched counts are reported, not guessed', () => {
  const dir = tmp();
  const f = path.join(dir, 'agent-a1.jsonl');
  write(f, [
    blob('h1', 'user', [{ type: 'text', text: 'hello' }]),
    req('r1', 1, 0, ['h1']),
    asst(2, 'msg_a', 'r1', [{ type: 'thinking', thinking: 'hmm' }, toolUse('toolu_1')], { stop: 'tool_use' }),
    userRec(3, [toolResult('toolu_1', 'out')]),
    // the assistant message was stored as a blob too (as seen for some requests), the tool result is only in the records
    blob('h-asst', 'assistant', [{ type: 'thinking', thinking: 'hmm' }, toolUse('toolu_1')]),
    req('r2', 4, 1, ['h-asst', 'x-user']),
    asst(5, 'msg_b', 'r2', [{ type: 'text', text: 'ok' }], { stop: 'end_turn' }),
    userRec(6, [toolResult('toolu_9', 'stray 1')]),
    userRec(7, 'stray 2'), // merges with the previous user record: still one message
    // two open slots, but the records between give one user message and one assistant message plus one extra user turn
    req('r3', 8, 3, ['y1', 'y2', 'y3']),
  ]);
  const [r3, r2] = readAllRequests(f).rows;
  assert.deepEqual(r2.added.map((m) => [m.role, m.source]), [['assistant', 'blob'], ['user', 'transcript']], 'the record of the stored assistant message is left out');
  assert.equal(r2.added[1].blocks[0].text, 'out');
  assert.equal(r2.addedNote, undefined);
  // r3: three open slots, records since r2: msg_b (assistant) and one merged user message = 2
  assert.deepEqual(r3.added.map((m) => m.source), ['unresolved', 'unresolved', 'unresolved']);
  assert.match(r3.addedNote!, /3 of the messages this request added have no stored body, and 2 matching records/);
  fs.rmSync(dir, { recursive: true });
});

test('RequestsReader: base chains, rewritten history, requests without a response, older transcripts without requestRef', () => {
  const dir = tmp();
  const f = path.join(dir, 'agent-a1.jsonl');
  write(f, [
    blob('h1', 'user', [{ type: 'text', text: 'start' }]),
    req('r1', 1, 0, ['h1']),
    // no response at all for r1 (aborted), then a retry
    blob('h1b', 'user', [{ type: 'text', text: 'again' }]),
    req('r2', 3, 0, ['h1b'], { base: 'r1' }),
    asst(4, 'msg_x', undefined, [{ type: 'text', text: 'no ref on this record' }], { stop: 'end_turn' }),
    // a compaction: keeps 1 of the 7 messages the previous one carried... r3 carried 1 message, so build a larger one first
    blob('h2', 'user', [{ type: 'text', text: 'q2' }]),
    blob('h3', 'user', [{ type: 'text', text: 'q3' }]),
    req('r3', 6, 1, ['h2', 'h3'], { base: 'r2' }),
    req('r4', 7, 0, ['h1'], { base: 'r3' }),
  ]);
  const v = readAllRequests(f);
  const [r4, r3, r2, r1] = v.rows;
  assert.equal(r1.response, undefined);
  assert.ok(r1.flags.includes('no response'));
  assert.equal(r2.response?.messageId, 'msg_x', 'without requestRef a response goes to the latest request that has none');
  assert.equal(r2.response?.durationMs, 1000);
  assert.equal(r4.settings.rewritten, true, 'it keeps 0 messages where the previous request carried 3');
  assert.ok(r4.flags.includes('history rewritten'));
  assert.equal(r3.settings.rewritten, undefined);
  assert.equal(v.summary.noResponse, 3);
  fs.rmSync(dir, { recursive: true });
});

test('RequestsReader: system prompt and tool definitions come from the shape record, by shape hash', () => {
  const dir = tmp();
  const f = path.join(dir, 'agent-a1.jsonl');
  threeCalls(f);
  const v = readAllRequests(f);
  assert.equal(v.shapes.length, 1);
  assert.equal(v.shapes[0].hash, 'shape1');
  assert.deepEqual(v.shapes[0].system, [{ text: 'You are an agent', chars: 16 }]);
  assert.deepEqual(v.shapes[0].tools.map((t) => t.name), ['Bash', 'Read']);
  // a request whose shape record is not in the file: no shape is claimed
  write(f, [blob('h', 'user', [{ type: 'text', text: 'x' }]), req('r1', 1, 0, ['h'], { shapeHash: 'missing' })]);
  const w = readAllRequests(f);
  assert.equal(w.shapes.length, 0);
  assert.equal(w.rows[0].settings.shapeHash, 'missing');
  fs.rmSync(dir, { recursive: true });
});

test('RequestsReader: strings are clipped with a marker, blocks and rows are capped, memory stays bounded', () => {
  const dir = tmp();
  const f = path.join(dir, 'agent-a1.jsonl');
  const long = 'z'.repeat(50_000);
  write(f, [
    blob('h1', 'user', [{ type: 'text', text: long }, ...Array.from({ length: 40 }, (_, i) => ({ type: 'text', text: `b${i}` }))]),
    req('r1', 1, 0, ['h1']),
    asst(2, 'msg_a', 'r1', [{ type: 'text', text: long }, toolUse('toolu_1', 'Write', { content: long })], { stop: 'end_turn' }),
  ]);
  const [row] = readAllRequests(f).rows;
  const b0 = row.added[0].blocks[0];
  assert.equal(b0.truncated, true);
  assert.ok(b0.text!.length < 7000 && /truncated\)$/.test(b0.text!), 'ends with the marker');
  assert.equal(row.added[0].blocks.length, 24);
  assert.equal(row.added[0].moreBlocks, 17, 'the blocks left out are counted');
  assert.equal(row.response!.blocks[0].truncated, true);
  assert.equal(row.response!.blocks[1].truncated, true, 'tool input too');
  assert.ok(JSON.stringify(row).length < 60_000);
  // toBlocks on its own
  assert.deepEqual(toBlocks('hi', 5, 10), { blocks: [{ kind: 'text', text: 'hi' }], more: 0 });
  assert.deepEqual(toBlocks(42, 5, 10), { blocks: [], more: 0 });
  assert.equal(toBlocks([{ type: 'image' }, { type: 'weird' }, null, 'str'], 9, 9).blocks.length, 3);
  assert.equal(toBlocks([{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'text', text: 'a' }, { type: 'image' }], is_error: true }], 5, 100).blocks[0].text, 'a\n[image]');
  // row cap: older rows drop out of the list but stay in the summary
  const lines: unknown[] = [];
  for (let i = 0; i < 30; i++) {
    lines.push(blob(`h${i}`, 'user', [{ type: 'text', text: `m${i}` }]), req(`r${i}`, i, 0, [`h${i}`]), asst(i + 0.5, `msg_${i}`, `r${i}`, [{ type: 'text', text: 'x' }], { usage: usage(1, 0, 0, 1), stop: 'end_turn' }));
  }
  write(f, lines);
  const r = new RequestsReader(f, DEFAULT_PRICES, { maxRows: 10 });
  while (r.step() && r.loading);
  const v = r.view(500);
  assert.equal(v.rows.length, 10);
  assert.equal(v.rows[0].n, 30, 'the newest are kept');
  assert.equal(v.total, 30);
  assert.equal(v.olderUnlisted, 20);
  assert.equal(v.summary.calls, 30, 'the summary still counts them all');
  assert.equal(v.summary.tokens.output, 30);
  assert.equal(r.view(3).rows.length, 3, 'the page size');
  assert.equal(v.maxRows, 10);
  fs.rmSync(dir, { recursive: true });
});

test('RequestsReader: unpriced models are counted apart, repricing applies, no usage means no tokens', () => {
  const dir = tmp();
  const f = path.join(dir, 'agent-a1.jsonl');
  write(f, [
    blob('h1', 'user', [{ type: 'text', text: 'x' }]),
    req('r1', 1, 0, ['h1'], { params: params({ model: 'my-gateway-model' }) }),
    asst(2, 'msg_a', 'r1', [{ type: 'text', text: 'y' }], { model: 'my-gateway-model', usage: usage(100, 0, 0, 10), stop: 'end_turn' }),
    blob('h2', 'user', [{ type: 'text', text: 'x' }]),
    req('r2', 3, 2, ['h2']),
    { type: 'assistant', timestamp: ts(4), requestRef: 'r2', message: { id: 'msg_b', content: [{ type: 'text', text: 'no usage' }] } },
  ]);
  const r = new RequestsReader(f);
  while (r.step() && r.loading);
  let v = r.view(10);
  const [r2, r1] = v.rows;
  assert.equal(r1.response?.usd, undefined, 'no price');
  assert.equal(v.summary.unpricedTokens, 110);
  assert.equal(v.summary.usd, 0);
  assert.equal(r2.response?.tokens.input, 0);
  assert.equal(r2.model, 'claude-opus-5-5', 'falls back to the request model');
  r.reprice(buildPriceTable(DEFAULT_PRICES, { 'my-gateway-model': { input: 1000, output: 2000 } }).table);
  v = r.view(10);
  assert.ok(Math.abs(v.rows[1].response!.usd! - (100 * 1000 + 10 * 2000) / 1e6) < 1e-12);
  assert.equal(v.summary.unpricedTokens, 0);
  fs.rmSync(dir, { recursive: true });
});

test('RequestsReader: reads in budgeted steps, follows appended records, reads only the last window of a big file', () => {
  const dir = tmp();
  const f = path.join(dir, 'agent-a1.jsonl');
  const lines: unknown[] = [];
  for (let i = 0; i < 20; i++) lines.push(blob(`h${i}`, 'user', [{ type: 'text', text: 'p'.repeat(300) }]), req(`r${i}`, i, 0, [`h${i}`]), asst(i + 0.5, `m${i}`, `r${i}`, [{ type: 'text', text: 'x' }], { stop: 'end_turn' }));
  write(f, lines);
  const size = fs.statSync(f).size;
  // small steps: several reads, the view fills in as they go
  const r = new RequestsReader(f, DEFAULT_PRICES, { stepBytes: 4096 });
  r.step();
  assert.equal(r.loading, true);
  assert.ok(r.view(100).rows.length < 20);
  let steps = 1;
  while (r.loading) {
    r.step();
    steps++;
  }
  assert.ok(steps > 3);
  assert.equal(r.view(100).total, 20);
  assert.equal(r.view(100).loading, false);
  // appended records are picked up
  fs.appendFileSync(f, JSON.stringify(blob('hz', 'user', [{ type: 'text', text: 'new' }])) + '\n' + JSON.stringify(req('rz', 99, 0, ['hz'])) + '\n');
  r.step();
  assert.equal(r.view(100).total, 21);
  assert.equal(r.view(1).rows[0].id, 'rz');
  assert.equal(r.view(1).rows[0].response, undefined, 'not answered yet');
  // a window: only the end of the file is read, and the view says so
  const w = new RequestsReader(f, DEFAULT_PRICES, { windowBytes: Math.floor(size / 2) });
  while (w.step() && w.loading);
  const wv = w.view(100);
  assert.ok(wv.total > 0 && wv.total < 21);
  assert.ok(wv.skippedBytes > 0 && wv.skippedBytes < size);
  assert.ok(wv.fileBytes >= size);
  // the first request read has no earlier records to match: tail slots with no stored body are unresolved, not guessed
  assert.equal(readAllRequests(f).skippedBytes, 0);
  // a truncated/replaced file starts over
  write(f, [blob('n1', 'user', [{ type: 'text', text: 'fresh' }]), req('rn', 1, 0, ['n1'])]);
  r.step();
  assert.equal(r.view(100).total, 1);
  assert.equal(r.view(1).rows[0].id, 'rn');
  // a missing file is reported
  fs.rmSync(f);
  r.step();
  assert.match(r.view(1).error!, /gone/);
  fs.rmSync(dir, { recursive: true });
});

test('RequestsReader: records that do not look right are skipped; the raw prefilter ignores everything else', () => {
  const dir = tmp();
  const f = path.join(dir, 'agent-a1.jsonl');
  fs.writeFileSync(
    f,
    [
      '{"type":"api-request"}', // no id
      '{"type":"api-request","id":5}',
      'not json',
      JSON.stringify({ type: 'api-request', id: 'ok', tail: 'nope', keep: -3, params: 'x', cacheControl: [1, { path: 'x' }, { path: ['a', 0] }] }),
      JSON.stringify({ type: 'api-request-blob', hash: 7 }),
      JSON.stringify({ type: 'api-request-shape', shapeHash: 'h', shape: 5 }),
      JSON.stringify({ type: 'attachment', attachment: { type: 'date' } }),
      JSON.stringify({ type: 'assistant', message: 'str' }),
      JSON.stringify({ type: 'user', message: null }),
      '',
    ].join('\n'),
  );
  const v = readAllRequests(f);
  assert.equal(v.rows.length, 1);
  assert.equal(v.rows[0].id, 'ok');
  assert.deepEqual(v.rows[0].settings.cacheBreakpoints, ['a[0]']);
  assert.equal(v.rows[0].settings.keep, undefined);
  // JsonlTail prefilter keeps the other records unparsed
  const t = new JsonlTail(f, { prefilter: ['"type":"api-request'] });
  assert.equal(t.readNew().entries.length, 5, 'only the five api-request* lines that are valid JSON are parsed; the others are never decoded');
  fs.rmSync(dir, { recursive: true });
});

test('signature, describeBreakpoint, parseRequestLimit and the message validators', () => {
  assert.equal(signature('assistant', [{ kind: 'thinking', text: 'abc' }, { kind: 'tool_use', toolId: 't1', text: '' }]), 'assistant|t1');
  assert.equal(signature('user', [{ kind: 'text', text: 'hello' }]), 'user|hello');
  assert.equal(signature('user', []), '');
  assert.equal(describeBreakpoint({ path: ['system', 1], value: { type: 'ephemeral' } }), 'system[1] (ephemeral)');
  assert.equal(describeBreakpoint({ path: 'x' }), '');
  assert.equal(parseRequestLimit(undefined), REQUEST_PAGE_ROWS);
  assert.equal(parseRequestLimit('50'), REQUEST_PAGE_ROWS);
  assert.equal(parseRequestLimit(NaN), REQUEST_PAGE_ROWS);
  assert.equal(parseRequestLimit(-10), REQUEST_PAGE_ROWS);
  assert.equal(parseRequestLimit(60.7), 60);
  assert.equal(parseRequestLimit(1e9), MAX_REQUEST_ROWS);
  // the agent reference the host resolves for selectRequests is validated like every other agent message
  assert.equal(parseAgentRef(null), undefined);
  assert.equal(parseAgentRef({ scope: 'session', sessionId: '../etc', agentId: 'a1' }), undefined);
  assert.equal(parseAgentRef({ scope: 'session', sessionId: SID, agentId: '../../x' }), undefined);
  assert.equal(parseAgentRef({ scope: 'run', runId: 'nope', agentKey: 'k' }), undefined);
  assert.deepEqual(parseAgentRef({ scope: 'session', sessionId: SID, agentId: 'a0123456789abcdef' }), { scope: 'session', sessionId: SID, agentId: 'a0123456789abcdef' });
  assert.equal(parseAgentRef('x'), undefined);
});
