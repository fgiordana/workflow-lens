import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { SpendIndex, ingestSpendEntry, type SpendFile } from '../src/data/spend';
import { toUsageRecord } from '../src/data/cost';
import { AgentAccumulator } from '../src/data/agent';
import { DEFAULT_PRICES, buildPriceTable, messageCost, normalizeModelId } from '../src/shared/pricing';
import {
  addDays,
  anomalyOf,
  bucketKey,
  bucketUsd,
  budgetNoticeKey,
  currentBudgetNotices,
  emptyBucket,
  inPeriod,
  localDay,
  monthOf,
  newThresholds,
  parseBucketKey,
  parseBudget,
  parseSpendRange,
  periodKey,
  rangeDays,
  trailingAverage,
  weekStart,
  type BucketTokens,
} from '../src/shared/spend';

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wflens-spend-')));
const SID = '11111111-2222-4333-8444-555555555555';
const SID2 = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const RUN = 'wf_abc123def';
const line = (o: unknown) => `${JSON.stringify(o)}\n`;
/** Local noon of a day: far from midnight, whatever the time zone. */
const noon = (day: string) => {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d, 12).getTime();
};
const TODAY = '2026-12-10';
const NOW = noon(TODAY);

const usage = (input: number, output: number, extra: Record<string, unknown> = {}) => ({ input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...extra });
const reply = (at: number, id: string, model: string, u: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: 'assistant',
  timestamp: new Date(at).toISOString(),
  cwd: '/work/my-app',
  message: { id, model, role: 'assistant', content: [], usage: u },
  ...extra,
});
const fileOf = (kind: SpendFile['kind'] = 'main') => ({ path: 'x', project: 'p', sessionId: SID, kind, days: new Map(), recent: new Map(), anon: 0 }) as SpendFile & { recent: Map<string, never>; anon: number };
const fileUsd = (f: SpendFile) => {
  let usd = 0;
  for (const byKey of f.days.values()) for (const [k, t] of byKey) {
    const { model, flags } = parseBucketKey(k);
    usd += bucketUsd(model, flags, t, DEFAULT_PRICES).usd;
  }
  return usd;
};
const msgUsd = (model: string, u: Record<string, unknown>) => {
  const c = messageCost(toUsageRecord(model, u), DEFAULT_PRICES).parts;
  return c.input + c.cacheRead + c.cacheWrite + c.output + c.webSearch;
};
const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

// ---------------------------------------------------------------- dates

test('local-day helpers: weeks start on Monday, months, ranges, DST-safe steps', () => {
  assert.equal(localDay(NOW), TODAY);
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
  // Across both DST changes (in zones that have them) a step is still one calendar day.
  assert.equal(addDays('2026-03-28', 2), '2026-03-30');
  assert.equal(addDays('2026-10-24', 2), '2026-10-26');
  assert.equal(addDays('2026-11-01', 1), '2026-11-02');
  assert.equal(weekStart('2026-12-10'), '2026-12-07'); // Thursday
  assert.equal(weekStart('2026-12-07'), '2026-12-07'); // Monday
  assert.equal(weekStart('2026-12-13'), '2026-12-07'); // Sunday
  assert.equal(monthOf(TODAY), '2026-12');
  assert.deepEqual(rangeDays(TODAY, 3), ['2026-12-08', '2026-12-09', '2026-12-10']);
  assert.equal(rangeDays(TODAY, 90).length, 90);
  assert.equal(periodKey('daily', TODAY), TODAY);
  assert.equal(periodKey('weekly', TODAY), '2026-12-07');
  assert.equal(periodKey('monthly', TODAY), '2026-12');
  assert.equal(inPeriod('weekly', '2026-12-06', TODAY), false);
  assert.equal(inPeriod('weekly', '2026-12-07', TODAY), true);
  assert.equal(inPeriod('monthly', '2026-11-30', TODAY), false);
  assert.equal(inPeriod('daily', '2026-12-11', TODAY), false);
});

// ---------------------------------------------------------------- budgets, averages, anomalies

test('budget settings and ranges are validated', () => {
  assert.equal(parseBudget(25), 25);
  assert.equal(parseBudget(0), 0);
  assert.equal(parseBudget(-5), 0);
  assert.equal(parseBudget('10'), 0);
  assert.equal(parseBudget(Number.NaN), 0);
  assert.equal(parseSpendRange(30), 30);
  assert.equal(parseSpendRange(14), undefined);
  assert.equal(parseSpendRange('7'), undefined);
});

