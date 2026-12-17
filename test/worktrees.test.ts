import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import {
  checkLinkedWorktree,
  checkedOutElsewhere,
  cherryAllEquivalent,
  gitBranchHead,
  gitDeleteMergedBranch,
  gitDeleteSquashedBranch,
  gitIsMerged,
  gitMergeChangesNothing,
  gitSquashMerged,
  gitShow,
  gitWorktreeRemove,
  isSafeBranch,
  parseLeftRight,
  parseStatusPorcelain,
  parseWorktreePorcelain,
  removalVerdict,
  repoOf,
  repoWorktrees,
  sameSubject,
  shortBranch,
  worktreeAdminDir,
  worktreeChanges,
  worktreeId,
  worktreeSubmodules,
} from '../src/data/gitOps';
import { Limiter, run } from '../src/data/exec';

// ---------------------------------------------------------------- parsers

test('worktree porcelain: main, linked, detached, locked, prunable, bare', () => {
  const h = (c: string) => c.repeat(40);
  const text = [
    `worktree /r`,
    `HEAD ${h('a')}`,
    `branch refs/heads/main`,
    ``,
    `worktree /r/.claude/worktrees/wf_abcdef12-345-1`,
    `HEAD ${h('b')}`,
    `branch refs/heads/worktree-wf_abcdef12-345-1`,
    `locked`,
    ``,
    `worktree /tmp/gone`,
    `HEAD ${h('c')}`,
    `detached`,
    `prunable gitdir file points to non-existent location`,
    ``,
    `worktree relative/path`,
    `HEAD ${h('d')}`,
    ``,
    `worktree /bare.git`,
    `bare`,
    ``,
  ].join('\n');
  const list = parseWorktreePorcelain(text);
  assert.deepEqual(
    list.map((w) => [w.path, w.branch, w.head?.[0], !!w.detached, w.locked, w.prunable, !!w.bare]),
    [
      ['/r', 'refs/heads/main', 'a', false, undefined, undefined, false],
      ['/r/.claude/worktrees/wf_abcdef12-345-1', 'refs/heads/worktree-wf_abcdef12-345-1', 'b', false, true, undefined, false],
      ['/tmp/gone', undefined, 'c', true, undefined, 'gitdir file points to non-existent location', false],
      ['/bare.git', undefined, undefined, false, undefined, undefined, true],
    ],
  );
  assert.deepEqual(parseWorktreePorcelain(''), []);
});

test('status, ahead/behind and branch names', () => {
  assert.deepEqual(parseStatusPorcelain(' M src/a.ts\n?? new.txt\nR  old -> new\n\n'), ['M src/a.ts', '?? new.txt', 'R old -> new']);
  assert.deepEqual(parseLeftRight('3\t5\n'), { behind: 3, ahead: 5 });
  assert.equal(parseLeftRight('x'), undefined);
  assert.equal(shortBranch('refs/heads/feat/x'), 'feat/x');
  for (const b of ['main', 'feat/x', 'worktree-wf_abc-1', 'v1.2']) assert.ok(isSafeBranch(b), b);
  for (const b of ['', '-D', '--force', 'a b', 'a..b', 'x.lock', '/x', 'x/', 'a//b', 'a@{u}', 'a~1', 'a:b', 42]) assert.ok(!isSafeBranch(b), String(b));
  assert.match(worktreeId('/r', '/r/w'), /^[0-9a-f]{24}$/);
  assert.notEqual(worktreeId('/r', '/r/w'), worktreeId('/r', '/r/x'));
});

test('limiter: never more than the limit at once, all tasks finish', async () => {
  const lim = new Limiter(2);
  let active = 0;
  let peak = 0;
  const done = await Promise.all(
    Array.from({ length: 7 }, (_, i) =>
      lim.run(async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 2));
        active--;
        return i;
      }),
    ),
  );
  assert.deepEqual(done, [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(peak, 2);
});

