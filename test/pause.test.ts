// Pause and saved progress: the record file and its validation, the record's model
// (src/data/pauses.ts) and what Pause / Resume / Delete do with real repositories in temp folders
// (src/data/pauseFlow.ts).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { projectSlug } from '../bridge/claude-layout.mjs';
import {
  MAX_PAUSE_BYTES,
  SNAPSHOT_ERRORS,
  SNAPSHOT_FIXES,
  buildPauseRecord,
  callOutcome,
  deletePause,
  freshRecord,
  pausePath,
  pauseView,
  pendingSetAside,
  pinnedRefs,
  readPause,
  readPauseRecords,
  runSince,
  setAsideCount,
  setAsideEligible,
  summaryMarkdown,
  validRecord,
  withoutSetAside,
  writePause,
  type PauseBody,
  type ViewContext,
} from '../src/data/pauses';
import { applyResume, dropProgress, planResume, planTrees, recordRestoredAside, refsOf, restorePlan, restoreSetAside, savePause, setAside, sweepAction, type ResumeCheck } from '../src/data/pauseFlow';
import { deleteRunRefs, gitNewEnough } from '../src/data/snapshot';
import { isPaused, runLabel } from '../src/shared/format';
import type { AttemptDetail, InterruptedCall } from '../src/data/store';

const RUN = 'wf_abc123-def';
const SESSION = 'abcd1234-0000-1111-2222-333344445555';
const A1 = 'a0000000000000001';
const A2 = 'a0000000000000002';
const W = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const B = '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c';
const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0' };
const ver = spawnSync('git', ['version'], { encoding: 'utf8' });
const gm = /git version (\d+)\.(\d+)/.exec(ver.stdout ?? '');
const noGit = !gm || !gitNewEnough([Number(gm[1]), Number(gm[2])]) ? 'git 2.26 or later is needed' : false;
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

function g(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: ENV });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

const tmp = (p: string) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));

/** A config folder, a project folder and the Claude layout of one run. */
function setup() {
  const config = tmp('wflens-pause-cfg-');
  const root = tmp('wflens-pause-proj-');
  const project = projectSlug(root);
  const sessionDir = path.join(config, 'projects', project, SESSION);
  const runDir = path.join(sessionDir, 'subagents', 'workflows', RUN);
  fs.mkdirSync(runDir, { recursive: true });
  return { config, root, project, sessionDir, runDir };
}
type Env = ReturnType<typeof setup>;

/** A record body as the host writes it (one call in the shared checkout). */
function body(env: Pick<Env, 'project' | 'root'>, o: Partial<PauseBody> = {}): PauseBody {
  return {
    v: 1,
    runId: RUN,
    project: env.project,
    sessionId: SESSION,
    workflowName: 'auth-refactor',
    seq: 1,
    settled: true,
    stoppedAt: '2026-12-20T10:00:00.000Z',
    savedAt: '2026-12-20T10:00:04.000Z',
    lateMs: 4000,
    journalSeq: 5,
    trees: [{ id: 'checkout', kind: 'checkout', root: env.root, branch: 'main', base: B, snapshot: W, ref: `refs/workflow-lens/pauses/${RUN}/1/checkout`, changes: [{ path: 'src/a.ts', status: 'M', add: 3, del: 1 }, { path: 'src/new.ts', status: 'A', add: 10, del: 0 }], skipped: [], error: null }],
    calls: [
      {
        key: 'k1',
        label: 'Extract guard',
        phase: 'Implement',
        tree: 'checkout',
        attempt: A1,
        toolCalls: 12,
        goal: 'Extract the API-key check into a guard.\nThen test it.',
        files: ['src/a.ts', 'src/new.ts'],
        tried: [],
        outside: [],
        sharedWith: {},
        interrupted: { tool: 'Bash', target: 'npm test' },
        lastSteps: [{ tool: 'Edit', target: 'src/a.ts' }],
        todos: [{ status: 'in_progress', text: 'write tests' }],
        lastText: 'Running the tests next.',
      },
    ],
    unattributed: [],
    setAside: [],
    snapshotsDeleted: false,
    ...o,
  };
}

// ------------------------------------------------------------------ the record file

