// Workflow runs across launches (crash, stop, resume), retried attempts and their cost, the stall
// heuristic, clock-driven status changes, the history window and run notifications. All
// fixtures are synthetic; file times are set explicitly so the fake clock and the files agree.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { AgentAccumulator } from '../src/data/agent';
import { RunNotifier } from '../src/data/notify';
import { WorkflowStore } from '../src/data/store';
import type { RunStatus, RunView } from '../src/shared/protocol';
import { sumCosts } from '../src/shared/pricing';

const T0 = Date.parse('2026-11-20T10:00:00.000Z');
const ms = (s: number) => T0 + s * 1000;
const at = (s: number) => new Date(ms(s)).toISOString();
const MIN = 60;
const SID = '22222222-3333-4444-8555-666666666666';
const RUN = 'wf_launch-test1';
const approx = (actual: number, expected: number, msg?: string) => assert.ok(Math.abs(actual - expected) < 1e-9, `${msg ?? ''} expected ${expected}, got ${actual}`);

type Entry = Record<string, unknown>;
/** An assistant record: `out` output tokens of claude-opus-5-5 ($20 per million). */
const asst = (id: string, s: number, out = 0, content: unknown[] = []): Entry => ({ type: 'assistant', timestamp: at(s), message: { id, model: 'claude-opus-5-5', usage: { output_tokens: out }, content } });
const work = (agent: string, from: number, to: number, out = 50_000): Entry[] => [
  { type: 'user', timestamp: at(from), message: { content: `task for ${agent}` } },
  asst(`${agent}-1`, from, out / 2),
  asst(`${agent}-2`, to, out / 2, [{ type: 'text', text: 'working' }]),
];
const bash = (id: string, s: number, input: Record<string, unknown>): Entry => asst(id, s, 1000, [{ type: 'tool_use', id: `tu-${id}`, name: 'Bash', input: { command: 'make', ...input } }]);

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wflens-launch-'));
const writeJsonl = (f: string, entries: unknown[]) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
};
const touch = (f: string, t: number) => fs.utimesSync(f, new Date(t), new Date(t));

interface RunSpec {
  journal: Entry[];
  agents: Record<string, Entry[]>;
  final?: Entry;
  /** File modification time for the journal, transcripts and run folder (default: the latest record). */
  mtime?: number;
  /** Workflow launch records (seconds) to put in the session's main transcript. */
  sessionLaunches?: number[];
}

