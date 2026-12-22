// The terminal viewer (npm run wf: scripts/wf.mjs -> scripts/wf.ts -> scripts/wfview.ts) shows
// the extension's statuses and reads incrementally. Temp config folders only.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import * as layout from '../bridge/claude-layout.mjs';
import { JsonlTail } from '../src/data/jsonl';
import { createStore, loadAll, renderRuns, runStatusText } from '../scripts/wfview';
import type { RunStatus, RunView } from '../src/shared/protocol';
import type { PauseBody } from '../src/data/pauses';

const SID = '9f9f9f9f-1111-4222-8333-444444444444';
const NOW = Date.now();
const min = 60_000;
const iso = (t: number) => new Date(t).toISOString();
const lines = (entries: object[]) => entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
const touch = (f: string, t: number) => fs.utimesSync(f, t / 1000, t / 1000);
const WF = path.resolve(__dirname, '..', 'scripts', 'wf.mjs');

const user = (t: number) => ({ type: 'user', timestamp: iso(t), message: { content: 'Do the work' } });
const tool = (t: number, id: string, name: string, input: object) => ({
  type: 'assistant',
  timestamp: iso(t),
  message: { id: `m-${id}`, model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: 20 }, content: [{ type: 'tool_use', id, name, input }] },
});

function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wflens-wf-'));
  const config = path.join(base, 'config');
  const root = path.join(base, 'project');
  fs.mkdirSync(root, { recursive: true });
  const projectDir = layout.projectDirOf(layout.projectsDirOf(config), root);
  const sessionDir = layout.sessionDirOf(projectDir, SID);
  return { base, config, root, sessionDir, env: { CLAUDE_CONFIG_DIR: config } as NodeJS.ProcessEnv };
}
type Env = ReturnType<typeof setup>;

/** A run with one agent per entry of `agents` (key -> [start, end or undefined while working, journal outcome]). */
function writeRun(env: Env, runId: string, name: string, agents: Record<string, { start: number; last: number; outcome?: 'result' | 'failed' }>, final?: Record<string, unknown> & { timestamp: string }) {
  const rdir = layout.runDirOf(env.sessionDir, runId);
  fs.mkdirSync(rdir, { recursive: true });
  fs.mkdirSync(layout.scriptsDirOf(env.sessionDir), { recursive: true });
  fs.writeFileSync(path.join(layout.scriptsDirOf(env.sessionDir), `${name}-${runId}.js`), `export const meta = { name: '${name}', phases: [{ title: 'Build' }, { title: 'Check' }] }`);
  const journal: object[] = [{ type: 'launched' }];
  let last = 0;
  for (const [key, a] of Object.entries(agents)) {
    const id = `${key}000001`;
    journal.push({ type: 'started', key, agentId: id, label: key, phase: key.startsWith('check') ? 'Check' : 'Build' });
    const f = layout.agentTranscript(rdir, id);
    fs.writeFileSync(f, lines([user(a.start), tool(a.last, `t-${id}`, 'Edit', { file_path: path.join(env.root, `src/${key}.ts`), old_string: 'a', new_string: 'b' })]));
    touch(f, a.last);
    if (a.outcome === 'result') journal.push({ type: 'result', key, agentId: id, result: 'ok' });
    if (a.outcome === 'failed') journal.push({ type: 'failed', key, agentId: id });
    last = Math.max(last, a.last);
  }
  const j = layout.journalPath(rdir);
  fs.writeFileSync(j, lines(journal));
  touch(j, last);
  touch(rdir, last);
  if (final) {
    fs.mkdirSync(layout.finalsDirOf(env.sessionDir), { recursive: true });
    const f = layout.finalStatePath(env.sessionDir, runId);
    fs.writeFileSync(f, JSON.stringify({ runId, workflowName: name, ...final }));
    touch(f, Date.parse(final.timestamp));
  }
  return rdir;
}

/** A completed run, a run killed two days ago, a failed run, and a run that is working right now. */
function fixture(env: Env) {
  const day = 24 * 60 * min;
  writeRun(env, 'wf_done01-aaa', 'shipped', { build: { start: NOW - 3 * day, last: NOW - 3 * day + 5 * min, outcome: 'result' }, check: { start: NOW - 3 * day + 6 * min, last: NOW - 3 * day + 9 * min, outcome: 'result' } }, { status: 'completed', timestamp: iso(NOW - 3 * day + 10 * min), result: 'all good' });
  writeRun(env, 'wf_kill01-bbb', 'abandoned', { build: { start: NOW - 2 * day, last: NOW - 2 * day + 3 * min } }, { status: 'killed', timestamp: iso(NOW - 2 * day + 4 * min) });
  writeRun(env, 'wf_fail01-ccc', 'broken', { build: { start: NOW - 1.5 * day, last: NOW - 1.5 * day + min, outcome: 'failed' } }, { status: 'failed', error: 'Agent build failed\nstack…', timestamp: iso(NOW - 1.5 * day + 2 * min) });
  return writeRun(env, 'wf_live01-ddd', 'working', { build: { start: NOW - 20 * min, last: NOW - 15 * min, outcome: 'result' }, check: { start: NOW - 14 * min, last: NOW - 30_000 } });
}

