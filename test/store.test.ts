import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { AgentAccumulator, framedText, promptTask } from '../src/data/agent';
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

test('WorkflowStore: a quiet run whose session is known to be closed is not running: ownerClosed, with its interrupted agents', () => {
  const config = tmp();
  const root = path.join(config, 'projects');
  fs.mkdirSync(root);
  const SID = '5e551234-5678-4000-8000-000000000001';
  const runId = makeRun(root, {
    journal: [
      { type: 'started', key: 'k1', agentId: 'a1', label: 'one', phase: 'A' },
      { type: 'result', key: 'k1', agentId: 'a1', result: 'R1' },
      { type: 'started', key: 'k2', agentId: 'a2', label: 'two', phase: 'B' },
    ],
  });
  const sessions = path.join(config, 'sessions');
  fs.mkdirSync(sessions);
  const later = Date.now() + 30 * 60_000;
  const open = (id: string) => fs.writeFileSync(path.join(sessions, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: id, status: 'idle' }));
  // another session is open, the run's is not: its agents died with it
  open('99999999-5678-4000-8000-000000000009');
  let store = new WorkflowStore({ projectsDir: root, configDir: config, projects: ['proj'], historyDays: 30, now: () => later });
  store.refresh();
  let run = store.getRun(runId)!;
  assert.deepEqual([run.status, run.ownerClosed, run.interrupted], ['stalled', true, 1]);
  // its session is open: only quiet (it may be waiting), nothing counted as interrupted
  open(SID);
  store = new WorkflowStore({ projectsDir: root, configDir: config, projects: ['proj'], historyDays: 30, now: () => later });
  store.refresh();
  run = store.getRun(runId)!;
  assert.equal(run.ownerClosed, undefined);
  assert.ok(!run.interrupted);
});

test('WorkflowStore: what a Pause saves (interrupted calls, the paused attempt, edits)', () => {
  const root = tmp();
  const now = Date.now();
  const ts = (msAgo: number) => new Date(now - msAgo).toISOString();
  const runId = makeRun(root, {
    journal: [
      { type: 'started', key: 'k1', agentId: 'a1', label: 'one', phase: 'A' },
      { type: 'result', key: 'k1', agentId: 'a1', result: 'R1' },
      { type: 'started', key: 'k2', agentId: 'a2', label: 'two', phase: 'B' },
      { type: 'started', key: 'k3', agentId: 'a4', label: 'three', phase: 'B' },
      { type: 'started', key: 'k3', agentId: 'a5', label: 'three', phase: 'B' },
    ],
    agents: {
      a1: [{ type: 'assistant', timestamp: ts(900_000), message: { id: 'x', content: [] } }],
      a2: [
        { type: 'user', cwd: '/repo', timestamp: ts(800_000), message: { role: 'user', content: '[Workflow harness — computed task] The computed task text follows:\n  Extract the guard\n  in src/a.ts' } },
        { type: 'assistant', timestamp: ts(790_000), message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'TodoWrite', input: { todos: [{ content: 'extract', status: 'completed' }, { content: 'test', status: 'in_progress' }] } }] } },
        { type: 'assistant', timestamp: ts(780_000), message: { id: 'm2', content: [{ type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: '/repo/src/a.ts', old_string: 'a', new_string: 'b' } }] } },
        { type: 'user', timestamp: ts(779_000), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'ok' }] } },
        { type: 'assistant', timestamp: ts(770_000), message: { id: 'm3', content: [{ type: 'text', text: 'Testing now.' }, { type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'npm test', description: 'Run tests' } }] } },
      ],
      a4: [{ type: 'assistant', timestamp: ts(700_000), message: { id: 'q', content: [] } }],
      a5: [{ type: 'assistant', timestamp: ts(9_000), message: { id: 'r', content: [] } }],
    },
    final: { status: 'killed', timestamp: ts(1_000), startTime: now - 1_000_000 },
  });
  const store = new WorkflowStore({ projectsDir: root, projects: ['proj'], historyDays: 30 });
  store.refresh();
  const run = store.getRun(runId)!;
  assert.equal(run.status, 'stopped');
  assert.equal(run.interrupted, 2);
  // a call started again under a new agent id: its latest attempt is the paused one
  assert.deepEqual(store.interruptedCalls(runId).map((c) => [c.key, c.agentId]), [
    ['k2', 'a2'],
    ['k3', 'a5'],
  ]);
  const d = store.attemptDetail(runId, 'a2')!;
  assert.equal(d.cwd, '/repo');
  assert.equal(d.isolated, false);
  assert.equal(d.task, 'Extract the guard\nin src/a.ts', 'the goal: the computed task without the harness frame');
  assert.deepEqual(d.files, ['/repo/src/a.ts']);
  assert.deepEqual(d.steps.map((s) => s.tool), ['TodoWrite', 'Edit', 'Bash']);
  assert.equal(d.interrupted?.tool, 'Bash', 'the tool call it was waiting on');
  assert.deepEqual(d.todos, [{ status: 'completed', text: 'extract' }, { status: 'in_progress', text: 'test' }]);
  assert.equal(d.lastText, 'Testing now.');
  assert.deepEqual([...store.runFileEditors(runId)], [['/repo/src/a.ts', ['two']]]);
  assert.equal(store.callFinished(runId, 'k1'), true);
  assert.equal(store.callFinished(runId, 'k2'), false);
  assert.equal(store.journalPosition(runId), 5);
  assert.equal(store.journalPosition('wf_unknown-run'), undefined);
});