function writeRun(spec: RunSpec): { root: string; projects: string; runDir: string } {
  const root = tmp();
  const projects = path.join(root, 'projects');
  const sess = path.join(projects, 'proj', SID);
  const runDir = path.join(sess, 'subagents', 'workflows', RUN);
  fs.mkdirSync(path.join(sess, 'workflows', 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(sess, 'workflows', 'scripts', `demo-${RUN}.js`), `export const meta = { name: 'demo', phases: [{ title: 'A' }] }`);
  writeJsonl(path.join(runDir, 'journal.jsonl'), spec.journal);
  let latest = 0;
  for (const [id, entries] of Object.entries(spec.agents)) {
    writeJsonl(path.join(runDir, `agent-${id}.jsonl`), entries);
    for (const e of entries) latest = Math.max(latest, Date.parse(String(e.timestamp)));
  }
  const mtime = spec.mtime ?? latest;
  for (const n of fs.readdirSync(runDir)) touch(path.join(runDir, n), mtime);
  touch(runDir, mtime);
  if (spec.final) {
    const f = path.join(sess, 'workflows', `${RUN}.json`);
    fs.writeFileSync(f, JSON.stringify(spec.final));
    touch(f, mtime);
  }
  const main = path.join(projects, 'proj', `${SID}.jsonl`);
  writeJsonl(
    main,
    (spec.sessionLaunches ?? []).map((s, i) => ({
      type: 'user',
      timestamp: at(s),
      message: { content: [{ type: 'tool_result', tool_use_id: `toolu_w${i}`, content: 'launched' }] },
      toolUseResult: { status: 'async_launched', taskId: `wlaunch${i}00`, taskType: 'local_workflow', runId: RUN },
    })),
  );
  touch(main, mtime);
  return { root, projects, runDir };
}

function storeFor(projects: string, clock: { now: number }, stallMinutes = 10) {
  return new WorkflowStore({ projectsDir: projects, projects: ['proj'], historyDays: 3650, stallMinutes, now: () => clock.now });
}

const statuses = (r: RunView) => Object.fromEntries(r.agents.map((a) => [a.label, a.status]));
const attemptCosts = (r: RunView) => [...r.agents, ...(r.superseded ?? [])].flatMap((a) => (a.attempts ? a.attempts.map((x) => x.cost) : [a.cost]));

// ------------------------------------------------------------------ launches

test('launches: a clean single-launch run', () => {
  const { projects } = writeRun({
    journal: [
      { type: 'launched' },
      { type: 'started', key: 'k1', agentId: 'aone0001', label: 'one', phase: 'A' },
      { type: 'result', key: 'k1', agentId: 'aone0001', result: 'R1' },
      { type: 'started', key: 'k2', agentId: 'atwo0001', label: 'two', phase: 'A' },
      { type: 'result', key: 'k2', agentId: 'atwo0001', result: 'R2' },
    ],
    agents: { aone0001: work('aone0001', 1, 100), atwo0001: work('atwo0001', 102, 200) },
    final: { status: 'completed', startTime: ms(0), timestamp: at(201), agentCount: 2 },
  });
  const store = storeFor(projects, { now: ms(300) });
  store.refresh();
  const r = store.getRun(RUN)!;
  assert.equal(r.status, 'completed');
  assert.equal(r.launches, 1);
  assert.deepEqual(statuses(r), { one: 'done', two: 'done' });
  assert.equal(r.superseded, undefined);
  assert.equal(r.startedAt, ms(0));
  assert.deepEqual([r.totals.agentsDone, r.totals.agentsTotal], [2, 2]);
  approx(r.totals.cost.usd, 2 * 50_000 * 20e-6);
  store.dispose();
});

test('launches: a run killed during its only launch counts one launch', () => {
  const { projects } = writeRun({
    journal: [
      { type: 'launched' },
      { type: 'started', key: 'k1', agentId: 'aone0001', label: 'one' },
      { type: 'started', key: 'k2', agentId: 'atwo0001', label: 'two' },
    ],
    agents: { aone0001: work('aone0001', 0, 690), atwo0001: work('atwo0001', 0, 695) },
    final: { status: 'killed', startTime: ms(0), timestamp: at(700), agentCount: 2, error: 'Workflow aborted' },
  });
  const store = storeFor(projects, { now: ms(800) });
  store.refresh();
  const r = store.getRun(RUN)!;
  assert.equal(r.status, 'stopped');
  assert.equal(r.launches, 1, 'stopped agents of the only launch are not a second launch');
  assert.deepEqual(statuses(r), { one: 'stopped', two: 'stopped' });
  assert.equal(r.superseded, undefined);
  assert.equal(r.totals.agentsTotal, 2);
  store.dispose();
});

test('launches: crash, then a resume whose prompt keys changed (no final file, no session record)', () => {
  // Launch 1: "one" finished, "two" was running when the session died at 600 s. Launch 2, half an
  // hour later: "one" is replayed from the cache (no journal line), and "two" runs under a new key.
  const { projects } = writeRun({
    journal: [
      { type: 'launched' },
      { type: 'started', key: 'k1', agentId: 'aone0001', label: 'one' },
      { type: 'result', key: 'k1', agentId: 'aone0001', result: 'R1' },
      { type: 'started', key: 'k2', agentId: 'atwo0001', label: 'two' },
      { type: 'started', key: 'k2b', agentId: 'atwo0002', label: 'two' },
    ],
    agents: { aone0001: work('aone0001', 0, 60), atwo0001: work('atwo0001', 61, 600), atwo0002: work('atwo0002', 2400, 2460) },
  });
  const store = storeFor(projects, { now: ms(2470) });
  store.refresh();
  const r = store.getRun(RUN)!;
  assert.equal(r.status, 'running');
  assert.equal(r.launches, 2);
  assert.deepEqual(
    r.agents.map((a) => [a.key, a.status]),
    [
      ['k1', 'cached'],
      ['k2b', 'running'],
    ],
  );
  assert.deepEqual(
    r.superseded?.map((a) => [a.key, a.status]),
    [['k2', 'stopped']],
    'the dead attempt is not a ghost running agent',
  );
  assert.deepEqual([r.totals.agentsDone, r.totals.agentsTotal], [1, 2]);
  assert.equal(r.startedAt, ms(2400), 'elapsed counts from the resume');
  approx(r.totals.cost.usd, 3 * 50_000 * 20e-6, 'the dead attempt was paid for');
  // Superseded calls still resolve.
  assert.equal(store.getAgentDetail({ scope: 'run', runId: RUN, agentKey: 'k2' })?.status, 'stopped');
  store.dispose();
});

test('launches: crash, then a quick resume that re-runs the same keys', () => {
  // The resume came 2 minutes after the crash: re-running a call whose attempt never ended is a new launch.
  const { projects } = writeRun({
    journal: [
      { type: 'launched' },
      { type: 'started', key: 'k1', agentId: 'aone0001', label: 'one' },
      { type: 'started', key: 'k1', agentId: 'aone0002', label: 'one' },
    ],
    agents: { aone0001: work('aone0001', 0, 100, 40_000), aone0002: work('aone0002', 220, 300, 60_000) },
  });
  const store = storeFor(projects, { now: ms(310) });
  store.refresh();
  const r = store.getRun(RUN)!;
  assert.equal(r.launches, 2);
  const [one] = r.agents;
  assert.equal(one.status, 'running');
  assert.equal(one.agentId, 'aone0002');
  assert.deepEqual(
    one.attempts?.map((a) => [a.agentId, a.launch, a.status]),
    [
      ['aone0001', 1, 'stopped'],
      ['aone0002', 2, 'running'],
    ],
  );
  approx(one.attempts![0].cost.usd, 40_000 * 20e-6);
  approx(one.attempts![1].cost.usd, 60_000 * 20e-6);
  approx(one.cost.usd, 100_000 * 20e-6, 'the call costs every attempt');
  approx(r.totals.cost.usd, one.cost.usd);
  assert.equal(one.toolCalls, 0);
  assert.equal(r.startedAt, ms(220));
  store.dispose();
});

test('launches: a resumed run that completed (cache hits, a failed attempt re-run, a superseded failed call)', () => {
  // Launch 1: "one" done; "two" failed; "three" failed. Launch 2 (final.startTime): "one" cached,
  // "two" re-runs under the same key, "three" runs under a new key. The final file lists launch 2.
  const { projects } = writeRun({
    journal: [
      { type: 'launched' },
      { type: 'started', key: 'k1', agentId: 'aone0001', label: 'one' },
      { type: 'result', key: 'k1', agentId: 'aone0001', result: 'R1' },
      { type: 'started', key: 'k2', agentId: 'atwo0001', label: 'two' },
      { type: 'failed', key: 'k2', agentId: 'atwo0001' },
      { type: 'started', key: 'k3old', agentId: 'athree001', label: 'three' },
      { type: 'failed', key: 'k3old', agentId: 'athree001' },
      { type: 'started', key: 'k2', agentId: 'atwo0002', label: 'two' },
      { type: 'result', key: 'k2', agentId: 'atwo0002', result: 'R2' },
      { type: 'started', key: 'k3', agentId: 'athree002', label: 'three' },
      { type: 'result', key: 'k3', agentId: 'athree002', result: 'R3' },
    ],
    agents: {
      aone0001: work('aone0001', 0, 100),
      atwo0001: work('atwo0001', 101, 200, 10_000),
      athree001: work('athree001', 201, 250, 10_000),
      atwo0002: work('atwo0002', 4000, 4100),
      athree002: work('athree002', 4101, 4200),
    },
    final: {
      status: 'completed',
      startTime: ms(3999.9),
      timestamp: at(4201),
      agentCount: 3,
      workflowProgress: [
        { type: 'workflow_agent', agentId: 'aone0001', cached: true },
        { type: 'workflow_agent', agentId: 'atwo0002', attempt: 1 },
        { type: 'workflow_agent', agentId: 'athree002', attempt: 1 },
      ],
    },
  });
  const store = storeFor(projects, { now: ms(5000) });
  store.refresh();
  const r = store.getRun(RUN)!;
  assert.equal(r.status, 'completed');
  assert.equal(r.launches, 2);
  assert.deepEqual(
    r.agents.map((a) => [a.key, a.status]),
    [
      ['k1', 'cached'],
      ['k2', 'done'],
      ['k3', 'done'],
    ],
  );
  assert.deepEqual(
    r.agents[1].attempts?.map((a) => [a.launch, a.status]),
    [
      [1, 'failed'],
      [2, 'done'],
    ],
  );
  assert.deepEqual(r.superseded?.map((a) => [a.key, a.status]), [['k3old', 'failed']], 'a failure of an earlier launch is not a failure of this one');
  assert.deepEqual([r.totals.agentsDone, r.totals.agentsTotal], [3, 3], 'superseded calls are not counted');
  approx(r.totals.cost.usd, sumCosts(attemptCosts(r)).usd);
  approx(r.totals.cost.usd, (3 * 50_000 + 2 * 10_000) * 20e-6, 'every attempt, superseded ones included');
  assert.equal(r.startedAt, ms(3999.9));
  assert.equal(r.endedAt, ms(4201));
  store.dispose();
});

test('launches: session launch records count every launch (no cap at 2); the journal alone finds them too', () => {
  const spec: RunSpec = {
    journal: [
      { type: 'launched' },
      { type: 'started', key: 'k1', agentId: 'aone0001', label: 'one' },
      { type: 'started', key: 'k1', agentId: 'aone0002', label: 'one' },
      { type: 'started', key: 'k1', agentId: 'aone0003', label: 'one' },
    ],
    agents: { aone0001: work('aone0001', 0, 100), aone0002: work('aone0002', 1000, 1100), aone0003: work('aone0003', 2000, 2050) },
    sessionLaunches: [0, 999.95, 1999.97],
  };
  const clock = { now: ms(2060) };
  const withSession = writeRun(spec);
  const s1 = storeFor(withSession.projects, clock);
  s1.refresh();
  const r1 = s1.getRun(RUN)!;
  assert.equal(r1.launches, 3);
  assert.equal(r1.taskId, 'wlaunch200', 'the task id of the latest launch');
  assert.deepEqual(r1.agents[0].attempts?.map((a) => [a.launch, a.status]), [
    [1, 'stopped'],
    [2, 'stopped'],
    [3, 'running'],
  ]);
  assert.equal(r1.startedAt, ms(1999.97));
  s1.dispose();

  const journalOnly = writeRun({ ...spec, sessionLaunches: [] });
  const s2 = storeFor(journalOnly.projects, clock);
  s2.refresh();
  assert.equal(s2.getRun(RUN)!.launches, 3);
  s2.dispose();

  // "launched" lines also mark launches, even when they follow each other quickly.
  const lines = writeRun({
    journal: [
      { type: 'launched' },
      { type: 'started', key: 'k1', agentId: 'aone0001', label: 'one' },
      { type: 'launched' },
      { type: 'started', key: 'k1', agentId: 'aone0002', label: 'one' },
      { type: 'launched' },
      { type: 'started', key: 'k1', agentId: 'aone0003', label: 'one' },
    ],
    agents: { aone0001: work('aone0001', 0, 10), aone0002: work('aone0002', 15, 20), aone0003: work('aone0003', 25, 30) },
  });
  const s3 = storeFor(lines.projects, { now: ms(40) });
  s3.refresh();
  assert.equal(s3.getRun(RUN)!.launches, 3);
  s3.dispose();
});

test('launches: no new launch inside one launch (a quick retry, a long sequential agent)', () => {
  const { projects } = writeRun({
    journal: [
      { type: 'launched' },
      { type: 'started', key: 'k1', agentId: 'aone0001', label: 'one' },
      { type: 'started', key: 'k1', agentId: 'aone0002', label: 'one' },
      { type: 'result', key: 'k1', agentId: 'aone0002', result: 'R1' },
      { type: 'started', key: 'k2', agentId: 'atwo0001', label: 'two' },
    ],
    // a retry 10 s after the first attempt stopped; "two" starts right after "one"'s 40-minute run
    agents: { aone0001: work('aone0001', 0, 30), aone0002: work('aone0002', 40, 40 * MIN), atwo0001: work('atwo0001', 40 * MIN + 2, 40 * MIN + 60) },
  });
  const store = storeFor(projects, { now: ms(40 * MIN + 70) });
  store.refresh();
  const r = store.getRun(RUN)!;
  assert.equal(r.launches, 1);
  assert.deepEqual(statuses(r), { one: 'done', two: 'running' });
  assert.deepEqual(r.agents[0].attempts?.map((a) => a.launch), [1, 1]);
  assert.equal(r.startedAt, ms(0));
  store.dispose();
});

test('launches: agents a resume has just started, before their transcripts exist, belong to it', () => {
  // Launch 1 died with "one" running; the resume (session record at 2400 s) has journaled two
  // "started" lines, re-running "one" and starting "two", whose transcripts are not written yet.
  const { projects } = writeRun({
    journal: [
      { type: 'launched' },
      { type: 'started', key: 'k1', agentId: 'aone0001', label: 'one' },
      { type: 'started', key: 'k1', agentId: 'aone0002', label: 'one' },
      { type: 'started', key: 'k2', agentId: 'atwo0001', label: 'two' },
    ],
    agents: { aone0001: work('aone0001', 0, 600) },
    mtime: ms(2401),
    sessionLaunches: [0, 2400],
  });
  const store = storeFor(projects, { now: ms(2402) });
  store.refresh();
  const r = store.getRun(RUN)!;
  assert.equal(r.status, 'running');
  assert.equal(r.launches, 2);
  assert.deepEqual(statuses(r), { one: 'running', two: 'running' }, 'not superseded while their transcripts are on the way');
  assert.equal(r.superseded, undefined);
  assert.deepEqual(r.agents[0].attempts?.map((a) => [a.launch, a.status]), [
    [1, 'stopped'],
    [2, 'running'],
  ]);
  store.dispose();

  // The same journal tail written before the resume (a crash right after the "started" lines)
  // stays in the launch that wrote it.
  const crashed = writeRun({
    journal: [
      { type: 'launched' },
      { type: 'started', key: 'k1', agentId: 'aone0001', label: 'one' },
      { type: 'result', key: 'k1', agentId: 'aone0001', result: 'R1' },
      { type: 'started', key: 'k2', agentId: 'atwo0001', label: 'two' },
    ],
    agents: { aone0001: work('aone0001', 0, 600) },
    mtime: ms(601),
    sessionLaunches: [0, 2400],
  });
  const s2 = storeFor(crashed.projects, { now: ms(2402) });
  s2.refresh();
  const r2 = s2.getRun(RUN)!;
  assert.deepEqual(statuses(r2), { one: 'cached' });
  assert.deepEqual(r2.superseded?.map((a) => [a.label, a.status]), [['two', 'stopped']]);
  s2.dispose();
});

test('launches: older attempts are loaded on a cold start and their transcripts stay addressable by the latest', () => {
  const { projects, runDir } = writeRun({
    journal: [
      { type: 'launched' },
      { type: 'started', key: 'k1', agentId: 'aone0001', label: 'one' },
      { type: 'started', key: 'k1', agentId: 'aone0002', label: 'one' },
      { type: 'result', key: 'k1', agentId: 'aone0002', result: 'R' },
    ],
    agents: { aone0001: work('aone0001', 0, 100, 30_000), aone0002: work('aone0002', 1000, 1100, 10_000) },
  });
  const store = storeFor(projects, { now: ms(1200) });
  store.refresh();
  const r = store.getRun(RUN)!;
  approx(r.totals.cost.usd, 40_000 * 20e-6);
  assert.equal(r.agents[0].attempts?.length, 2);
  const d = store.getAgentDetail({ scope: 'run', runId: RUN, agentKey: 'k1' })!;
  assert.equal(d.result, 'R');
  assert.equal(d.transcriptPath, path.join(runDir, 'agent-aone0002.jsonl'));
  assert.equal(d.prompt[0].text, 'task for aone0002');
  assert.equal(store.paths(RUN)?.transcript('k1'), path.join(runDir, 'agent-aone0002.jsonl'));
  assert.equal(d.attempts?.length, 2);
  store.dispose();
});

// ------------------------------------------------------------------ stall heuristic

function stallRun(agent: Entry[], extra: Partial<RunSpec> = {}) {
  return writeRun({
    journal: [{ type: 'launched' }, { type: 'started', key: 'k1', agentId: 'awf0000001', label: 'one' }],
    agents: { awf0000001: [{ type: 'user', timestamp: at(0), message: { content: 'go' } }, ...agent] },
    ...extra,
  });
}

test('stall: a pending Bash call may stay quiet up to its declared timeout', () => {
  const { projects } = stallRun([bash('b1', 0, { timeout: 600_000 })]);
  const clock = { now: ms(9 * MIN) };
  const store = storeFor(projects, clock, 3);
  store.refresh();
  assert.equal(store.getRun(RUN)!.status, 'running', '9 minutes into a 10-minute command');
  clock.now = ms(12 * MIN);
  assert.equal(store.poll(), true);
  assert.equal(store.getRun(RUN)!.status, 'stalled', 'past the timeout and its grace');
  store.dispose();

  // Without a timeout, Bash's default (2 minutes) does not extend a 3-minute threshold.
  const plain = stallRun([bash('b2', 0, {})]);
  const s2 = storeFor(plain.projects, { now: ms(4 * MIN) }, 3);
  s2.refresh();
  assert.equal(s2.getRun(RUN)!.status, 'stalled');
  s2.dispose();

  // A call whose result arrived is not pending any more.
  const done = stallRun([bash('b3', 0, { timeout: 600_000 }), { type: 'user', timestamp: at(1), message: { content: [{ type: 'tool_result', tool_use_id: 'tu-b3', content: 'ok' }] } }]);
  const s3 = storeFor(done.projects, { now: ms(5 * MIN) }, 3);
  s3.refresh();
  assert.equal(s3.getRun(RUN)!.status, 'stalled');
  s3.dispose();
});

test('stall: a pending background launch never stalls the run (until the 6-hour cutoff)', () => {
  const { projects } = stallRun([bash('b1', 0, { run_in_background: true })]);
  const clock = { now: ms(60 * MIN) };
  const store = storeFor(projects, clock, 3);
  store.refresh();
  assert.equal(store.getRun(RUN)!.status, 'running');
  clock.now = ms(7 * 60 * MIN);
  store.poll();
  assert.equal(store.getRun(RUN)!.status, 'unknown');
  store.dispose();

  // When open sessions are known, the wait only counts while the run's own session is one of
  // them: a session that closed (or crashed) took its agents with it.
  const OTHER = '99999999-3333-4444-8555-666666666666';
  for (const [open, expected] of [
    [SID, 'running'],
    [OTHER, 'stalled'],
  ] as const) {
    const w = stallRun([bash('b1', 0, { run_in_background: true })]);
    fs.mkdirSync(path.join(w.root, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(w.root, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: open, status: 'busy' }));
    const s = storeFor(w.projects, { now: ms(60 * MIN) }, 3);
    s.refresh();
    assert.equal(s.getRun(RUN)!.status, expected, `open session ${open === SID ? 'is' : 'is not'} the run's`);
    s.dispose();
  }
});

test('stall: a workflow agent waiting on an active child agent is not stalled', () => {
  const agentCall = asst('w1', 0, 1000, [{ type: 'tool_use', id: 'tu-agent', name: 'Agent', input: { description: 'dig', prompt: 'dig' } }]);
  const { projects } = stallRun([agentCall]);
  // The child's transcript sits in the session's subagents/ folder, parented to the workflow agent.
  const sub = path.join(projects, 'proj', SID, 'subagents');
  const child = path.join(sub, 'agent-achild00001.jsonl');
  writeJsonl(child, [{ type: 'user', timestamp: at(1), message: { content: 'dig' } }, asst('c1', 10 * MIN, 100), bash('cb', 10 * MIN + 1, { timeout: 600_000 })]);
  fs.writeFileSync(path.join(sub, 'agent-achild00001.meta.json'), JSON.stringify({ agentType: 'general-purpose', parentAgentId: 'awf0000001', inWorkflowRun: true, spawnDepth: 2 }));
  const clock = { now: ms(11 * MIN) };
  const store = storeFor(projects, clock, 3);
  store.refresh();
  const r = store.getRun(RUN)!;
  assert.equal(r.status, 'running', "the child's activity is the run's");
  assert.equal(r.lastActivity, ms(10 * MIN + 1));
  assert.deepEqual(r.agents[0].children?.map((c) => c.agentId), ['achild00001']);
  clock.now = ms(10 * MIN + 9 * MIN);
  store.poll();
  assert.equal(store.getRun(RUN)!.status, 'running', 'the child waits on a 10-minute command');
  clock.now = ms(10 * MIN + 13 * MIN);
  store.poll();
  assert.equal(store.getRun(RUN)!.status, 'stalled');
  store.dispose();
});

test('loading: a run is loading while the agents its workflow agents started are still being read', () => {
  const agentCall = asst('w1', 0, 1000, [{ type: 'tool_use', id: 'tu-agent', name: 'Agent', input: { description: 'dig', prompt: 'dig' } }]);
  const { projects, runDir } = stallRun([agentCall]);
  const sub = path.join(projects, 'proj', SID, 'subagents');
  const child = path.join(sub, 'agent-achild00001.jsonl');
  const pad = Array.from({ length: 200 }, (_, i) => asst(`p${i}`, 60 + i, 1, [{ type: 'text', text: 'x'.repeat(500) }]));
  writeJsonl(child, [{ type: 'user', timestamp: at(1), message: { content: 'dig' } }, ...pad, asst('c1', 10 * MIN, 100), bash('cb', 10 * MIN + 1, { timeout: 600_000 })]);
  fs.writeFileSync(path.join(sub, 'agent-achild00001.meta.json'), JSON.stringify({ agentType: 'general-purpose', parentAgentId: 'awf0000001', inWorkflowRun: true, spawnDepth: 2 }));
  touch(child, ms(-60)); // older than the run's own files, so it is read after them
  const size = (f: string) => fs.statSync(f).size;
  const own = size(path.join(runDir, 'journal.jsonl')) + size(path.join(runDir, 'agent-awf0000001.jsonl')) + size(path.join(projects, 'proj', `${SID}.jsonl`));
  const store = new WorkflowStore({ projectsDir: projects, projects: ['proj'], historyDays: 3650, stallMinutes: 3, now: () => ms(11 * MIN), readBudgetBytes: own + 8192 });
  store.refresh();
  const partial = store.getRun(RUN)!;
  assert.equal(partial.agents[0].children?.[0]?.agentId, 'achild00001');
  assert.equal(partial.status, 'stalled', "without the child's latest records the run looks quiet");
  assert.equal(partial.loading, true, 'so its status and totals are provisional');
  for (let i = 0; store.loading && i < 100; i++) store.refresh();
  const done = store.getRun(RUN)!;
  assert.equal(done.loading, undefined);
  assert.equal(done.status, 'running', 'the child waits on a 10-minute command');
  store.dispose();
});

test('AgentAccumulator.pendingTools: only the current turn, with declared timeouts', () => {
  const acc = new AgentAccumulator();
  acc.ingest({ type: 'user', timestamp: at(0), message: { content: 'go' } });
  acc.ingest(asst('m1', 1, 1, [{ type: 'tool_use', id: 'old', name: 'Read', input: {} }]));
  acc.ingest(asst('m2', 60, 1, [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'x', timeout: 9e9 } }, { type: 'tool_use', id: 't2', name: 'Agent', input: { run_in_background: true } }]));
  const p = acc.pendingTools();
  assert.deepEqual(
    p.map((x) => [x.id, x.tool, x.waitMs, x.background, x.spawns]),
    [
      ['t1', 'Bash', 600_000, false, false],
      ['t2', 'Agent', undefined, true, false],
    ],
    'an earlier turn left "old" pending: its result was lost',
  );
  acc.ingest({ type: 'user', timestamp: at(70), message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: 'launched' }] } });
  assert.deepEqual(acc.pendingTools().map((x) => x.id), ['t1']);
  acc.ingest({ type: 'user', timestamp: at(71), message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } });
  assert.deepEqual(acc.pendingTools(), []);

  // One streamed message is written as several records: its calls are one turn however far
  // apart their records are (here a long Write input streams for 30 s after the Bash call).
  const streamed = new AgentAccumulator();
  streamed.ingest({ type: 'user', timestamp: at(0), message: { content: 'go' } });
  streamed.ingest(asst('m1', 1, 1, [{ type: 'tool_use', id: 'lost', name: 'Bash', input: { command: 'y' } }]));
  streamed.ingest(asst('m2', 100, 1, [{ type: 'tool_use', id: 'long', name: 'Bash', input: { command: 'x', timeout: 600_000 } }]));
  streamed.ingest(asst('m2', 130, 1, [{ type: 'tool_use', id: 'write', name: 'Write', input: { file_path: '/tmp/x', content: '…' } }]));
  streamed.ingest({ type: 'user', timestamp: at(131), message: { content: [{ type: 'tool_result', tool_use_id: 'write', content: 'ok' }] } });
  assert.deepEqual(streamed.pendingTools().map((x) => [x.id, x.waitMs]), [['long', 600_000]], 'the Bash call of the same message, not the lost one of m1');
});

