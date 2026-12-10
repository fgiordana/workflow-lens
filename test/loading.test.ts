import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { AgentAccumulator, MAX_PROMPT_CHARS } from '../src/data/agent';
import { clipText, clipValue } from '../src/data/clip';
import { JsonlTail, TrackedTail, UNUSED_LINE_PREFIXES } from '../src/data/jsonl';
import { RunNotifier, type RunNotice } from '../src/data/notify';
import { STORE_SETTINGS, WorkflowStore, compactFinal, runStateView } from '../src/data/store';
import { DEFAULT_PRICES, buildPriceTable } from '../src/shared/pricing';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wflens-load-'));
const SID = '11111111-2222-3333-4444-555555555555';
const T0 = Date.parse('2026-12-01T10:00:00Z');
const ts = (s: number) => new Date(T0 + s * 1000).toISOString();
const lines = (entries: object[]) => entries.map((e) => JSON.stringify(e)).join('\n') + '\n';

/** An API request copy, as Claude Code writes them (no timestamp, about half of a transcript). */
const blob = (n: number) => ({ type: 'api-request-blob', sessionId: SID, hash: `h${n}`, message: { role: 'user', content: [{ type: 'text', text: 'b'.repeat(2000) }] } });
const asst = (id: string, s: number, out: number, content: object[] = []) => ({ type: 'assistant', timestamp: ts(s), message: { id, model: 'claude-opus-5-5', usage: { input_tokens: 1, output_tokens: out }, content } });
const toolResult = (s: number, id: string, text: string) => ({ type: 'user', timestamp: ts(s), message: { content: [{ type: 'tool_result', tool_use_id: id, content: text }] } });

/** An agent transcript with `turns` tool calls, each followed by a result and request copies. */
function transcript(turns: number, start = 0): object[] {
  const out: object[] = [{ type: 'user', timestamp: ts(start), message: { content: 'Do the work' } }];
  for (let i = 0; i < turns; i++) {
    const s = start + 1 + i * 3;
    out.push(blob(i), { type: 'api-request', timestamp: ts(s), id: `r${i}` });
    out.push(asst(`m${start}-${i}`, s + 1, 10, [{ type: 'tool_use', id: `t${start}-${i}`, name: 'Bash', input: { command: `echo ${i}`, description: `step ${i}` } }]));
    out.push(toolResult(s + 2, `t${start}-${i}`, `out ${i} ${'o'.repeat(300)}`));
  }
  out.push({ type: 'attachment', timestamp: ts(start + 1 + turns * 3), attachment: { type: 'structured_output' } });
  return out;
}

interface RunSpec {
  runId: string;
  agents: Record<string, object[]>;
  final?: object;
  mtime?: number;
}

