import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { branchChanges, fileAtRev, isFileRev, parseNameStatus, parseNumstat, parseStatusV2, resolveInside, uncommittedChanges, withNumstat, worktreeGitDir } from '../src/data/worktreeChanges';
import { buildChangeTree, chooseWorktree, cleanName, explorerFolderName, parseWorktreeLensMsg, safeRelPath, worktreeTitle, type ChangeEntry, type ChangeTreeNode } from '../src/shared/worktreeLens';

const H = (c: string) => c.repeat(40);

// ---------------------------------------------------------------- paths and messages

test('safeRelPath: relative paths only, no . or .. segments, no drive letters or NUL', () => {
  for (const ok of ['a.txt', 'src/data/x.ts', 'with space/é.md', 'nested-repo/', '.github/workflows/ci.yml', '..foo/bar', 'a..b']) assert.equal(safeRelPath(ok), ok, ok);
  for (const bad of ['', '/etc/passwd', '../x', 'a/../../x', 'a/./b', './a', 'a//b', 'C:/x', 'c:x', '\\\\host\\share', 'a\\..\\b', 'a\0b', '/', 'x'.repeat(5000), 42, undefined, '..']) assert.equal(safeRelPath(bad), undefined, String(bad));
});

test('resolveInside: stays under the worktree folder', () => {
  assert.equal(resolveInside('/r/wt', 'src/a.ts'), path.resolve('/r/wt/src/a.ts'));
  assert.equal(resolveInside('/r/wt', 'dir/'), path.resolve('/r/wt/dir'));
  assert.equal(resolveInside('/r/wt', '../wt2/a'), undefined);
  assert.equal(resolveInside('/r/wt', '/r/wt/a'), undefined);
});

test('worktree requests from the webview: known actions and host-issued hex ids only', () => {
  assert.deepEqual(parseWorktreeLensMsg({ type: 'worktreeLens', action: 'changes', id: 'ab'.repeat(12) }), { action: 'changes', id: 'ab'.repeat(12) });
  assert.deepEqual(parseWorktreeLensMsg({ action: 'hide', id: '0123456789abcdef' }), { action: 'hide', id: '0123456789abcdef' });
  for (const bad of [null, 'x', { action: 'remove', id: 'ab'.repeat(12) }, { action: 'show', id: '../x' }, { action: 'show', id: 'AB'.repeat(12) }, { action: 'show' }, { action: 'show', id: 'ab'.repeat(30) }, { action: 'show', path: '/etc' }]) {
    assert.equal(parseWorktreeLensMsg(bad), undefined, JSON.stringify(bad));
  }
});

test('names: control and direction characters are removed; detached shows the commit', () => {
  assert.equal(explorerFolderName({ name: 'fix-flake', branch: 'fix/flake' }), 'wt: fix-flake · fix/flake');
  assert.equal(explorerFolderName({ name: 'wf_1-2', head: H('a') }), 'wt: wf_1-2 · aaaaaaaa');
  assert.equal(explorerFolderName({ name: 'x\u202e\u0007y', branch: 'b\nc' }), 'wt: xy · bc');
  assert.equal(worktreeTitle({ name: 'repo', branch: 'main', main: true }), 'repo (main) · main');
  assert.equal(worktreeTitle({ name: 'w', head: H('b') }), 'w · detached bbbbbbbb');
  assert.equal(cleanName('a'.repeat(300)).length, 120);
});

// ---------------------------------------------------------------- parsers

