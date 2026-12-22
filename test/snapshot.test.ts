// Git snapshots of paused runs (src/data/snapshot.ts), against real repositories in temp folders.
// Skipped when git is missing or older than 2.26.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { classifyFiles, deleteSnapshotRef, fileAt, gitNewEnough, pauseRef, restoreFiles, setAsideCandidates, setAsideFiles, snapshotTree, statusDigest, type TreeSnapshot } from '../src/data/snapshot';

const RUN = 'wf_abc123-def';
const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0' };
const ver = spawnSync('git', ['version'], { encoding: 'utf8' });
const m = /git version (\d+)\.(\d+)/.exec(ver.stdout ?? '');
const skip = !m || !gitNewEnough([Number(m[1]), Number(m[2])]) ? 'git 2.26 or later is needed' : false;
// The snapshot runs git with the test process's environment: keep it away from the user's config.
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

function g(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: ENV });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

/** A repository with one commit: a.txt, b.txt, src/c.ts. */
function repo(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wflens-snap-')));
  g(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'b\n');
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'c.ts'), 'c\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored.log\n');
  g(dir, 'add', '-A');
  g(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

const snap = (cwd: string, seq = 1, treeId = 'checkout', kind: 'checkout' | 'worktree' = 'checkout', limits = {}) => snapshotTree({ cwd, runId: RUN, seq, treeId, kind, name: 'auth refactor', limits });
// The index first: the status below must not be what changes it (no optional locks either way).
const state = (dir: string) => ({
  index: fs.readFileSync(path.join(dir, '.git', 'index')),
  indexMtime: fs.statSync(path.join(dir, '.git', 'index')).mtimeMs,
  status: g(dir, 'status', '--porcelain=v1', '-uall'),
  stash: g(dir, 'stash', 'list'),
  files: Object.fromEntries(['a.txt', 'b.txt', 'src/c.ts', 'new.txt', 'staged.txt', 'with space ü*.txt'].map((f) => [f, fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8') : null])),
});

test('snapshot: captures modified, staged, deleted, new-staged and untracked files; ignored and bridge files are left out', { skip }, async () => {
  const dir = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a changed\n');
  fs.unlinkSync(path.join(dir, 'b.txt'));
  fs.writeFileSync(path.join(dir, 'staged.txt'), 'staged\n');
  g(dir, 'add', 'staged.txt');
  fs.writeFileSync(path.join(dir, 'new.txt'), 'new\n');
  fs.writeFileSync(path.join(dir, 'with space ü*.txt'), 'odd name\n');
  fs.writeFileSync(path.join(dir, 'ignored.log'), 'x\n');
  fs.writeFileSync(path.join(dir, '.workflow-requests.jsonl'), '{}\n');
  fs.mkdirSync(path.join(dir, '.claude', 'workflow-control'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.claude', 'workflow-control', 'acks.jsonl'), '{}\n');
  spawnSync('git', ['update-index', '-q', '--refresh'], { cwd: dir, env: ENV }); // settle racy stat info first
  const before = state(dir);
  const t = await snap(path.join(dir, 'src'));
  assert.equal(t.error, undefined, t.detail);
  assert.equal(t.root, dir);
  assert.equal(t.branch, 'main');
  assert.match(t.snapshot!, /^[0-9a-f]{40}$/);
  assert.equal(t.ref, `refs/workflow-lens/pauses/${RUN}/1/checkout`);
  // Nothing changed: the working tree, the real index (bytes and mtime), the status and the stash list.
  const after = state(dir);
  assert.deepEqual(after.files, before.files);
  assert.equal(after.status, before.status);
  assert.equal(after.stash, '');
  assert.ok(after.index.equals(before.index));
  assert.equal(after.indexMtime, before.indexMtime);
  const byPath = Object.fromEntries(t.changes.map((c) => [c.path, c.status]));
  assert.deepEqual(byPath, { 'a.txt': 'M', 'b.txt': 'D', 'new.txt': 'A', 'staged.txt': 'A', 'with space ü*.txt': 'A' });
  assert.equal(t.changes.find((c) => c.path === 'a.txt')?.add, 1);
  // Stash-shaped: git stash show understands it, and stash apply --index restores everything in a clean clone.
  assert.match(g(dir, 'stash', 'show', '--include-untracked', '--name-only', t.snapshot!), /new\.txt/);
  const clone = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wflens-clone-')));
  g(clone, 'clone', '-q', dir, '.');
  g(clone, 'fetch', '-q', dir, `${t.ref}:${t.ref}`);
  g(clone, 'stash', 'apply', '--index', t.snapshot!);
  assert.equal(fs.readFileSync(path.join(clone, 'a.txt'), 'utf8'), 'a changed\n');
  assert.equal(fs.existsSync(path.join(clone, 'b.txt')), false);
  assert.equal(fs.readFileSync(path.join(clone, 'new.txt'), 'utf8'), 'new\n');
  assert.equal(fs.readFileSync(path.join(clone, 'with space ü*.txt'), 'utf8'), 'odd name\n');
  assert.match(g(clone, 'status', '--porcelain=v1'), /^A  staged\.txt$/m);
  assert.equal(fs.existsSync(path.join(clone, '.workflow-requests.jsonl')), false);
  assert.equal(fs.existsSync(path.join(clone, 'ignored.log')), false);
  // The ref is create-only: a second window's snapshot of the same pause is refused.
  const again = await snap(dir);
  assert.equal(again.error, 'exists');
  assert.equal(g(dir, 'rev-parse', t.ref!).trim(), t.snapshot);
  // fileAt reads the snapshot and the base.
  assert.deepEqual(await fileAt(dir, t.snapshot!, 'a.txt'), { text: 'a changed\n' });
  assert.deepEqual(await fileAt(dir, t.untracked!, 'new.txt'), { text: 'new\n' });
  assert.ok('missing' in (await fileAt(dir, t.snapshot!, 'b.txt')));
  // Deleting the ref checks its value.
  assert.equal(await deleteSnapshotRef(path.join(dir, '.git'), t.ref!, t.base!), false);
  assert.equal(await deleteSnapshotRef(path.join(dir, '.git'), t.ref!, t.snapshot!), true);
  assert.equal(spawnSync('git', ['rev-parse', '--verify', '--quiet', t.ref!], { cwd: dir }).status, 1);
});

test('snapshot: nested repositories, size and count limits are skipped and listed', { skip }, async () => {
  const dir = repo();
  fs.mkdirSync(path.join(dir, 'vendor', 'lib'), { recursive: true });
  g(path.join(dir, 'vendor', 'lib'), 'init', '-q');
  fs.writeFileSync(path.join(dir, 'vendor', 'lib', 'x.txt'), 'x');
  fs.writeFileSync(path.join(dir, 'big.bin'), Buffer.alloc(3000));
  fs.writeFileSync(path.join(dir, 'one.txt'), '1');
  fs.writeFileSync(path.join(dir, 'two.txt'), '2');
  const t = await snap(dir, 1, 'checkout', 'checkout', { maxFileBytes: 1000, maxFiles: 1 });
  assert.equal(t.error, undefined, t.detail);
  const skipped = Object.fromEntries(t.skipped.map((s) => [s.path, s.reason]));
  assert.equal(skipped['vendor/lib/'], 'nested git repository');
  assert.match(skipped['big.bin'], /larger than/);
  assert.equal(Object.keys(skipped).filter((p) => p === 'one.txt' || p === 'two.txt').length, 1, 'the second untracked file is over the count limit');
  assert.ok(!t.changes.some((c) => c.path.startsWith('vendor/')));
});

test('snapshot: no commit, unresolved conflicts and a folder outside any repository give a summary-only tree', { skip }, async () => {
  const empty = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wflens-snap-empty-')));
  g(empty, 'init', '-q');
  assert.equal((await snap(empty)).error, 'no-commit');
  const none = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wflens-snap-none-')));
  assert.equal((await snap(none)).error, 'not-a-repo');
  const dir = repo();
  g(dir, 'checkout', '-q', '-b', 'other');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'other\n');
  g(dir, 'commit', '-q', '-am', 'other');
  g(dir, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'main\n');
  g(dir, 'commit', '-q', '-am', 'main');
  spawnSync('git', ['merge', 'other'], { cwd: dir, env: ENV });
  const t = await snap(dir);
  assert.equal(t.error, 'conflicts');
  assert.equal(t.snapshot, undefined);
});

test('snapshot: an isolated worktree has its own index; its ref is in the common folder, visible from the main checkout, and survives removing the worktree and gc', { skip }, async () => {
  const dir = repo();
  const wt = path.join(fs.realpathSync(os.tmpdir()), `wflens-wt-${process.pid}-${Date.now()}`);
  g(dir, 'worktree', 'add', '-q', '-b', 'agent', wt);
  fs.writeFileSync(path.join(wt, 'a.txt'), 'in worktree\n');
  fs.writeFileSync(path.join(wt, 'wt-new.txt'), 'n\n');
  const t = await snap(wt, 1, 'wt-1', 'worktree');
  assert.equal(t.error, undefined, t.detail);
  assert.equal(t.root, wt);
  assert.equal(t.branch, 'agent');
  assert.equal(t.commonDir, path.join(dir, '.git'));
  assert.equal(g(dir, 'status', '--porcelain'), '', 'the main checkout is untouched');
  g(dir, 'worktree', 'remove', '--force', wt);
  g(dir, 'gc', '-q', '--prune=now');
  assert.equal(g(dir, 'rev-parse', `refs/workflow-lens/pauses/${RUN}/1/wt-1`).trim(), t.snapshot);
  assert.match(g(dir, 'show', `${t.snapshot}:a.txt`), /in worktree/);
});

async function paused(): Promise<{ dir: string; t: TreeSnapshot }> {
  const dir = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'agent edit\n');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'agent edit b\n');
  fs.writeFileSync(path.join(dir, 'new.txt'), 'agent new\n');
  fs.unlinkSync(path.join(dir, 'src', 'c.ts'));
  const t = await snap(dir);
  assert.equal(t.error, undefined, t.detail);
  return { dir, t };
}
const refs = (t: TreeSnapshot) => ({ base: t.base!, snapshot: t.snapshot!, untracked: t.untracked });

test('classify: kept, reverted (absence counts), changed, unsaved; HEAD moved makes reverted files changed', { skip }, async () => {
  const { dir, t } = await paused();
  // a.txt kept; b.txt reverted; new.txt reverted (removed: absent in B and HEAD); src/c.ts reverted (back);
  fs.writeFileSync(path.join(dir, 'b.txt'), 'b\n');
  fs.unlinkSync(path.join(dir, 'new.txt'));
  fs.writeFileSync(path.join(dir, 'src', 'c.ts'), 'c\n');
  let c = await classifyFiles(dir, refs(t), ['a.txt', 'b.txt', 'new.txt', 'src/c.ts']);
  assert.deepEqual(Object.fromEntries(c.files.map((f) => [f.path, f.state])), { 'a.txt': 'kept', 'b.txt': 'reverted', 'new.txt': 'reverted', 'src/c.ts': 'reverted' });
  // someone else edited it
  fs.writeFileSync(path.join(dir, 'b.txt'), 'someone else\n');
  c = await classifyFiles(dir, refs(t), ['b.txt', 'a.txt'], new Set(['a.txt']));
  assert.deepEqual(Object.fromEntries(c.files.map((f) => [f.path, [f.state, f.note]])), { 'b.txt': ['changed', undefined], 'a.txt': ['changed', 'open with unsaved changes'] });
  // a new commit: HEAD is no longer the base, so a file back at HEAD is "changed"
  fs.writeFileSync(path.join(dir, 'b.txt'), 'b\n');
  fs.writeFileSync(path.join(dir, 'other.txt'), 'o\n');
  g(dir, 'add', 'other.txt');
  g(dir, 'commit', '-q', '-m', 'more');
  c = await classifyFiles(dir, refs(t), ['b.txt']);
  assert.equal(c.files[0].state, 'reverted', 'b.txt is the same blob in HEAD and the base');
  fs.writeFileSync(path.join(dir, 'src', 'c.ts'), 'c2\n');
  g(dir, 'commit', '-q', '-am', 'c2');
  c = await classifyFiles(dir, refs(t), ['src/c.ts']);
  assert.equal(c.files[0].state, 'changed');
});

test('classify: a file git cannot hash (a dangling symlink, an unreadable file) is "changed", and the rest of its batch is still read', { skip }, async () => {
  const { dir, t } = await paused();
  // the user wrote their own src/c.ts (the agent deleted it) and new.txt (the agent created it)
  fs.writeFileSync(path.join(dir, 'src', 'c.ts'), 'user c\n');
  fs.writeFileSync(path.join(dir, 'new.txt'), 'user new\n');
  fs.symlinkSync(path.join(dir, 'missing-target'), path.join(dir, 'dangling'));
  const all = ['a.txt', 'src/c.ts', 'new.txt', 'dangling'];
  const c = await classifyFiles(dir, refs(t), all);
  assert.deepEqual(Object.fromEntries(c.files.map((f) => [f.path, [f.state, f.note]])), {
    'a.txt': ['kept', undefined],
    'src/c.ts': ['changed', undefined],
    'new.txt': ['changed', undefined],
    dangling: ['changed', 'it could not be read'],
  });
  // so neither Set Aside nor a restore writes over them
  const s = await setAsideFiles(dir, refs(t), ['src/c.ts', 'dangling']);
  assert.deepEqual(s.setAside, []);
  const r = await restoreFiles(dir, refs(t), ['new.txt', 'dangling']);
  assert.deepEqual(r.restored, []);
  assert.equal(fs.readFileSync(path.join(dir, 'src', 'c.ts'), 'utf8'), 'user c\n');
  assert.equal(fs.readFileSync(path.join(dir, 'new.txt'), 'utf8'), 'user new\n');
  if (process.getuid?.() !== 0) {
    fs.chmodSync(path.join(dir, 'a.txt'), 0o000);
    try {
      const u = await classifyFiles(dir, refs(t), ['a.txt', 'b.txt']);
      assert.deepEqual(Object.fromEntries(u.files.map((f) => [f.path, [f.state, f.note]])), { 'a.txt': ['changed', 'it could not be read'], 'b.txt': ['kept', undefined] });
    } finally {
      fs.chmodSync(path.join(dir, 'a.txt'), 0o644);
    }
  }
});

test('restore: writes only reverted files (never the index), deleted files are removed, untracked stay untracked', { skip }, async () => {
  const { dir, t } = await paused();
  g(dir, 'checkout', '--', 'a.txt', 'b.txt', 'src/c.ts');
  fs.unlinkSync(path.join(dir, 'new.txt'));
  fs.writeFileSync(path.join(dir, 'b.txt'), 'user edit\n'); // changed since: left alone
  const index = fs.readFileSync(path.join(dir, '.git', 'index'));
  const r = await restoreFiles(dir, refs(t), ['a.txt', 'b.txt', 'new.txt', 'src/c.ts']);
  assert.deepEqual(r.restored.sort(), ['a.txt', 'new.txt', 'src/c.ts']);
  assert.deepEqual(r.skipped, ['b.txt']);
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'agent edit\n');
  assert.equal(fs.readFileSync(path.join(dir, 'b.txt'), 'utf8'), 'user edit\n');
  assert.equal(fs.readFileSync(path.join(dir, 'new.txt'), 'utf8'), 'agent new\n');
  assert.equal(fs.existsSync(path.join(dir, 'src', 'c.ts')), false);
  assert.ok(fs.readFileSync(path.join(dir, '.git', 'index')).equals(index), 'the index is not written');
  assert.match(g(dir, 'status', '--porcelain=v1'), /^\?\? new\.txt$/m);
});

test('set aside: kept files go back to the base (staged, unsaved and unchanged ones are skipped), and come back with restore', { skip }, async () => {
  const { dir, t } = await paused();
  g(dir, 'add', 'b.txt');
  const cands = await setAsideCandidates(dir, refs(t), ['a.txt', 'b.txt', 'new.txt', 'src/c.ts']);
  assert.deepEqual(cands.sort(), ['a.txt', 'new.txt', 'src/c.ts']);
  const s = await setAsideFiles(dir, refs(t), ['a.txt', 'b.txt', 'new.txt', 'src/c.ts'], new Set(['src/c.ts']));
  assert.deepEqual(s.setAside.sort(), ['a.txt', 'new.txt']);
  assert.deepEqual(Object.fromEntries(s.skipped.map((x) => [x.path, x.reason])), { 'b.txt': 'has staged changes', 'src/c.ts': 'open with unsaved changes' });
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'a\n');
  assert.equal(fs.existsSync(path.join(dir, 'new.txt')), false);
  const r = await restoreFiles(dir, refs(t), s.setAside);
  assert.deepEqual(r.restored.sort(), ['a.txt', 'new.txt']);
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'agent edit\n');
});

test('statusDigest changes when a file changes, and pauseRef takes only validated parts', { skip }, async () => {
  const dir = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x\n');
  const d1 = await statusDigest(dir);
  assert.equal(await statusDigest(dir), d1);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'xy\n');
  assert.notEqual(await statusDigest(dir), d1);
  assert.throws(() => pauseRef('wf_../x', 1, 'checkout'));
  assert.throws(() => pauseRef(RUN, 1, '../../HEAD'));
  assert.throws(() => pauseRef(RUN, 0, 'checkout'));
  assert.equal(pauseRef(RUN, 2, 'wt-3'), `refs/workflow-lens/pauses/${RUN}/2/wt-3`);
});
