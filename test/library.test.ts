// Block 5: the Library's data (saved workflows, run scripts, grouping, args), comparing runs, and
// which tasks and agents the UI may stop.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import type { AgentSummary, BackgroundTaskView, RunView, StandaloneAgentView } from '../src/shared/protocol';
import { emptyTokens } from '../src/shared/protocol';
import { emptyCost } from '../src/shared/pricing';
import { argsPreview, findGroup, groupRunTarget, parseLibraryAction, type LibraryScript } from '../src/shared/library';
import { compareCandidates, compareRuns, fmtDelta, outputDocument, ratio } from '../src/shared/compare';
import { killTaskProblem, plainNotice, stopAgentProblem, stopTaskProblem, taskLabel } from '../src/shared/remote';
import { MetaCache, buildLibrary, listSavedWorkflows, listSessionScripts, scriptId, type FoundScript } from '../src/data/library';
import { BackgroundTaskTracker, launchInput } from '../src/data/tasks';
import { SAVED_WORKFLOW_FILE_RE, parseRunScriptName, projectWorkflowsDir, userWorkflowsDir } from '../bridge/claude-layout.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wflens-library-'));
const S1 = '11111111-2222-4333-8444-555555555555';
const S2 = '22222222-2222-4333-8444-555555555555';
const T0 = Date.parse('2026-12-01T10:00:00.000Z');

// ------------------------------------------------------------------ layout

test('layout: saved workflow folders and run script names', () => {
  assert.equal(projectWorkflowsDir('/w/p'), path.join('/w/p', '.claude', 'workflows'));
  assert.equal(userWorkflowsDir('/home/u/.claude'), path.join('/home/u/.claude', 'workflows'));
  assert.deepEqual(parseRunScriptName('deep-review-wf_abc123-def.js'), { name: 'deep-review', runId: 'wf_abc123-def' });
  assert.deepEqual(parseRunScriptName('x-wf_aaaaaa-wf_bbbbbb.js'), { name: 'x-wf_aaaaaa', runId: 'wf_bbbbbb' });
  for (const bad of ['review.js', '-wf_abc123.js', 'a-wf_ab.js', 'a b-wf_abc123.js', 'a-wf_abc123.ts', '../a-wf_abc123.js', 42 as unknown as string]) assert.equal(parseRunScriptName(bad), undefined, String(bad));
  for (const ok of ['review.js', 'a.b_c-d.js']) assert.ok(SAVED_WORKFLOW_FILE_RE.test(ok), ok);
  for (const bad of ['.js', 'a b.js', 'x.ts', 'a/b.js', `${'x'.repeat(129)}.js`]) assert.ok(!SAVED_WORKFLOW_FILE_RE.test(bad), bad);
});

// ------------------------------------------------------------------ listing

test('listSavedWorkflows: plain *.js files only (no folders, symlinks or odd names), bounded', () => {
  const dir = path.join(tmp(), 'workflows');
  fs.mkdirSync(dir);
  for (const n of ['b.js', 'a.js', 'c.txt', 'bad name.js']) fs.writeFileSync(path.join(dir, n), `export const meta = { name: '${n}' }`);
  fs.mkdirSync(path.join(dir, 'folder.js'));
  fs.symlinkSync(path.join(dir, 'a.js'), path.join(dir, 'link.js'));
  const r = listSavedWorkflows(dir, 'project');
  assert.deepEqual(r.scripts.map((s) => [s.stem, s.source]), [['a', 'project'], ['b', 'project']]);
  assert.equal(r.truncated, false);
  assert.deepEqual(listSavedWorkflows(dir, 'user', 1).truncated, true);
  assert.deepEqual(listSavedWorkflows(path.join(dir, 'missing'), 'user'), { scripts: [], truncated: false });
});