test('exec: a missing program, a failing one and a timeout come back as fields', async () => {
  const missing = await run('definitely-not-a-program-wl', ['x']);
  assert.equal(missing.missing, true);
  const fail = await run(process.execPath, ['-e', 'process.stderr.write("bad"); process.exit(3)']);
  assert.equal(fail.code, 3);
  assert.equal(fail.stderr, 'bad');
  const slow = await run(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { timeoutMs: 100 });
  assert.equal(slow.timedOut, true);
  const ac = new AbortController();
  const p = run(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { signal: ac.signal });
  ac.abort();
  assert.equal((await p).aborted, true);
  // An argument with shell syntax is passed as one argument, not interpreted.
  const echo = await run(process.execPath, ['-e', 'console.log(process.argv[1])', '$(touch /tmp/wl-never); `x`; && rm -rf /']);
  assert.equal(echo.stdout.trim(), '$(touch /tmp/wl-never); `x`; && rm -rf /');
});

// ---------------------------------------------------------------- a real repository (temp folders only)

/** git for setting up fixtures: no global or system config, so nothing outside the temp folder is read or written. */
function g(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
  });
}

const made: string[] = [];
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

function repo() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wl-wt-')));
  made.push(root);
  const main = path.join(root, 'repo');
  fs.mkdirSync(main);
  g(main, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(main, 'a.txt'), 'a\n');
  g(main, 'add', 'a.txt');
  g(main, 'commit', '-q', '-m', 'first');
  const merged = path.join(main, '.claude', 'worktrees', 'wf_abcdef12-345-1');
  g(main, 'worktree', 'add', '-q', '-b', 'worktree-wf_abcdef12-345-1', merged);
  const busy = path.join(root, 'busy');
  g(main, 'worktree', 'add', '-q', '-b', 'feat', busy);
  fs.writeFileSync(path.join(busy, 'b.txt'), 'b\n');
  g(busy, 'add', 'b.txt');
  g(busy, 'commit', '-q', '-m', 'second');
  fs.writeFileSync(path.join(busy, 'dirty.txt'), 'x\n');
  return { root, main, merged, busy, commonDir: path.join(main, '.git') };
}

test('worktrees of a repository: the main one first, Claude worktrees, changes, merged, ahead', async () => {
  const r = repo();
  const info = await repoOf(r.busy);
  assert.ok(!('error' in info));
  assert.equal(info.root, r.main, 'a linked worktree leads to the main one');
  assert.equal(fs.realpathSync(info.commonDir), r.commonDir);
  const res = await repoWorktrees(r.main);
  assert.ok(!('error' in res));
  assert.equal(res.defaultBranch, 'main');
  const by = (p: string) => res.worktrees.find((w) => w.path === p)!;
  const [m, wf, busy] = [res.worktrees[0], by(r.merged), by(r.busy)];
  assert.equal(res.worktrees.length, 3);
  assert.equal(m.path, r.main);
  assert.ok(m.main && !m.claude);
  assert.equal(wf.path, r.merged);
  assert.ok(wf.claude && !wf.main);
  assert.equal(wf.origin, 'workflow');
  assert.equal(wf.runId, 'wf_abcdef12-345');
  assert.equal(wf.merged, true, 'no commits of its own: merged');
  assert.equal(wf.dirty, 0);
  assert.equal(busy.branch, 'feat');
  assert.equal(busy.merged, false);
  assert.equal(busy.dirty, 1);
  assert.equal(busy.ahead, 1);
  assert.equal(busy.behind, 0);
  assert.equal(busy.compareWith, 'main');
  assert.equal(busy.lastCommitSubject, 'second');
  assert.ok(busy.lastCommitAt! > 0 && busy.activeAt! > 0);
  assert.deepEqual(await worktreeChanges(r.busy), ['?? dirty.txt']);
  assert.ok(await gitIsMerged(r.main, wf.head!, 'main'));
  assert.ok(!(await gitIsMerged(r.main, busy.head!, 'main')));
  assert.ok(!(await gitIsMerged(r.main, '--all', 'main')), 'an option is not a commit');
});