test('newThresholds: 80% then 100%, each once per period', () => {
  const keyOf = (t: number) => budgetNoticeKey('daily', TODAY, t);
  assert.deepEqual(newThresholds(79, 100, new Set(), keyOf), []);
  assert.deepEqual(newThresholds(80, 100, new Set(), keyOf), [0.8]);
  assert.deepEqual(newThresholds(130, 100, new Set(), keyOf), [0.8, 1]);
  assert.deepEqual(newThresholds(130, 100, new Set([keyOf(0.8)]), keyOf), [1]);
  assert.deepEqual(newThresholds(130, 100, new Set([keyOf(0.8), keyOf(1)]), keyOf), []);
  // A new day is a new period.
  assert.deepEqual(newThresholds(90, 100, new Set([keyOf(0.8)]), (t) => budgetNoticeKey('daily', '2026-12-11', t)), [0.8]);
  assert.deepEqual(newThresholds(500, 0, new Set(), keyOf), []);
  assert.equal(budgetNoticeKey('weekly', '2026-12-07', 0.8), 'weekly:2026-12-07:80');
});

test('trailingAverage counts empty days as 0 but not days before the first data', () => {
  const m = new Map([
    ['2026-12-09', 10],
    ['2026-12-07', 20],
  ]);
  close(trailingAverage(m, TODAY, 7, '2026-12-07')!, 10); // 10 + 0 + 20 over 3 days
  close(trailingAverage(m, TODAY, 7, '2026-11-01')!, 30 / 7);
  assert.equal(trailingAverage(m, TODAY, 7, TODAY), undefined);
  assert.equal(trailingAverage(m, TODAY, 7, undefined), undefined);
});

test('anomalyOf: today above twice the 14-day average, with enough history and a non-trivial average', () => {
  const history = (n: number, usd: number) => new Map(Array.from({ length: n }, (_, i) => [addDays(TODAY, -(i + 1)), usd] as [string, number]));
  const m = history(14, 10);
  m.set(TODAY, 25);
  assert.deepEqual(anomalyOf(m, TODAY), { today: 25, average: 10 });
  m.set(TODAY, 19);
  assert.equal(anomalyOf(m, TODAY), undefined);
  const short = history(5, 10);
  short.set(TODAY, 100);
  assert.equal(anomalyOf(short, TODAY), undefined, 'not enough history');
  const tiny = history(14, 0.1);
  tiny.set(TODAY, 5);
  assert.equal(anomalyOf(tiny, TODAY), undefined, 'trivial average');
});

// ---------------------------------------------------------------- pricing buckets

test('bucketUsd over summed tokens equals the sum of messageCost per response (fast, US, long prompts, unpriced)', () => {
  const responses: Array<[string, Record<string, unknown>]> = [
    ['claude-opus-5-5', usage(1000, 500, { cache_read_input_tokens: 20_000, cache_creation_input_tokens: 3000, cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 2000 } })],
    ['claude-opus-5-5', usage(10, 900, { speed: 'fast' })],
    ['claude-opus-5-5', usage(10, 900, { inference_geo: 'us', server_tool_use: { web_search_requests: 2 } })],
    ['claude-haiku-5-5', usage(150_000, 100)], // long-prompt tier
    ['claude-haiku-5-5', usage(1000, 100)],
    ['claude-sonnet-5-5[1m]', usage(5000, 2000)],
    ['some-unknown-model', usage(5000, 2000)],
  ];
  const f = fileOf();
  responses.forEach(([model, u], i) => ingestSpendEntry(f, reply(NOW, `msg_${i}`, model, u), NOW));
  close(fileUsd(f), responses.reduce((n, [model, u]) => n + msgUsd(model, u), 0));
  const keys = [...f.days.get(TODAY)!.keys()];
  assert.ok(keys.includes(bucketKey('claude-haiku-5-5', { fast: false, us: false, long: true })));
  assert.ok(keys.includes(bucketKey('claude-opus-5-5', { fast: true, us: false, long: false })));
  assert.ok(keys.includes(bucketKey('claude-sonnet-5-5', { fast: false, us: false, long: false })), '[1m] is normalized away');
  const unknown = bucketUsd('some-unknown-model', { fast: false, us: false, long: false }, f.days.get(TODAY)!.get(bucketKey('some-unknown-model', { fast: false, us: false, long: false }))!, DEFAULT_PRICES);
  assert.equal(unknown.priced, false);
  assert.equal(normalizeModelId('claude-sonnet-5-5[1m]'), 'claude-sonnet-5-5');
});