test('listSessionScripts: run scripts of the newest sessions, parsed and bounded', () => {
  const projectDir = path.join(tmp(), 'projects', '-w-p');
  const scripts = (s: string) => path.join(projectDir, s, 'workflows', 'scripts');
  fs.mkdirSync(scripts(S1), { recursive: true });
  fs.mkdirSync(scripts(S2), { recursive: true });
  fs.mkdirSync(path.join(projectDir, '33333333-2222-4333-8444-555555555555')); // no workflows there
  fs.writeFileSync(path.join(scripts(S1), 'review-wf_aaaaaa1.js'), '');
  fs.writeFileSync(path.join(scripts(S1), 'notes.txt'), '');
  fs.writeFileSync(path.join(scripts(S2), 'review-wf_bbbbbb2.js'), '');
  fs.writeFileSync(path.join(scripts(S2), 'digest-wf_cccccc3.js'), '');
  fs.utimesSync(scripts(S1), T0 / 1000, T0 / 1000);
  fs.utimesSync(scripts(S2), T0 / 1000 + 60, T0 / 1000 + 60);
  const r = listSessionScripts(projectDir, '-w-p');
  assert.equal(r.truncated, false);
  assert.deepEqual(r.scripts.map((s) => [s.sessionId, s.stem, s.runId, s.project, s.source]).sort(), [
    [S1, 'review', 'wf_aaaaaa1', '-w-p', 'session'],
    [S2, 'digest', 'wf_cccccc3', '-w-p', 'session'],
    [S2, 'review', 'wf_bbbbbb2', '-w-p', 'session'],
  ]);
  const one = listSessionScripts(projectDir, '-w-p', { maxSessions: 1 });
  assert.equal(one.truncated, true);
  assert.deepEqual([...new Set(one.scripts.map((s) => s.sessionId))], [S2], 'the newest session first');
  assert.equal(listSessionScripts(projectDir, '-w-p', { maxScripts: 2 }).scripts.length, 2);
});

test('MetaCache: reads the meta literal from the head of a script, again only when it changes', () => {
  const f = path.join(tmp(), 'w.js');
  fs.writeFileSync(f, "export const meta = { name: 'deep-review', description: 'Reviews deeply', phases: [{ title: 'Read' }] }\nexport default 1");
  const st = fs.statSync(f);
  const c = new MetaCache();
  const m = c.get({ path: f, size: st.size, mtime: st.mtimeMs });
  assert.equal(m.name, 'deep-review');
  assert.equal(m.description, 'Reviews deeply');
  fs.writeFileSync(f, "export const meta = { name: 'other' }");
  assert.equal(c.get({ path: f, size: st.size, mtime: st.mtimeMs }).name, 'deep-review', 'cached by size and mtime');
  const st2 = fs.statSync(f);
  assert.equal(c.get({ path: f, size: st2.size, mtime: st2.mtimeMs + 1 }).name, 'other');
  assert.deepEqual(c.get({ path: path.join(path.dirname(f), 'gone.js'), size: 1, mtime: 1 }), { phases: [] });
});

// ------------------------------------------------------------------ grouping

const run = (o: Partial<RunView> & { runId: string }): RunView =>
  ({ name: 'review', project: '-w-p', sessionId: S1, runDir: '', status: 'completed', launches: 1, phases: [], agents: [], logs: [], totals: { tokens: emptyTokens(), cost: emptyCost(), toolCalls: 0, agentsDone: 0, agentsTotal: 0 }, ...o }) as RunView;