function project(runs: RunSpec[]) {
  const root = tmp();
  const projects = path.join(root, 'projects');
  const session = path.join(projects, 'proj', SID);
  for (const r of runs) {
    const runDir = path.join(session, 'subagents', 'workflows', r.runId);
    fs.mkdirSync(runDir, { recursive: true });
    fs.mkdirSync(path.join(session, 'workflows', 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(session, 'workflows', 'scripts', `flow-${r.runId}.js`), `export const meta = { name: '${r.runId}', phases: [{ title: 'Work' }] }`);
    const journal = [{ type: 'launched' }, ...Object.keys(r.agents).map((id, i) => ({ type: 'started', key: `k${i}`, agentId: id, label: id, phase: 'Work' }))];
    fs.writeFileSync(path.join(runDir, 'journal.jsonl'), lines(journal));
    for (const [id, entries] of Object.entries(r.agents)) fs.writeFileSync(path.join(runDir, `agent-${id}.jsonl`), lines(entries));
    if (r.final) fs.writeFileSync(path.join(session, 'workflows', `${r.runId}.json`), JSON.stringify(r.final));
    // Written at T0 (a final file stamped later then describes the run).
    const d = new Date(r.mtime ?? T0);
    for (const id of Object.keys(r.agents)) fs.utimesSync(path.join(runDir, `agent-${id}.jsonl`), d, d);
    fs.utimesSync(path.join(runDir, 'journal.jsonl'), d, d);
    fs.utimesSync(runDir, d, d);
  }
  return { root, projects, session };
}

const storeFor = (projects: string, extra: Partial<ConstructorParameters<typeof WorkflowStore>[0]> = {}) =>
  new WorkflowStore({ projectsDir: projects, projects: ['proj'], historyDays: 36500, now: () => T0 + 3600e3, ...extra });

function loadAll(store: WorkflowStore): number {
  let slices = 0;
  do {
    store.refresh();
    slices++;
  } while (store.loading && slices < 10_000);
  return slices;
}

/** What the views show, for comparing two loads. */
const fingerprint = (store: WorkflowStore) => {
  const snap = store.getSnapshot();
  return JSON.stringify(
    snap.runs.map((r) => ({
      r: r.runId,
      status: r.status,
      totals: r.totals,
      agents: r.agents.map((a) => ({ ...a, d: store.getAgentDetail({ scope: 'run', runId: r.runId, agentKey: a.key }) })),
    })),
  );
};

// ------------------------------------------------------------------ JSONL

test('JsonlTail: skipped line prefixes are never parsed; other lines are untouched', () => {
  const f = path.join(tmp(), 'a.jsonl');
  fs.writeFileSync(f, lines([{ type: 'user', n: 1 }, blob(1), { type: 'assistant', n: 2 }, { type: 'api-request', timestamp: ts(1) }]) + '{"type":"api-request-blob", broken json\n');
  assert.deepEqual(new JsonlTail(f, { skipPrefixes: UNUSED_LINE_PREFIXES }).readNew().entries, [{ type: 'user', n: 1 }, { type: 'assistant', n: 2 }, { type: 'api-request', timestamp: ts(1) }]);
  // Only the start of the line counts: the same text later in a line is kept.
  fs.writeFileSync(f, lines([{ note: '{"type":"api-request-blob"' }]));
  assert.equal(new JsonlTail(f, { skipPrefixes: UNUSED_LINE_PREFIXES }).readNew().entries.length, 1);
});

test('JsonlTail: a line longer than maxLineBytes is dropped without holding it, across reads', () => {
  const f = path.join(tmp(), 'long.jsonl');
  const long = JSON.stringify({ big: 'x'.repeat(10_000) });
  fs.writeFileSync(f, lines([{ a: 1 }]) + long + '\n' + lines([{ b: 2 }]));
  const t = new JsonlTail(f, { maxLineBytes: 4096, maxChunk: 1024 });
  const got: unknown[] = [];
  for (let i = 0; i < 100; i++) {
    const r = t.readNew({ maxBytes: 1500 });
    got.push(...r.entries);
    if (!r.more) break;
  }
  assert.deepEqual(got, [{ a: 1 }, { b: 2 }]);
  assert.equal(t.skippedLongLines, 1);
  assert.equal(t.position, fs.statSync(f).size);
  // Lines up to the limit are read normally.
  assert.equal(new JsonlTail(f, { maxLineBytes: 64 * 1024 }).readNew().entries.length, 3);
});

test('TrackedTail: due when changed or cut by the budget; loading only while bytes wait; errors are not loading', () => {
  const dir = tmp();
  const f = path.join(dir, 't.jsonl');
  fs.writeFileSync(f, lines(Array.from({ length: 20 }, (_, i) => ({ i, pad: 'p'.repeat(100) }))));
  const t = new TrackedTail(f);
  assert.equal(t.check(), true);
  const budget = { left: 1000 };
  assert.ok(t.read(budget).entries.length > 0);
  assert.ok(budget.left <= 0, 'the read is charged to the budget');
  assert.equal(t.loading, true);
  assert.deepEqual(t.read({ left: 0 }).entries, [], 'a spent budget reads nothing');
  assert.equal(t.loading, true);
  while (t.check() && t.loading) t.read({ left: 1000 });
  assert.equal(t.loading, false);
  assert.equal(t.check(), false, 'read to its end: nothing due');
  fs.appendFileSync(f, lines([{ i: 99 }]));
  assert.equal(t.check(), true);
  assert.deepEqual(t.read({ left: 1e6 }).entries, [{ i: 99 }]);
  assert.equal(t.mtime, fs.statSync(f).mtimeMs);
  // A missing file is neither due nor loading.
  const m = new TrackedTail(path.join(dir, 'missing.jsonl'));
  assert.equal(m.check(), false);
  assert.equal(m.loading, false);
  // An unreadable one (a directory) stays due but is not loading.
  const d = path.join(dir, 'dir.jsonl');
  fs.mkdirSync(d);
  const e = new TrackedTail(d);
  e.check();
  const r = e.read({ left: 1e6 });
  assert.equal(r.more, false);
  assert.equal(e.loading, false);
});

// ------------------------------------------------------------------ clipping

test('clipValue: values that fit are returned as they are; big ones get markers and the truncated flag', () => {
  const small = { a: [1, 'two', { three: true }] };
  assert.equal(clipValue(small, 1000).value, small);
  assert.equal(clipValue(small, 1000).truncated, false);
  const big = { text: 'x'.repeat(5000), list: Array.from({ length: 1000 }, (_, i) => ({ i, s: 'y'.repeat(20) })), tail: 'end' };
  const c = clipValue(big, 2000);
  assert.equal(c.truncated, true);
  const json = JSON.stringify(c.value);
  assert.ok(json.length < 4000, `clipped to ${json.length}`);
  assert.match(json, /more chars, truncated/);
  assert.match(json, /more keys, truncated|more items, truncated/);
  // Deep nesting is cut too (no recursion limit is hit).
  let deep: unknown = 'leaf';
  for (let i = 0; i < 10_000; i++) deep = [deep];
  const d = clipValue(deep, 1000);
  assert.equal(d.truncated, true);
  assert.match(JSON.stringify(d.value), /nested too deep, truncated/);
  assert.equal(clipText('short', 10), 'short');
  assert.equal(clipText('abcdef', 3), 'abc\n… (3 more chars, truncated)');
  assert.ok(!clipText('a😀b', 2).includes('\ud83d\n'), 'a surrogate pair is not split');
});

test('AgentAccumulator: prompts and the last message are clipped with a marker', () => {
  const acc = new AgentAccumulator();
  acc.ingest({ type: 'user', timestamp: ts(0), message: { content: 'p'.repeat(MAX_PROMPT_CHARS + 500) } });
  acc.ingest({ type: 'user', timestamp: ts(1), message: { content: 'a second prompt part, over the total' } });
  assert.equal(acc.prompt.length, 1);
  assert.ok(acc.prompt[0].text.length < MAX_PROMPT_CHARS + 100);
  assert.match(acc.prompt[0].text, /500 more chars, truncated\)$/);
  acc.ingest({ type: 'assistant', timestamp: ts(2), message: { id: 'm', content: [{ type: 'text', text: 'r'.repeat(2_000_000) }] } });
  assert.ok(acc.lastText!.length < 1_100_000);
  assert.match(acc.lastText!, /truncated\)$/);
});

