import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { AgentAccumulator } from '../src/data/agent';
import { CostAccumulator, toUsageRecord, type UsageRecord } from '../src/data/cost';
import { JsonlTail } from '../src/data/jsonl';
import { WorkflowStore } from '../src/data/store';
import { fmtCost, fmtCostShort, fmtCount, plural } from '../src/shared/format';
import { DEFAULT_PRICES, buildPriceTable, messageCost, normalizeModelId, sumCosts, sumParts } from '../src/shared/pricing';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wflens-cost-'));
const approx = (actual: number, expected: number, msg?: string) => assert.ok(Math.abs(actual - expected) < 1e-9, `${msg ?? ''} expected ${expected}, got ${actual}`);
const rec = (p: Partial<UsageRecord>): UsageRecord => ({ input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, thinking: 0, webSearches: 0, ...p });
const usd = (p: Partial<UsageRecord>, table = DEFAULT_PRICES) => sumParts(messageCost(rec(p), table).parts);

test('pricing: reproduces Claude Code cost-state totals', () => {
  // Token counts of two `cost-state` modelUsage entries and the costUSD Claude Code reported.
  approx(usd({ model: 'claude-opus-5-5', input: 2768, output: 3773, cacheRead: 692296, cacheWrite5m: 1064, cacheWrite1h: 37754 }), 0.5323432, 'opus-5-5');
  approx(usd({ model: 'claude-sonnet-5[1m]', input: 1712, output: 88, cacheRead: 373888, cacheWrite5m: 0, cacheWrite1h: 263191 }), 1.1318456, 'sonnet-5[1m]');
});

test('pricing: model id normalization and exact matching', () => {
  const cases: Array<[unknown, string | undefined]> = [
    ['claude-sonnet-5[1m]', 'claude-sonnet-5'],
    ['us.anthropic.claude-opus-4-5-20251101-v1:0', 'claude-opus-4-5'],
    ['anthropic.claude-haiku-4-5-20251001-v1:0', 'claude-haiku-4-5'],
    ['global.anthropic.claude-sonnet-4-6', 'claude-sonnet-4-6'],
    ['claude-opus-4-5@20251101', 'claude-opus-4-5'],
    ['claude-opus-4-1-20250805', 'claude-opus-4-1'],
    ['Claude-Opus-5-5', 'claude-opus-5-5'],
    ['claude-opus-4-8', 'claude-opus-4-8'],
    ['<synthetic>', undefined],
    ['', undefined],
    [42, undefined],
    [undefined, undefined],
  ];
  for (const [id, want] of cases) assert.equal(normalizeModelId(id), want, String(id));
  // claude-opus-4 must not price claude-opus-4-8 (or an unknown claude-opus-4-9) by prefix.
  approx(usd({ model: 'claude-opus-4', input: 1e6 }), 15);
  approx(usd({ model: 'claude-opus-4-8', input: 1e6 }), 5);
  assert.equal(messageCost(rec({ model: 'claude-opus-4-9', input: 1e6 }), DEFAULT_PRICES).priced, false);
  assert.equal(messageCost(rec({ model: '<synthetic>', input: 1 }), DEFAULT_PRICES).priced, false);
});