test('stall: a long command whose message streamed for a while still extends the threshold', () => {
  const { projects } = stallRun([
    asst('m1', 0, 10, [{ type: 'tool_use', id: 'tu-long', name: 'Bash', input: { command: 'make', timeout: 600_000 } }]),
    asst('m1', 30, 10, [{ type: 'tool_use', id: 'tu-w', name: 'Write', input: { file_path: '/tmp/x', content: '…' } }]),
    { type: 'user', timestamp: at(31), message: { content: [{ type: 'tool_result', tool_use_id: 'tu-w', content: 'ok' }] } },
  ]);
  const store = storeFor(projects, { now: ms(8 * MIN) }, 3);
  store.refresh();
  assert.equal(store.getRun(RUN)!.status, 'running', '8 minutes into a 10-minute command');
  store.dispose();
});

// ------------------------------------------------------------------ clock-driven changes

test('poll: statuses that change with the clock alone report a change, once', () => {
  const { root, projects } = stallRun([asst('w1', 0, 10, [{ type: 'text', text: 'thinking' }])]);
  // A live session (this process) with an Agent-tool agent outside workflows.
  fs.mkdirSync(path.join(root, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(root, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: SID, status: 'busy' }));
  const sub = path.join(projects, 'proj', SID, 'subagents');
  writeJsonl(path.join(sub, 'agent-aloose00001.jsonl'), [{ type: 'user', timestamp: at(0), message: { content: 'look' } }, asst('l1', 30, 10)]);
  const clock = { now: ms(60) };
  const store = storeFor(projects, clock, 10);
  let changes = 0;
  store.on('change', () => changes++);
  assert.equal(store.poll(), true, 'first load');
  const g0 = store.getSnapshot().generation;
  assert.equal(store.getRun(RUN)!.status, 'running');
  assert.equal(store.getSnapshot().agents[0].status, 'running');
  clock.now = ms(5 * MIN);
  assert.equal(store.poll(), false, 'nothing changed');
  clock.now = ms(11 * MIN);
  assert.equal(store.poll(), true, 'running -> stalled without any file change');
  assert.equal(store.getRun(RUN)!.status, 'stalled');
  assert.ok(store.getSnapshot().generation > g0, 'a new generation for consumers that cache by it');
  assert.equal(store.poll(), false, 'reported once');
  clock.now = ms(7 * 60 * MIN);
  assert.equal(store.refreshNow(), true, 'stalled -> unknown, agent running -> stopped');
  assert.equal(changes, 1, 'refreshNow emits change');
  assert.equal(store.getRun(RUN)!.status, 'unknown');
  assert.equal(store.getSnapshot().agents[0].status, 'stopped');
  store.dispose();
});