test('record: plain JSON written privately and atomically; read back only for its run; listed, deleted', () => {
  const env = setup();
  const file = writePause(env.config, body(env));
  assert.equal(file, pausePath(env.config, RUN));
  assert.equal((fs.statSync(file).mode & 0o777).toString(8), '600');
  assert.equal((fs.statSync(path.dirname(file)).mode & 0o777).toString(8), '700');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [`${RUN}.json`], 'no temp file left');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).workflowName, 'auth-refactor', 'not signed or wrapped');
  const r = readPause(env.config, RUN);
  assert.ok(r && 'body' in r && r.body.workflowName === 'auth-refactor');
  // renamed to another run's file: not a record of that run
  fs.copyFileSync(file, pausePath(env.config, 'wf_other12-abc'));
  assert.deepEqual(readPause(env.config, 'wf_other12-abc'), { error: 'has an unexpected shape (it may have been changed outside Workflow Lens)', mtimeMs: fs.statSync(pausePath(env.config, 'wf_other12-abc')).mtimeMs });
  // another format version: not used, and said so
  fs.writeFileSync(pausePath(env.config, 'wf_next12-abc'), JSON.stringify({ ...body(env), runId: 'wf_next12-abc', v: 2 }));
  assert.equal((readPause(env.config, 'wf_next12-abc') as { error: string }).error, 'is from another version of Workflow Lens');
  // not JSON; a symlink is not followed
  fs.writeFileSync(pausePath(env.config, 'wf_bad123-abc'), 'not json');
  assert.equal((readPause(env.config, 'wf_bad123-abc') as { error: string }).error, 'is not valid JSON');
  fs.symlinkSync(file, pausePath(env.config, 'wf_link12-abc'));
  assert.equal((readPause(env.config, 'wf_link12-abc') as { error: string }).error, 'cannot be read safely');
  assert.throws(() => writePause(env.config, { ...body(env), runId: '../x' }), /no valid run id/);
  assert.throws(() => writePause(env.config, { ...body(env), unattributed: ['x'.repeat(MAX_PAUSE_BYTES)] }), /too large/);
  // the dashboard's reader: valid bodies, and why the others are not
  const all = readPauseRecords(env.config);
  assert.ok('body' in all.get(RUN)!);
  assert.ok('error' in all.get('wf_other12-abc')!);
  assert.ok('error' in all.get('wf_bad123-abc')!);
  assert.equal(deletePause(env.config, RUN), true);
  assert.equal(readPause(env.config, RUN), undefined);
  assert.equal(deletePause(env.config, RUN), false);
  // a folder others can write is refused
  fs.chmodSync(path.dirname(file), 0o777);
  assert.throws(() => writePause(env.config, body(env)), /must belong to you/);
});

test('record: strictly validated (what the dashboard shows, and the refs, SHAs and paths git sees)', () => {
  const env = setup();
  const ok = body(env);
  assert.equal(validRecord(ok, RUN), true);
  assert.equal(validRecord(ok, 'wf_other12-abc'), false, 'another run');
  const tree = ok.trees[0];
  const call = ok.calls[0];
  const bad: Array<[string, unknown]> = [
    ['session', { ...ok, sessionId: 'nope' }],
    ['project', { ...ok, project: '../x' }],
    ['seq', { ...ok, seq: 0 }],
    ['savedAt', { ...ok, savedAt: 'yesterday' }],
    ['a short SHA', { ...ok, trees: [{ ...tree, snapshot: 'abc123' }] }],
    ['another run\'s ref', { ...ok, trees: [{ ...tree, ref: 'refs/workflow-lens/pauses/wf_other12-abc/1/checkout' }] }],
    ['a ref outside our prefix', { ...ok, trees: [{ ...tree, ref: 'refs/heads/main' }] }],
    ['a relative root', { ...ok, trees: [{ ...tree, root: 'repo' }] }],
    ['an unknown error code', { ...ok, trees: [{ ...tree, error: 'boom' }] }],
    ['a path outside the tree', { ...ok, calls: [{ ...call, files: ['../etc/passwd'] }] }],
    ['an absolute path', { ...ok, calls: [{ ...call, files: ['/etc/passwd'] }] }],
    ['a set-aside path outside the tree', { ...ok, setAside: [{ tree: 'checkout', paths: ['a/../../x'] }] }],
    ['a label that is not text', { ...ok, calls: [{ ...call, label: 42 }] }],
    ['a huge last message', { ...ok, calls: [{ ...call, lastText: 'x'.repeat(5000) }] }],
    ['too many todos', { ...ok, calls: [{ ...call, todos: Array.from({ length: 30 }, () => ({ status: 'pending', text: 'x' })) }] }],
    ['a set-aside ref of another run', { ...ok, setAside: [{ tree: 'checkout', paths: ['src/a.ts'], ref: 'refs/workflow-lens/pauses/wf_other12-abc/1/checkout' }] }],
    ['no journal position', { ...ok, journalSeq: undefined }],
    ['no version', { ...ok, v: undefined }],
    ['another version', { ...ok, v: 2 }],
    ['an old signed record', { v: 1, body: JSON.stringify(ok), sig: '00' }],
  ];
  for (const [why, v] of bad) assert.equal(validRecord(v, RUN), false, why);
  assert.equal(validRecord({ ...ok, calls: [{ ...call, files: ['src/(app)/page.tsx', 'with space/é.md'] }] }, RUN), true, 'any file name inside the tree');
});

// ------------------------------------------------------------------ the record's model