test('porcelain v2: ordinary, renamed, unmerged, untracked; headers and ignored skipped; spaces kept', () => {
  const recs = [
    '# branch.oid ' + H('a'),
    `1 M. N... 100644 100644 100644 ${H('a')} ${H('b')} staged.ts`,
    `1 .M N... 100644 100644 100644 ${H('a')} ${H('a')} dir/with space.md`,
    `1 MM N... 100644 100644 100644 ${H('a')} ${H('b')} both.ts`,
    `1 D. N... 100644 000000 000000 ${H('a')} ${'0'.repeat(40)} gone.ts`,
    `1 .D N... 100644 100644 000000 ${H('a')} ${H('a')} deleted-unstaged.ts`,
    `1 A. N... 000000 100644 100644 ${'0'.repeat(40)} ${H('c')} new.ts`,
    `1 .T N... 100644 100644 120000 ${H('a')} ${H('a')} link`,
    `2 R. N... 100644 100644 100644 ${H('a')} ${H('a')} R100 new name.ts`,
    'old name.ts',
    `2 C. N... 100644 100644 100644 ${H('a')} ${H('a')} C75 copy.ts`,
    'orig.ts',
    `u UU N... 100644 100644 100644 100644 ${H('a')} ${H('b')} ${H('c')} conflict.ts`,
    '? untracked file.txt',
    '! ignored.log',
    '',
  ];
  const g = parseStatusV2(recs.join('\0'));
  assert.equal(g.total, 11);
  assert.equal(g.truncated, undefined);
  const by = Object.fromEntries(g.entries.map((e) => [e.path, e]));
  assert.deepEqual(by['staged.ts'], { path: 'staged.ts', kind: 'modified', staged: true, unstaged: false });
  assert.deepEqual(by['dir/with space.md'], { path: 'dir/with space.md', kind: 'modified', staged: false, unstaged: true });
  assert.equal(by['both.ts'].staged && by['both.ts'].unstaged, true);
  assert.equal(by['gone.ts'].kind, 'deleted');
  assert.equal(by['deleted-unstaged.ts'].kind, 'deleted');
  assert.equal(by['new.ts'].kind, 'added');
  assert.equal(by['link'].kind, 'typechange');
  assert.deepEqual(by['new name.ts'], { path: 'new name.ts', oldPath: 'old name.ts', kind: 'renamed', staged: true, unstaged: false });
  assert.equal(by['copy.ts'].kind, 'copied');
  assert.equal(by['conflict.ts'].kind, 'conflict');
  assert.deepEqual(by['untracked file.txt'], { path: 'untracked file.txt', kind: 'untracked', unstaged: true });
  assert.ok(!('ignored.log' in by));
});

test('porcelain v2: unsafe paths are refused and counted; the cap keeps the total; a cut output drops its partial record', () => {
  const recs = [`1 .M N... 100644 100644 100644 ${H('a')} ${H('a')} ../escape`, '? /etc/passwd', `2 R. N... 100644 100644 100644 ${H('a')} ${H('a')} R100 ok.ts`, '../old', '? fine.txt', ''];
  const g = parseStatusV2(recs.join('\0'));
  assert.deepEqual(g.entries.map((e) => e.path), ['fine.txt']);
  assert.equal(g.rejected, 3);
  const many = Array.from({ length: 50 }, (_, i) => `? f${i}.txt`).join('\0') + '\0';
  const capped = parseStatusV2(many, { max: 10 });
  assert.equal(capped.entries.length, 10);
  assert.equal(capped.total, 50);
  assert.equal(capped.truncated, true);
  const cut = parseStatusV2('? a.txt\0? b.txt\0? c.t', { cut: true });
  assert.deepEqual(cut.entries.map((e) => e.path), ['a.txt', 'b.txt']);
  assert.equal(cut.truncated, true);
  // A rename whose old path was cut off is dropped, not half-listed.
  assert.deepEqual(parseStatusV2(`2 R. N... 100644 100644 100644 ${H('a')} ${H('a')} R100 n.ts\0`, { cut: true }).entries, []);
  assert.deepEqual(parseStatusV2('').entries, []);
});