const statusLine = (text: string, runId: string) => text.split('\n').find((l) => l.includes(runId)) ?? '';

test('wf: the final state file settles a run: completed, stopped (killed), failed; a working run is running', () => {
  const env = setup();
  fixture(env);
  const store = createStore({ root: env.root, env: env.env, days: 36500, now: () => NOW });
  loadAll(store);
  const text = renderRuns(store, { root: env.root, now: NOW });
  assert.match(statusLine(text, 'wf_done01-aaa'), /^shipped {2}wf_done01-aaa {2}completed {2}· 10m 00s {2}· 2\/2 agents {2}· [~<]\$/);
  assert.match(statusLine(text, 'wf_kill01-bbb'), /wf_kill01-bbb {2}stopped \(killed\) {2}·/, 'not "no activity for 2 days (stalled?)"');
  assert.match(statusLine(text, 'wf_fail01-ccc'), /wf_fail01-ccc {2}failed: Agent build failed {2}·/);
  assert.match(statusLine(text, 'wf_live01-ddd'), /wf_live01-ddd {2}running · 1 agent\(s\) working/);
  assert.ok(!/idle|stalled/.test(text), text);
  // agents: grouped by phase, with their own status, files and last action
  assert.match(text, /\n {2}Build\n {4}✓ build +done .*\n {8}files: src\/build\.ts\n {2}Check\n {4}● check +running .*last activity 30s ago\n {8}↳ Edit src\/check\.ts/);
  assert.match(text, /■ build +stopped/, 'the killed run left its agent stopped');
  assert.match(text, /✗ build +failed/);
  // the statuses are the store's own
  for (const r of store.getSnapshot().runs) assert.ok(statusLine(text, r.runId).includes(runStatusText(r, NOW)), r.runId);
  // a filter, and the history window
  assert.deepEqual(
    renderRuns(store, { root: env.root, now: NOW, filter: 'broken' })
      .split('\n')
      .filter((l) => l.includes('wf_')),
    [statusLine(text, 'wf_fail01-ccc')],
  );
  const recent = createStore({ root: env.root, env: env.env, days: 1, now: () => NOW });
  loadAll(recent);
  assert.deepEqual(recent.getSnapshot().runs.map((r) => r.runId), ['wf_live01-ddd']);
});

test('wf: every run status has its own wording', () => {
  const run = (status: RunStatus, extra: Partial<RunView> = {}) => ({ status, agents: [], lastActivity: NOW - 3 * 3600e3, ...extra }) as unknown as RunView;
  assert.equal(runStatusText(run('running', { agents: [{ status: 'running' }] as RunView['agents'] }), NOW), 'running · 1 agent(s) working');
  assert.equal(runStatusText(run('stalled'), NOW), 'quiet for 3h (stalled?)');
  assert.equal(runStatusText(run('completed', { finalStatus: 'completed' }), NOW), 'completed');
  assert.equal(runStatusText(run('stopped', { finalStatus: 'killed' }), NOW), 'stopped (killed)');
  assert.equal(runStatusText(run('failed', { error: 'x\ny' }), NOW), 'failed: x');
  assert.equal(runStatusText(run('unknown'), NOW), 'unknown · no activity for 3h');
});

test('wf --watch: a refresh reads only what was appended, and shows it', () => {
  const env = setup();
  const rdir = fixture(env);
  const store = createStore({ root: env.root, env: env.env, days: 36500, now: () => NOW });
  let bytes = 0;
  const orig = JsonlTail.prototype.readNew;
  JsonlTail.prototype.readNew = function (this: JsonlTail, ...args: Parameters<JsonlTail['readNew']>) {
    const before = this.position;
    const r = orig.apply(this, args);
    bytes += this.position - before;
    return r;
  };
  try {
    loadAll(store);
    renderRuns(store, { root: env.root, now: NOW });
    assert.ok(bytes > 0);
    bytes = 0;
    store.refresh();
    renderRuns(store, { root: env.root, now: NOW });
    assert.equal(bytes, 0, 'nothing changed: nothing is read again');
    const f = layout.agentTranscript(rdir, 'check000001');
    const more = lines([tool(NOW - 1000, 't-more', 'Write', { file_path: path.join(env.root, 'src/more.ts'), content: 'x' })]);
    fs.appendFileSync(f, more);
    store.refresh();
    const text = renderRuns(store, { root: env.root, now: NOW });
    assert.equal(bytes, Buffer.byteLength(more), 'only the appended line');
    assert.match(text, /● check +running .* 2 tools.*\n {8}↳ Write src\/more\.ts\n {8}files: src\/more\.ts, src\/check\.ts/, 'the newest file first');
  } finally {
    JsonlTail.prototype.readNew = orig;
  }
});