test('compactFinal: the fields the views use; result and logs clipped and flagged', () => {
  const f = compactFinal({
    status: 'completed',
    timestamp: ts(10),
    result: { report: 'r'.repeat(3_000_000) },
    logs: ['one', 2, 'three'],
    workflowProgress: [{ type: 'workflow_agent', agentId: 'a1', cached: true, model: 'm', promptPreview: 'dropped' }, { type: 'workflow_phase' }],
    error: { code: 1 },
    unused: 'x'.repeat(1000),
  });
  assert.equal(f.status, 'completed');
  assert.deepEqual(f.logs, ['one', 'three']);
  assert.equal(f.truncated, true);
  assert.ok(JSON.stringify(f.result).length < 2_100_000);
  assert.deepEqual(f.workflowProgress, [{ type: 'workflow_agent', agentId: 'a1', cached: true, model: 'm', startedAt: undefined, lastToolName: undefined }]);
  assert.equal(f.error, '{"code":1}');
  assert.equal(f.unused, undefined);
  assert.equal(compactFinal([1, 2]), undefined);
  assert.equal(compactFinal({ result: 'small' }).truncated, false);
});

// ------------------------------------------------------------------ progressive loading

test('WorkflowStore: one byte budget is shared by every transcript; the result equals an unbudgeted load', () => {
  const { projects } = project([
    { runId: 'wf_aaaaaa-111', agents: { aaaaaa1: transcript(60), aaaaaa2: transcript(40, 500) } },
    { runId: 'wf_bbbbbb-222', agents: { bbbbbb1: transcript(50, 1000) } },
  ]);
  const whole = storeFor(projects, { readBudgetBytes: 1 << 30 });
  assert.equal(loadAll(whole), 1, 'a big budget reads everything at once');
  const sliced = storeFor(projects, { readBudgetBytes: 16 * 1024 });
  sliced.refresh();
  assert.equal(sliced.loading, true);
  const partial = sliced.getSnapshot().runs;
  assert.ok(partial.some((r) => r.loading), 'runs say their totals are partial');
  const out = (runs: typeof partial) => runs.reduce((n, r) => n + r.totals.tokens.output, 0);
  assert.ok(out(partial) < out(whole.getSnapshot().runs));
  const slices = 1 + loadAll(sliced);
  assert.ok(slices > 10, `read in ${slices} slices`);
  assert.equal(fingerprint(sliced), fingerprint(whole));
  assert.ok(sliced.getSnapshot().runs.every((r) => r.loading === undefined));
  // Appends are picked up afterwards, in one refresh.
  const file = path.join(projects, 'proj', SID, 'subagents', 'workflows', 'wf_bbbbbb-222', 'agent-bbbbbb1.jsonl');
  fs.appendFileSync(file, lines([asst('late', 2000, 7)]));
  sliced.refresh();
  assert.equal(sliced.loading, false);
  assert.equal(sliced.getRun('wf_bbbbbb-222')!.totals.tokens.output, 50 * 10 + 7);
});