test('only a linked worktree of the repository passes the removal check', async () => {
  const r = repo();
  const admin = worktreeAdminDir(r.commonDir, r.merged)!;
  assert.equal(path.dirname(admin), path.join(r.commonDir, 'worktrees'));
  assert.deepEqual(checkLinkedWorktree(r.merged, r.commonDir), { real: r.merged, admin });
  assert.match((checkLinkedWorktree(r.main, r.commonDir) as { error: string }).error, /main worktree/);
  const link = path.join(r.root, 'link');
  fs.symlinkSync(r.merged, link);
  assert.match((checkLinkedWorktree(link, r.commonDir) as { error: string }).error, /symbolic link/);
  assert.match((checkLinkedWorktree(path.join(r.root, 'nope'), r.commonDir) as { error: string }).error, /no longer exists/);
  assert.match((checkLinkedWorktree('relative', r.commonDir) as { error: string }).error, /absolute/);
  // A folder whose .git file points into another repository.
  const other = repo();
  assert.match((checkLinkedWorktree(other.merged, r.commonDir) as { error: string }).error, /outside/);
  const plain = path.join(r.root, 'plain');
  fs.mkdirSync(plain);
  assert.match((checkLinkedWorktree(plain, r.commonDir) as { error: string }).error, /no \.git file/);
});

test('removing a worktree whose folder is gone, and deleting only merged branches', async () => {
  const r = repo();
  fs.rmSync(r.merged, { recursive: true, force: true });
  const list = await repoWorktrees(r.main);
  assert.ok(!('error' in list));
  assert.ok(list.worktrees.find((w) => w.path === r.merged)?.prunable, 'missing folder');
  assert.equal((await gitWorktreeRemove(r.main, r.merged)).code, 0);
  assert.equal(g(r.main, 'worktree', 'list', '--porcelain').includes(r.merged), false);
  // The branch has no commits of its own: -d deletes it. feat is unmerged: -d refuses.
  assert.equal((await gitDeleteMergedBranch(r.main, 'worktree-wf_abcdef12-345-1')).code, 0);
  assert.notEqual((await gitDeleteMergedBranch(r.main, 'feat')).code, 0);
  assert.notEqual((await gitDeleteMergedBranch(r.main, '-D')).code, 0);
  assert.match(g(r.main, 'branch', '--list', 'feat'), /feat/);
});

test("git's folder for a worktree is found from its gitdir file, even when the folder is gone", () => {
  const r = repo();
  const a = worktreeAdminDir(r.commonDir, r.busy);
  assert.ok(a && fs.existsSync(path.join(a, 'HEAD')));
  assert.notEqual(a, worktreeAdminDir(r.commonDir, r.merged));
  fs.rmSync(r.busy, { recursive: true, force: true });
  assert.equal(worktreeAdminDir(r.commonDir, r.busy), a);
  assert.equal(worktreeAdminDir(r.commonDir, path.join(r.root, 'other')), undefined);
  assert.equal(worktreeAdminDir(r.commonDir, r.main), undefined, 'the main worktree has none');
});

test('submodules: gitlinks in the index or submodule repositories in git\'s folder block a removal', async () => {
  const r = repo();
  const admin = worktreeAdminDir(r.commonDir, r.merged)!;
  assert.deepEqual(await worktreeSubmodules(r.merged, admin), { found: false });
  // A gitlink (mode 160000), as `git submodule add` leaves in the index.
  const sha = g(r.main, 'rev-parse', 'HEAD').trim();
  g(r.merged, 'update-index', '--add', '--cacheinfo', `160000,${sha},lib`);
  assert.deepEqual(await worktreeSubmodules(r.merged, admin), { found: true });
  // A submodule repository kept in git's folder for the worktree (also when the folder is gone).
  const adminBusy = worktreeAdminDir(r.commonDir, r.busy)!;
  fs.mkdirSync(path.join(adminBusy, 'modules', 'lib'), { recursive: true });
  fs.rmSync(r.busy, { recursive: true, force: true });
  assert.deepEqual(await worktreeSubmodules(undefined, adminBusy), { found: true });
  assert.ok((await worktreeSubmodules(path.join(r.root, 'not-a-repo-at-all'), undefined)).found === false);
  const plain = fs.mkdtempSync(path.join(r.root, 'plain-'));
  assert.ok((await worktreeSubmodules(plain, undefined)).error, 'not a repository: an error, so the removal is refused');
});

