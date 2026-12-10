import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { pathSize } from '../src/data/diskUsage';
import { run } from '../src/data/exec';
import { MAX_CLEANUP_BATCH } from '../src/shared/code';
import { archiveName, checkSessionTrashable, cleanupCandidates, readSessionTitle, RECENT_MS, scanProject, scanStorage, taskOutputRoots, writeArchive } from '../src/data/storage';

const DAY = 86400e3;
const S1 = '11111111-1111-4111-8111-111111111111';
const S2 = '22222222-2222-4222-8222-222222222222';
const S3 = '33333333-3333-4333-8333-333333333333';

const made: string[] = [];
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const tmp = () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wl-st-')));
  made.push(d);
  return d;
};

function age(p: string, ms: number) {
  const t = new Date(Date.now() - ms);
  fs.utimesSync(p, t, t);
}

/** Ages a file or folder and everything in it. */
function ageAll(p: string, ms: number) {
  const st = fs.lstatSync(p);
  if (st.isDirectory()) for (const e of fs.readdirSync(p)) ageAll(path.join(p, e), ms);
  const t = new Date(Date.now() - ms);
  if (st.isSymbolicLink()) fs.lutimesSync(p, t, t);
  else fs.utimesSync(p, t, t);
}

/** A config folder: a project with an old session (transcript + folder), a recent one, and a lone transcript. */
function config() {
  const root = tmp();
  const configDir = path.join(root, 'claude');
  const projectsDir = path.join(configDir, 'projects');
  const proj = path.join(projectsDir, '-w-repo');
  fs.mkdirSync(path.join(proj, S1, 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(proj, `${S1}.jsonl`), JSON.stringify({ type: 'ai-title', aiTitle: 'Old work' }) + '\n' + 'x'.repeat(1000));
  fs.writeFileSync(path.join(proj, S1, 'subagents', 'agent-a1.jsonl'), 'y'.repeat(500));
  fs.writeFileSync(path.join(proj, `${S2}.jsonl`), 'z'.repeat(100));
  fs.writeFileSync(path.join(proj, `${S3}.jsonl`), 'w'.repeat(10));
  fs.writeFileSync(path.join(proj, 'memory.md'), 'm'.repeat(7));
  ageAll(path.join(proj, S1), 100 * DAY);
  age(path.join(proj, `${S1}.jsonl`), 100 * DAY);
  age(path.join(proj, `${S3}.jsonl`), 70 * DAY);
  fs.mkdirSync(path.join(configDir, 'file-history'), { recursive: true });
  fs.writeFileSync(path.join(configDir, 'file-history', 'f'), 'h'.repeat(300));
  fs.writeFileSync(path.join(configDir, 'history.jsonl'), 'q'.repeat(20));
  return { root, configDir, projectsDir, proj };
}

test('folder sizes: files counted once, links not followed, bounds and cancellation', async () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, 'a', 'b'), { recursive: true });
  fs.writeFileSync(path.join(root, 'a', 'one'), '1234');
  fs.writeFileSync(path.join(root, 'a', 'b', 'two'), '123456');
  const outside = tmp();
  fs.writeFileSync(path.join(outside, 'big'), 'x'.repeat(10000));
  fs.symlinkSync(outside, path.join(root, 'a', 'link'));
  const r = await pathSize(root);
  assert.equal(r.files, 3, 'two files and the link itself');
  assert.ok(r.bytes >= 10 && r.bytes < 10000, `the link target is not counted (${r.bytes})`);
  assert.equal(r.partial, false);
  assert.ok(r.mtime > 0);
  assert.deepEqual(await pathSize(path.join(root, 'missing')), { bytes: 0, files: 0, partial: false, mtime: 0 });
  assert.equal((await pathSize(path.join(root, 'a', 'one'))).bytes, 4);
  assert.equal((await pathSize(root, { maxEntries: 1 })).partial, true);
  assert.equal((await pathSize(root, { maxDepth: 1 })).partial, true);
  const ac = new AbortController();
  ac.abort();
  assert.equal((await pathSize(root, { signal: ac.signal })).partial, true);
  // Many folders, read in parallel, give the same total as one at a time.
  for (let i = 0; i < 40; i++) {
    fs.mkdirSync(path.join(root, 'many', String(i)), { recursive: true });
    fs.writeFileSync(path.join(root, 'many', String(i), 'f'), 'x'.repeat(i));
  }
  const par = await pathSize(root, { concurrency: 8 });
  const seq = await pathSize(root, { concurrency: 1 });
  assert.equal(par.bytes, seq.bytes);
  assert.equal(par.files, seq.files);
});