test('WorkflowStore: request copies are skipped without losing activity, tokens, tool results or times', () => {
  const entries = transcript(5);
  const { projects } = project([{ runId: 'wf_cccccc-333', agents: { cccccc1: entries } }]);
  const store = storeFor(projects);
  loadAll(store);
  const d = store.getAgentDetail({ scope: 'run', runId: 'wf_cccccc-333', agentKey: 'k0' })!;
  assert.equal(d.toolCalls, 5);
  assert.equal(d.tokens.output, 50);
  assert.equal(d.activity.filter((a) => a.kind === 'tool' && !a.pending && a.output?.startsWith('out ')).length, 5);
  assert.equal(d.startedAt, T0);
  assert.equal(d.lastActivity, T0 + (1 + 5 * 3) * 1000, 'the last record (an attachment) still counts as activity');
  assert.deepEqual(d.prompt.map((p) => p.text), ['Do the work']);
});

test('WorkflowStore: the most recently written transcripts are read first', () => {
  const old = T0 - 86400e3;
  const { projects } = project([
    { runId: 'wf_oldold-444', agents: { old0001: transcript(30) }, mtime: old },
    { runId: 'wf_newnew-555', agents: { new0001: transcript(30, 100) }, mtime: T0 },
  ]);
  const size = fs.statSync(path.join(projects, 'proj', SID, 'subagents', 'workflows', 'wf_newnew-555', 'agent-new0001.jsonl')).size;
  const store = storeFor(projects, { readBudgetBytes: size + 4096 });
  store.refresh();
  assert.equal(store.getRun('wf_newnew-555')!.totals.tokens.output, 300, 'the recent run is complete after one slice');
  assert.equal(store.getRun('wf_newnew-555')!.loading, undefined);
  assert.ok(store.getRun('wf_oldold-444')!.totals.tokens.output < 300);
  assert.equal(store.getRun('wf_oldold-444')!.loading, true);
  loadAll(store);
  assert.equal(store.getRun('wf_oldold-444')!.totals.tokens.output, 300);
});

