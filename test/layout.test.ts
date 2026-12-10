// Claude Code's layout is defined once (bridge/claude-layout.mjs): the extension's data layer, the
// hook bridge and the terminal viewer must agree on ids, folders and the journal. Temp folders only.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import * as layout from '../bridge/claude-layout.mjs';
import * as lib from '../bridge/lib.mjs';
import { checkRun } from '../src/host/bridge';
import * as live from '../src/data/live';
import * as store from '../src/data/store';
import { TASK_ID_RE } from '../src/data/tasks';
import { projectsDirFor } from '../scripts/wfview';
import type { RunView } from '../src/shared/protocol';

const SID = '7a7a7a7a-1111-4222-8333-444444444444';
const NOW = Date.now();
const iso = (t: number) => new Date(t).toISOString();
const min = 60_000;
const lines = (entries: object[]) => entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
const touch = (f: string, t: number) => fs.utimesSync(f, t / 1000, t / 1000);

/** A temp config folder with one project (`root`) and its Claude project folder. */
function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wflens-layout-'));
  const config = path.join(base, 'config');
  const root = path.join(base, 'my project');
  fs.mkdirSync(root, { recursive: true });
  const projectsDir = layout.projectsDirOf(config);
  const projectDir = layout.projectDirOf(projectsDir, root);
  fs.mkdirSync(projectDir, { recursive: true });
  return { base, config, root, projectsDir, projectDir, slug: layout.projectSlug(root) };
}
type Env = ReturnType<typeof setup>;

interface RunSpec {
  runId: string;
  session?: string;
  journal: object[];
  /** agent id -> time of its last record */
  agents?: Record<string, number>;
  final?: { status: string; timestamp: number; mtime?: number };
  journalAt: number;
  script?: string | null;
}

function writeRun(env: Env, r: RunSpec) {
  const sdir = layout.sessionDirOf(env.projectDir, r.session ?? SID);
  const rdir = layout.runDirOf(sdir, r.runId);
  fs.mkdirSync(rdir, { recursive: true });
  const j = layout.journalPath(rdir);
  fs.writeFileSync(j, lines(r.journal));
  touch(j, r.journalAt);
  for (const [id, at] of Object.entries(r.agents ?? {})) {
    const f = layout.agentTranscript(rdir, id);
    fs.writeFileSync(f, lines([{ type: 'user', timestamp: iso(at - 5000), message: { content: 'go' } }, { type: 'assistant', timestamp: iso(at), message: { id: `m-${id}`, content: [{ type: 'text', text: 'working' }] } }]));
    touch(f, at);
  }
  touch(rdir, r.journalAt);
  if (r.final) {
    fs.mkdirSync(layout.finalsDirOf(sdir), { recursive: true });
    const f = layout.finalStatePath(sdir, r.runId);
    fs.writeFileSync(f, JSON.stringify({ status: r.final.status, timestamp: iso(r.final.timestamp), runId: r.runId }));
    touch(f, r.final.mtime ?? r.final.timestamp);
  }
  if (r.script !== null) {
    fs.mkdirSync(layout.scriptsDirOf(sdir), { recursive: true });
    fs.writeFileSync(path.join(layout.scriptsDirOf(sdir), r.script ?? `flow-${r.runId}.js`), `export const meta = { name: 'flow', phases: [{ title: 'Work' }] }`);
  }
}

const newStore = (env: Env) => {
  const s = new store.WorkflowStore({ projectsDir: env.projectsDir, projects: [env.slug], workspaceRoot: env.root, historyDays: 3650, now: () => NOW });
  do s.refresh();
  while (s.loading);
  return s;
};

