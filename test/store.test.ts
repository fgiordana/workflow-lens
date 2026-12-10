import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { AgentAccumulator } from '../src/data/agent';
import { JsonlTail } from '../src/data/jsonl';
import { discoverDefinitions } from '../src/data/definitions';
import { WorkflowStore, defaultProjectsDir, parseScriptMeta, projectSlug } from '../src/data/store';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wflens-'));

test('JsonlTail: incremental reads, partial lines, malformed lines, truncation', () => {
  const dir = tmp();
  const f = path.join(dir, 'a.jsonl');
  fs.writeFileSync(f, '{"a":1}\n{"b":');
  const t = new JsonlTail(f);
  assert.deepEqual(t.readNew().entries, [{ a: 1 }]);
  fs.appendFileSync(f, '2}\nnot json\n{"c":3}\n');
  assert.deepEqual(t.readNew().entries, [{ b: 2 }, { c: 3 }]);
  assert.deepEqual(t.readNew(), { entries: [], more: false });
  fs.writeFileSync(f, '{"d":4}\n'); // shrink => restart
  assert.deepEqual(t.readNew().entries, [{ d: 4 }]);
  assert.deepEqual(new JsonlTail(path.join(dir, 'missing.jsonl')).readNew(), { entries: [], more: false });
});

test('parseScriptMeta: name, description, phases; no evaluation', () => {
  const src = `export const meta = {
    name: 'my-flow',
    description: "Does \\"things\\", {braces} inside",
    phases: [{ title: 'Scan', detail: 'grep it' }, { title: 'Fix' }],
  }
  throw new Error('never executed')`;
  const m = parseScriptMeta(src);
  assert.equal(m.name, 'my-flow');
  assert.equal(m.description, 'Does "things", {braces} inside');
  assert.deepEqual(m.phases, [
    { index: 1, title: 'Scan', detail: 'grep it' },
    { index: 2, title: 'Fix', detail: undefined },
  ]);
  assert.deepEqual(parseScriptMeta('garbage'), { phases: [] });
});

test('AgentAccumulator: prompt parts, tool matching, usage dedupe, files and images', () => {
  const acc = new AgentAccumulator('/ws');
  const ts = (s: number) => new Date(1_700_000_000_000 + s * 1000).toISOString();
  acc.ingest({ type: 'user', timestamp: ts(0), message: { content: '[Workflow harness — user request] hello' } });
  acc.ingest({ type: 'user', timestamp: ts(1), message: { content: [{ type: 'text', text: '[Workflow harness — computed task] do X' }] } });
  const usage = { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, output_tokens: 20, output_tokens_details: { thinking_tokens: 7 } };
  acc.ingest({ type: 'assistant', timestamp: ts(2), message: { id: 'm1', model: 'claude-x', usage, content: [{ type: 'tool_use', id: 't1', name: 'Write', input: { file_path: '/ws/src/a.ts' } }] } });
  acc.ingest({ type: 'assistant', timestamp: ts(2), message: { id: 'm1', usage, content: [{ type: 'tool_use', id: 't2', name: 'Read', input: { file_path: '/ws/.out/x.png' } }] } });
  acc.ingest({ type: 'user', timestamp: ts(5), message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }, { type: 'tool_result', tool_use_id: 't2', content: [{ type: 'image' }], is_error: false }] } });
  acc.ingest({ type: 'assistant', timestamp: ts(6), message: { id: 'm2', usage: { output_tokens: 3 }, content: [{ type: 'text', text: 'All done\nsecond line' }] } });
  assert.deepEqual(acc.prompt.map((p) => p.label), ['User request (context)', 'Task']);
  assert.equal(acc.prompt[1].text, 'do X');
  assert.equal(acc.toolCalls, 2);
  assert.equal(acc.model, 'claude-x');
  assert.deepEqual(acc.tokens, { input: 10, cacheRead: 100, cacheWrite: 5, output: 23, thinking: 7 }); // m1 counted once
  const t1 = acc.activity.find((a) => a.id === 't1')!;
  assert.equal(t1.output, 'ok');
  assert.equal(t1.durationMs, 3000);
  assert.equal(t1.pending, false);
  assert.deepEqual(acc.getFiles().map((f) => f.display), ['src/a.ts']);
  assert.deepEqual(acc.getImages().map((i) => [i.display, i.op]), [['.out/x.png', 'read']]);
  assert.equal(acc.lastText, 'All done\nsecond line');
  acc.ingest(null);
  acc.ingest({ type: 'assistant', message: { content: 'not-an-array' } }); // tolerated
});