// ------------------------------------------------------------------ history window

test('historyDays: runs and sessions that age past the window are dropped; an active run is kept', () => {
  const now = Date.now();
  const iso = (t: number) => new Date(t).toISOString();
  const root = tmp();
  const projects = path.join(root, 'projects');
  const sess = path.join(projects, 'proj', SID);
  const runDir = path.join(sess, 'subagents', 'workflows', RUN);
  writeJsonl(path.join(runDir, 'journal.jsonl'), [{ type: 'launched' }, { type: 'started', key: 'k1', agentId: 'aone0001', label: 'one' }]);
  writeJsonl(path.join(runDir, 'agent-aone0001.jsonl'), [{ type: 'assistant', timestamp: iso(now - 1000), message: { id: 'm', usage: { output_tokens: 1 }, content: [] } }]);
  writeJsonl(path.join(projects, 'proj', `${SID}.jsonl`), [{ type: 'assistant', timestamp: iso(now - 1000), message: { id: 'x', usage: { output_tokens: 1 }, content: [] } }]);
  const clock = { now };
  const store = new WorkflowStore({ projectsDir: projects, projects: ['proj'], historyDays: 7, now: () => clock.now });
  store.refresh();
  assert.ok(store.getRun(RUN));
  assert.equal(store.getSnapshot().sessions.length, 1);

  // The run folder looks old, but its agent is still writing: kept.
  const old = now - 30 * 86400e3;
  for (const f of [path.join(runDir, 'journal.jsonl'), runDir]) touch(f, old);
  store.refresh();
  assert.ok(store.getRun(RUN), 'a loaded run with recent activity stays');

  // Eight days later, with nothing new: both are dropped, with their state.
  clock.now = now + 8 * 86400e3;
  assert.equal(store.refresh(), true);
  assert.equal(store.getRun(RUN), undefined);
  assert.equal(store.getSnapshot().runs.length, 0);
  assert.equal(store.getSnapshot().sessions.length, 0);
  store.dispose();
});