test('buildLibrary: groups by file name (the meta name is only shown), attaches runs with their args, saved workflows first', () => {
  const found: FoundScript[] = [
    { source: 'session', path: '/c/projects/-w-p/s1/workflows/scripts/review-wf_aaaaaa1.js', mtime: T0 + 1000, size: 10, stem: 'review', runId: 'wf_aaaaaa1', sessionId: S1, project: '-w-p' },
    { source: 'session', path: '/c/projects/-w-p/s2/workflows/scripts/review-wf_bbbbbb2.js', mtime: T0 + 2000, size: 10, stem: 'review', runId: 'wf_bbbbbb2', sessionId: S2, project: '-w-p' },
    { source: 'project', path: '/w/p/.claude/workflows/rev.js', mtime: T0, size: 10, stem: 'rev' },
    { source: 'user', path: '/c/workflows/digest.js', mtime: T0 - 1000, size: 10, stem: 'digest' },
    { source: 'project', path: '/w/p/.claude/workflows/review.js', mtime: T0 - 500, size: 10, stem: 'review' },
  ];
  // a repository script that names itself like another workflow does not join that workflow's group
  const metas: Record<string, string | undefined> = { '/w/p/.claude/workflows/rev.js': 'review', '/w/p/.claude/workflows/review.js': 'review' };
  const seenMeta: Array<[string, string | undefined]> = [];
  const runs = [run({ runId: 'wf_aaaaaa1', startedAt: T0 + 500, endedAt: T0 + 900 }), run({ runId: 'wf_zzzzzz9', name: 'gone', startedAt: T0 - 5000 })];
  const args: Record<string, { json?: string; tooLarge?: boolean } | undefined> = { wf_aaaaaa1: { json: '{"topic":"auth"}' }, wf_zzzzzz9: {} };
  const groups = buildLibrary({
    scripts: found,
    runs,
    meta: (s) => ({ name: metas[s.path], phases: [] }),
    argsOf: (id) => args[id],
    display: (p) => path.basename(p),
    blocked: (s, metaName) => {
      seenMeta.push([s.stem, metaName]);
      return s.source === 'user' ? 'nope' : undefined;
    },
  });
  assert.deepEqual(groups.map((g) => g.name), ['review', 'rev', 'digest', 'gone'], 'the most recently used first');
  const review = findGroup({ groups, folders: [] }, 'review')!;
  assert.deepEqual(review.scripts.map((s) => s.source), ['project', 'session', 'session'], 'saved first, then the newest run copy');
  assert.equal(review.scripts[0].id, scriptId('/w/p/.claude/workflows/review.js'));
  assert.equal(review.scripts[0].metaName, undefined, 'the same as the file name');
  assert.match(review.scripts[0].id, /^[0-9a-f]{24}$/);
  const rev = findGroup({ groups, folders: [] }, 'rev')!;
  assert.deepEqual(rev.scripts.map((s) => [s.name, s.metaName]), [['rev', 'review']]);
  assert.deepEqual(seenMeta.find(([stem]) => stem === 'rev'), ['rev', 'review'], 'the rules see the meta name');
  const [a, b] = review.runs.sort((x, y) => x.runId.localeCompare(y.runId));
  assert.deepEqual([a.tracked, a.status, a.args, a.scriptId], [true, 'completed', '{"topic":"auth"}', scriptId(found[0].path)]);
  assert.deepEqual([b.tracked, b.status, b.args, b.startedAt], [false, undefined, undefined, T0 + 2000], 'an untracked run script: no status or args');
  const gone = findGroup({ groups, folders: [] }, 'gone')!;
  assert.deepEqual(gone.scripts, []);
  assert.deepEqual(gone.runs.map((r) => [r.runId, r.args, r.scriptId]), [['wf_zzzzzz9', '', undefined]], 'tracked, launched without args, script gone');
  assert.equal(findGroup({ groups, folders: [] }, 'digest')!.scripts[0].blocked, 'nope');
  assert.equal(findGroup({ groups, folders: [] }, 'nothing'), undefined);
  // the group's own Run: never a project script when the group has a user workflow, even a blocked one
  const sc = (source: LibraryScript['source'], id: string, blocked?: string) => ({ id, source, path: id, display: id, name: 'deploy', ...(blocked ? { blocked } : {}) }) as LibraryScript;
  assert.equal(groupRunTarget({ scripts: [sc('project', 'p'), sc('user', 'u', 'shadowed'), sc('session', 's')] })?.id, 'u');
  assert.equal(groupRunTarget({ scripts: [sc('project', 'p'), sc('session', 's')] })?.id, 'p');
  assert.equal(groupRunTarget({ scripts: [sc('project', 'p1'), sc('project', 'p2')] }), undefined, 'several: pick a row');
  assert.equal(groupRunTarget({ scripts: [sc('session', 's')] }), undefined);
  assert.equal(findGroup(null, 'review'), undefined);
});

test('buildLibrary: long args are clipped for the list, oversized ones flagged', () => {
  const long = JSON.stringify({ text: 'x'.repeat(1000) });
  const groups = buildLibrary({
    scripts: [],
    runs: [run({ runId: 'wf_aaaaaa1' }), run({ runId: 'wf_bbbbbb2' })],
    meta: () => ({ phases: [] }),
    argsOf: (id) => (id === 'wf_aaaaaa1' ? { json: long } : { tooLarge: true }),
    display: (p) => p,
  });
  const [a, b] = groups[0].runs.sort((x, y) => x.runId.localeCompare(y.runId));
  assert.equal(a.argsTruncated, true);
  assert.equal(a.args!.length, 400);
  assert.equal(b.argsTooLarge, true);
  assert.equal(b.args, undefined);
});