test('name-status and numstat (-z): renames carry both paths, binary files have no counts', () => {
  const ns = ['M', 'src/a.ts', 'A', 'new file.md', 'D', 'old.ts', 'R087', 'from.ts', 'to.ts', 'C100', 'base.ts', 'copy.ts', 'T', 'link', 'Z', 'weird', 'M', '../x', ''].join('\0');
  const g = parseNameStatus(ns);
  assert.deepEqual(
    g.entries.map((e) => [e.kind, e.path, e.oldPath ?? '']),
    [
      ['modified', 'src/a.ts', ''],
      ['added', 'new file.md', ''],
      ['deleted', 'old.ts', ''],
      ['renamed', 'to.ts', 'from.ts'],
      ['copied', 'copy.ts', 'base.ts'],
      ['typechange', 'link', ''],
    ],
  );
  assert.equal(g.rejected, 2); // an unknown status letter, an unsafe path
  const num = parseNumstat(['3\t1\tsrc/a.ts', '10\t0\tnew file.md', '-\t-\timg.png', '2\t2\t', 'from.ts', 'to.ts', ''].join('\0'));
  assert.deepEqual(num.get('src/a.ts'), { added: 3, removed: 1 });
  assert.deepEqual(num.get('img.png'), { binary: true });
  assert.deepEqual(num.get('to.ts'), { added: 2, removed: 2 });
  assert.equal(num.has('from.ts'), false);
  const merged = withNumstat(g.entries, num);
  assert.equal(merged.find((e) => e.path === 'to.ts')?.added, 2);
  assert.equal(merged.find((e) => e.path === 'old.ts')?.added, undefined);
  const capped = parseNameStatus(Array.from({ length: 30 }, (_, i) => `M\0f${i}`).join('\0') + '\0', { max: 5 });
  assert.equal(capped.entries.length, 5);
  assert.equal(capped.total, 30);
  assert.equal(capped.truncated, true);
});

// ---------------------------------------------------------------- folder tree

const files = (nodes: ChangeTreeNode[], depth = 0): string[] => nodes.flatMap((n) => (n.kind === 'file' ? [`${'  '.repeat(depth)}${n.entry.path}`] : [`${'  '.repeat(depth)}${n.label}/ (${n.count})`, ...files(n.children, depth + 1)]));

test('change tree: folders first, single-folder chains compacted, counts; flat sorted by path', () => {
  const e = (p: string): ChangeEntry => ({ path: p, kind: 'modified' });
  const list = [e('src/host/b.ts'), e('README.md'), e('src/host/a.ts'), e('src/data/deep/x/y.ts'), e('a.txt'), e('docs/guide/intro.md'), e('nested/')];
  assert.deepEqual(files(buildChangeTree(list)), [
    'docs/guide/ (1)',
    '  docs/guide/intro.md',
    'src/ (3)',
    '  data/deep/x/ (1)',
    '    src/data/deep/x/y.ts',
    '  host/ (2)',
    '    src/host/a.ts',
    '    src/host/b.ts',
    'README.md',
    'a.txt',
    'nested/',
  ]);
  const flat = buildChangeTree(list, true);
  assert.deepEqual(flat.map((n) => (n.kind === 'file' ? n.entry.path : '')), ['README.md', 'a.txt', 'docs/guide/intro.md', 'nested/', 'src/data/deep/x/y.ts', 'src/host/a.ts', 'src/host/b.ts']);
  assert.deepEqual(buildChangeTree([]), []);
  // a folder path is its full relative path (for item ids and reveal)
  const src = buildChangeTree(list).find((n) => n.kind === 'folder' && n.label === 'src');
  assert.ok(src && src.kind === 'folder' && src.children.some((c) => c.kind === 'folder' && c.path === 'src/data/deep/x'));
});

test('change tree: thousands of files build quickly', () => {
  const many = Array.from({ length: 2000 }, (_, i): ChangeEntry => ({ path: `pkg${i % 20}/src/mod${i % 7}/f${i}.ts`, kind: 'added' }));
  const t = Date.now();
  const tree = buildChangeTree(many);
  assert.ok(Date.now() - t < 1000);
  assert.equal(tree.reduce((n, x) => n + (x.kind === 'folder' ? x.count : 1), 0), 2000);
});

// ---------------------------------------------------------------- which worktree