test('record model: attribution meets the diff; tried, outside, shared and earlier pauses; a large pause fits', () => {
  const root = '/repo';
  const b = buildPauseRecord({
    run: { runId: RUN, project: '-repo', sessionId: SESSION, name: 'auth-refactor' },
    seq: 2,
    settled: true,
    stoppedAt: 1_000_000,
    savedAt: 1_004_000,
    journalSeq: 7,
    trees: [{ id: 'checkout', kind: 'checkout', root, commonDir: '/repo/.git', base: B, snapshot: W, ref: `refs/workflow-lens/pauses/${RUN}/2/checkout`, changes: [{ path: 'a.ts', status: 'M', add: 1, del: 0 }, { path: 'user.md', status: 'M' }], skipped: [] }],
    calls: [{ key: 'k1', label: 'Guard', phase: 'P', attempt: A2, tree: 'checkout', detail: { files: ['/repo/a.ts', '/repo/same.ts', '/tmp/out.txt'], steps: [{ tool: 'Edit', target: '/repo/a.ts', file: true }], toolCalls: 4, cost: 0.123456, task: 'Do it' } }],
    editors: new Map([['/repo/a.ts', ['Guard', 'Other']]]),
    prior: body({ project: '-repo', root }, { calls: [{ ...body({ project: '-repo', root }).calls[0], attempt: A1, files: ['old.ts'], tried: [] }] }),
  });
  const c = b.calls[0];
  assert.deepEqual(c.files, ['a.ts']);
  assert.deepEqual(c.tried.sort(), ['old.ts', 'same.ts']);
  assert.deepEqual(c.outside, ['/tmp/out.txt']);
  assert.deepEqual(c.sharedWith, { 'a.ts': ['Other'] });
  assert.equal(c.goal, 'Do it');
  assert.deepEqual(c.lastSteps, [{ tool: 'Edit', target: 'a.ts' }]);
  assert.equal(c.cost, 0.1235);
  assert.deepEqual(b.unattributed, ['user.md']);
  assert.equal(b.lateMs, 4000);
  assert.deepEqual([b.v, b.journalSeq], [1, 7]);
  assert.equal(validRecord(b, RUN), true, 'what it builds reads back');
  // a wide pause: 20 worktrees with 2000 changed files each, long paths. The changed-file lists
  // shrink until the record fits; the files the agents changed stay complete.
  const long = (i: number, n: number) => `packages/module-${i}/${'deeply/nested/'.repeat(8)}file-${n}.ts`;
  const wide = buildPauseRecord({
    run: { runId: RUN, project: '-repo', sessionId: SESSION, name: 'wide' },
    seq: 1,
    settled: true,
    savedAt: 1_004_000,
    journalSeq: 1,
    trees: Array.from({ length: 20 }, (_, i) => ({ id: `wt-${i + 1}`, kind: 'worktree' as const, root: `/wt/${i + 1}`, commonDir: '/repo/.git', base: B, snapshot: W, ref: `refs/workflow-lens/pauses/${RUN}/1/wt-${i + 1}`, changes: Array.from({ length: 2000 }, (_, n) => ({ path: long(i, n), status: 'M', add: 1, del: 1 })), skipped: [] })),
    calls: Array.from({ length: 20 }, (_, i) => ({ key: `k${i}`, label: `Agent ${i}`, phase: 'P', attempt: `a${String(i).padStart(16, '0')}`, tree: `wt-${i + 1}`, detail: { files: Array.from({ length: 150 }, (_, n) => `/wt/${i + 1}/${long(i, n)}`), steps: [], toolCalls: 1, cost: 0 } })),
    editors: new Map(),
  });
  const bytes = Buffer.byteLength(`${JSON.stringify(wide)}\n`);
  assert.ok(bytes <= MAX_PAUSE_BYTES, `${bytes} bytes`);
  assert.ok(wide.trees.some((t) => (t.moreChanges ?? 0) > 0), 'some lists were shortened');
  assert.ok(wide.trees.every((t) => t.changes.length + (t.moreChanges ?? 0) === 2000), 'counted');
  assert.ok(wide.calls.every((c) => c.files.length === 150), "the agents' files are all kept");
  assert.equal(validRecord(wide, RUN), true);
  assert.equal(pauseView(wide, { relaunched: false, finished: () => false, ownerOpen: true }).trees[0].files, 2000);
  const env = setup();
  writePause(env.config, wide);
  assert.ok('body' in readPause(env.config, RUN)!, 'written and read back');
});