test('parseLibraryAction: only known actions and hex script ids', () => {
  const id = 'a'.repeat(24);
  assert.deepEqual(parseLibraryAction({ type: 'libraryAction', action: 'run', scriptId: id }), { action: 'run', scriptId: id });
  assert.deepEqual(parseLibraryAction({ action: 'diff', scriptId: id, otherId: 'b'.repeat(24) }), { action: 'diff', scriptId: id, otherId: 'b'.repeat(24) });
  for (const bad of [null, 'x', { action: 'delete', scriptId: id }, { action: 'open', scriptId: '/etc/passwd' }, { action: 'open', scriptId: id.toUpperCase() }, { action: 'diff', scriptId: id, otherId: 1 }, { action: 'open' }]) {
    assert.equal(parseLibraryAction(bad), undefined, JSON.stringify(bad));
  }
  assert.deepEqual(argsPreview('{"a":\n  1}'), { text: '{"a": 1}', truncated: false });
  assert.deepEqual(argsPreview('x'.repeat(10), 5), { text: 'xxxx…', truncated: true });
  assert.equal(argsPreview(undefined), undefined);
});

// ------------------------------------------------------------------ args from the transcript

test('tasks: a run\'s args come from the Workflow call that launched it, never from a resume', () => {
  assert.deepEqual(launchInput({ name: 'x' }), { hasArgs: false });
  assert.deepEqual(launchInput({ args: { a: [1, 2] } }), { hasArgs: true, argsJson: '{"a":[1,2]}' });
  assert.deepEqual(launchInput({ args: 'x'.repeat(70 * 1024) }), { hasArgs: true, tooLarge: true });
  const tr = new BackgroundTaskTracker();
  const ts = (s: number) => new Date(T0 + s * 1000).toISOString();
  const use = (id: string, s: number, input: unknown) => ({ type: 'assistant', timestamp: ts(s), message: { content: [{ type: 'tool_use', id, name: 'Workflow', input }] } });
  const launched = (id: string, s: number, taskId: string, runId: string) => ({
    type: 'user',
    timestamp: ts(s),
    toolUseResult: { status: 'async_launched', taskId, taskType: 'local_workflow', workflowName: 'review', runId },
    message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'launched' }] },
  });
  assert.equal(tr.runArgsOf('wf_aaaaaa1'), undefined, 'no launch read');
  tr.ingest(use('toolu_1', 0, { scriptPath: '/x.js', args: { topic: 'auth' } }));
  tr.ingest(launched('toolu_1', 1, 'w1111aaaa', 'wf_aaaaaa1'));
  tr.ingest(use('toolu_2', 10, { scriptPath: '/x.js', resumeFromRunId: 'wf_aaaaaa1' }));
  tr.ingest(launched('toolu_2', 11, 'w2222bbbb', 'wf_aaaaaa1'));
  assert.deepEqual(tr.runArgsOf('wf_aaaaaa1'), { json: '{"topic":"auth"}', tooLarge: undefined });
  tr.ingest(use('toolu_3', 20, { name: 'digest' }));
  tr.ingest(launched('toolu_3', 21, 'w3333cccc', 'wf_bbbbbb2'));
  assert.deepEqual(tr.runArgsOf('wf_bbbbbb2'), {}, 'launched without args');
  // a result without its call (the call was before the part read) says nothing about args
  tr.ingest(launched('toolu_4', 31, 'w4444dddd', 'wf_cccccc3'));
  assert.equal(tr.runArgsOf('wf_cccccc3'), undefined);
  // only a resume was read (the fresh launch is older than the part read): the args are unknown, not "none"
  assert.deepEqual(launchInput({ scriptPath: '/x.js', resumeFromRunId: 'wf_dddddd4' }), { hasArgs: false, resume: true });
  tr.ingest(use('toolu_5', 40, { scriptPath: '/x.js', resumeFromRunId: 'wf_dddddd4' }));
  tr.ingest(launched('toolu_5', 41, 'w5555eeee', 'wf_dddddd4'));
  assert.equal(tr.runArgsOf('wf_dddddd4'), undefined);
  // and a resume that passes args does not override the fresh launch's
  tr.ingest(use('toolu_6', 50, { scriptPath: '/x.js', resumeFromRunId: 'wf_bbbbbb2', args: { other: 1 } }));
  tr.ingest(launched('toolu_6', 51, 'w6666ffff', 'wf_bbbbbb2'));
  assert.deepEqual(tr.runArgsOf('wf_bbbbbb2'), {});
});

// ------------------------------------------------------------------ comparing runs