test('chooseWorktree: the choice while listed, else the latest activity, else the window, else the first', () => {
  const ids = ['main', 'wt1', 'wt2'];
  assert.deepEqual(chooseWorktree({ ids, remembered: 'wt2', activity: [{ id: 'wt1', at: 9 }], windowIds: ['main'] }), { id: 'wt2', reason: 'remembered' });
  assert.deepEqual(chooseWorktree({ ids, remembered: 'gone', activity: [{ id: 'wt1', at: 5 }, { id: 'wt2', at: 9 }, { id: 'elsewhere', at: 99 }], windowIds: ['main'] }), { id: 'wt2', reason: 'activity' });
  assert.deepEqual(chooseWorktree({ ids, activity: [{ id: 'other-repo', at: 1 }, { id: 'wt1', at: Number.NaN }], windowIds: ['zzz', 'main'] }), { id: 'main', reason: 'window' });
  assert.deepEqual(chooseWorktree({ ids, activity: [], windowIds: [] }), { id: 'main', reason: 'first' });
  assert.deepEqual(chooseWorktree({ ids: [], remembered: 'x', activity: [{ id: 'x', at: 1 }], windowIds: ['x'] }), { reason: 'none' });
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

function scratch() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wl-wtc-')));
  made.push(root);
  const main = path.join(root, 'repo');
  fs.mkdirSync(main);
  g(main, 'init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(main, 'src'));
  fs.writeFileSync(path.join(main, 'src', 'keep.ts'), 'export const keep = 1;\n');
  fs.writeFileSync(path.join(main, 'src', 'edit.ts'), 'one\ntwo\n');
  fs.writeFileSync(path.join(main, 'remove.md'), 'bye\n');
  fs.writeFileSync(path.join(main, 'move me.txt'), 'a long enough line to be detected as the same file\n'.repeat(4));
  g(main, 'add', '-A');
  g(main, 'commit', '-q', '-m', 'base');
  const wt = path.join(main, '.claude', 'worktrees', 'feature');
  g(main, 'worktree', 'add', '-q', '-b', 'feature', wt);
  // committed on the branch: modify, add, delete, rename
  fs.writeFileSync(path.join(wt, 'src', 'edit.ts'), 'one\ntwo\nthree\n');
  fs.writeFileSync(path.join(wt, 'src', 'added.ts'), 'new\n');
  fs.rmSync(path.join(wt, 'remove.md'));
  g(wt, 'mv', 'move me.txt', 'moved.txt');
  g(wt, 'add', '-A');
  g(wt, 'commit', '-q', '-m', 'feature work');
  // the default branch moves on (the merge base stays)
  fs.writeFileSync(path.join(main, 'later.txt'), 'later\n');
  g(main, 'add', 'later.txt');
  g(main, 'commit', '-q', '-m', 'later on main');
  // uncommitted in the worktree: staged, modified, untracked, deleted
  fs.writeFileSync(path.join(wt, 'src', 'keep.ts'), 'export const keep = 2;\n');
  g(wt, 'add', 'src/keep.ts');
  fs.writeFileSync(path.join(wt, 'src', 'edit.ts'), 'one\ntwo\nthree\nfour\n');
  fs.writeFileSync(path.join(wt, 'notes with space.txt'), 'untracked\n');
  fs.rmSync(path.join(wt, 'src', 'added.ts'));
  return { root, main, wt };
}

test('a real worktree: uncommitted changes and the files its branch changed since main, with counts', async () => {
  const { main, wt } = scratch();
  const u = await uncommittedChanges(wt);
  assert.equal(u.error, undefined);
  const by = Object.fromEntries(u.entries.map((e) => [e.path, e]));
  assert.deepEqual(Object.keys(by).sort(), ['notes with space.txt', 'src/added.ts', 'src/edit.ts', 'src/keep.ts']);
  assert.equal(by['src/keep.ts'].staged, true);
  assert.equal(by['src/keep.ts'].unstaged, false);
  assert.equal(by['src/edit.ts'].unstaged, true);
  assert.equal(by['notes with space.txt'].kind, 'untracked');
  assert.equal(by['src/added.ts'].kind, 'deleted');

  const b = await branchChanges(wt, 'main');
  assert.equal(b.error, undefined);
  assert.equal(b.base, 'main');
  assert.equal(b.commits, 1);
  assert.match(b.mergeBase ?? '', /^[0-9a-f]{40}$/);
  const bb = Object.fromEntries(b.entries.map((e) => [e.path, e]));
  assert.deepEqual(Object.keys(bb).sort(), ['moved.txt', 'remove.md', 'src/added.ts', 'src/edit.ts']);
  assert.equal(bb['src/edit.ts'].kind, 'modified');
  assert.deepEqual([bb['src/edit.ts'].added, bb['src/edit.ts'].removed], [1, 0]);
  assert.equal(bb['src/added.ts'].kind, 'added');
  assert.equal(bb['remove.md'].kind, 'deleted');
  assert.equal(bb['moved.txt'].kind, 'renamed');
  assert.equal(bb['moved.txt'].oldPath, 'move me.txt');
  // later.txt (on main after the merge base) is not the branch's change
  assert.equal(bb['later.txt'], undefined);

  // the main worktree is on the default branch: nothing to compare
  const onMain = await branchChanges(main, 'main');
  assert.equal(onMain.onDefault, true);
  assert.deepEqual(onMain.entries, []);
  // no such default branch / an unsafe name
  assert.match((await branchChanges(wt, 'nope')).note ?? '', /not found/);
  assert.match((await branchChanges(wt, '--output=/tmp/x')).note ?? '', /No default branch/);
  assert.match((await branchChanges(wt, undefined)).note ?? '', /No default branch/);

  // file content at a commit: the merge base's version of the deleted file, HEAD's of a file
  assert.deepEqual(await fileAtRev(wt, b.mergeBase!, 'remove.md'), { text: 'bye\n' });
  assert.deepEqual(await fileAtRev(wt, 'HEAD', 'src/edit.ts'), { text: 'one\ntwo\nthree\n' });
  assert.ok('error' in (await fileAtRev(wt, 'HEAD', 'src/missing.ts')));
  for (const rev of ['HEAD~1', 'main', '--output=x', 'abc', `${H('a')}:x`]) assert.equal(isFileRev(rev), false, rev);
  assert.deepEqual(await fileAtRev(wt, 'main', 'remove.md'), { error: 'Not a commit.' });
  assert.deepEqual(await fileAtRev(wt, 'HEAD', '../repo/remove.md'), { error: 'Not a file path.' });
  fs.writeFileSync(path.join(wt, 'bin.dat'), Buffer.from([0, 1, 2, 0, 3]));
  g(wt, 'add', 'bin.dat');
  g(wt, 'commit', '-q', '-m', 'binary');
  assert.match(((await fileAtRev(wt, 'HEAD', 'bin.dat')) as { text: string }).text, /Binary file/);

  // the linked worktree's own git folder (its HEAD, index and reflog are watched)
  const gd = await worktreeGitDir(wt);
  assert.ok(gd && gd.includes(`${path.sep}worktrees${path.sep}`), gd);
  assert.equal(await worktreeGitDir(main), path.join(main, '.git'));
});

test('a real worktree: a branch with no commits since main, and a folder that is not a repository', async () => {
  const { root, main } = scratch();
  const fresh = path.join(root, 'fresh');
  g(main, 'worktree', 'add', '-q', '-b', 'fresh', fresh);
  const b = await branchChanges(fresh, 'main');
  assert.equal(b.commits, 0);
  assert.deepEqual(b.entries, []);
  const u = await uncommittedChanges(fresh);
  assert.deepEqual(u.entries, []);
  const plain = fs.mkdtempSync(path.join(root, 'plain-'));
  assert.ok((await uncommittedChanges(plain)).error);
});