test('WorkflowStore: a final file waits for the next slice once the budget is spent', () => {
  const { projects } = project([
    { runId: 'wf_dddddd-666', agents: { dddddd1: transcript(30) }, final: { status: 'completed', timestamp: ts(5000), result: { ok: 1, pad: 'x'.repeat(3000) }, logs: ['l'] } },
    { runId: 'wf_eeeeee-777', agents: { eeeeee1: transcript(30, 10) }, final: { status: 'completed', timestamp: ts(5000), result: { ok: 2, pad: 'x'.repeat(3000) }, logs: [] } },
  ]);
  // Each final file is bigger than the budget: the first read spends it, the other one waits.
  const store = storeFor(projects, { readBudgetBytes: 1024 });
  store.refresh();
  const runs = store.getSnapshot().runs;
  assert.ok(runs.some((r) => r.status !== 'completed' && r.loading), 'one final file was left for later');
  loadAll(store);
  assert.deepEqual(store.getSnapshot().runs.map((r) => [r.status, (r.result as { ok: number }).ok]).sort(), [['completed', 1], ['completed', 2]]);
});

test('WorkflowStore.start: loads in slices without waiting for the poll, and spaces out change events', async () => {
  const { projects } = project([{ runId: 'wf_ffffff-888', agents: { ffffff1: transcript(300), ffffff2: transcript(300, 2000) } }]);
  const store = storeFor(projects, { readBudgetBytes: 16 * 1024 });
  let changes = 0;
  store.on('change', () => changes++);
  const t0 = Date.now();
  store.start(60_000); // the regular poll never fires during the test
  try {
    assert.equal(store.loading, true);
    while (store.loading && Date.now() - t0 < 20_000) await new Promise((r) => setTimeout(r, 5));
    assert.equal(store.loading, false, 'loaded without the regular poll');
    await new Promise((r) => setTimeout(r, 50));
    const took = Date.now() - t0;
    assert.equal(store.getRun('wf_ffffff-888')!.totals.tokens.output, 6000);
    assert.ok(changes >= 1, 'listeners heard about it');
    assert.ok(changes <= Math.ceil(took / 400) + 2, `${changes} change events in ${took} ms`);
  } finally {
    store.dispose();
  }
});