test('setOptions: stallMinutes and historyDays apply without reloading', () => {
  const { projects } = stallRun([asst('w1', 0, 10)]);
  const clock = { now: ms(6 * MIN) };
  const store = storeFor(projects, clock, 10);
  store.refresh();
  assert.equal(store.getRun(RUN)!.status, 'running');
  let changes = 0;
  store.on('change', () => changes++);
  assert.equal(store.setOptions({ stallMinutes: 5 }), true);
  assert.equal(changes, 1);
  assert.equal(store.getRun(RUN)!.status, 'stalled');
  assert.equal(store.setOptions({ stallMinutes: 5 }), false);
  // A new clock is used from then on (functions are compared by identity, not serialized).
  store.setOptions({ now: () => ms(7 * 60 * MIN) });
  assert.equal(store.poll(), true);
  assert.equal(store.getRun(RUN)!.status, 'unknown');
  store.dispose();
});

// ------------------------------------------------------------------ notifications

const runAt = (runId: string, status: RunStatus) => ({ runId, status }) as RunView;

test('RunNotifier: once per real transition, stall cooldown, priming', () => {
  const clock = { now: 0 };
  const n = new RunNotifier({ stallCooldownMs: 30 * 60e3, now: () => clock.now });
  const kinds = (runs: Array<[string, RunStatus]>) => n.update(runs.map(([id, s]) => runAt(id, s))).map((x) => `${x.run.runId}:${x.kind}`);
  assert.deepEqual(kinds([['r1', 'running'], ['r2', 'completed']]), [], 'the first snapshot only primes');
  assert.deepEqual(kinds([['r1', 'running'], ['r2', 'completed']]), []);
  clock.now = 10 * 60e3;
  assert.deepEqual(kinds([['r1', 'stalled']]), ['r1:stalled']);
  // Flapping within the cooldown: no repeated toasts.
  for (let i = 0; i < 5; i++) {
    clock.now += 60e3;
    assert.deepEqual(kinds([['r1', 'running']]), []);
    clock.now += 60e3;
    assert.deepEqual(kinds([['r1', 'stalled']]), []);
  }
  // After the cooldown, a new stall is reported again.
  clock.now += 31 * 60e3;
  kinds([['r1', 'running']]);
  assert.deepEqual(kinds([['r1', 'stalled']]), ['r1:stalled']);
  // Stopped only from running; completed once; a relaunch that completes again is new.
  assert.deepEqual(kinds([['r1', 'stopped']]), [], 'stalled -> stopped is not reported');
  assert.deepEqual(kinds([['r1', 'running']]), []);
  assert.deepEqual(kinds([['r1', 'stopped']]), ['r1:stopped']);
  assert.deepEqual(kinds([['r1', 'running']]), []);
  assert.deepEqual(kinds([['r1', 'completed']]), ['r1:completed']);
  assert.deepEqual(kinds([['r1', 'completed']]), []);
  // A run ending resets the cooldown: its next launch can stall and be reported at once.
  kinds([['r1', 'running']]);
  assert.deepEqual(kinds([['r1', 'stalled']]), ['r1:stalled']);
  assert.deepEqual(kinds([['r1', 'failed']]), ['r1:failed']);
  // A run seen for the first time is not reported, and unknown -> stalled is not a stall.
  assert.deepEqual(kinds([['r3', 'failed']]), []);
  assert.deepEqual(kinds([['r4', 'unknown']]), []);
  assert.deepEqual(kinds([['r4', 'stalled']]), []);
});