function makeRun(root: string, opts: { final?: object; journal: object[]; agents?: Record<string, object[]> }) {
  const session = path.join(root, 'proj', '5e551234-5678-4000-8000-000000000001'); // a session id
  const runId = 'wf_test-run1';
  const runDir = path.join(session, 'subagents', 'workflows', runId);
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(path.join(session, 'workflows', 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(session, 'workflows', 'scripts', `demo-${runId}.js`), `export const meta = { name: 'demo', description: 'd', phases: [{ title: 'A' }, { title: 'B' }] }`);
  fs.writeFileSync(path.join(runDir, 'journal.jsonl'), opts.journal.map((e) => JSON.stringify(e)).join('\n') + '\n');
  for (const [id, entries] of Object.entries(opts.agents ?? {})) {
    fs.writeFileSync(path.join(runDir, `agent-${id}.jsonl`), entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  }
  if (opts.final) fs.writeFileSync(path.join(session, 'workflows', `${runId}.json`), JSON.stringify(opts.final));
  return runId;
}

test('WorkflowStore: resumed run marks cached agents, running agents, run status', () => {
  const root = tmp();
  const now = Date.now();
  const ts = (msAgo: number) => new Date(now - msAgo).toISOString();
  const runId = makeRun(root, {
    journal: [
      { type: 'launched' },
      { type: 'started', key: 'k1', agentId: 'a1', label: 'one', phase: 'A' },
      { type: 'started', key: 'k2', agentId: 'a2', label: 'two', phase: 'B' },
      { type: 'result', key: 'k1', agentId: 'a1', result: 'R1' },
      // resume: real journals do not always append another "launched" line
      { type: 'started', key: 'k2', agentId: 'a3', label: 'two', phase: 'B' },
    ],
    agents: {
      a1: [{ type: 'assistant', timestamp: ts(600_000), message: { id: 'x', usage: { output_tokens: 5 }, content: [] } }],
      a2: [{ type: 'assistant', timestamp: ts(500_000), message: { id: 'z', content: [] } }],
      a3: [{ type: 'assistant', timestamp: ts(5_000), message: { id: 'y', content: [{ type: 'tool_use', id: 'u', name: 'Bash', input: { description: 'Doing work' } }] } }],
    },
    final: { status: 'killed', timestamp: ts(400_000), startTime: now - 900_000, logs: ['hello'] },
  });
  const store = new WorkflowStore({ projectsDir: root, projects: ['proj'], historyDays: 30 });
  store.refresh();
  const run = store.getRun(runId)!;
  assert.equal(run.name, 'demo');
  assert.equal(run.status, 'running', 'relaunch after the final file => running');
  assert.equal(run.launches, 2);
  const [one, two] = run.agents;
  assert.equal(one.status, 'cached');
  assert.equal(two.status, 'running');
  assert.equal(two.agentId, 'a3');
  assert.equal(two.lastAction, 'Bash: Doing work');
  assert.deepEqual(run.phases.map((p) => p.title), ['A', 'B']);
  assert.equal(run.logs.length, 0, 'logs from a stale final file are not shown as current');
  const d = store.getAgentDetail({ scope: 'run', runId, agentKey: 'k1' })!;
  assert.equal(d.result, 'R1');
});

test('WorkflowStore: final file describes the run when nothing happened after it', () => {
  const root = tmp();
  const now = Date.now();
  const runId = makeRun(root, {
    journal: [{ type: 'launched' }, { type: 'started', key: 'k1', agentId: 'a1', label: 'one' }, { type: 'result', key: 'k1', agentId: 'a1', result: { ok: true } }],
    final: { status: 'completed', timestamp: new Date(now + 5000).toISOString(), result: { winner: 1 }, logs: ['l1'] },
  });
  const store = new WorkflowStore({ projectsDir: root, projects: ['proj'], historyDays: 30 });
  store.refresh();
  const run = store.getRun(runId)!;
  assert.equal(run.status, 'completed');
  assert.deepEqual(run.result, { winner: 1 });
  assert.deepEqual(run.logs, ['l1']);
  assert.equal(run.agents[0].status, 'done');
  assert.equal(run.totals.agentsDone, 1);
});

test('WorkflowStore: real data of this project parses without throwing', () => {
  const ws = path.resolve(__dirname, '..'); // dist-test/ -> repo root
  const dir = path.join(defaultProjectsDir(), projectSlug(ws));
  if (!fs.existsSync(dir)) return; // not on this machine
  const store = new WorkflowStore({ projectsDir: defaultProjectsDir(), projects: [projectSlug(ws)], workspaceRoot: ws, historyDays: 365 });
  store.refresh();
  for (let i = 0; i < 500 && store.loading; i++) store.refresh(); // large transcripts load in slices
  const snap = store.getSnapshot();
  for (const r of snap.runs) {
    assert.match(r.runId, /^wf_/);
    assert.ok(r.totals.cost.usd >= 0 && isFinite(r.totals.cost.usd));
    for (const a of r.agents) store.getAgentDetail({ scope: 'run', runId: r.runId, agentKey: a.key });
  }
  const flat = (l: typeof snap.agents): typeof snap.agents => l.flatMap((a) => [a, ...flat((a.children ?? []) as typeof snap.agents)]);
  for (const a of flat(snap.agents)) {
    assert.ok(a.cost.usd >= 0 && isFinite(a.cost.usd));
    assert.ok(store.getAgentDetail({ scope: 'session', sessionId: a.sessionId, agentId: a.agentId }));
  }
  for (const t of snap.tasks) {
    assert.match(t.id, /^[a-z0-9]{6,20}$/);
    store.taskOutputPath(t.sessionId, t.id);
  }
  for (const s of snap.sessions) assert.ok(s.totalCost.usd >= s.mainCost.usd - 1e-9 && isFinite(s.totalCost.usd));
  // Subagent definitions visible from this workspace (read-only discovery).
  const defs = discoverDefinitions({ workspaceRoot: ws, configDir: path.dirname(defaultProjectsDir()), listing: store.agentListing(projectSlug(ws))?.listing });
  assert.ok(defs.some((d) => d.source === 'builtin'));
  for (const d of defs) {
    assert.ok(d.name && (d.source === 'builtin' || d.fromListingOnly || d.path));
    assert.equal(d.editable, d.source === 'project' || d.source === 'user');
  }
  store.dispose();
});