test('WorkflowStore.start: the end of loading is a change, even when the last slice adds nothing', async () => {
  // The main transcript is read through a prefilter: the slice that finishes it may only meet
  // tool results that match none of its needles, and so change nothing else.
  const projects = path.join(tmp(), 'projects');
  fs.mkdirSync(path.join(projects, 'proj'), { recursive: true });
  const head = lines(Array.from({ length: 300 }, (_, i) => asst(`m${i}`, i, 1, [{ type: 'text', text: 'x'.repeat(900) }])));
  const rest = lines(Array.from({ length: 40 }, (_, i) => toolResult(400 + i, `t${i}`, 'y'.repeat(500))));
  fs.writeFileSync(path.join(projects, 'proj', `${SID}.jsonl`), head + rest);
  const store = storeFor(projects, { readBudgetBytes: Buffer.byteLength(head) });
  const heard: Array<boolean | undefined> = [];
  store.on('change', () => heard.push(store.getSnapshot().sessions[0]?.loading));
  store.start(60_000); // the regular poll never fires during the test
  try {
    // What the views show first (the extension renders right after start()).
    const first = store.getSnapshot().sessions[0];
    assert.equal(first.loading, true, 'the first slice stopped at the tool results');
    const t0 = Date.now();
    while (store.loading && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(store.loading, false);
    assert.equal(store.getSnapshot().sessions[0].loading, undefined);
    const whole = storeFor(projects, { readBudgetBytes: 1 << 30 });
    whole.refresh();
    assert.equal(store.getSnapshot().sessions[0].mainCost.usd, whole.getSnapshot().sessions[0].mainCost.usd);
    assert.ok(heard.length >= 1 && heard[heard.length - 1] === undefined, `listeners heard that loading ended: ${JSON.stringify(heard)}`);
  } finally {
    store.dispose();
  }
});

test('WorkflowStore.poll: a run that finishes loading is a change, even when its last slice adds nothing', () => {
  // One run's transcript ends in lines nobody parses (request copies): the slice that reaches
  // the end reads no entries, but the run is no longer loading.
  const entries = transcript(20);
  const pad = Array.from({ length: 30 }, (_, i) => blob(1000 + i));
  const { projects } = project([{ runId: 'wf_llllll-131', agents: { llllll1: [...entries, ...pad] } }]);
  const store = storeFor(projects, { readBudgetBytes: 1 << 30 });
  loadAll(store);
  const whole = store.getRun('wf_llllll-131')!;
  const file = path.join(projects, 'proj', SID, 'subagents', 'workflows', 'wf_llllll-131', 'agent-llllll1.jsonl');
  const size = fs.statSync(file).size;
  const sliced = storeFor(projects, { readBudgetBytes: size - Buffer.byteLength(lines(pad)) + 4096 });
  sliced.poll();
  assert.equal(sliced.getRun('wf_llllll-131')!.loading, true);
  assert.equal(sliced.getRun('wf_llllll-131')!.totals.tokens.output, whole.totals.tokens.output, 'every entry is in; only skipped lines are left');
  const gen = sliced.getSnapshot().generation;
  assert.equal(sliced.poll(), true, 'loading ended: the views change');
  assert.equal(sliced.loading, false);
  assert.ok(sliced.getSnapshot().generation > gen);
  assert.equal(sliced.getRun('wf_llllll-131')!.loading, undefined);
  assert.equal(sliced.poll(), false, 'and only once');
});

test('notifications: runs whose final file or journal is still loading cause no completed / failed toasts', () => {
  // Finished runs, silent for 10 hours: until its final file is read a run looks "unknown".
  const specs: RunSpec[] = Array.from({ length: 6 }, (_, i) => ({
    runId: `wf_nnnnn${i}-100`,
    agents: { [`nnnnn${i}a`]: transcript(5, i * 100) },
    final: { status: i % 2 ? 'failed' : 'completed', timestamp: ts(5000), result: { pad: 'r'.repeat(3000) }, logs: [] },
  }));
  const { projects, session } = project(specs);
  const at = new Date(T0 + 5000e3);
  for (const r of specs) fs.utimesSync(path.join(session, 'workflows', `${r.runId}.json`), at, at);
  const store = storeFor(projects, { readBudgetBytes: 1024, now: () => T0 + 10 * 3600e3 });
  const notifier = new RunNotifier();
  const notices: RunNotice[] = [];
  const fold = () => notices.push(...notifier.update(store.getSnapshot().runs));
  store.refresh();
  const first = store.getSnapshot().runs;
  assert.ok(first.some((r) => r.loading && r.status === 'unknown'), 'a run whose final file is not read yet looks unknown');
  fold(); // the extension primes the notifier with the first snapshot
  for (let i = 0; store.loading && i < 1000; i++) {
    store.refresh();
    fold();
  }
  assert.equal(store.loading, false);
  assert.deepEqual(store.getSnapshot().runs.map((r) => r.status).sort(), ['completed', 'completed', 'completed', 'failed', 'failed', 'failed']);
  assert.deepEqual(notices.map((n) => `${n.run.runId}:${n.kind}`), [], 'nothing finished: the runs were only being read');
  // A reload (another workspace folder) reads everything again: still no toasts.
  store.setOptions({ workspaceRoot: path.join(tmp(), 'elsewhere') });
  assert.ok(store.getSnapshot().runs.some((r) => r.loading));
  fold();
  for (let i = 0; store.loading && i < 1000; i++) {
    store.refresh();
    fold();
  }
  assert.deepEqual(notices.map((n) => `${n.run.runId}:${n.kind}`), [], 'reloading is not finishing');
  store.dispose();
});

// ------------------------------------------------------------------ state message

test('runStateView and getRunOutput: logs and results leave the state and come on demand', () => {
  const result = { items: Array.from({ length: 500 }, (_, i) => ({ i, text: `finding ${i} ${'z'.repeat(200)}` })) };
  const { projects } = project([{ runId: 'wf_gggggg-999', agents: { gggggg1: transcript(2) }, final: { status: 'completed', timestamp: ts(5000), result, logs: ['a', 'b'] } }]);
  const store = storeFor(projects);
  loadAll(store);
  const run = store.getRun('wf_gggggg-999')!;
  const lite = runStateView(run);
  assert.deepEqual(lite.logs, []);
  assert.equal('result' in lite, false);
  assert.equal(lite.logCount, 2);
  assert.equal(lite.hasResult, true);
  assert.equal(lite.totals, run.totals);
  assert.ok(JSON.stringify(lite).length * 10 < JSON.stringify(run).length, 'the result was most of the size');
  assert.deepEqual(store.getRunOutput('wf_gggggg-999'), { runId: 'wf_gggggg-999', logs: ['a', 'b'], result });
  assert.equal(store.getRunOutput('wf_nonexistent-0'), undefined);
  assert.deepEqual(runStateView({ ...run, logs: [], result: undefined }).hasResult, false);
});

test('getRunOutput: a huge result is clipped and flagged', () => {
  const { projects } = project([{ runId: 'wf_hhhhhh-000', agents: { hhhhhh1: transcript(1) }, final: { status: 'completed', timestamp: ts(5000), result: 'x'.repeat(3_000_000), logs: [] } }]);
  const store = storeFor(projects);
  loadAll(store);
  const out = store.getRunOutput('wf_hhhhhh-000')!;
  assert.equal(out.truncated, true);
  assert.ok((out.result as string).length < 2_100_000);
  assert.match(out.result as string, /more chars, truncated\)$/);
});