const agent = (o: Partial<AgentSummary> & { key: string; label: string }): AgentSummary =>
  ({ agentId: o.key, phase: 'Read', status: 'done', toolCalls: 1, tokens: { ...emptyTokens(), output: 100 }, cost: { ...emptyCost(), usd: 0.1 }, cached: false, ...o }) as AgentSummary;

test('compareRuns: totals, phases and agents aligned by label (and occurrence), with deltas', () => {
  const a = run({
    runId: 'wf_aaaaaa1',
    startedAt: T0,
    endedAt: T0 + 60_000,
    phases: [{ index: 1, title: 'Read' }, { index: 2, title: 'Write' }],
    agents: [
      agent({ key: 'k1', label: 'review file', startedAt: T0, endedAt: T0 + 10_000 }),
      agent({ key: 'k2', label: 'review file', startedAt: T0, endedAt: T0 + 20_000 }),
      agent({ key: 'k3', label: 'summary', phase: 'Write', startedAt: T0 + 20_000, endedAt: T0 + 30_000, status: 'failed' }),
    ],
    totals: { tokens: { ...emptyTokens(), input: 1000, output: 300 }, cost: { ...emptyCost(), usd: 0.3 }, toolCalls: 3, agentsDone: 2, agentsTotal: 3 },
  });
  const b = run({
    runId: 'wf_bbbbbb2',
    startedAt: T0,
    endedAt: T0 + 90_000,
    phases: [{ index: 1, title: 'Read' }, { index: 2, title: 'Write' }],
    agents: [
      agent({ key: 'k1', label: 'review file', startedAt: T0, endedAt: T0 + 15_000, tokens: { ...emptyTokens(), output: 250 } }),
      agent({ key: 'k4', label: 'extra', phase: 'Verify', startedAt: T0, endedAt: T0 + 5000 }),
    ],
    totals: { tokens: { ...emptyTokens(), input: 1000, output: 350 }, cost: { ...emptyCost(), usd: 0.2 }, toolCalls: 2, agentsDone: 2, agentsTotal: 2 },
  });
  const c = compareRuns(a, b, T0 + 100_000);
  assert.deepEqual([c.a.durationMs, c.b.durationMs, c.a.tokens, c.b.tokens, c.a.agents, c.b.agents], [60_000, 90_000, 1300, 1350, 3, 2]);
  assert.deepEqual(
    c.agents.map((r) => [r.label, r.phase, r.a?.durationMs, r.b?.durationMs]),
    [
      ['review file', 'Read', 10_000, 15_000],
      ['review file #2', 'Read', 20_000, undefined],
      ['summary', 'Write', 10_000, undefined],
      ['extra', 'Verify', undefined, 5000],
    ],
  );
  assert.deepEqual(
    c.phases.map((p) => [p.phase, p.a?.agents, p.b?.agents, p.a?.durationMs, p.b?.durationMs, p.a?.failed]),
    [
      ['Read', 2, 1, 20_000, 15_000, 0],
      ['Write', 1, undefined, 10_000, undefined, 1],
      ['Verify', undefined, 1, undefined, 5000, undefined],
    ],
  );
  // an agent really labelled "x #2" is its own row, not the second "x"
  const twice = run({ runId: 'wf_eeeeee5', agents: [agent({ key: 'k1', label: 'x' }), agent({ key: 'k2', label: 'x' }), agent({ key: 'k3', label: 'x #2' })] });
  const rows = compareRuns(twice, twice, T0).agents;
  assert.equal(rows.length, 3);
  assert.ok(rows.every((r) => r.a && r.b && r.a.key === r.b.key), 'each agent meets itself');
  // a running run lasts until now
  assert.equal(compareRuns(run({ runId: 'wf_cccccc3', status: 'running', startedAt: T0 }), b, T0 + 5000).a.durationMs, 5000);
  assert.equal(fmtDelta(1500, (n) => `${n}`), '+1500');
  assert.equal(fmtDelta(-2, (n) => `${n}s`), '−2s');
  assert.equal(fmtDelta(0, String), '±0');
  assert.equal(fmtDelta(undefined, String), '');
  assert.equal(ratio(100, 125), 0.25);
  assert.equal(ratio(0, 5), undefined);
});