test('pricing: Haiku 5.5 long-prompt tier, fast mode, US-only inference, web search', () => {
  approx(usd({ model: 'claude-haiku-5-5', input: 100_000, output: 1000 }), 0.0105, 'at the threshold: standard tier');
  approx(usd({ model: 'claude-haiku-5-5', input: 100_001, output: 1000 }), 0.0525005, 'over the threshold');
  approx(usd({ model: 'claude-haiku-5-5', input: 1, cacheRead: 100_000 }), 0.0050005, 'cache reads count toward the prompt');
  approx(usd({ model: 'claude-opus-5-5', input: 1e6, output: 1e6 }), 24);
  approx(usd({ model: 'claude-opus-5-5', input: 1e6, output: 1e6, speed: 'fast' }), 48, 'fast');
  approx(usd({ model: 'claude-opus-5-5', input: 1e6, output: 1e6, geo: 'us' }), 26.4, 'us geo');
  approx(usd({ model: 'claude-opus-5-5', input: 1e6, output: 1e6, geo: 'global' }), 24, 'global geo');
  approx(usd({ model: 'claude-opus-5-5', input: 1e6, output: 1e6, speed: 'fast', geo: 'us' }), 52.8, 'fast + us');
  approx(usd({ model: 'claude-fable-5-2', input: 1e6, output: 1e6, speed: 'fast' }), 96, 'fable 5.2 fast: $16 / $80');
  approx(usd({ model: 'claude-sonnet-5-5', input: 1e6, output: 1e6, speed: 'fast' }), 12, 'no fast pricing: standard rates');
  const ws = messageCost(rec({ model: 'claude-unknown-1', webSearches: 3 }), DEFAULT_PRICES);
  assert.equal(ws.priced, false);
  approx(ws.parts.webSearch, 0.03, 'web search is priced even for an unknown model');
});

test('pricing: usage record extraction', () => {
  const r1 = toUsageRecord('m', { input_tokens: 5, cache_read_input_tokens: 7, cache_creation_input_tokens: 100, output_tokens: 9 });
  assert.equal(r1.cacheWrite5m, 100, 'no split: the whole write is 5m');
  assert.equal(r1.cacheWrite1h, 0);
  const r2 = toUsageRecord('m', {
    cache_creation_input_tokens: 100,
    cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 60 },
    output_tokens_details: { thinking_tokens: 4 },
    server_tool_use: { web_search_requests: 2 },
    speed: 'Fast',
    inference_geo: 'US',
  });
  assert.deepEqual([r2.cacheWrite5m, r2.cacheWrite1h, r2.thinking, r2.webSearches, r2.speed, r2.geo], [40, 60, 4, 2, 'fast', 'us']);
  const r3 = toUsageRecord(undefined, { input_tokens: -3, output_tokens: NaN, cache_read_input_tokens: '12' });
  assert.deepEqual([r3.input, r3.output, r3.cacheRead], [0, 0, 0]);
  assert.equal(toUsageRecord(undefined, null).input, 0);
});

test('pricing: settings overrides merge, derive and validate', () => {
  const { table, warnings } = buildPriceTable(DEFAULT_PRICES, {
    'claude-opus-5-5': { output: 30 },
    'claude-opus-5': { input: 10 },
    'my-model': { input: 1, output: 2 },
    'my-model-2': { input: 1 },
    'claude-haiku-5-5': null,
    'claude-sonnet-5[1m]': { output: 11 },
    bad1: 'cheap',
    bad2: { input: -1, output: 1 },
    bad3: { input: 1, output: 1, bogus: 3 },
  });
  assert.deepEqual(table['claude-opus-5-5'], { ...DEFAULT_PRICES['claude-opus-5-5'], output: 30 }, 'partial override keeps the other defaults');
  assert.equal(table['claude-opus-5'].fast, 2);
  assert.deepEqual([table['claude-opus-5'].cacheRead, table['claude-opus-5'].cacheWrite5m, table['claude-opus-5'].cacheWrite1h, table['claude-opus-5'].output], [1, 12.5, 20, 25]);
  assert.deepEqual(table['my-model'], { input: 1, output: 2, cacheRead: 0.1, cacheWrite5m: 1.25, cacheWrite1h: 2 });
  assert.equal(table['my-model-2'], undefined);
  assert.equal(table['claude-haiku-5-5'], undefined, 'null removes a model');
  assert.equal(table['claude-sonnet-5'].output, 11, 'keys are normalized');
  for (const k of ['bad1', 'bad2', 'bad3']) assert.equal(table[k], undefined);
  assert.equal(warnings.length, 4, warnings.join('\n'));
  assert.equal(DEFAULT_PRICES['claude-opus-5-5'].output, 20, 'defaults are not mutated');
  // Long tier survives an output-only override but not a custom input rate.
  assert.ok(buildPriceTable(DEFAULT_PRICES, { 'claude-haiku-5-5': { output: 1 } }).table['claude-haiku-5-5'].long);
  assert.equal(buildPriceTable(DEFAULT_PRICES, { 'claude-haiku-5-5': { input: 1 } }).table['claude-haiku-5-5'].long, undefined);
  assert.equal(buildPriceTable(DEFAULT_PRICES, 'abc').warnings.length, 1);
  assert.deepEqual(buildPriceTable(DEFAULT_PRICES, undefined), { table: DEFAULT_PRICES, warnings: [] });
});