// ------------------------------------------------------------------ settings

test('setOptions: only data settings re-read; pricing and stallMinutes work on what is loaded', () => {
  const { projects, session } = project([{ runId: 'wf_iiiiii-121', agents: { iiiiii1: transcript(3) } }]);
  const store = storeFor(projects);
  loadAll(store);
  const tokens = store.getRun('wf_iiiiii-121')!.totals.tokens.output;
  // With the files gone, any re-read would drop the run.
  fs.rmSync(session, { recursive: true });
  assert.equal(store.setOptions({ stallMinutes: 30 }), true, 'statuses are recomputed');
  assert.equal(store.setOptions({ pricing: buildPriceTable(DEFAULT_PRICES, { 'claude-opus-5-5': { input: 0, output: 1000 } }).table }), true);
  assert.equal(store.setOptions({ readBudgetBytes: 1024 }), false);
  const run = store.getRun('wf_iiiiii-121')!;
  assert.equal(run.totals.tokens.output, tokens, 'nothing was re-read');
  assert.ok(Math.abs(run.totals.cost.usd - (tokens * 1000) / 1e6) < 1e-9, 're-priced in place');
  // The history window refreshes (the deleted run goes); the projects folder reloads.
  assert.equal(store.setOptions({ historyDays: 36000 }), true);
  assert.equal(store.getRun('wf_iiiiii-121'), undefined);
  assert.equal(store.setOptions({ projectsDir: tmp() }), true);
  assert.deepEqual(STORE_SETTINGS, ['claudeProjectsDir', 'showAllProjects', 'historyDays', 'maxSessions', 'stallMinutes', 'pricing']);
  assert.equal(WorkflowStore.SETTINGS, STORE_SETTINGS);
  store.dispose();
});