test('layout: one definition of the ids, the project slug and the config folder, used by the store, the bridge and the viewer', () => {
  // the very same objects, not copies that can drift apart
  assert.equal(store.RUN_ID_RE, layout.RUN_ID_RE);
  assert.equal(lib.RUN_RE, layout.RUN_ID_RE);
  assert.equal(store.SESSION_ID_RE, layout.SESSION_ID_RE);
  assert.equal(lib.SESSION_RE, layout.SESSION_ID_RE);
  assert.equal(lib.TASK_RE, layout.WORKFLOW_TASK_ID_RE);
  assert.equal(lib.SLUG_RE, layout.PROJECT_SLUG_RE);
  assert.equal(store.AGENT_ID_RE, layout.AGENT_ID_RE);
  assert.equal(TASK_ID_RE, layout.TASK_ID_RE);
  assert.equal(store.projectSlug, layout.projectSlug);
  assert.equal(lib.projectSlug, layout.projectSlug);
  assert.equal(lib.configDirFrom, layout.configDirFrom);
  assert.equal(store.defaultProjectsDir, layout.defaultProjectsDir);
  // the run id rule the bridge documents
  assert.ok(layout.RUN_ID_RE.test('wf_7a2e9a98-31b'));
  assert.ok(!layout.RUN_ID_RE.test(`wf_${'a'.repeat(41)}`));
  assert.ok(!layout.RUN_ID_RE.test('wf_abc12'));
  assert.equal(layout.projectSlug('/Users/me/dev/my project.v2'), '-Users-me-dev-my-project-v2');
  // CLAUDE_CONFIG_DIR: trimmed and normalized when absolute, else ~/.claude, the same everywhere
  for (const env of [{ CLAUDE_CONFIG_DIR: ' /opt/claude/ ' }, { CLAUDE_CONFIG_DIR: '/opt//claude' }, { CLAUDE_CONFIG_DIR: 'rel/dir' }, {}]) {
    const want = path.join(layout.configDirFrom(env), 'projects');
    assert.equal(store.defaultProjectsDir(env), want);
    assert.equal(projectsDirFor(env), want);
    assert.equal(path.join(store.defaultConfigDir(env), 'projects'), want);
  }
  assert.equal(layout.configDirFrom({ CLAUDE_CONFIG_DIR: ' /opt/claude/ ' }), path.normalize('/opt/claude/'));
  assert.equal(layout.configDirFrom({ CLAUDE_CONFIG_DIR: 'rel/dir' }), path.join(os.homedir(), '.claude'));
});

test('layout: the store lists exactly the runs and session folders the bridge accepts', () => {
  const env = setup();
  const t = NOW - 30 * min;
  const journal = [{ type: 'launched' }, { type: 'started', key: 'k1', agentId: 'a1', label: 'one', phase: 'Work' }, { type: 'result', key: 'k1', agentId: 'a1', result: 'ok' }];
  const long = `wf_${'a'.repeat(41)}`;
  writeRun(env, { runId: 'wf_good01-abc', journal, agents: { a1: t }, journalAt: t });
  writeRun(env, { runId: long, journal, agents: { a1: t }, journalAt: t }); // the hook would refuse its requests
  const unfinished = journal.slice(0, 2);
  writeRun(env, { runId: 'wf_memory-run', session: 'memory', journal: unfinished, agents: { a1: t }, journalAt: t }); // not a session folder
  writeRun(env, { runId: 'wf_noname-run', journal, agents: { a1: t }, journalAt: t, script: 'wf_noname-run.js' }); // not <name>-<runId>.js
  const s = newStore(env);
  const runs = s.getSnapshot().runs;
  assert.deepEqual(runs.map((r) => r.runId).sort(), ['wf_good01-abc', 'wf_noname-run']);
  const good = s.getRun('wf_good01-abc')!;
  // the script the store found is one the bridge accepts
  assert.equal(good.scriptPath, path.join(layout.scriptsDirOf(layout.sessionDirOf(env.projectDir, SID)), 'flow-wf_good01-abc.js'));
  assert.equal(checkRun(good, 'resume', env.projectsDir), '');
  assert.equal(s.getRun('wf_noname-run')!.scriptPath, undefined, 'a script the bridge would refuse is not the run script');
  assert.notEqual(checkRun(s.getRun('wf_noname-run') as RunView, 'resume', env.projectsDir), '');
  // the reminder looks at the same folders
  assert.deepEqual(lib.findInterrupted(env.projectsDir, env.root, NOW).map((r) => r.runId), []);
});

test('layout: live sessions and task output paths use the shared rules', () => {
  const env = setup();
  const dir = layout.liveSessionsDir(env.config);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: SID, status: 'busy' }));
  fs.writeFileSync(path.join(dir, '1.json'), JSON.stringify({ pid: process.pid, sessionId: 'not-a-session-id-at-all-but-36-chars' }));
  assert.deepEqual([...live.liveSessions(env.config, () => true).keys()], [SID]);
  const out = path.join(env.base, 'tmp', SID, 'tasks', 'b1234567.output');
  assert.ok(layout.isTaskOutputPath(out, SID, 'b1234567'));
  assert.ok(!layout.isTaskOutputPath(out, SID, 'b7654321'));
  assert.ok(!layout.isTaskOutputPath(`${env.base}/tmp/${SID}/x/../tasks/b1234567.output`, SID, 'b1234567'), 'not normalized');
  assert.ok(!layout.isTaskOutputPath('relative/tasks/b1234567.output', SID, 'b1234567'));
});