test('removal verdict: in use, holding other worktrees or submodules refuses; an open folder warns', () => {
  const base = { real: '/r/wt', others: ['/r', '/r/wt2'], liveSessions: [], submodules: { found: false }, workspaceFolders: ['/r'] };
  assert.deepEqual(removalVerdict(base), { warnings: [] }, '/r/wt2 is a sibling, /r contains it');
  assert.match(removalVerdict({ ...base, run: { name: 'build', status: 'running' } }).refuse!, /build that uses it is still running/);
  assert.match(removalVerdict({ ...base, run: { name: 'build', status: 'stalled' } }).refuse!, /still running/);
  assert.equal(removalVerdict({ ...base, run: { name: 'build', status: 'completed' } }).refuse, undefined);
  assert.match(removalVerdict({ ...base, liveSessions: ['11111111-1111-4111-8111-111111111111'] }).refuse!, /session is open in it \(11111111\)/);
  assert.match(removalVerdict({ ...base, submodules: { found: true } }).refuse!, /submodules/);
  assert.match(removalVerdict({ ...base, submodules: { found: false, error: 'bad index' } }).refuse!, /could not check it for submodules/);
  assert.match(removalVerdict({ ...base, others: ['/r', '/r/wt/.claude/worktrees/b'] }).refuse!, /other worktrees are inside it \(\/r\/wt\/\.claude\/worktrees\/b\)/);
  assert.deepEqual(removalVerdict({ ...base, workspaceFolders: ['/r', '/r/wt/src'] }).warnings, ['/r/wt/src is open in this window as a workspace folder; it will be missing.']);
  assert.equal(removalVerdict({ ...base, real: undefined, others: ['/r/wt/x'] }).refuse, undefined, 'a missing folder holds nothing');
});

test('worktree changes include submodule changes', async () => {
  const r = repo();
  // A nested repository registered as a gitlink, with a new commit: a submodule change.
  const sub = path.join(r.merged, 'lib');
  fs.mkdirSync(sub);
  g(sub, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(sub, 'x'), '1');
  g(sub, 'add', 'x');
  g(sub, 'commit', '-q', '-m', 'one');
  g(r.merged, 'add', 'lib');
  g(r.merged, 'commit', '-q', '-m', 'add lib');
  assert.deepEqual(await worktreeChanges(r.merged), []);
  fs.writeFileSync(path.join(sub, 'x'), '2');
  assert.deepEqual(await worktreeChanges(r.merged), ['M lib'], 'a dirty submodule is a change');
});

test('commit subjects match despite spacing or a cut', () => {
  assert.ok(sameSubject('Fix the  thing', 'Fix the thing'));
  assert.ok(sameSubject('Add a long subject line that was cut…', 'Add a long subject line that was cut short in the transcript'));
  assert.ok(!sameSubject('Fix', 'Fix the thing'), 'too short to be a cut');
  assert.ok(!sameSubject('Something else entirely', 'Fix the thing'));
});

test('git show: only commit hashes, in the given repository', async () => {
  const r = repo();
  const sha = g(r.busy, 'rev-parse', 'HEAD').trim();
  const shown = await gitShow(r.busy, sha.slice(0, 12));
  assert.ok('text' in shown);
  assert.match(shown.text, /second/);
  assert.match(shown.text, /b\.txt/);
  assert.deepEqual(await gitShow(r.main, '--output=/tmp/x'), { error: 'Not a commit hash.' });
  assert.deepEqual(await gitShow(r.main, 'HEAD'), { error: 'Not a commit hash.' });
  assert.ok('error' in (await gitShow(r.main, 'f'.repeat(40))));
  const cut = await gitShow(r.busy, sha, { maxBytes: 64 });
  assert.ok('text' in cut && /cut at/.test(cut.text));
  // With the transcript's subject: shown when it matches, refused when the hash names another commit.
  assert.ok('text' in (await gitShow(r.busy, sha.slice(0, 7), { subject: 'second' })));
  const other = await gitShow(r.busy, sha.slice(0, 7), { subject: 'a commit from another repository' });
  assert.ok('error' in other && other.mismatch);
  const tree = g(r.busy, 'rev-parse', 'HEAD^{tree}').trim();
  assert.ok('error' in (await gitShow(r.busy, tree)), 'a tree is not a commit');
});

// ---------------------------------------------------------------- squash merges