test('CostAccumulator: dedupes by message id (latest wins), counts anonymous messages, reprices', () => {
  const acc = new CostAccumulator();
  acc.add('m1', rec({ model: 'claude-opus-5-5', output: 100 }));
  acc.add('m1', rec({ model: 'claude-opus-5-5', output: 100 })); // repeated entry
  acc.add('m1', rec({ model: 'claude-opus-5-5', output: 300 })); // a later entry of the same response
  acc.add(undefined, rec({ model: 'claude-opus-5-5', output: 10 }));
  acc.add(undefined, rec({ model: 'claude-opus-5-5', output: 10 }));
  acc.add('m2', rec({ model: 'claude-unknown-1', input: 500 }));
  acc.add('m3', rec({ model: '<synthetic>' })); // empty: ignored
  const e = acc.estimate();
  assert.equal(acc.tokens.output, 320);
  approx(e.usd, (320 * 20) / 1e6);
  approx(e.parts.output, e.usd);
  assert.equal(e.unpricedTokens, 500);
  assert.deepEqual(
    e.byModel.map((m) => [m.model, m.usd === undefined ? 'unpriced' : 'priced']),
    [
      ['claude-opus-5-5', 'priced'],
      ['claude-unknown-1', 'unpriced'],
    ],
  );
  acc.add('m2', rec({ model: 'claude-unknown-1' })); // replaced by an empty record: removed
  assert.equal(acc.estimate().unpricedTokens, 0);
  acc.reprice(buildPriceTable(DEFAULT_PRICES, { 'claude-opus-5-5': { output: 40 } }).table);
  approx(acc.estimate().usd, (320 * 40) / 1e6);
});

test('AgentAccumulator: per-message model with fallback to the last one seen', () => {
  const acc = new AgentAccumulator();
  const msg = (id: string, model: string | undefined, input: number) => ({ type: 'assistant', message: { id, model, usage: { input_tokens: input }, content: [] } });
  acc.ingest(msg('a', 'claude-opus-5-5', 1000));
  acc.ingest(msg('b', 'claude-sonnet-5-5', 3000));
  acc.ingest(msg('c', undefined, 2000)); // no model: billed as the last seen one
  acc.ingest(msg('d', '<synthetic>', 0));
  const e = acc.costEstimate;
  assert.equal(acc.model, 'claude-sonnet-5-5');
  assert.deepEqual(
    e.byModel.map((m) => [m.model, m.tokens.input]),
    [
      ['claude-sonnet-5-5', 5000],
      ['claude-opus-5-5', 1000],
    ],
  );
  approx(e.usd, (1000 * 4 + 5000 * 2) / 1e6);
  assert.equal(acc.tokens.input, 6000);
});