test('storage scan: projects with their sessions, the config folders, task outputs', async () => {
  const c = config();
  const p = await scanProject(c.proj, { live: new Set([S2]) });
  assert.deepEqual(
    p.sessions.map((s) => [s.sessionId, s.transcriptBytes, s.folderBytes > 0, !!s.live]),
    [
      [S1, fs.statSync(path.join(c.proj, `${S1}.jsonl`)).size, true, false],
      [S2, 100, false, true],
      [S3, 10, false, false],
    ],
  );
  assert.equal(p.otherBytes, 7);
  const tasks = path.join(c.root, `claude-${process.getuid?.() ?? 0}`);
  fs.mkdirSync(path.join(tasks, '-w-repo', S1, 'tasks'), { recursive: true });
  fs.writeFileSync(path.join(tasks, '-w-repo', S1, 'tasks', 'b1.output'), 'o'.repeat(50));
  const progress: number[] = [];
  const { view, index } = await scanStorage({ configDir: c.configDir, projectsDir: c.projectsDir, taskRoots: [tasks], labels: new Map([['-w-repo', 'repo']]), onProgress: (d) => progress.push(d) });
  assert.equal(view.projects.length, 1);
  assert.equal(view.projects[0].label, 'repo');
  assert.equal(view.projects[0].sessions, 3);
  assert.equal(index.get('-w-repo')!.length, 3);
  assert.deepEqual(view.folders.map((f) => f.name), ['file-history', 'history.jsonl'], 'projects/ is not listed twice');
  assert.ok(view.folders[0].about);
  assert.equal(view.taskOutputs?.bytes, 50);
  assert.deepEqual(view.taskOutputs?.projects, [{ slug: '-w-repo', bytes: 50 }]);
  assert.equal(view.totalBytes, view.projects[0].bytes + 300 + 20);
  assert.deepEqual(progress, [1, 2, 3, 4]);
});

test('task output folders: from recorded output paths and the temp folder, once per real path', () => {
  const root = tmp();
  const t = path.join(root, 'claude-501');
  fs.mkdirSync(path.join(t, '-w', S1, 'tasks'), { recursive: true });
  const roots = taskOutputRoots([path.join(t, '-w', S1, 'tasks', 'x.output'), '/elsewhere/a/b/c/d.output'], { uid: 501, tmp: root });
  assert.deepEqual(roots, [t]);
  assert.deepEqual(taskOutputRoots([], { uid: 999999, tmp: root }).filter((r) => r.startsWith(root)), []);
});

test('cleanup candidates: older than the chosen age, never live or recent sessions', () => {
  const now = Date.UTC(2026, 11, 1);
  const s = (id: string, ageDays: number) => ({ sessionId: id, bytes: 10, transcriptBytes: 10, folderBytes: 0, mtime: now - ageDays * DAY });
  const list = cleanupCandidates('-w', [s(S1, 100), s(S2, 95), s(S3, 0.5)], 60, now, new Set([S2]));
  assert.deepEqual(list.sessions.map((x) => x.sessionId), [S1]);
  assert.deepEqual(list.skipped, { live: 1, recent: 1 });
  assert.deepEqual(cleanupCandidates('-w', [s(S1, 100)], 180, now, new Set()).sessions, []);
  // At most one batch, the oldest first; the rest is counted.
  const many = Array.from({ length: MAX_CLEANUP_BATCH + 5 }, (_, i) => s(`${i.toString(16).padStart(8, '0')}-1111-4111-8111-111111111111`, 100 + i));
  const batch = cleanupCandidates('-w', many, 60, now, new Set());
  assert.equal(batch.sessions.length, MAX_CLEANUP_BATCH);
  assert.equal(batch.more, 5);
  assert.equal(batch.sessions[0].mtime, now - (100 + MAX_CLEANUP_BATCH + 4) * DAY);
  assert.equal(cleanupCandidates('-w', [s(S1, 100)], 60, now, new Set()).more, undefined);
});

test('a session may be trashed only from a real project folder, when idle and not live', async () => {
  const c = config();
  const opts = { now: Date.now(), minAgeMs: 60 * DAY, live: new Set<string>() };
  const ok = await checkSessionTrashable(c.projectsDir, '-w-repo', S1, opts);
  assert.ok(!('error' in ok), JSON.stringify(ok));
  assert.deepEqual(ok.paths, [path.join(c.proj, `${S1}.jsonl`), path.join(c.proj, S1)]);
  assert.ok(ok.bytes > 1500);
  const err = async (...a: Parameters<typeof checkSessionTrashable>) => {
    const r = await checkSessionTrashable(...a);
    assert.ok('error' in r, 'expected a refusal');
    return r.error;
  };
  assert.match(await err(c.projectsDir, '-w-repo', S1, { ...opts, live: new Set([S1]) }), /open in Claude Code/);
  assert.match(await err(c.projectsDir, '-w-repo', S2, opts), /last 24 hours/);
  assert.match(await err(c.projectsDir, '-w-repo', S3, { ...opts, minAgeMs: 90 * DAY }), /changed since the list was made/);
  assert.match(await err(c.projectsDir, '../x', S1, opts), /invalid id/);
  assert.match(await err(c.projectsDir, '-w-repo', '../../etc', opts), /invalid id/);
  assert.match(await err(c.projectsDir, '-w-repo', '44444444-4444-4444-8444-444444444444', opts), /no longer exists/);
  // A file changed inside the session folder makes the session recent again.
  fs.writeFileSync(path.join(c.proj, S1, 'subagents', 'new.jsonl'), 'n');
  assert.match(await err(c.projectsDir, '-w-repo', S1, opts), /last 24 hours/);
});