/** A repository with one worktree per case: merged, squash-merged, rebased (not merged), rebase-merged, diverged after a squash merge, unmerged. */
function mergeRepo() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wl-sq-')));
  made.push(root);
  const main = path.join(root, 'repo');
  fs.mkdirSync(main);
  const file = (dir: string, name: string, text: string, msg: string) => {
    fs.writeFileSync(path.join(dir, name), text);
    g(dir, 'add', name);
    g(dir, 'commit', '-q', '-m', msg);
  };
  g(main, 'init', '-q', '-b', 'main');
  file(main, 'a.txt', 'a\n', 'first');
  const wt = (name: string) => {
    const dir = path.join(root, name);
    g(main, 'worktree', 'add', '-q', '-b', name, dir);
    return dir;
  };
  // merged: a merge commit on main.
  const merged = wt('merged');
  file(merged, 'm.txt', 'm\n', 'm');
  g(main, 'merge', '-q', '--no-ff', '-m', 'Merge merged', 'merged');
  // squash-merged: two commits, squashed into one on main.
  const squashed = wt('squashed');
  file(squashed, 's1.txt', 's1\n', 's1');
  file(squashed, 's2.txt', 's2\n', 's2');
  g(main, 'merge', '-q', '--squash', 'squashed');
  g(main, 'commit', '-q', '-m', 'Squashed (#1)');
  // main moves on in another file.
  file(main, 'z.txt', 'z\n', 'unrelated');
  // rebased onto the latest main, never merged.
  const rebased = wt('rebased');
  file(rebased, 'r.txt', 'r\n', 'r');
  // rebase-merged: its one commit replayed on main (as a cherry-pick).
  const replayed = wt('replayed');
  file(replayed, 'p.txt', 'p\n', 'p');
  file(main, 'y.txt', 'y\n', 'unrelated too');
  g(main, 'cherry-pick', g(replayed, 'rev-parse', 'HEAD').trim());
  // diverged: squash-merged, then more work on the branch.
  const diverged = wt('diverged');
  file(diverged, 'd.txt', 'd\n', 'd1');
  g(main, 'merge', '-q', '--squash', 'diverged');
  g(main, 'commit', '-q', '-m', 'Squashed d (#2)');
  file(diverged, 'd2.txt', 'd2\n', 'd2');
  // re-indented: squash-merged, then only a whitespace change (git cherry's patch ids ignore it).
  const reindented = wt('reindented');
  file(reindented, 'w.py', 'if x:\n        y = 1\n', 'w1');
  g(main, 'merge', '-q', '--squash', 'reindented');
  g(main, 'commit', '-q', '-m', 'Squashed w (#3)');
  file(reindented, 'w.py', 'if x:\n    y = 1\n', 'w2');
  // unmerged.
  const unmerged = wt('unmerged');
  file(unmerged, 'u.txt', 'u\n', 'u');
  return { root, main, merged, squashed, rebased, replayed, diverged, reindented, unmerged };
}

test('squash-merge detection: merged, squash-merged, rebased, rebase-merged, diverged and unmerged branches', async () => {
  const r = mergeRepo();
  const res = await repoWorktrees(r.main);
  assert.ok(!('error' in res));
  const by = (p: string) => res.worktrees.find((w) => w.path === p)!;
  const state = (p: string) => [by(p).merged, !!by(p).squashMerged, !!by(p).squashExact];
  assert.deepEqual(state(r.merged), [true, false, false], 'in the history: merged, no squash check');
  assert.deepEqual(state(r.squashed), [false, true, true], 'two commits squashed into one');
  assert.deepEqual(state(r.rebased), [false, false, false], 'rebased onto main but never merged');
  assert.deepEqual(state(r.replayed), [false, true, true], 'its one commit replayed on main');
  assert.deepEqual(state(r.diverged), [false, false, false], 'new work after the squash merge');
  assert.deepEqual(state(r.reindented), [false, true, false], 'equivalent patch ignoring whitespace, but merging it would change main: no git branch -D');
  assert.deepEqual(state(r.unmerged), [false, false, false]);
  assert.equal(res.worktrees[0].squashMerged, undefined, 'the main worktree is on the default branch');
  // Directly, and with the edge cases.
  const head = (dir: string) => g(dir, 'rev-parse', 'HEAD').trim();
  assert.equal(await gitSquashMerged(r.main, head(r.squashed), 'main'), true);
  assert.equal(await gitSquashMerged(r.main, head(r.unmerged), 'main'), false);
  assert.equal(await gitSquashMerged(r.main, head(r.main), 'main'), false, 'no change since the merge base');
  assert.equal(await gitSquashMerged(r.main, 'HEAD', 'main'), undefined, 'only full hashes');
  assert.equal(await gitSquashMerged(r.main, head(r.squashed), '--all'), undefined, 'an option is not a branch');
  assert.equal(await gitSquashMerged(r.main, 'f'.repeat(40), 'main'), undefined, 'an unknown commit');
  // Byte for byte: merging it would change nothing.
  assert.equal(await gitMergeChangesNothing(r.main, head(r.squashed), 'main'), true);
  assert.equal(await gitMergeChangesNothing(r.main, head(r.merged), 'main'), true);
  assert.equal(await gitMergeChangesNothing(r.main, head(r.reindented), 'main'), false);
  assert.equal(await gitMergeChangesNothing(r.main, head(r.unmerged), 'main'), false);
  assert.equal(await gitMergeChangesNothing(r.main, head(r.squashed), '-main'), undefined);
  assert.equal(await gitMergeChangesNothing(r.main, 'HEAD', 'main'), undefined);
  // A tag named like the default branch (fetched from a remote, say) does not stand in for it.
  g(r.main, 'tag', 'main', g(r.main, 'rev-list', '--max-parents=0', 'HEAD').trim());
  assert.equal(await gitSquashMerged(r.main, head(r.squashed), 'main'), true);
  assert.equal(await gitMergeChangesNothing(r.main, head(r.squashed), 'main'), true);
  assert.equal(await gitMergeChangesNothing(r.main, head(r.unmerged), 'main'), false);
});