test('WorkflowStore: Resume continues an interrupted agent under its agent id: a repeated "started" line is one attempt', () => {
  const root = tmp();
  const now = Date.now();
  const ts = (msAgo: number) => new Date(now - msAgo).toISOString();
  const journal: object[] = [
    { type: 'launched' },
    { type: 'started', key: 'k1', agentId: 'a1', label: 'one', phase: 'A' },
    { type: 'result', key: 'k1', agentId: 'a1', result: 'R1' },
    { type: 'started', key: 'k2', agentId: 'a2', label: 'two', phase: 'B' },
  ];
  const again = { type: 'started', key: 'k2', agentId: 'a2', label: 'two', phase: 'B' };
  const agents = {
    a1: [{ type: 'assistant', timestamp: ts(900_000), message: { id: 'x', content: [] } }] as object[],
    a2: [
      { type: 'user', timestamp: ts(800_000), message: { role: 'user', content: 'Two' } },
      { type: 'assistant', timestamp: ts(790_000), message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/repo/a.ts', old_string: 'a', new_string: 'b' } }] } },
    ] as object[],
  };
  // makeRun with the journal and the final file last written at these times (ms ago)
  const write = (lines: object[], journalAgo: number, final: Record<string, unknown>, finalAgo: number) => {
    const runId = makeRun(root, { journal: lines, agents, final });
    const session = path.join(root, 'proj', '5e551234-5678-4000-8000-000000000001');
    const at = (f: string, ago: number) => fs.utimesSync(f, (now - ago) / 1000, (now - ago) / 1000);
    at(path.join(session, 'subagents', 'workflows', runId, 'journal.jsonl'), journalAgo);
    at(path.join(session, 'workflows', `${runId}.json`), finalAgo);
    const store = new WorkflowStore({ projectsDir: root, projects: ['proj'], historyDays: 30 });
    store.refresh();
    return { store, run: store.getRun(runId)!, runId };
  };
  // stopped (paused): a pause records the journal position
  let { store, run, runId } = write(journal, 780_000, { status: 'killed', timestamp: ts(700_000), startTime: now - 1_000_000 }, 700_000);
  assert.deepEqual([run.status, run.interrupted], ['stopped', 1]);
  const pos = store.journalPosition(runId)!;
  assert.equal(pos, 4);
  assert.equal(store.launchedSince(runId, pos), false);
  assert.equal(store.launchedSince(runId, pos - 1), true, 'the "started" line before it');
  // a line written late that launches nothing (a result of a finished call) is not a relaunch
  ({ store, run, runId } = write([...journal, { type: 'result', key: 'k1', agentId: 'a1', result: 'R1' }], 600_000, { status: 'killed', timestamp: ts(700_000), startTime: now - 1_000_000 }, 700_000));
  assert.equal(store.launchedSince(runId, pos), false);
  assert.equal(store.launchedSince('wf_unknown-run', 0), false);
  // resumed: the journal names a2 again (no new "launched" line), and a2 goes on
  agents.a2.push({ type: 'assistant', timestamp: ts(5_000), message: { id: 'm2', content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: { description: 'Testing' } }] } });
  ({ store, run, runId } = write([...journal, again], 6_000, { status: 'killed', timestamp: ts(700_000), startTime: now - 1_000_000 }, 700_000));
  assert.equal(run.status, 'running');
  assert.equal(store.launchedSince(runId, pos), true, 'relaunched since the pause');
  let two = run.agents.find((a) => a.key === 'k2')!;
  assert.deepEqual([two.agentId, two.status, two.attempts], ['a2', 'running', undefined], 'one attempt, not two');
  assert.equal(run.superseded?.length ?? 0, 0);
  assert.equal(run.interrupted, undefined, 'running: nothing interrupted');
  // stopped again: still one interrupted call with one attempt
  ({ store, run, runId } = write([...journal, again], 6_000, { status: 'killed', timestamp: ts(1_000), startTime: now - 1_000_000 }, 1_000));
  assert.deepEqual([run.status, run.interrupted], ['stopped', 1]);
  assert.deepEqual(store.interruptedCalls(runId).map((c) => [c.key, c.agentId]), [['k2', 'a2']]);
  two = run.agents.find((a) => a.key === 'k2')!;
  assert.equal(two.attempts, undefined);
  // it finishes: no interrupted call, and the call counts as finished
  ({ store, run, runId } = write([...journal, again, { type: 'result', key: 'k2', agentId: 'a2', result: 'R2' }], 2_000, { status: 'completed', timestamp: ts(500), startTime: now - 1_000_000, result: 'ok' }, 500));
  assert.equal(run.status, 'completed');
  assert.equal(run.interrupted, undefined);
  assert.deepEqual(store.interruptedCalls(runId), []);
  assert.equal(store.callFinished(runId, 'k2'), true);
});

