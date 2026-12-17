// Which worktree is in use: the linked worktree a folder is in, this window's worktree, the open
// sessions working in a worktree, and the Sessions section's worktree of a session.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { repoWorktrees } from '../src/data/gitOps';
import { TranscriptState, worktreeField, LIVE_PREFILTER } from '../src/data/liveSessions';
import { linkedWorktreeOf, liveSessionCwds, liveSessionsInWorktree, windowWorktreeOf, worktreeContaining } from '../src/data/worktreeUse';
import { windowWorktreeLabel } from '../src/shared/windowWorktree';

function g(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
  });
}

const made: string[] = [];
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

function scratch(prefix: string) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(root);
  return root;
}

/** A repository with a linked worktree on a branch (with a sub folder), a detached one, and a folder outside any repository. */
function repo() {
  const root = scratch('wl-use-');
  const main = path.join(root, 'repo');
  fs.mkdirSync(main);
  g(main, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(main, 'a.txt'), 'a\n');
  g(main, 'add', 'a.txt');
  g(main, 'commit', '-q', '-m', 'first');
  const wt = path.join(main, '.claude', 'worktrees', 'feat-x');
  g(main, 'worktree', 'add', '-q', '-b', 'feat/x', wt);
  fs.mkdirSync(path.join(wt, 'src', 'deep'), { recursive: true });
  const detached = path.join(root, 'detached');
  g(main, 'worktree', 'add', '-q', '--detach', detached);
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  return { root, main, wt, detached, outside };
}

test('linked worktree of a folder: the .git file, its branch and the Worktrees tab id; nothing for a main checkout', async () => {
  const r = repo();
  const listed = await repoWorktrees(r.main);
  assert.ok(!('error' in listed));
  const row = listed.worktrees.find((w) => w.path === r.wt)!;
  const w = linkedWorktreeOf(path.join(r.wt, 'src', 'deep'))!;
  assert.equal(w.path, r.wt);
  assert.equal(w.name, 'feat-x');
  assert.equal(w.branch, 'feat/x');
  assert.equal(w.id, row.id, 'the id the Worktrees tab uses for that row');
  const d = linkedWorktreeOf(r.detached)!;
  assert.equal(d.branch, undefined);
  assert.match(d.head ?? '', /^[0-9a-f]{12}$/);
  assert.equal(linkedWorktreeOf(r.main), undefined, 'the main checkout');
  assert.equal(linkedWorktreeOf(path.join(r.main, '.claude')), undefined, 'a folder of the main checkout (outside the worktree)');
  assert.equal(linkedWorktreeOf(r.outside), undefined, 'no repository');
  assert.equal(linkedWorktreeOf('relative/dir'), undefined);
  // A .git file that does not point into a worktrees folder (a submodule's) is not a linked worktree.
  const sub = path.join(r.root, 'sub');
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(sub, '.git'), `gitdir: ${path.join(r.main, '.git', 'modules', 'sub')}\n`);
  assert.equal(linkedWorktreeOf(sub), undefined);
  // Nor one pointing at a network share.
  const unc = path.join(r.root, 'unc');
  fs.mkdirSync(unc);
  fs.writeFileSync(path.join(unc, '.git'), 'gitdir: //server/share/repo/.git/worktrees/x\n');
  assert.equal(linkedWorktreeOf(unc), undefined);
});

test("this window's worktree: one git rev-parse per folder; nothing for a main checkout or no repository", async () => {
  const r = repo();
  const w = (await windowWorktreeOf(path.join(r.wt, 'src')))!;
  assert.equal(w.path, r.wt);
  assert.equal(w.name, 'feat-x');
  assert.equal(w.branch, 'feat/x');
  assert.ok(fs.existsSync(path.join(w.gitDir, 'HEAD')));
  assert.equal(windowWorktreeLabel(w), 'worktree: feat-x · feat/x');
  assert.match(windowWorktreeLabel((await windowWorktreeOf(r.detached))!), /^worktree: detached · detached [0-9a-f]{8}$/);
  assert.equal(await windowWorktreeOf(r.main), undefined);
  assert.equal(await windowWorktreeOf(r.outside), undefined);
  // One call, with an argument list.
  const calls: string[][] = [];
  await windowWorktreeOf('/x', { exec: async (_cmd, args) => (calls.push(args), { code: 128, stdout: '', stderr: 'not a git repository' }) });
  assert.deepEqual(calls, [['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-toplevel']]);
});