test('symbolic links never lead the cleanup outside the projects folder', async () => {
  const c = config();
  const outside = tmp();
  const opts = { now: Date.now(), minAgeMs: RECENT_MS, live: new Set<string>() };
  // A project folder that is a link.
  fs.mkdirSync(path.join(outside, 'proj'));
  fs.writeFileSync(path.join(outside, 'proj', `${S1}.jsonl`), 'x');
  age(path.join(outside, 'proj', `${S1}.jsonl`), 100 * DAY);
  fs.symlinkSync(path.join(outside, 'proj'), path.join(c.projectsDir, '-linked'));
  const r1 = await checkSessionTrashable(c.projectsDir, '-linked', S1, opts);
  assert.ok('error' in r1 && /not a real folder/.test(r1.error));
  // A transcript that is a link.
  fs.mkdirSync(path.join(c.projectsDir, '-p2'));
  fs.symlinkSync(path.join(outside, 'proj', `${S1}.jsonl`), path.join(c.projectsDir, '-p2', `${S1}.jsonl`));
  const r2 = await checkSessionTrashable(c.projectsDir, '-p2', S1, opts);
  assert.ok('error' in r2 && /symbolic link/.test(r2.error));
  // A session folder that is a link.
  fs.mkdirSync(path.join(c.projectsDir, '-p3'));
  fs.symlinkSync(path.join(outside, 'proj'), path.join(c.projectsDir, '-p3', S1));
  const r3 = await checkSessionTrashable(c.projectsDir, '-p3', S1, opts);
  assert.ok('error' in r3 && /symbolic link/.test(r3.error));
  // A link inside the session folder counts as itself; the target is not walked.
  fs.symlinkSync(outside, path.join(c.proj, S1, 'escape'), 'dir');
  ageAll(path.join(c.proj, S1), 100 * DAY);
  const r4 = await checkSessionTrashable(c.projectsDir, '-w-repo', S1, opts);
  assert.ok(!('error' in r4), JSON.stringify(r4));
  assert.ok(r4.paths.every((p) => p.startsWith(c.proj + path.sep)));
});

test('archives: written with tar, checked by listing them back, never overwriting', async () => {
  const c = config();
  const dest = tmp();
  const out = path.join(dest, archiveName('-w-repo', new Date(2026, 11, 1, 9, 5, 7)));
  assert.equal(path.basename(out), 'claude-sessions-w-repo-20261201-090507.tar.gz');
  const names = [`${S1}.jsonl`, S1];
  const r = await writeArchive(c.proj, names, out);
  assert.ok('ok' in r, JSON.stringify(r));
  assert.ok(r.bytes > 0);
  assert.equal(fs.statSync(out).mode & 0o777, 0o600, 'readable by its owner only, like the transcripts');
  const listed = await run('tar', ['-tzf', out]);
  assert.match(listed.stdout, new RegExp(`${S1}/subagents/agent-a1\\.jsonl`));
  assert.deepEqual(await writeArchive(c.proj, names, out), { error: `${out} already exists` });
  assert.deepEqual(await writeArchive(c.proj, ['../../etc/passwd'], path.join(dest, 'x.tar.gz')), { error: 'unexpected file name' });
  assert.deepEqual(await writeArchive(c.proj, ['-P'], path.join(dest, 'y.tar.gz')), { error: 'unexpected file name' });
  assert.deepEqual(await writeArchive(c.proj, [], path.join(dest, 'z.tar.gz')), { error: 'nothing to archive' });
  const missing = await writeArchive(c.proj, [`${S2}.jsonl`, '44444444-4444-4444-8444-444444444444.jsonl'], path.join(dest, 'w.tar.gz'));
  assert.ok('error' in missing, 'a name tar cannot find fails the archive');
  assert.ok(!fs.existsSync(path.join(dest, 'w.tar.gz')), 'an incomplete archive is not left behind');
  const noTar = await writeArchive(c.proj, names, path.join(dest, 'v.tar.gz'), { tar: 'definitely-not-tar-wl' });
  assert.deepEqual(noTar, { error: 'tar is not installed or not on the PATH' });
  assert.ok(!fs.existsSync(path.join(dest, 'v.tar.gz')));
  assert.ok(fs.existsSync(out), 'the first archive is untouched');
});

test('session titles come from the latest ai-title record, at the end or the start', () => {
  const root = tmp();
  const f = path.join(root, 't.jsonl');
  fs.writeFileSync(f, [JSON.stringify({ type: 'ai-title', aiTitle: 'First' }), 'x'.repeat(5000), JSON.stringify({ type: 'ai-title', aiTitle: 'Second' }), ''].join('\n'));
  assert.equal(readSessionTitle(f), 'Second');
  const g = path.join(root, 'g.jsonl');
  fs.writeFileSync(g, [JSON.stringify({ type: 'ai-title', aiTitle: 'First' }), 'x'.repeat(5000), ''].join('\n'));
  assert.equal(readSessionTitle(g, 1024), 'First', 'none in the window at the end: the start is read');
  assert.equal(readSessionTitle(path.join(root, 'none.jsonl')), undefined);
});