test('squash check: its temporary commit is the same object every time, and refs are untouched', async () => {
  const r = mergeRepo();
  const head = g(r.squashed, 'rev-parse', 'HEAD').trim();
  const refs = g(r.main, 'for-each-ref');
  assert.equal(await gitSquashMerged(r.main, head, 'main'), true);
  const count = () => g(r.main, 'count-objects').trim();
  const before = count();
  assert.equal(await gitSquashMerged(r.main, head, 'main'), true);
  assert.equal(await gitSquashMerged(r.main, head, 'main'), true);
  assert.equal(count(), before, 'no new object on later checks');
  assert.equal(g(r.main, 'for-each-ref'), refs, 'no branch, tag or other ref is created');
});

test('deleting a squash-merged branch: -d refuses it, -D deletes it; branch heads and checked-out branches', async () => {
  const r = mergeRepo();
  const head = g(r.squashed, 'rev-parse', 'HEAD').trim();
  assert.equal(await gitBranchHead(r.main, 'squashed'), head);
  assert.equal(await gitBranchHead(r.main, 'no-such-branch'), undefined);
  assert.equal(await gitBranchHead(r.main, '--all'), undefined);
  const list = parseWorktreePorcelain(g(r.main, 'worktree', 'list', '--porcelain'));
  assert.ok(checkedOutElsewhere(list, undefined, 'squashed'));
  assert.ok(!checkedOutElsewhere(list, r.squashed, 'squashed'), 'only in the worktree being removed');
  assert.ok(checkedOutElsewhere(list, r.squashed, 'main'), 'the main worktree’s branch');
  assert.equal((await gitWorktreeRemove(r.main, r.squashed)).code, 0);
  assert.notEqual((await gitDeleteMergedBranch(r.main, 'squashed')).code, 0, 'git branch -d refuses a squash-merged branch');
  assert.equal((await gitDeleteSquashedBranch(r.main, 'squashed')).code, 0);
  assert.equal(await gitBranchHead(r.main, 'squashed'), undefined);
  assert.notEqual((await gitDeleteSquashedBranch(r.main, '-f')).code, 0);
  assert.notEqual((await gitDeleteSquashedBranch(r.main, 'main')).code, 0, 'git refuses the checked-out branch');
});

test('git cherry output: one equivalent commit, and nothing else', () => {
  const h = 'a'.repeat(40);
  assert.ok(cherryAllEquivalent(`- ${h}\n`));
  assert.ok(!cherryAllEquivalent(`+ ${h}\n`));
  assert.ok(!cherryAllEquivalent(`- ${h}\n- ${'b'.repeat(40)}\n`));
  assert.ok(!cherryAllEquivalent(''));
  assert.ok(!cherryAllEquivalent('- nothex'));
});