test('JsonlTail: a line that starts with a skip prefix is discarded from its start, not buffered whole', () => {
  const f = path.join(tmp(), 'blobs.jsonl');
  const big = JSON.stringify({ ...blob(1), message: { role: 'user', content: [{ type: 'text', text: 'b'.repeat(10_000) }] } });
  fs.writeFileSync(f, lines([{ a: 1 }]) + big + '\n' + lines([{ b: 2 }]) + big + '\n' + lines([{ c: 3 }]));
  // maxLineBytes is below the blob's length: a buffered blob would be dropped as a long line.
  const t = new JsonlTail(f, { skipPrefixes: UNUSED_LINE_PREFIXES, maxLineBytes: 4096, maxChunk: 1024 });
  const got: unknown[] = [];
  for (let i = 0; i < 100; i++) {
    const r = t.readNew({ maxBytes: 1500 });
    got.push(...r.entries);
    if (!r.more) break;
  }
  assert.deepEqual(got, [{ a: 1 }, { b: 2 }, { c: 3 }]);
  assert.equal(t.skippedLongLines, 0, 'never held long enough to count as a long line');
  assert.equal(t.position, fs.statSync(f).size);
});

test('JsonlTail: a skip prefix split across reads is still recognised; other lines across reads are intact', () => {
  const dir = tmp();
  const f = path.join(dir, 'split.jsonl');
  const head = lines([{ pad: 'x'.repeat(1000 - 11) }]); // 1000 bytes: the blob starts 24 bytes before the 1024-byte cut
  assert.equal(Buffer.byteLength(head), 1000);
  fs.writeFileSync(f, head + JSON.stringify(blob(2)) + '\n' + lines([{ after: 'é'.repeat(700) }]));
  for (const chunk of [1024, 1030, 4096]) {
    const t = new JsonlTail(f, { skipPrefixes: UNUSED_LINE_PREFIXES, maxChunk: chunk });
    const got: unknown[] = [];
    for (let i = 0; i < 100; i++) {
      const r = t.readNew({ maxBytes: chunk });
      got.push(...r.entries);
      if (!r.more) break;
    }
    assert.deepEqual(got, [{ pad: 'x'.repeat(989) }, { after: 'é'.repeat(700) }], `chunk ${chunk}`);
  }
  // Readers share one read buffer: a partial line carried by one survives another's reads.
  const g = path.join(dir, 'other.jsonl');
  fs.writeFileSync(g, lines(Array.from({ length: 50 }, (_, i) => ({ other: i, pad: 'o'.repeat(200) }))));
  const a = new JsonlTail(f, { maxChunk: 1024 });
  const first = a.readNew({ maxBytes: 1500 }).entries;
  assert.equal(new JsonlTail(g, { maxChunk: 4096 }).readNew().entries.length, 50);
  const rest = a.readNew().entries;
  assert.deepEqual([...first, ...rest], [{ pad: 'x'.repeat(989) }, blob(2), { after: 'é'.repeat(700) }]);
});

test('JsonlTail: an unterminated last line is parsed once complete; a skipped one never', () => {
  const f = path.join(tmp(), 'tail.jsonl');
  fs.writeFileSync(f, lines([{ a: 1 }]) + JSON.stringify({ b: 2 }));
  const t = new JsonlTail(f, { skipPrefixes: UNUSED_LINE_PREFIXES });
  assert.deepEqual(t.readNew().entries, [{ a: 1 }, { b: 2 }]);
  fs.appendFileSync(f, '\n' + JSON.stringify(blob(3)));
  assert.deepEqual(t.readNew().entries, []);
  fs.appendFileSync(f, '\n' + lines([{ c: 3 }]));
  assert.deepEqual(t.readNew().entries, [{ c: 3 }]);
});