test('ingestSpendEntry: a streamed response counts once (the latest record replaces earlier ones)', () => {
  const f = fileOf();
  ingestSpendEntry(f, reply(NOW, 'msg_a', 'claude-opus-5-5', usage(100, 10)), NOW);
  ingestSpendEntry(f, reply(NOW, 'msg_a', 'claude-opus-5-5', usage(100, 50)), NOW);
  ingestSpendEntry(f, reply(NOW, 'msg_a', 'claude-opus-5-5', usage(100, 400)), NOW);
  ingestSpendEntry(f, reply(NOW, 'msg_b', 'claude-opus-5-5', usage(10, 5)), NOW);
  const b: BucketTokens = f.days.get(TODAY)!.get(bucketKey('claude-opus-5-5', { fast: false, us: false, long: false }))!;
  assert.equal(b.input, 110);
  assert.equal(b.output, 405);
  // Records without usage, sidechain records of a main transcript, titles and compactions.
  assert.equal(ingestSpendEntry(f, { type: 'user', message: { content: 'hi' } }, NOW), false);
  assert.equal(ingestSpendEntry(f, reply(NOW, 'msg_c', 'claude-opus-5-5', usage(1e6, 1e6), { isSidechain: true }), NOW), false);
  ingestSpendEntry(f, { type: 'ai-title', aiTitle: '  A title ' }, NOW);
  ingestSpendEntry(f, { type: 'system', subtype: 'compact_boundary', timestamp: new Date(NOW - 5000).toISOString() }, NOW);
  assert.equal(f.title, 'A title');
  assert.equal(f.lastCompactAt, NOW - 5000);
  assert.equal(f.cwd, '/work/my-app');
  // An agent transcript's records are all its own (they are marked as sidechain).
  const a = fileOf('agent');
  assert.equal(ingestSpendEntry(a, reply(NOW, 'msg_d', 'claude-opus-5-5', usage(10, 10), { isSidechain: true }), NOW), true);
});

test('ingestSpendEntry buckets by the local day of each response (the file time without a timestamp)', () => {
  const f = fileOf();
  const yesterday = noon('2026-12-09');
  ingestSpendEntry(f, reply(yesterday, 'm1', 'claude-opus-5-5', usage(10, 10)), NOW);
  ingestSpendEntry(f, { ...reply(NOW, 'm2', 'claude-opus-5-5', usage(10, 10)), timestamp: undefined }, NOW);
  assert.deepEqual([...f.days.keys()].sort(), ['2026-12-09', TODAY]);
});

// ---------------------------------------------------------------- the index