test('journal: attempts, results, failures, launches and unfinished calls', () => {
  const j = layout.parseJournal(
    lines([
      { type: 'launched' },
      { type: 'started', key: 'k1', agentId: 'a1', label: 'one', phase: 'A' },
      { type: 'started', key: 'k2', agentId: 'a2', label: 'two', phase: 'A' },
      { type: 'started', key: 'k1', agentId: 'a1', label: 'one' }, // the same agent named again: not a new attempt
      { type: 'result', key: 'k1', agentId: 'a1', result: 'R1' },
      { type: 'failed', key: 'k2', agentId: 'a2', error: 'boom' },
      { type: 'launched' },
      { type: 'started', key: 'k2', agentId: 'a3', label: 'two' }, // a resume runs the failed call again
      { type: 'started', agentId: 'a4', label: 'keyless' }, // no key: the agent id is the key
      { type: 'started', key: 'bad\u0001key', agentId: 'a5' },
      { type: 'started', key: 'k6', agentId: '../escape' }, // not path-safe: no agent file
    ]) + '{not json\n',
    { clipError: (s) => s.toUpperCase() },
  );
  assert.equal(j.launchedLines, 2);
  assert.deepEqual([...j.calls.keys()], ['k1', 'k2', 'a4', 'k6']);
  const k1 = j.calls.get('k1')!;
  assert.deepEqual(k1.attempts.map((a) => [a.agentId, a.status, a.result]), [['a1', 'result', 'R1']]);
  assert.equal(k1.phase, 'A');
  const k2 = j.calls.get('k2')!;
  assert.deepEqual(k2.attempts.map((a) => [a.agentId, a.status, a.error, a.launchedLines]), [['a2', 'failed', 'BOOM', 1], ['a3', 'started', undefined, 2]]);
  assert.equal(k2.attempts[0].endSeq, 5);
  assert.equal(j.calls.get('k6')!.attempts[0].agentId, '');
  assert.equal(j.unfinished(), 3, 'k2 (its second attempt), a4 and k6');
});

test('interrupted-run reminder and the store read the journal and the final file the same way', () => {
  const env = setup();
  const t = NOW - 30 * min;
  const started = (key: string | undefined, agentId: string) => ({ type: 'started', ...(key ? { key } : {}), agentId, label: agentId, phase: 'Work' });
  const scenarios: Array<RunSpec & { interrupted: boolean }> = [
    // started, never finished, quiet for 30 minutes
    { runId: 'wf_aaaaaa-001', journal: [{ type: 'launched' }, started('k1', 'a1')], agents: { a1: t }, journalAt: t, interrupted: true },
    // its agent failed: nothing is left running (the reminder used to count it as unfinished)
    { runId: 'wf_bbbbbb-002', journal: [{ type: 'launched' }, started('k1', 'b1'), { type: 'failed', key: 'k1', agentId: 'b1' }], agents: { b1: t }, journalAt: t, interrupted: false },
    { runId: 'wf_cccccc-003', journal: [{ type: 'launched' }, started('k1', 'c1'), { type: 'result', key: 'k1', agentId: 'c1', result: 'ok' }], agents: { c1: t }, journalAt: t, interrupted: false },
    // stopped on purpose: the final file covers the latest activity
    { runId: 'wf_dddddd-004', journal: [{ type: 'launched' }, started('k1', 'd1')], agents: { d1: t }, journalAt: t, final: { status: 'killed', timestamp: t + 1000 }, interrupted: false },
    // resumed after the final file of its first launch, then interrupted
    {
      runId: 'wf_eeeeee-005',
      journal: [{ type: 'launched' }, started('k1', 'e1'), { type: 'result', key: 'k1', agentId: 'e1', result: 'ok' }, started('k2', 'e2')],
      agents: { e1: NOW - 70 * min, e2: NOW - 40 * min },
      journalAt: NOW - 40 * min,
      final: { status: 'completed', timestamp: NOW - 60 * min },
      interrupted: true,
    },
    // journal lines that name only the agent (the reminder used to skip them)
    { runId: 'wf_ffffff-006', journal: [{ type: 'launched' }, started(undefined, 'f1')], agents: { f1: t }, journalAt: t, interrupted: true },
    // a final file touched later (copied, synced) whose timestamp predates the activity
    { runId: 'wf_gggggg-007', journal: [{ type: 'launched' }, started('k1', 'g1')], agents: { g1: t }, journalAt: t, final: { status: 'killed', timestamp: NOW - 50 * min, mtime: NOW - 25 * min }, interrupted: true },
  ];
  for (const s of scenarios) writeRun(env, s);
  const reminded = new Set(lib.findInterrupted(env.projectsDir, env.root, NOW).map((r) => r.runId));
  const s = newStore(env);
  for (const sc of scenarios) {
    const run = s.getRun(sc.runId)!;
    const unfinished = !['completed', 'failed', 'stopped'].includes(run.status) && run.agents.some((a) => a.status === 'running');
    assert.equal(reminded.has(sc.runId), sc.interrupted, `reminder: ${sc.runId}`);
    assert.equal(unfinished, sc.interrupted, `store: ${sc.runId} is ${run.status} with ${run.agents.map((a) => a.status).join(',')}`);
  }
  assert.equal(s.getRun('wf_dddddd-004')!.status, 'stopped');
  assert.equal(s.getRun('wf_bbbbbb-002')!.agents[0].status, 'failed');
});