test('record model: paused until the run is relaunched; outcome per call, the dashboard view, and the summary', () => {
  const b = body({ project: '-repo', root: '/repo' });
  const saved = Date.parse(b.savedAt);
  // what the store knows since the pause (see store.test.ts for launchedSince)
  const runs = [{ runId: 'wf_newer1-abc', project: b.project, name: b.workflowName, startedAt: saved + 1000 }];
  const store = (launched: boolean, others: typeof runs = []) => ({ launchedSince: (id: string, pos: number) => id === RUN && pos === 5 && launched, callFinished: (_id: string, k: string) => k === 'k1', getRuns: () => others as never });
  assert.equal(runSince(store(false), b).relaunched, false);
  assert.equal(runSince(store(true), b).relaunched, true, 'asked with the position saved in the record');
  assert.equal(runSince(store(false), b).newRunAfter, false);
  assert.equal(runSince(store(false, runs), b).newRunAfter, true, 'a newer run of the same script');
  assert.equal(runSince(store(false, [{ ...runs[0], startedAt: saved - 1000 }]), b).newRunAfter, false, 'an older one');
  assert.equal(runSince(store(false), b).finished('k1'), true);
  assert.equal(freshRecord(b, false), true);
  assert.equal(freshRecord(b, true), false, 'Resume used it');
  assert.equal(freshRecord({ ...b, snapshotsDeleted: true }, false), false);
  assert.equal(freshRecord(undefined, false), false);
  const ctx = (o: Partial<ViewContext> = {}): ViewContext => ({ relaunched: false, finished: () => false, ownerOpen: true, ...o });
  const c = b.calls[0];
  assert.equal(callOutcome(c, ctx()), 'waiting');
  assert.equal(callOutcome(c, ctx({ newRunAfter: true })), 'new-run');
  assert.equal(callOutcome(c, ctx({ relaunched: true })), 'continued', 'the same agent continues after Resume');
  assert.equal(callOutcome(c, ctx({ relaunched: true, finished: (k) => k === 'k1' })), 'finished');
  const v = pauseView(b, ctx());
  assert.equal(v.trees[0].files, 2);
  assert.equal(v.trees[0].added, 13);
  assert.equal(v.calls[0].interrupted, 'Bash: npm test');
  // the run as the views label it: paused while waiting, then running, then completed or stopped
  assert.equal(runLabel({ status: 'stopped', pause: v }), 'paused');
  assert.equal(runLabel({ status: 'running', pause: pauseView(b, ctx({ relaunched: true })) }), 'running');
  assert.equal(runLabel({ status: 'completed', pause: pauseView(b, ctx({ relaunched: true, finished: () => true })) }), 'completed');
  assert.equal(runLabel({ status: 'stopped', pause: pauseView(b, ctx({ relaunched: true })) }), 'stopped', 'stopped again after Resume: not paused');
  const md = summaryMarkdown({ ...b, workflowName: 'a*b' }, { agentsDone: 3, agentsTotal: 5, view: v });
  assert.match(md, /^## Paused: a\\\*b \(wf_abc123-def\), pause #1/);
  assert.match(md, /3 of 5 agents finished/);
  assert.match(md, /^On Resume, Claude Code continues each interrupted agent where it stopped \(Extract guard\)\. 3 finished agents are usually reused from the cache\.$/m);
  assert.doesNotMatch(md, /starts? again|from scratch|brief/i);
  // the goal is the task's first line, not a framing preamble
  assert.match(md, /^- Goal: Extract the API-key check into a guard\. …$/m);
  assert.match(md, /^### Extract guard · Implement · interrupted$/m);
  assert.match(summaryMarkdown(b, { view: pauseView(b, ctx({ relaunched: true, finished: () => true })) }), /^### Extract guard · Implement · finished after Resume$/m);
  // local time with its UTC offset
  assert.match(md, /^Paused \d{4}-\d{2}-\d{2} \d{2}:\d{2} \(UTC[+-]\d{2}:\d{2}\)/m);
  // set-aside files not restored yet
  const aside = { ...b, setAside: [{ tree: 'checkout', paths: ['src/a.ts'] }] };
  assert.match(summaryMarkdown(aside), /\*\*Set aside, not restored yet \(1 file; their content is only in the snapshot\):\*\* src\/a\.ts/);
  assert.equal(pauseView(aside, ctx()).setAside, 1);
  assert.deepEqual(pauseView(aside, ctx()).setAsideList, ['src/a.ts']);
  // a set-aside group of an older record uses its tree's snapshot and ref
  assert.deepEqual(pendingSetAside(aside), [{ tree: 'checkout', paths: ['src/a.ts'], snapshot: W, base: B, ref: `refs/workflow-lens/pauses/${RUN}/1/checkout`, root: '/repo' }]);
  assert.deepEqual([...pinnedRefs(aside)], [`refs/workflow-lens/pauses/${RUN}/1/checkout`]);
  assert.deepEqual(withoutSetAside(aside, [{ tree: 'checkout', paths: ['src/a.ts'] }]).setAside, []);
  assert.equal(setAsideCount(withoutSetAside(aside, [{ tree: 'checkout', paths: ['src/b.ts'] }])), 1);
  // the sweep keeps a record while files are set aside (deleting it would lose them)
  const at = Date.parse('2027-01-01T00:00:00Z');
  assert.equal(sweepAction(aside, { mtimeMs: at - 1000, completed: true, runGone: false, now: at }), null);
  assert.equal(sweepAction(aside, { mtimeMs: at - 31 * 86400_000, completed: false, runGone: true, now: at }), null);
  // Set Aside does not take a file that an agent outside the pause also edited
  const shared = body({ project: '-repo', root: '/repo' }, { calls: [{ ...b.calls[0], sharedWith: { 'src/a.ts': ['Finished one'] } }] });
  const el = setAsideEligible(shared, 'checkout');
  assert.deepEqual(el.paths, ['src/new.ts']);
  assert.deepEqual(el.shared.map((x) => x.path), ['src/a.ts']);
  assert.match(el.shared[0].reason, /also edited by Finished one, which is not paused/);
  const both = body({ project: '-repo', root: '/repo' }, { calls: [{ ...b.calls[0], sharedWith: { 'src/a.ts': ['Two'] } }, { ...b.calls[0], key: 'k2', label: 'Two', attempt: A2 }] });
  assert.deepEqual(setAsideEligible(both, 'checkout').paths, ['src/a.ts', 'src/new.ts'], 'shared with another paused call: fine');
  assert.match(md, /src\/new\.ts \(new\)/);
  assert.match(md, /interrupted during `Bash: npm test`/);
  // labels
  assert.equal(runLabel({ status: 'running', pause: v }), 'running');
  assert.equal(runLabel({ status: 'running', pausing: { state: 'stopping', since: 0 } }), 'pausing');
  assert.equal(isPaused({ status: 'stopped', pause: { ...v, completed: { at: 0, summaryUntil: 1 } } }), false);
  // the sweep
  const now = Date.parse('2027-01-01T00:00:00Z');
  assert.equal(sweepAction(b, { mtimeMs: now - 1000, completed: true, runGone: false, now }), 'complete');
  assert.equal(sweepAction(b, { mtimeMs: now - 1000, completed: false, runGone: false, now }), null);
  assert.equal(sweepAction(b, { mtimeMs: now - 1000, completed: false, runGone: true, now }), 'delete');
  assert.equal(sweepAction(b, { mtimeMs: now - 31 * 86400_000, completed: false, runGone: false, now }), 'delete');
  assert.equal(sweepAction({ ...b, snapshotsDeleted: true, completedAt: new Date(now - 8 * 86400_000).toISOString() }, { mtimeMs: now, completed: true, runGone: false, now }), 'delete');
  assert.equal(sweepAction({ ...b, snapshotsDeleted: true, completedAt: new Date(now - 86400_000).toISOString() }, { mtimeMs: now, completed: true, runGone: false, now }), null);
  assert.equal(sweepAction(undefined, { mtimeMs: now - 31 * 86400_000, completed: false, runGone: false, now }), 'delete', 'an unreadable record goes when old');
});

// ------------------------------------------------------------------ Pause and Resume against real repositories

/** A repository with one commit (a.ts, b.ts, c.ts), as the project folder. */
function repoEnv() {
  const env = setup();
  g(env.root, 'init', '-q', '-b', 'main');
  for (const f of ['a.ts', 'b.ts', 'c.ts']) fs.writeFileSync(path.join(env.root, f), `${f}\n`);
  g(env.root, 'add', '-A');
  g(env.root, 'commit', '-q', '-m', 'init');
  return env;
}

const detail = (env: Env, agentId: string, files: string[], o: Partial<AttemptDetail> = {}): AttemptDetail => ({
  agentId,
  transcript: path.join(env.runDir, `agent-${agentId}.jsonl`),
  cwd: env.root,
  isolated: false,
  files: files.map((f) => path.join(env.root, f)),
  steps: [],
  toolCalls: 3,
  cost: 0.01,
  ...o,
});

test('trees: each isolated attempt its own worktree (once per folder), the rest the shared checkout', { skip: noGit }, async () => {
  const env = repoEnv();
  const wt = path.join(env.root, '.claude', 'worktrees', 'one');
  g(env.root, 'worktree', 'add', '-q', '-b', 'wf/one', wt);
  const p = await planTrees(
    [
      { agentId: 'x1', detail: { cwd: env.root, isolated: false } },
      { agentId: 'x2', detail: { cwd: wt, worktreePath: wt, isolated: true } },
      { agentId: 'x3', detail: { cwd: wt, worktreePath: wt, isolated: true } },
      { agentId: 'x4', detail: { cwd: '/gone', worktreePath: '/gone/wt', isolated: true } },
      { agentId: 'x5' },
    ],
    env.root,
  );
  assert.deepEqual(p.trees.map((t) => [t.id, t.kind, t.error ?? '']), [
    ['checkout', 'checkout', ''],
    ['wt-1', 'worktree', ''],
    ['wt-2', 'worktree', 'worktree-removed'],
  ]);
  assert.deepEqual([...p.treeOf.values()], ['checkout', 'wt-1', 'wt-1', 'wt-2', 'checkout']);
});

test('pause, resume and delete: the working tree is untouched by the save; reverted files are restored only when asked', { skip: noGit }, async () => {
  const env = repoEnv();
  fs.writeFileSync(path.join(env.root, 'a.ts'), 'a.ts\nkept edit\n');
  fs.writeFileSync(path.join(env.root, 'b.ts'), 'b.ts\nreverted edit\n');
  fs.writeFileSync(path.join(env.root, 'c.ts'), 'c.ts\nchanged edit\n');
  fs.writeFileSync(path.join(env.root, 'new.ts'), 'new\n');
  const before = g(env.root, 'status', '--porcelain=v1', '-uall');
  const calls: InterruptedCall[] = [{ key: 'k1', label: 'Guard', phase: 'Implement', agentId: A1 }];
  const r = await savePause({
    configDir: env.config,
    run: { runId: RUN, project: env.project, sessionId: SESSION, name: 'auth refactor' },
    projectRoot: env.root,
    calls,
    detail: (id) => detail(env, id, ['a.ts', 'b.ts', 'c.ts', 'new.ts']),
    editors: new Map(),
    settled: true,
    stoppedAt: Date.now() - 5000,
    journalSeq: 3,
  });
  assert.ok('body' in r, 'error' in r ? r.error : '');
  assert.equal(g(env.root, 'status', '--porcelain=v1', '-uall'), before, 'nothing in the working tree changed');
  const b = r.body;
  assert.deepEqual([b.v, b.journalSeq], [1, 3]);
  const t = b.trees[0];
  assert.equal(t.kind, 'checkout');
  assert.equal(g(env.root, 'rev-parse', `refs/workflow-lens/pauses/${RUN}/1/checkout`).trim(), t.snapshot);
  assert.deepEqual(b.calls[0].files.sort(), ['a.ts', 'b.ts', 'c.ts', 'new.ts']);
  const rec = readPauseRecords(env.config).get(RUN);
  assert.ok(rec && 'body' in rec && rec.body.seq === 1);
  // since the pause: b.ts put back by the user, c.ts edited further
  g(env.root, 'checkout', '--', 'b.ts');
  fs.writeFileSync(path.join(env.root, 'c.ts'), 'c.ts\nsomeone else\n');
  const checks = await planResume(b);
  assert.equal(checks.length, 1);
  assert.equal(checks[0].moved, false);
  assert.deepEqual(checks[0].reverted, ['b.ts']);
  const state = Object.fromEntries(checks[0].files.map((f) => [f.path, f.state]));
  assert.deepEqual(state, { 'a.ts': 'kept', 'b.ts': 'reverted', 'c.ts': 'changed', 'new.ts': 'kept' });
  // declined: nothing written
  const declined = await applyResume(b, checks, false);
  assert.equal(fs.readFileSync(path.join(env.root, 'b.ts'), 'utf8'), 'b.ts\n');
  assert.deepEqual(declined.restored, []);
  // restored: b.ts is back as at the pause; c.ts is left alone
  const restored = await applyResume(b, checks, true);
  assert.deepEqual(restored.restored, ['b.ts']);
  assert.equal(fs.readFileSync(path.join(env.root, 'b.ts'), 'utf8'), 'b.ts\nreverted edit\n');
  assert.equal(fs.readFileSync(path.join(env.root, 'c.ts'), 'utf8'), 'c.ts\nsomeone else\n');
  // nothing was set aside: the record is not rewritten
  const mtime = fs.statSync(pausePath(env.config, RUN)).mtimeMs;
  assert.equal(await recordRestoredAside(env.config, b, restored.restoredAside), b);
  assert.equal(fs.statSync(pausePath(env.config, RUN)).mtimeMs, mtime);
  // after the saved progress was used, Resume checks only set-aside files (there are none)
  assert.deepEqual(await planResume(b, undefined, true), []);
  // a moved HEAD: nothing is "reverted" any more, and planResume says it moved
  g(env.root, 'commit', '-q', '-am', 'later');
  const moved = await planResume(b);
  assert.equal(moved[0].moved, true);
  assert.deepEqual(moved[0].reverted, []);
  // delete: the ref and the record go; the working tree stays
  const status = g(env.root, 'status', '--porcelain=v1', '-uall');
  assert.equal(await dropProgress(env.config, b), 1);
  assert.equal(spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/workflow-lens/pauses/${RUN}/1/checkout`], { cwd: env.root, env: ENV }).status, 1);
  assert.equal(readPauseRecords(env.config).size, 0);
  assert.equal(g(env.root, 'status', '--porcelain=v1', '-uall'), status);
});

test('pause: numbered after the existing refs (a lost record does not block the next pause); a new pause replaces the previous one\'s refs; a ref that cannot be written is reported; an unreadable record\'s refs', { skip: noGit }, async () => {
  const env = repoEnv();
  fs.writeFileSync(path.join(env.root, 'a.ts'), 'a.ts\nedit\n');
  const calls: InterruptedCall[] = [{ key: 'k1', label: 'Guard', phase: 'Implement', agentId: A1 }];
  const save = (prior?: PauseBody) =>
    savePause({ configDir: env.config, run: { runId: RUN, project: env.project, sessionId: SESSION, name: 'x' }, projectRoot: env.root, calls, detail: (id) => detail(env, id, ['a.ts']), editors: new Map(), settled: true, journalSeq: 1, ...(prior ? { prior } : {}) });
  const refsNow = () => g(env.root, 'for-each-ref', '--format=%(refname)', `refs/workflow-lens/pauses/${RUN}/`).split('\n').filter(Boolean).map((r) => r.slice(`refs/workflow-lens/pauses/${RUN}/`.length));
  const first = await save();
  assert.ok('body' in first && first.body.seq === 1);
  // the record is lost: its ref is still there, and the next pause is #2 (not refused as "another window")
  deletePause(env.config, RUN);
  const second = await save();
  assert.ok('body' in second, 'error' in second ? second.error : '');
  assert.equal(second.body.seq, 2);
  assert.deepEqual(refsNow(), ['1/checkout', '2/checkout'], 'no record named #1: it stays');
  // a leftover lock file: the ref cannot be written, and the tree says so, with what to do
  const lockDir = path.join(env.root, '.git', 'refs', 'workflow-lens', 'pauses', RUN, '3');
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(path.join(lockDir, 'checkout.lock'), '');
  const third = await save(second.body);
  assert.ok('body' in third, 'error' in third ? third.error : '');
  assert.equal(third.body.seq, 3);
  assert.equal(third.body.trees[0].error, 'ref-failed');
  assert.equal(third.body.trees[0].snapshot, undefined);
  assert.match(SNAPSHOT_FIXES['ref-failed'], /\.lock/);
  assert.match(SNAPSHOT_ERRORS['ref-failed'], /ref could not be written/);
  assert.deepEqual(refsNow(), ['1/checkout'], "the new record replaced #2's snapshot");
  // Delete of a record that cannot be read: this run's refs in the repository go too (no other run's)
  g(env.root, 'update-ref', 'refs/workflow-lens/pauses/wf_other12-abc/1/checkout', 'HEAD');
  assert.equal(await deleteRunRefs(env.root, RUN), 1);
  assert.deepEqual(refsNow(), []);
  assert.equal(g(env.root, 'for-each-ref', '--format=%(refname)', 'refs/workflow-lens/').trim(), 'refs/workflow-lens/pauses/wf_other12-abc/1/checkout');
});

test('set aside: carried into the next pause and its ref kept; Resume restores it without asking on the same commit, and asks after HEAD moved; Restore Set-Aside Files', { skip: noGit }, async () => {
  const env = repoEnv();
  const file = (f: string) => fs.readFileSync(path.join(env.root, f), 'utf8');
  fs.writeFileSync(path.join(env.root, 'a.ts'), 'a.ts\nagent edit\n');
  fs.writeFileSync(path.join(env.root, 'b.ts'), 'b.ts\nagent edit\n');
  const calls: InterruptedCall[] = [{ key: 'k1', label: 'Guard', phase: 'Implement', agentId: A1 }];
  const save = (prior?: PauseBody) =>
    savePause({ configDir: env.config, run: { runId: RUN, project: env.project, sessionId: SESSION, name: 'x' }, projectRoot: env.root, calls, detail: (id) => detail(env, id, ['a.ts', 'b.ts']), editors: new Map(), settled: true, journalSeq: 1, ...(prior ? { prior } : {}) });
  const hasRef = (ref: string) => spawnSync('git', ['rev-parse', '--verify', '--quiet', ref], { cwd: env.root, env: ENV }).status === 0;
  const r1 = await save();
  assert.ok('body' in r1);
  const t1 = r1.body.trees[0];
  // the record cannot be written: nothing is set aside (the files would have no record keeping their ref)
  const pauses = path.dirname(pausePath(env.config, RUN));
  if (process.getuid?.() !== 0) {
    fs.chmodSync(pauses, 0o500);
    try {
      await assert.rejects(setAside(env.config, r1.body, t1, ['a.ts']));
    } finally {
      fs.chmodSync(pauses, 0o700);
    }
    assert.equal(file('a.ts'), 'a.ts\nagent edit\n', 'not set aside');
    assert.equal(setAsideCount((readPauseRecords(env.config).get(RUN) as { body: PauseBody }).body), 0);
  }
  // recorded first, then set aside; c.ts (not changed) is skipped and not listed
  const s1 = await setAside(env.config, r1.body, t1, ['a.ts', 'c.ts']);
  assert.deepEqual([s1.setAside, s1.skipped.map((x) => x.path)], [['a.ts'], ['c.ts']]);
  assert.equal(file('a.ts'), 'a.ts\n');
  const b1 = s1.body;
  assert.deepEqual(pendingSetAside((readPauseRecords(env.config).get(RUN) as { body: PauseBody }).body).map((x) => [x.paths, x.ref]), [[['a.ts'], t1.ref]]);
  // a second pause carries the set-aside files and keeps the ref that holds them
  const r2 = await save(b1);
  assert.ok('body' in r2, 'error' in r2 ? r2.error : '');
  const b2 = r2.body;
  assert.equal(b2.seq, 2);
  assert.deepEqual(pendingSetAside(b2).map((x) => [x.paths, x.ref]), [[['a.ts'], t1.ref]]);
  assert.ok(hasRef(t1.ref!), 'kept: it holds a set-aside file');
  assert.ok(refsOf(b2).some((r) => r.ref === t1.ref), 'Delete Saved Progress deletes it too');
  // after the saved progress was used: only the set-aside files are checked
  const only = await planResume(b2, undefined, true);
  assert.deepEqual(only.map((c) => [c.files, c.aside.map((x) => x.reverted)]), [[[], [['a.ts']]]]);
  // Resume on the same commit: the set-aside file comes back without asking
  const checks = await planResume(b2);
  assert.deepEqual(checks[0].aside.map((x) => [x.moved, x.reverted]), [[false, ['a.ts']]]);
  const plan = restorePlan(checks);
  assert.deepEqual([plan.auto, plan.offer, plan.newCommits, plan.branchSwitch], [1, [], false, undefined]);
  const applied = await applyResume(b2, checks, false);
  assert.equal(file('a.ts'), 'a.ts\nagent edit\n');
  assert.deepEqual(applied.restoredAside, [{ tree: 'checkout', paths: ['a.ts'] }]);
  assert.deepEqual(applied.restored, ['a.ts']);
  const after = await recordRestoredAside(env.config, b2, applied.restoredAside);
  assert.equal(setAsideCount(after), 0);
  const back = readPauseRecords(env.config).get(RUN);
  assert.ok(back && 'body' in back && setAsideCount(back.body) === 0, 'written');
  assert.equal(hasRef(t1.ref!), false, "pause #1's ref went with its last set-aside file");
  assert.ok(hasRef(b2.trees[0].ref!), "this pause's own ref stays");
  // set aside again, then a commit that does not touch it: Resume only offers it
  const t2 = b2.trees[0];
  const s3 = await setAside(env.config, after, t2, ['b.ts']);
  assert.deepEqual(s3.setAside, ['b.ts']);
  const b3 = s3.body;
  fs.writeFileSync(path.join(env.root, 'c.ts'), 'c.ts\ncommitted\n');
  g(env.root, 'commit', '-q', '-m', 'other', '--', 'c.ts');
  const moved = await planResume(b3);
  assert.deepEqual(moved[0].aside.map((x) => [x.moved, x.reverted]), [[true, ['b.ts']]]);
  const p2 = restorePlan(moved);
  assert.deepEqual([p2.auto, p2.offer, p2.newCommits], [0, ['b.ts'], true]);
  const declined = await applyResume(b3, moved, false);
  assert.equal(file('b.ts'), 'b.ts\n', 'not restored without asking');
  assert.deepEqual(declined.restoredAside, []);
  // Restore Set-Aside Files: back from its snapshot, and out of the record
  const r = await restoreSetAside(env.config, b3);
  assert.deepEqual([r.restored, r.left, r.errors], [['b.ts'], [], []]);
  assert.equal(file('b.ts'), 'b.ts\nagent edit\n');
  const rec = readPauseRecords(env.config).get(RUN);
  assert.ok(rec && 'body' in rec && setAsideCount(rec.body) === 0);
});

test('restore plan: a branch switch offers everything and restores nothing by itself; a tree with an error is left out', () => {
  const check = (o: Partial<ResumeCheck>): ResumeCheck => ({ tree: 'checkout', root: '/r', moved: false, branchChanged: false, files: [], reverted: [], aside: [], ...o });
  const aside = (moved: boolean, reverted: string[]) => ({ refs: { base: B, snapshot: W }, moved, files: [], reverted });
  assert.deepEqual(restorePlan([check({ moved: true, branchChanged: true, branch: 'other', pausedBranch: 'main', reverted: ['x'], aside: [aside(false, ['y'])] })]), {
    auto: 0,
    offer: ['x', 'y'],
    branchSwitch: { tree: 'checkout', from: 'main', to: 'other' },
    newCommits: false,
  });
  assert.deepEqual(restorePlan([check({ error: 'the folder is gone', reverted: ['x'], aside: [aside(false, ['y'])] })]), { auto: 0, offer: [], newCommits: false });
  assert.deepEqual(restorePlan([check({ reverted: ['x'], aside: [aside(false, ['y']), aside(true, ['x'])] })]), { auto: 1, offer: ['x'], newCommits: false });
});

test('pause: outside a repository the record says why, and nothing is snapshotted', async () => {
  const env = setup();
  const r = await savePause({
    configDir: env.config,
    run: { runId: RUN, project: env.project, sessionId: SESSION, name: 'x' },
    projectRoot: env.root,
    calls: [{ key: 'k1', label: 'Guard', phase: '', agentId: A1 }],
    detail: (id) => detail(env, id, ['a.ts']),
    editors: new Map(),
    settled: true,
    journalSeq: 0,
  });
  assert.ok('body' in r);
  assert.equal(r.body.trees[0].error, noGit ? r.body.trees[0].error : 'not-a-repo');
  assert.equal(r.body.trees[0].snapshot, undefined);
  assert.match(summaryMarkdown(r.body), /\*\*No snapshot:\*\* the folder is not in a git repository\./);
  // no interrupted call: nothing to save
  const none = await savePause({ configDir: env.config, run: { runId: RUN, project: env.project, sessionId: SESSION, name: 'x' }, calls: [], detail: () => undefined, editors: new Map(), settled: true, journalSeq: 0 });
  assert.ok('error' in none);
});