test('worktree holding a folder: the deepest one', () => {
  const list = [{ path: '/r' }, { path: '/r/.claude/worktrees/a' }, { path: '/other' }];
  assert.equal(worktreeContaining(list, '/r/.claude/worktrees/a/src')?.path, '/r/.claude/worktrees/a');
  assert.equal(worktreeContaining(list, '/r/src')?.path, '/r');
  assert.equal(worktreeContaining(list, '/r')?.path, '/r');
  assert.equal(worktreeContaining(list, '/rx'), undefined, 'a sibling with the same prefix');
  assert.equal(worktreeContaining(list, '/elsewhere'), undefined);
});

test('open sessions in a worktree: entered, started there or working there; each where it works now for the badges', () => {
  const [A, B, C, D, E] = ['a', 'b', 'c', 'd', 'e'].map((x) => x.repeat(8));
  const current: Record<string, string> = { [A]: '/r/.claude/worktrees/w', [D]: '/r/.claude/worktrees/v' };
  const facts = {
    live: new Map<string, { cwd?: string }>([
      [A, { cwd: '/r' }],
      [B, { cwd: '/r/.claude/worktrees/w/src' }],
      [C, { cwd: '/r' }],
      [D, { cwd: '/r' }],
    ]),
    entered: (t: (p: string) => boolean) => Object.keys(current).filter((id) => t(current[id])),
    // C and E were started in the main checkout (E is closed).
    startedIn: (p: string, ids: string[]) => (p === '/r' ? [C, E, A, D] : []).filter((id) => ids.includes(id)),
  };
  // Remove's rule: everything counts.
  assert.deepEqual(liveSessionsInWorktree({ ...facts, paths: ['/r/.claude/worktrees/w'] }).sort(), [A, B]);
  assert.deepEqual(liveSessionsInWorktree({ ...facts, paths: ['/r'] }).sort(), [A, B, C, D], 'B works in a folder inside it; the closed E is left out');
  // The badges: B is in the inner worktree, A and D entered other worktrees.
  assert.deepEqual(liveSessionsInWorktree({ ...facts, paths: ['/r'], inner: ['/r/.claude/worktrees/w', '/r/.claude/worktrees/v'], exclusive: true }), [C]);
  assert.deepEqual(liveSessionsInWorktree({ ...facts, paths: ['/r/.claude/worktrees/w'], exclusive: true }).sort(), [A, B]);
  assert.deepEqual(liveSessionsInWorktree({ ...facts, paths: ['/r/.claude/worktrees/v'], exclusive: true }), [D]);
});

test('open sessions: the working folder their session file records', () => {
  const config = scratch('wl-cfg-');
  fs.mkdirSync(path.join(config, 'sessions'));
  const A = '11111111-1111-4111-8111-111111111111';
  const B = '22222222-2222-4222-8222-222222222222';
  fs.writeFileSync(path.join(config, 'sessions', '101.json'), JSON.stringify({ pid: 101, sessionId: A, cwd: '/r/.claude/worktrees/w' }));
  fs.writeFileSync(path.join(config, 'sessions', '102.json'), JSON.stringify({ pid: 102, sessionId: 'someone-else', cwd: '/x' }));
  const live = new Map([
    [A, { sessionId: A, pid: 101 }],
    [B, { sessionId: B, pid: 102 }],
  ]);
  const cwds = liveSessionCwds(config, live);
  assert.equal(cwds.get(A)?.cwd, '/r/.claude/worktrees/w');
  assert.equal(cwds.get(B)?.cwd, undefined, 'the file belongs to another session');
});

test('Sessions section: the worktree a session works in, from its latest worktree-state record or working folder', () => {
  const r = repo();
  assert.ok(LIVE_PREFILTER.some((p) => '{"type":"worktree-state","worktreeSession":null}'.includes(p)));
  const s = new TranscriptState();
  s.ingest({ type: 'user', cwd: r.main, message: { content: 'hi' } });
  assert.deepEqual(worktreeField(s), {}, 'the main checkout: nothing shown');
  assert.equal(s.ingest({ type: 'worktree-state', worktreeSession: { worktreePath: r.wt, worktreeName: 'feat-x' } }), true);
  const f = worktreeField(s).worktree!;
  assert.equal(f.path, r.wt);
  assert.equal(f.branch, 'feat/x');
  assert.ok(f.id);
  s.ingest({ type: 'worktree-state', worktreeSession: null });
  assert.deepEqual(worktreeField(s), {}, 'left the worktree: back in the main checkout');
  assert.equal(s.ingest({ type: 'worktree-state', worktreeSession: { worktreePath: 'relative' } }), false);
  // Without a record: its latest working folder, else the session file's.
  const t = new TranscriptState();
  assert.equal(worktreeField(t, path.join(r.wt, 'src')).worktree?.path, r.wt);
  t.ingest({ type: 'user', cwd: r.detached, message: { content: 'hi' } });
  assert.equal(worktreeField(t, r.wt).worktree?.path, r.detached);
});