test('compare: candidates put the same workflow first, newest first; output documents are pretty JSON', () => {
  const me = run({ runId: 'wf_aaaaaa1', name: 'review' });
  const runs = [me, run({ runId: 'wf_bbbbbb2', name: 'other', startedAt: T0 + 50 }), run({ runId: 'wf_cccccc3', name: 'review', startedAt: T0 }), run({ runId: 'wf_dddddd4', name: 'review', startedAt: T0 + 10 })];
  assert.deepEqual(compareCandidates(me, runs).map((x) => [x.run.runId, x.same]), [
    ['wf_dddddd4', true],
    ['wf_cccccc3', true],
    ['wf_bbbbbb2', false],
  ]);
  assert.equal(outputDocument('result', { logs: [], result: { a: [1] } }), '{\n  "a": [\n    1\n  ]\n}\n');
  assert.equal(outputDocument('logs', { logs: ['x', 'y'] }), '[\n  "x",\n  "y"\n]\n');
  assert.match(outputDocument('result', { logs: [] }), /No result/);
  assert.match(outputDocument('logs', { logs: [], truncated: true }), /^\/\/ Long values were clipped/);
  assert.match(outputDocument('result', undefined), /no longer tracked/);
});

// ------------------------------------------------------------------ stopping tasks and agents

test('remote: only running tasks and background agents with ids TaskStop takes can be stopped', () => {
  const t = (o: Partial<BackgroundTaskView>) => ({ id: 'b1x2y3z4w', kind: 'bash', status: 'running', description: 'Run the tests', ...o }) as BackgroundTaskView;
  assert.equal(stopTaskProblem(t({})), '');
  assert.match(stopTaskProblem(t({ status: 'completed' })), /not running \(completed\)/);
  assert.match(stopTaskProblem(t({ id: 'wsf1qu6ce' })), /not one TaskStop takes/);
  assert.match(stopTaskProblem(undefined), /no longer known/);
  assert.equal(taskLabel(t({})), 'background command "Run the tests" (b1x2y3z4w)');
  assert.equal(taskLabel(t({ kind: 'monitor', description: undefined, command: 'tail -f log\nmore' })), 'Monitor "tail -f log" (b1x2y3z4w)');
  assert.equal(taskLabel(t({ description: undefined })), 'background command (b1x2y3z4w)');
  const a = (o: Partial<StandaloneAgentView>) => ({ agentId: 'a0123456789abcdef', status: 'running', background: true, ...o }) as StandaloneAgentView;
  assert.equal(stopAgentProblem(a({})), '');
  assert.match(stopAgentProblem(a({ background: false })), /foreground agent/);
  assert.match(stopAgentProblem(a({ status: 'done' })), /not running/);
  assert.match(stopAgentProblem(a({ agentId: 'my-agent' })), /not one TaskStop takes/);
  // an agent another agent of the session started can be stopped by the session (TaskStop is per session)
  assert.equal(stopAgentProblem(a({ parentAgentId: 'afedcba9876543210' })), '');
  assert.match(stopAgentProblem(undefined), /no longer known/);
});

test('remote: Kill process… is offered for background shell commands with an output file only', () => {
  const t = (o: Partial<BackgroundTaskView>) => ({ id: 'b1x2y3z4w', kind: 'bash', status: 'running', outputSize: 10, ...o }) as BackgroundTaskView;
  assert.equal(killTaskProblem(t({})), '');
  assert.equal(killTaskProblem(t({ status: 'completed' })), '', 'a finished command may have left processes that still write its output');
  assert.equal(killTaskProblem(t({ status: 'unknown' })), '', 'its session closed');
  assert.match(killTaskProblem(t({ kind: 'monitor' })), /Monitor.*use Stop/);
  assert.match(killTaskProblem(t({ kind: 'other' })), /only background shell commands/);
  assert.match(killTaskProblem(t({ outputSize: undefined })), /output file/);
  assert.match(killTaskProblem(undefined), /no longer known/);
});

test('remote: notification text cannot form command links', () => {
  assert.equal(plainNotice('Stop "[click](command:workbench.action.terminal.new)" failed'), 'Stop "[click] (command:workbench.action.terminal.new)" failed');
  assert.equal(plainNotice('a\nb\u0007c\u009bd'), 'a b c d');
  assert.equal(plainNotice('[x]\n(command:y)'), '[x] (command:y)');
  assert.ok(!/\]\(/.test(plainNotice('[a](b)[c](d)](')));
  assert.equal(plainNotice('run \u202etxt.exe\u202c now\u200b\u2066x\u2069'), 'run txt.exe nowx', 'bidirectional and zero-width formatting is dropped');
});