function tree() {
  const root = tmp();
  const projectsDir = path.join(root, 'projects');
  const project = '-work-my-app';
  const p = path.join(projectsDir, project);
  const sdir = path.join(p, SID);
  const agents = path.join(sdir, 'subagents');
  const runDir = path.join(agents, 'workflows', RUN);
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(path.join(sdir, 'workflows', 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(sdir, 'workflows', 'scripts', `nightly-review-${RUN}.js`), '// script');
  const yesterday = noon('2026-12-09');
  const main = path.join(p, `${SID}.jsonl`);
  fs.writeFileSync(
    main,
    line({ type: 'ai-title', aiTitle: 'Main session' }) +
      line(reply(yesterday, 'm1', 'claude-opus-5-5', usage(1_000_000, 0))) + // $4
      line(reply(NOW, 'm2', 'claude-opus-5-5', usage(500_000, 0))), // $2
  );
  // A workflow agent: $1 today.
  fs.writeFileSync(path.join(runDir, 'agent-wa1b2c3.jsonl'), line(reply(NOW, 'w1', 'claude-opus-5-5', usage(250_000, 0), { isSidechain: true })));
  // An Agent-tool agent started by that workflow agent (inWorkflowRun): workflow spend, same run: $0.5.
  fs.writeFileSync(path.join(agents, 'agent-nested01.jsonl'), line(reply(NOW, 'n1', 'claude-opus-5-5', usage(125_000, 0))));
  fs.writeFileSync(path.join(agents, 'agent-nested01.meta.json'), JSON.stringify({ agentType: 'Explore', inWorkflowRun: true, parentAgentId: 'wa1b2c3' }));
  // A plain Agent-tool agent: $3 today.
  fs.writeFileSync(path.join(agents, 'agent-plain01.jsonl'), line(reply(NOW, 'a1', 'claude-sonnet-5-5', usage(1_500_000, 0))));
  fs.writeFileSync(path.join(agents, 'agent-plain01.meta.json'), JSON.stringify({ agentType: 'general-purpose', description: 'Survey the code' }));
  // Another project's session with an unpriced model.
  const p2 = path.join(projectsDir, '-work-other');
  fs.mkdirSync(p2, { recursive: true });
  fs.writeFileSync(path.join(p2, `${SID2}.jsonl`), line(reply(NOW, 'o1', 'mystery-model', usage(1000, 1000), { cwd: '/work/other' })));
  return { root, projectsDir, main, runDir, agents };
}

test('SpendIndex: every project, by day, kind, model and project; runs include agents started inside them', () => {
  const t = tree();
  const idx = new SpendIndex({ projectsDir: t.projectsDir, now: () => NOW });
  assert.equal(idx.loaded, false);
  idx.step({ left: 1e9 }, 0);
  assert.equal(idx.loaded, true);
  assert.equal(idx.loading, false);
  const v = idx.view(7);
  close(v.total.usd, 4 + 2 + 1 + 0.5 + 3);
  assert.equal(v.total.unpricedTokens, 2000);
  close(v.today, 6.5);
  assert.equal(v.days.length, 7);
  assert.equal(v.days[6].day, TODAY);
  close(v.days[6].main, 2);
  close(v.days[6].workflow, 1.5);
  close(v.days[6].agent, 3);
  close(v.days[5].main, 4);
  const kinds = Object.fromEntries(v.byKind.map((k) => [k.key, k.usd]));
  close(kinds.main, 6);
  close(kinds.workflow, 1.5);
  close(kinds.agent, 3);
  assert.deepEqual(
    v.byModel.map((m) => m.key),
    ['claude-opus-5-5', 'claude-sonnet-5-5', 'mystery-model'],
  );
  assert.equal(v.byProject[0].label, 'my-app');
  assert.equal(v.byProject[0].detail, '/work/my-app');
  assert.equal(v.topRuns.length, 1);
  assert.equal(v.topRuns[0].label, 'nightly-review');
  close(v.topRuns[0].usd, 1.5);
  assert.equal(v.topRuns[0].projectLabel, 'my-app');
  assert.equal(v.topSessions[0].label, 'Main session');
  close(v.topSessions[0].usd, 10.5);
  close(idx.sessionCosts().get(SID)!.usd, 10.5);
  const items = idx.itemTotals();
  close(items.get(`run:${RUN}`)!.usd, 1.5);
  close(items.get(`agent:${SID}/plain01`)!.usd, 3);
  assert.equal(items.get(`agent:${SID}/plain01`)!.label, 'Survey the code');
  assert.equal(items.has(`agent:${SID}/nested01`), false, 'counted in its run');
});

test('SpendIndex: budgets, the per-run budget, and re-pricing without re-reading', () => {
  const t = tree();
  const idx = new SpendIndex({ projectsDir: t.projectsDir, now: () => NOW });
  idx.step({ left: 1e9 }, 0);
  const v = idx.view(30, { daily: 5, weekly: 100, monthly: 0, perRun: 1 });
  assert.deepEqual(
    v.budgets.map((b) => [b.period, b.label, b.limit]),
    [
      ['daily', 'Today', 5],
      ['weekly', 'This week', 100],
    ],
  );
  close(v.budgets[0].spent, 6.5);
  close(v.budgets[1].spent, 10.5);
  assert.deepEqual(
    v.perRun?.over.map((r) => r.key),
    [`agent:${SID}/plain01`, `run:${RUN}`],
  );
  // New prices: the same tokens, priced again.
  const { table } = buildPriceTable(DEFAULT_PRICES, { 'claude-opus-5-5': { input: 8, output: 40 } });
  idx.setOptions({ pricing: table });
  close(idx.view(30).total.usd, 8 + 4 + 2 + 1 + 3);
});

test('SpendIndex: appended bytes are read incrementally; a rewritten file is read again', () => {
  const t = tree();
  const idx = new SpendIndex({ projectsDir: t.projectsDir, now: () => NOW });
  idx.step({ left: 1e9 }, 0);
  fs.appendFileSync(t.main, line(reply(NOW, 'm3', 'claude-opus-5-5', usage(250_000, 0))));
  assert.equal(idx.step({ left: 1e9 }, 0), true);
  close(idx.view(7).total.usd, 11.5);
  assert.equal(idx.step({ left: 1e9 }, 0), false, 'nothing new');
  fs.writeFileSync(t.main, line(reply(NOW, 'm9', 'claude-opus-5-5', usage(250_000, 0))));
  idx.step({ left: 1e9 }, 0);
  close(idx.view(7).total.usd, 1 + 1 + 0.5 + 3);
});

test('SpendIndex: a small budget reads in slices (loading until done); old files are skipped', () => {
  const t = tree();
  const old = Date.now() / 1000 - 200 * 86400;
  fs.utimesSync(path.join(t.agents, 'agent-plain01.jsonl'), old, old);
  const idx = new SpendIndex({ projectsDir: t.projectsDir, now: () => Date.now() });
  idx.step({ left: 200 }, 0);
  assert.equal(idx.loading, true);
  assert.equal(idx.loaded, false);
  for (let i = 0; i < 50 && idx.loading; i++) idx.step({ left: 200 }, 0);
  assert.equal(idx.loading, false);
  assert.equal(idx.loaded, true);
  assert.equal(
    idx.list().some((f) => f.agentId === 'plain01'),
    false,
  );
  const p = idx.progress();
  assert.equal(p.readBytes, p.totalBytes);
});

test('SpendIndex.compaction reports the latest compaction and whether the whole transcript was read', () => {
  const t = tree();
  fs.appendFileSync(t.main, line({ type: 'system', subtype: 'compact_boundary', timestamp: new Date(NOW - 1000).toISOString() }));
  const idx = new SpendIndex({ projectsDir: t.projectsDir, now: () => NOW });
  idx.step({ left: 1e9 }, 0);
  assert.deepEqual(idx.compaction(SID), { at: NOW - 1000, known: true });
  assert.deepEqual(idx.compaction(SID2), { at: undefined, known: true });
  assert.equal(idx.compaction('00000000-0000-4000-8000-000000000000'), undefined);
});

test('emptyBucket is all zeros', () => {
  assert.deepEqual(emptyBucket(), { input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, thinking: 0, webSearches: 0 });
});

// ---------------------------------------------------------------- review fixes

/** A fork agent's first records: the fork reference, then the parent's last response copied (parentUuid null). */
const forkStart = (copy: ReturnType<typeof reply>) => [
  { type: 'fork-context-ref', agentId: 'fork0001', parentSessionId: SID, parentLastUuid: 'u1', contextLength: 10 },
  { ...copy, parentUuid: null, isSidechain: true },
];

test('ingestSpendEntry: a fork agent does not count the parent response it starts with', () => {
  const copy = reply(NOW, 'm2', 'claude-opus-5-5', usage(500_000, 0));
  const f = fileOf('agent');
  for (const e of forkStart(copy)) ingestSpendEntry(f, e, NOW);
  ingestSpendEntry(f, { ...copy, parentUuid: null }, NOW); // the same message again
  assert.equal(fileUsd(f), 0);
  ingestSpendEntry(f, { type: 'user', timestamp: new Date(NOW).toISOString(), message: { role: 'user', content: 'directive' } }, NOW);
  ingestSpendEntry(f, { ...reply(NOW, 'f1', 'claude-opus-5-5', usage(250_000, 0)), parentUuid: 'x' }, NOW);
  close(fileUsd(f), 1);
  // Without a fork reference, a first response with parentUuid null is the agent's own.
  const plain = fileOf('agent');
  ingestSpendEntry(plain, { ...copy, parentUuid: null }, NOW);
  close(fileUsd(plain), 2);
  // The copy must come first: a later parentUuid-null response counts.
  const late = fileOf('agent');
  ingestSpendEntry(late, forkStart(copy)[0], NOW);
  ingestSpendEntry(late, { ...reply(NOW, 'f1', 'claude-opus-5-5', usage(250_000, 0)), parentUuid: 'x' }, NOW);
  ingestSpendEntry(late, { ...reply(NOW, 'f2', 'claude-opus-5-5', usage(250_000, 0)), parentUuid: null }, NOW);
  close(fileUsd(late), 2);
});

test('SpendIndex: a fork agent counts only its own responses', () => {
  const t = tree();
  const parent = reply(NOW, 'm2', 'claude-opus-5-5', usage(500_000, 0));
  fs.writeFileSync(path.join(t.agents, 'agent-fork0001.jsonl'), [...forkStart(parent), reply(NOW, 'f1', 'claude-opus-5-5', usage(250_000, 0), { isSidechain: true })].map(line).join(''));
  fs.writeFileSync(path.join(t.agents, 'agent-fork0001.meta.json'), JSON.stringify({ agentType: 'fork', isFork: true }));
  const idx = new SpendIndex({ projectsDir: t.projectsDir, now: () => NOW });
  idx.step({ left: 1e9 }, 0);
  close(idx.view(7).total.usd, 4 + 2 + 1 + 0.5 + 3 + 1);
  close(idx.itemTotals().get(`agent:${SID}/fork0001`)!.usd, 1);
});

test('AgentAccumulator: a fork agent does not count the parent response it starts with', () => {
  const parent = reply(NOW, 'm2', 'claude-opus-5-5', usage(500_000, 0));
  const own = reply(NOW + 1000, 'f1', 'claude-opus-5-5', usage(250_000, 7));
  const fork = new AgentAccumulator();
  for (const e of [...forkStart(parent), { type: 'user', timestamp: new Date(NOW).toISOString(), message: { role: 'user', content: 'directive' } }, own]) fork.ingest(e);
  const ref = new AgentAccumulator();
  ref.ingest(own);
  assert.deepEqual(fork.tokens, ref.tokens);
  // Not a fork: a first response with parentUuid null counts.
  const plain = new AgentAccumulator();
  plain.ingest({ ...parent, parentUuid: null });
  assert.equal(plain.tokens.input, 500_000);
});

test('SpendIndex.view: a last slice that reads bytes without usage still ends the loading', () => {
  const root = tmp();
  const dir = path.join(root, 'projects', '-work-my-app');
  fs.mkdirSync(dir, { recursive: true });
  const first = line(reply(NOW, 'm1', 'claude-opus-5-5', usage(1000, 0)));
  fs.writeFileSync(path.join(dir, `${SID}.jsonl`), first + line({ type: 'user', timestamp: new Date(NOW).toISOString(), message: { role: 'user', content: 'x'.repeat(5000) } }));
  const idx = new SpendIndex({ projectsDir: path.join(root, 'projects'), now: () => NOW });
  assert.equal(idx.step({ left: Buffer.byteLength(first) + 10 }, 0), true);
  const during = idx.view(7);
  assert.equal(during.loading, true);
  assert.ok(during.readBytes < during.totalBytes);
  assert.equal(idx.step({ left: 1e9 }, 0), false, 'no figure changed');
  const after = idx.view(7);
  assert.equal(after.loading, false);
  assert.equal(after.readBytes, after.totalBytes);
});

test('currentBudgetNotices keeps only the notices of the current periods', () => {
  const keys = [
    budgetNoticeKey('daily', `${periodKey('daily', TODAY)}@5`, 0.8),
    budgetNoticeKey('daily', `${periodKey('daily', '2026-12-09')}@5`, 1),
    budgetNoticeKey('weekly', `${periodKey('weekly', TODAY)}@100`, 1),
    budgetNoticeKey('weekly', `${periodKey('weekly', '2026-11-30')}@100`, 1),
    budgetNoticeKey('monthly', `${periodKey('monthly', TODAY)}@300`, 0.8),
    budgetNoticeKey('monthly', `${periodKey('monthly', '2026-11-30')}@300`, 0.8),
    'item:run:wf_x:5',
    42,
  ];
  assert.deepEqual(currentBudgetNotices(keys, TODAY), [keys[0], keys[2], keys[4]]);
  assert.deepEqual(currentBudgetNotices('nope', TODAY), []);
});