test('npm run wf: the launcher bundles the viewer and prints the runs of a project', () => {
  const env = setup();
  fixture(env);
  // CLAUDE_CONFIG_DIR with a trailing slash, as users write it
  const r = spawnSync(process.execPath, [WF, '--project', env.root, '--all', '--no-color'], { encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: `${env.config}/`, NO_COLOR: '1' }, cwd: os.tmpdir(), timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /shipped {2}wf_done01-aaa {2}completed/);
  assert.match(r.stdout, /abandoned {2}wf_kill01-bbb {2}stopped \(killed\)/);
  assert.ok(!r.stdout.includes('\x1b['), 'no colours when not a terminal');
  // without --all: the last 24 hours; a filter looks at any age
  const recent = spawnSync(process.execPath, [WF, '--project', env.root], { encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: env.config }, timeout: 60_000 });
  assert.deepEqual(recent.stdout.split('\n').filter((l) => l.includes('wf_')).map((l) => l.split('  ')[1]), ['wf_live01-ddd']);
  const filtered = spawnSync(process.execPath, [WF, '-p', env.root, 'abandoned'], { encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: env.config }, timeout: 60_000 });
  assert.deepEqual(filtered.stdout.split('\n').filter((l) => l.includes('wf_')).map((l) => l.split('  ')[1]), ['wf_kill01-bbb']);
  const none = spawnSync(process.execPath, [WF, '-p', path.join(env.base, 'elsewhere')], { encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: env.config }, timeout: 60_000 });
  assert.match(none.stdout, /^No workflow runs found for /);
});

test('wf: a run paused in Workflow Lens shows as paused until it is relaunched, as on the dashboard', () => {
  const env = setup();
  fixture(env);
  const day = 86_400_000;
  // saved a day after it stopped, when its journal had 2 entries ("launched", "started")
  const project = layout.projectSlug(env.root);
  const body = { v: 1, runId: 'wf_kill01-bbb', project, workflowName: 'abandoned', calls: [{ key: 'build', agentId: 'build000001' }], seq: 2, savedAt: iso(NOW - day), journalSeq: 2, snapshotsDeleted: false } as unknown as PauseBody;
  const status = (b: PauseBody, runId = 'wf_kill01-bbb') => {
    const store = createStore({ root: env.root, env: env.env, days: 36500, now: () => NOW });
    loadAll(store);
    return statusLine(renderRuns(store, { root: env.root, now: NOW, pauses: new Map([[runId, { body: b }]]) }), runId);
  };
  assert.match(status(body), /paused \(saved progress of 1 agent\(s\), pause #2; resume it from the VS Code dashboard\)/);
  assert.doesNotMatch(status({ ...body, snapshotsDeleted: true }), /paused/, 'the snapshots deleted');
  assert.doesNotMatch(status({ ...body, runId: 'wf_live01-ddd' }, 'wf_live01-ddd'), /paused/, 'a running run is never "paused"');
  assert.doesNotMatch(status({ ...body, workflowName: 'working' }), /paused/, 'a newer run of its script started (wf_live01-ddd)');
  // a line written after the pause (before the final file) that launches nothing: still paused
  const rdir = layout.runDirOf(env.sessionDir, 'wf_kill01-bbb');
  const j = layout.journalPath(rdir);
  const final = (at: number) => {
    const f = layout.finalStatePath(env.sessionDir, 'wf_kill01-bbb');
    fs.writeFileSync(f, JSON.stringify({ runId: 'wf_kill01-bbb', workflowName: 'abandoned', status: 'killed', timestamp: iso(at) }));
    touch(f, at);
  };
  fs.appendFileSync(j, JSON.stringify({ type: 'log', message: 'late' }) + '\n');
  touch(j, NOW - 5_000_000);
  final(NOW - 4_000_000);
  assert.match(status(body), /paused/);
  // resumed since: Claude Code continues the agent under its id (the journal names it again) and
  // the run stops again: not paused, and still one attempt
  fs.appendFileSync(j, JSON.stringify({ type: 'started', key: 'build', agentId: 'build000001', label: 'build', phase: 'Build' }) + '\n');
  touch(j, NOW - 3_600_000);
  touch(rdir, NOW - 3_600_000);
  final(NOW - 3_000_000);
  const line = status(body);
  assert.doesNotMatch(line, /paused/);
  assert.match(line, /stopped \(killed\)/);
  const store = createStore({ root: env.root, env: env.env, days: 36500, now: () => NOW });
  loadAll(store);
  assert.doesNotMatch(renderRuns(store, { root: env.root, now: NOW, verbose: true, filter: 'wf_kill01-bbb' }), /attempts/);
});