test('AgentAccumulator: the start is the latest record before the first response, not a copied older one', () => {
  const iso = (s: number) => new Date(Date.UTC(2026, 11, 21, 21, 0, s)).toISOString();
  const H = 3600;
  // a workflow agent on recent Claude Code: queued commands and the relayed user request copied
  // from the launching session, with their own (older) timestamps, then the agent's task
  const acc = new AgentAccumulator();
  acc.ingest({ type: 'attachment', timestamp: iso(0), attachment: { type: 'queued_command', prompt: 'first request' } });
  acc.ingest({ type: 'attachment', timestamp: iso(2 * H), attachment: { type: 'queued_command', prompt: 'yes' } });
  acc.ingest({ type: 'user', timestamp: iso(2 * H), message: { role: 'user', content: '[Workflow harness — user request] yes' } });
  acc.ingest({ type: 'user', timestamp: iso(2 * H + 140), message: { role: 'user', content: 'Do the task.' } });
  acc.ingest({ type: 'attachment', timestamp: iso(2 * H + 140), attachment: { type: 'environment' } });
  acc.ingest({ type: 'api-request', timestamp: iso(2 * H + 141), id: 'r1' });
  acc.ingest({ type: 'assistant', timestamp: iso(2 * H + 143), message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'On it.' }] } });
  acc.ingest({ type: 'user', timestamp: iso(2 * H + 150), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] } });
  acc.ingest({ type: 'assistant', timestamp: iso(2 * H + 250), message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } });
  assert.equal(acc.firstAt, Date.parse(iso(2 * H + 140)), 'the task, not the copied records');
  assert.equal(acc.lastAt! - acc.firstAt!, 110_000, 'about two minutes, not two hours');

  // a plain agent: its prompt
  const plain = new AgentAccumulator();
  plain.ingest({ type: 'user', timestamp: iso(10), message: { role: 'user', content: 'Task.' } });
  plain.ingest({ type: 'assistant', timestamp: iso(14), message: { id: 'p1', role: 'assistant', content: [{ type: 'text', text: 'Ok.' }] } });
  assert.equal(plain.firstAt, Date.parse(iso(10)));

  // a fork: its first record is the copied parent message (stamped when it starts); later
  // records never move the start
  const fork = new AgentAccumulator();
  fork.ingest({ type: 'fork-context-ref', agentId: 'f1' });
  fork.ingest({ type: 'assistant', parentUuid: null, timestamp: iso(20), message: { id: 'parent', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Agent', input: {} }] } });
  fork.ingest({ type: 'user', timestamp: iso(21), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'forked' }] } });
  fork.ingest({ type: 'assistant', timestamp: iso(25), message: { id: 'f-own', role: 'assistant', content: [{ type: 'text', text: 'Fork task.' }] } });
  assert.equal(fork.firstAt, Date.parse(iso(20)));

  // no response yet: the latest prompt record so far
  const waiting = new AgentAccumulator();
  waiting.ingest({ type: 'attachment', timestamp: iso(0), attachment: { type: 'queued_command', prompt: 'old' } });
  waiting.ingest({ type: 'user', timestamp: iso(H), message: { role: 'user', content: 'Task.' } });
  assert.equal(waiting.firstAt, Date.parse(iso(H)));
});

test('AgentAccumulator: the task of a workflow agent without the harness frame', () => {
  const framed = [
    '[Workflow harness — computed task] The workflow script computed this agent\'s task at runtime; it is relayed verbatim. The computed task text follows:',
    '  Extract the API-key check into a guard.',
    '',
    '    - keep the error message',
    '  Then test it.',
  ].join('\n');
  const acc = new AgentAccumulator();
  acc.ingest({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: framed } });
  assert.equal(promptTask(acc.prompt), 'Extract the API-key check into a guard.\n\n  - keep the error message\nThen test it.');
  // not framed: as it is
  assert.equal(framedText('Just do it.\nCarefully.'), 'Just do it.\nCarefully.');
  assert.equal(framedText('Preamble:\n  indented\nnot indented'), 'Preamble:\n  indented\nnot indented', 'a later line not indented: not a frame');
  assert.equal(framedText('  starts indented'), '  starts indented');
  assert.equal(promptTask([{ label: 'Prompt', text: 'Preamble:\n  kept as it is' }]), 'Preamble:\n  kept as it is', 'a plain prompt is not unframed');
  assert.equal(promptTask([]), undefined);
});