function writeRun(root: string, agents: Record<string, object[]>) {
  const session = path.join(root, 'proj', 'c0570000-0000-4000-8000-000000000001'); // a session id
  const runId = 'wf_cost-run1';
  const runDir = path.join(session, 'subagents', 'workflows', runId);
  fs.mkdirSync(runDir, { recursive: true });
  const journal = [{ type: 'launched' }, ...Object.keys(agents).map((id, i) => ({ type: 'started', key: `k${i}`, agentId: id, label: id }))];
  fs.writeFileSync(path.join(runDir, 'journal.jsonl'), journal.map((e) => JSON.stringify(e)).join('\n') + '\n');
  for (const [id, entries] of Object.entries(agents)) fs.writeFileSync(path.join(runDir, `agent-${id}.jsonl`), entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return runId;
}

test('WorkflowStore: run cost is the sum of its agents; pricing changes reprice in place; snapshot cache', () => {
  const root = tmp();
  const at = new Date().toISOString();
  const runId = writeRun(root, {
    a1: [{ type: 'assistant', timestamp: at, message: { id: 'x1', model: 'claude-opus-5-5', usage: { input_tokens: 1000, output_tokens: 100 }, content: [] } }],
    a2: [
      { type: 'assistant', timestamp: at, message: { id: 'y1', model: 'claude-haiku-5-5', usage: { input_tokens: 2000, output_tokens: 10 }, content: [] } },
      { type: 'assistant', timestamp: at, message: { id: 'y2', model: 'claude-opus-5-5', usage: { input_tokens: 10 }, content: [] } },
    ],
  });
  const store = new WorkflowStore({ projectsDir: root, projects: ['proj'], historyDays: 30 });
  store.refresh();
  const s1 = store.getSnapshot();
  assert.equal(store.getSnapshot(), s1, 'cached while nothing changed');
  assert.equal(store.refresh(), false);
  assert.equal(store.getSnapshot(), s1, 'still cached after a no-op refresh');
  const run = store.getRun(runId)!;
  const [x, y] = run.agents;
  approx(x.cost.usd, (1000 * 4 + 100 * 20) / 1e6);
  approx(y.cost.usd, (2000 * 0.1 + 10 * 0.5 + 10 * 4) / 1e6);
  approx(run.totals.cost.usd, x.cost.usd + y.cost.usd);
  assert.deepEqual(
    run.totals.cost.byModel.map((m) => [m.model, m.tokens.input]),
    [
      ['claude-opus-5-5', 1010],
      ['claude-haiku-5-5', 2000],
    ],
  );
  approx(sumCosts(run.agents.map((a) => a.cost)).usd, run.totals.cost.usd);
  assert.equal(store.getAgentDetail({ scope: 'run', runId, agentKey: 'k0' })!.cost.usd, x.cost.usd);
  assert.equal(store.getAgentDetail({ scope: 'session', sessionId: '00000000-0000-0000-0000-000000000000', agentId: 'abcdef' }), null);

  // Unchanged options: nothing to do. Pricing only: reprice without reloading.
  assert.equal(store.setOptions({ historyDays: 30 }), false);
  assert.equal(store.setOptions({ pricing: buildPriceTable(DEFAULT_PRICES, { 'claude-opus-5-5': { input: 0, output: 0 } }).table }), true);
  const after = store.getRun(runId)!;
  assert.notEqual(store.getSnapshot(), s1);
  approx(after.agents[0].cost.usd, 0);
  approx(after.totals.cost.usd, (2000 * 0.1 + 10 * 0.5) / 1e6);
  store.dispose();
});

test('JsonlTail: multibyte characters across chunk boundaries', () => {
  const f = path.join(tmp(), 'mb.jsonl');
  const s = 'aé€😀'.repeat(400); // 10 bytes per repeat: many characters straddle 1 KB chunk boundaries
  const lines = [{ s }, { s: s.slice(3) }, { s: `x${s}` }];
  fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const t = new JsonlTail(f, { maxChunk: 1024 });
  assert.deepEqual(t.readNew().entries, lines);
});

test('JsonlTail: prefilters, byte budget, CRLF, unterminated tail', () => {
  const dir = tmp();
  const f = path.join(dir, 'p.jsonl');
  fs.writeFileSync(f, '{"type":"a","usage":1}\r\n{"type":"b"}\n{"type":"c","usage":2}\n');
  assert.deepEqual(new JsonlTail(f, { prefilter: ['"usage"'] }).readNew().entries, [
    { type: 'a', usage: 1 },
    { type: 'c', usage: 2 },
  ]);
  assert.deepEqual(new JsonlTail(f, { prefilter: (l) => l.includes('"b"') }).readNew().entries, [{ type: 'b' }]);

  // A rejected, unterminated last line stays buffered: the matching part may still be on its way.
  const g = path.join(dir, 'tail.jsonl');
  fs.writeFileSync(g, '{"type":"x","m":{}}');
  const tg = new JsonlTail(g, { prefilter: ['"usage"'] });
  assert.deepEqual(tg.readNew().entries, []);
  fs.writeFileSync(g, '{"type":"x","m":{"a":1}'); // a line being written that happens to end with '}'
  const tg2 = new JsonlTail(g, { prefilter: ['"usage"'] });
  assert.deepEqual(tg2.readNew().entries, []);
  fs.appendFileSync(g, ',"usage":5}\n{"type":"y","usage":3}');
  assert.deepEqual(tg2.readNew().entries, [
    { type: 'x', m: { a: 1 }, usage: 5 },
    { type: 'y', usage: 3 },
  ], 'the buffered line completes; a complete unterminated object is parsed');

  const h = path.join(dir, 'big.jsonl');
  const rows = Array.from({ length: 10 }, (_, i) => ({ i, pad: 'p'.repeat(80) }));
  fs.writeFileSync(h, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const th = new JsonlTail(h, { maxChunk: 1024 });
  const got: unknown[] = [];
  let calls = 0;
  for (;;) {
    const r = th.readNew({ maxBytes: 250 });
    got.push(...r.entries);
    calls++;
    if (!r.more) break;
    assert.ok(calls < 20);
  }
  assert.deepEqual(got, rows);
  assert.ok(calls >= 4, `budget split the read (${calls} calls)`);
  assert.equal(th.position, fs.statSync(h).size);
});

test('fmtCost', () => {
  assert.equal(fmtCost(undefined), '–');
  assert.equal(fmtCost({ usd: 0, unpricedTokens: 10 }), '–');
  assert.equal(fmtCost({ usd: 0.004, unpricedTokens: 0 }), '<$0.01');
  assert.equal(fmtCost({ usd: 0.42, unpricedTokens: 0 }), '$0.42');
  assert.equal(fmtCost({ usd: 12.34, unpricedTokens: 0 }), '$12.3');
  assert.equal(fmtCost({ usd: 123.4, unpricedTokens: 0 }), '$123');
  assert.equal(fmtCost({ usd: 1234, unpricedTokens: 0 }), '$1.2k');
  assert.equal(fmtCost({ usd: 0.42, unpricedTokens: 5 }), '$0.42+');
  assert.equal(fmtCostShort({ usd: 0.42, unpricedTokens: 0 }), '~$0.42');
  assert.equal(fmtCostShort({ usd: 0.001, unpricedTokens: 0 }), '<$0.01');
  assert.equal(fmtCostShort({ usd: 0, unpricedTokens: 0 }), '');
});

test('fmtCount and plural: locale-independent separators, singular for exactly one', () => {
  assert.equal(fmtCount(0), '0');
  assert.equal(fmtCount(999), '999');
  assert.equal(fmtCount(1000), '1,000');
  assert.equal(fmtCount(1234567), '1,234,567');
  assert.equal(fmtCount(-1240), '-1,240');
  assert.equal(fmtCount(1239.6), '1,240');
  assert.equal(fmtCount(NaN), '–');
  assert.equal(plural(1, 'file'), '1 file');
  assert.equal(plural(0, 'file'), '0 files');
  assert.equal(plural(1612, 'file'), '1,612 files');
  assert.equal(plural(1, 'entry', 'entries'), '1 entry');
  assert.equal(plural(2, 'run or agent', 'runs or agents'), '2 runs or agents');
});