test('RunNotifier: a run that is still loading is neither reported nor recorded', () => {
  const n = new RunNotifier();
  const at = (runId: string, status: RunStatus, loading?: boolean) => ({ runId, status, loading }) as RunView;
  const kinds = (runs: RunView[]) => n.update(runs).map((x) => `${x.run.runId}:${x.kind}`);
  // r2's final file is not read yet: its "unknown" is provisional and does not prime it.
  assert.deepEqual(kinds([at('r1', 'running'), at('r2', 'unknown', true)]), []);
  assert.deepEqual(kinds([at('r1', 'running'), at('r2', 'completed')]), [], 'its first settled status primes it');
  // A reload: both are read again. r2 was completed and still is; r1 really completed meanwhile.
  assert.deepEqual(kinds([at('r1', 'unknown', true), at('r2', 'unknown', true)]), []);
  assert.deepEqual(kinds([at('r1', 'stalled', true), at('r2', 'running', true)]), [], 'loading runs keep their last settled status');
  assert.deepEqual(kinds([at('r1', 'completed'), at('r2', 'completed')]), ['r1:completed']);
  // A first snapshot taken while everything loads primes nothing; nothing is reported then either.
  const m = new RunNotifier();
  assert.deepEqual(m.update([at('r5', 'unknown', true)]), []);
  assert.deepEqual(m.update([at('r5', 'failed')]), []);
  assert.deepEqual(m.update([at('r5', 'running')]), []);
  assert.deepEqual(m.update([at('r5', 'failed')]).map((x) => x.kind), ['failed']);
});
