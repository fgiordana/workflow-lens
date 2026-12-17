// Finding the processes of a background shell command from its output file (lsof / ps / /proc
// parsing, the rules for which processes may be signalled, the lookups with a fake runner and a
// fake /proc tree), and one real end-to-end lookup of a child process writing a temp file.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { run as realRun, type ExecResult } from '../src/data/exec';
import {
  LSOF_PATHS,
  MAX_KILL,
  ancestorsOf,
  childrenOf,
  commandLines,
  fdinfoAccess,
  fileHolders,
  killTaskProcesses,
  lookupTaskWriters,
  parseLsof,
  parsePsCommands,
  parsePsParents,
  procHolders,
  procStatParent,
  realOutputFile,
  sessionPids,
  signalAll,
  stillWriting,
  systemTool,
  taskWriters,
  type FileHolder,
  type KillDeps,
  type OutputTarget,
  type Runner,
  type TaskWriter,
  type WriterLookup,
} from '../src/data/taskProcess';

const SID = '76abf62e-3d6b-4d76-8d10-3246fb869a0a';
const TASK = 'buh39kpbq';
const UID = 501;

// Captured on macOS (lsof 4.91) for a background `… | grep | head | tr` that Claude Code moved to
// the background: the shell and every pipeline stage that writes the file; grep and head write it
// only as stderr (their stdout is the pipe).
const REAL_LSOF = ['p11678', 'R43991', 'czsh', 'u501', 'f1', 'aw', 'f2', 'aw', 'p11771', 'R11678', 'cgrep', 'u501', 'f2', 'aw', 'p11772', 'R11678', 'chead', 'u501', 'f2', 'aw', 'p11773', 'R11678', 'ctr', 'u501', 'f1', 'aw', 'f2', 'aw', ''].join('\n');
/** The same with each descriptor's inode (lsof -F pRucfai), as the lookups ask for. */
const withInode = (out: string, ino: string) => out.replace(/^(a[rwu ]?)$/gm, `$1\ni${ino}`);

test('taskProcess: lsof -F output is parsed into processes and the descriptors that hold the file', () => {
  const hs = parseLsof(REAL_LSOF);
  assert.deepEqual(
    hs.map((h) => [h.pid, h.ppid, h.uid, h.name, h.fds.map((f) => `${f.fd}${f.access}`).join(',')]),
    [
      [11678, 43991, 501, 'zsh', '1w,2w'],
      [11771, 11678, 501, 'grep', '2w'],
      [11772, 11678, 501, 'head', '2w'],
      [11773, 11678, 501, 'tr', '1w,2w'],
    ],
  );
  // Linux lsof adds fields (lock, name); CRLF; junk before the first process; a bad pid; a process listed twice.
  const linux = parseLsof('fjunk\naw\np42\r\ncsleep\r\nu1000\r\nR41\r\nf1\r\naw\r\nl \r\nn/tmp/x.output\r\npabc\r\nf2\r\naw\r\np42\r\nf2\r\nau\r\n');
  assert.deepEqual(linux, [{ pid: 42, ppid: 41, uid: 1000, name: 'sleep', fds: [{ fd: '1', access: 'w' }, { fd: '2', access: 'u' }] }]);
  assert.deepEqual(parseLsof('p7\nu1\nf1\naw\ni199579712\nf2\naw\nibad\n')[0].fds, [{ fd: '1', access: 'w', inode: '199579712' }, { fd: '2', access: 'w' }], 'the inode (lsof -F i), digits only');
  assert.deepEqual(parseLsof(''), []);
  assert.deepEqual(parseLsof('p0\nf1\naw\np99999999999\nf1\naw\n'), [], 'pid 0 and out-of-range pids are dropped');
});

test('taskProcess: /proc fdinfo flags, stat parents and ps output', () => {
  assert.equal(fdinfoAccess('pos:\t0\nflags:\t0100001\nmnt_id:\t25\n'), 'w');
  assert.equal(fdinfoAccess('pos:\t0\nflags:\t02102002\n'), 'u');
  assert.equal(fdinfoAccess('flags:\t0100000\n'), 'r');
  assert.equal(fdinfoAccess('pos: 0\n'), '');
  assert.equal(procStatParent('1234 (sle) ep x) S 1200 1234 1200 0 -1'), 1200, 'the command name may contain spaces and parentheses');
  assert.equal(procStatParent('garbage'), undefined);
  assert.deepEqual([...parsePsCommands('  89385 /bin/zsh -c sleep 120\n89398 sleep 120\n  77\nnot a line\n')], [
    [89385, '/bin/zsh -c sleep 120'],
    [89398, 'sleep 120'],
    [77, ''],
  ]);
  const parents = parsePsParents('    1     0\n  100     1\n  200   100\n  300   200\n  301   200\nbad\n');
  assert.deepEqual(ancestorsOf(300, parents), [200, 100, 1]);
  assert.deepEqual(ancestorsOf(1, parents), []);
  assert.deepEqual(childrenOf(200, parents).sort(), [300, 301]);
  // a table with a loop does not hang
  assert.deepEqual(ancestorsOf(5, new Map([[5, 6], [6, 7], [7, 6]])), [6, 7]);
});

test('taskProcess: only the stdout/stderr writers of the user, minus protected processes, may be signalled', () => {
  const h = (pid: number, fds: string, o: Partial<FileHolder> = {}): FileHolder => ({ pid, uid: UID, name: `p${pid}`, fds: fds.split(',').map((x) => ({ fd: x.slice(0, -1), access: x.slice(-1) === '?' ? '' : x.slice(-1) })), ...o });
  const holders: FileHolder[] = [
    h(500, '1w,2w'), // the task's shell
    h(501, '2u'), // a pipeline stage writing stderr (read-write mode counts)
    h(43991, '28r'), // Claude Code following the file: ignored, not even listed
    h(43992, '28w'), // a writer through another descriptor (as Claude Code writes a Monitor's file)
    h(1, '1w'), // launchd / init
    h(600, '1w', { uid: 0 }), // another user's
    h(601, '1w', { uid: undefined }), // owner unknown
    h(700, '1w,2w'), // a Claude Code session
    h(800, '1w'), // the extension host
    h(900, '1?'), // access unknown: not a writer
    h(501, '1w'), // listed twice: merged
  ];
  const { writers, skipped } = taskWriters(holders, {
    uid: UID,
    protectedPids: new Map([
      [700, 'a Claude Code session'],
      [800, 'the VS Code extension host'],
    ]),
  });
  assert.deepEqual(
    writers.map((w) => [w.pid, w.fds.join(',')]),
    [
      [500, '1,2'],
      [501, '1,2'],
    ],
  );
  assert.deepEqual(
    skipped.map((s) => [s.pid, s.reason.split(' (')[0].split(',')[0]]),
    [
      [43992, 'it writes the file through descriptor 28'],
      [1, 'the system'],
      [600, 'it belongs to another user'],
      [601, 'its owner is unknown'],
      [700, 'a Claude Code session'],
      [800, 'the VS Code extension host'],
    ],
  );
  // a protected process is refused even if it writes as stdout
  assert.equal(taskWriters([h(700, '1w')], { uid: UID, protectedPids: new Map([[700, 'x']]) }).writers.length, 0);
  // signals only go to pids found by both lookups
  assert.deepEqual(stillWriting([{ pid: 500 }, { pid: 501 }], [{ pid: 501, fds: ['2'] }, { pid: 502, fds: ['1'] }]).map((w) => w.pid), [501]);
});

const res = (o: Partial<ExecResult>): ExecResult => ({ code: 0, stdout: '', stderr: '', ...o });
const rootTool = ((p: string) => ({ isFile: () => true, uid: 0, mode: 0o100755, path: p }) as unknown as fs.Stats);
const myUid = process.getuid ? process.getuid() : 0;

/** A task output file in a fake Claude Code temp folder: <tmp>/claude-<uid>/proj/<SID>/tasks/<id>.output. */
function outputFile(taskId = TASK): { tmp: string; tasks: string; file: string } {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wl-out-')));
  const tasks = path.join(tmp, `claude-${myUid}`, 'proj', SID, 'tasks');
  fs.mkdirSync(tasks, { recursive: true });
  const file = path.join(tasks, `${taskId}.output`);
  fs.writeFileSync(file, '');
  return { tmp, tasks, file };
}
const targetOf = (file: string, taskId = TASK): OutputTarget => {
  const t = realOutputFile(file, SID, taskId, myUid);
  assert.ok(!('error' in t), JSON.stringify(t));
  return t as OutputTarget;
};

test('taskProcess: lsof and ps are only taken from system folders, owned by root and not writable by others', () => {
  const st = (o: { uid: number; mode: number; file?: boolean }) => ({ isFile: () => o.file ?? true, uid: o.uid, mode: o.mode }) as unknown as fs.Stats;
  const table: Record<string, fs.Stats> = { '/a': st({ uid: 501, mode: 0o100755 }), '/b': st({ uid: 0, mode: 0o100777 }), '/c': st({ uid: 0, mode: 0o40755, file: false }), '/d': st({ uid: 0, mode: 0o104755 }) };
  const stat = (p: string) => {
    if (!table[p]) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return table[p];
  };
  assert.equal(systemTool(['/missing', '/a', '/b', '/c', '/d'], stat), '/d');
  assert.equal(systemTool(['/a', '/b'], stat), undefined);
  assert.ok(LSOF_PATHS.every((p) => path.isAbsolute(p)));
});

test('taskProcess: fileHolders runs lsof with an argument list, keeps only the checked inode, reads exit 1 as "nobody"', async () => {
  const calls: Array<[string, string[]]> = [];
  const runner = (r: ExecResult): Runner => async (cmd, args) => {
    calls.push([cmd, args]);
    return r;
  };
  const file = `/private/tmp/claude-501/p/${SID}/tasks/${TASK}.output`;
  let out = await fileHolders(file, { run: runner(res({ stdout: REAL_LSOF })), platform: 'darwin', stat: rootTool });
  assert.ok('holders' in out && out.holders.length === 4 && out.via === 'lsof');
  assert.deepEqual(calls[0], ['/usr/sbin/lsof', ['-w', '-n', '-P', '-F', 'pRucfai', '--', file]]);
  // with the file's identity: descriptors on another inode (a file swapped in at that path) or without one do not count
  const mixed = `${withInode(REAL_LSOF.split('p11773')[0], '42')}p11773\nR11678\nctr\nu501\nf1\naw\ni43\nf2\naw\n`;
  out = await fileHolders(file, { run: runner(res({ stdout: mixed })), platform: 'darwin', stat: rootTool }, { dev: '1', ino: '42' });
  assert.ok('holders' in out);
  assert.deepEqual(out.holders.map((h) => h.pid), [11678, 11771, 11772]);
  out = await fileHolders(file, { run: runner(res({ code: 1, stderr: 'lsof: status error on …: No such file or directory' })), platform: 'darwin', stat: rootTool });
  assert.ok('holders' in out && out.holders.length === 0);
  out = await fileHolders(file, { run: runner(res({ code: -1, timedOut: true })), platform: 'darwin', stat: rootTool });
  assert.ok('error' in out && /in time/.test(out.error));
  out = await fileHolders(file, { run: runner(res({ code: 2 })), platform: 'darwin', stat: rootTool });
  assert.ok('error' in out && /exit 2/.test(out.error));
  // no lsof: an error on macOS, /proc on Linux
  out = await fileHolders(file, { run: runner(res({})), platform: 'darwin', lsofPaths: ['/nowhere/lsof'] });
  assert.ok('error' in out && /not installed/.test(out.error));
  const proc = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-proc-'));
  out = await fileHolders(file, { run: runner(res({})), platform: 'linux', lsofPaths: ['/nowhere/lsof'], procRoot: proc });
  assert.ok('holders' in out && out.via === 'proc' && out.holders.length === 0);
  out = await fileHolders(file, { platform: 'win32' });
  assert.ok('error' in out && /Windows/.test(out.error));
});

/** A fake /proc: pid -> {fd1, fd2 targets and flags, stat, comm, cmdline}. */
function fakeProc(procs: Record<number, { fds: Record<string, [string, string]>; ppid: number; comm: string; cmdline?: string }>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-proc-'));
  fs.mkdirSync(path.join(root, 'self'));
  for (const [pid, p] of Object.entries(procs)) {
    const dir = path.join(root, pid);
    fs.mkdirSync(path.join(dir, 'fd'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'fdinfo'));
    for (const [fd, [target, flags]] of Object.entries(p.fds)) {
      fs.symlinkSync(target, path.join(dir, 'fd', fd));
      fs.writeFileSync(path.join(dir, 'fdinfo', fd), `pos:\t0\nflags:\t${flags}\nmnt_id:\t1\n`);
    }
    fs.writeFileSync(path.join(dir, 'stat'), `${pid} (${p.comm}) S ${p.ppid} ${pid} ${pid} 0 -1`);
    fs.writeFileSync(path.join(dir, 'comm'), `${p.comm}\n`);
    if (p.cmdline) fs.writeFileSync(path.join(dir, 'cmdline'), p.cmdline);
  }
  return root;
}

test('taskProcess: Linux without lsof reads descriptors 1 and 2 from /proc (by device and inode)', async () => {
  const { file, tasks } = outputFile();
  const other = path.join(tasks, 'bother123.output');
  fs.writeFileSync(other, '');
  const proc = fakeProc({
    300: { fds: { '1': [file, '0100001'], '2': [file, '0100001'] }, ppid: 200, comm: 'bash', cmdline: 'bash\x00-c\x00sleep 600\x00' },
    301: { fds: { '1': ['/dev/null', '0100001'], '2': [file, '02'] }, ppid: 300, comm: 'sleep', cmdline: 'sleep\x00600\x00' },
    302: { fds: { '1': [other, '0100001'] }, ppid: 1, comm: 'other' },
    303: { fds: { '1': [file, '0100000'] }, ppid: 1, comm: 'reader' },
  });
  const uid = fs.statSync(proc).uid;
  const rows = (hs: FileHolder[]) => hs.sort((a, b) => a.pid - b.pid).map((h) => [h.pid, h.ppid, h.name, h.uid === uid, h.fds.map((f) => `${f.fd}${f.access}`).join(',')]);
  const want = [
    [300, 200, 'bash', true, '1w,2w'],
    [301, 300, 'sleep', true, '2u'],
    [303, 1, 'reader', true, '1r'],
  ];
  assert.deepEqual(rows(procHolders(file, proc, targetOf(file).id)), want);
  assert.deepEqual(rows(procHolders(file, proc)), want, 'without an identity: by link text');
  // a link that names the path but is another file (swapped in) does not match by identity
  const swapped = fakeProc({ 400: { fds: { '1': [other, '0100001'] }, ppid: 1, comm: 'x' } });
  assert.deepEqual(procHolders(file, swapped, targetOf(file).id), []);
  const cmds = await commandLines([300, 301, 999], { platform: 'linux', psPaths: ['/nowhere/ps'], procRoot: proc });
  assert.deepEqual([...cmds], [
    [300, 'bash -c sleep 600'],
    [301, 'sleep 600'],
  ]);
  assert.deepEqual(procHolders(file, path.join(proc, 'missing')), []);
});

test('taskProcess: every pid in the sessions folder is protected, by its name and by the pid it records', () => {
  const config = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-cfg-'));
  assert.equal(sessionPids(config).size, 0, 'no sessions folder');
  const dir = path.join(config, 'sessions');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, '43991.json'), JSON.stringify({ pid: 43991, sessionId: SID }));
  fs.writeFileSync(path.join(dir, '500.json'), JSON.stringify({ pid: 501, sessionId: SID }));
  fs.writeFileSync(path.join(dir, '600.json'), '{not json');
  fs.writeFileSync(path.join(dir, '43991.abc.key'), 'secret');
  fs.writeFileSync(path.join(dir, 'x.json'), JSON.stringify({ pid: 7 }));
  assert.deepEqual([...sessionPids(config).keys()].sort((a, b) => a - b), [500, 501, 600, 43991]);
});

test('taskProcess: the output file is resolved with realpath and must stay a plain task output file of the user in claude-<uid>', () => {
  const { tmp, tasks, file } = outputFile();
  const t = targetOf(file);
  assert.equal(t.file, file);
  assert.equal(t.id.ino, String(fs.statSync(file, { bigint: true }).ino));
  // a link to the temp folder (as /tmp is on macOS) resolves to the real path
  const link = path.join(tmp, 'link');
  fs.symlinkSync(path.join(tmp, `claude-${myUid}`), link);
  assert.equal(targetOf(path.join(link, 'proj', SID, 'tasks', `${TASK}.output`)).file, file);
  const err = (p: string, taskId = TASK, uid = myUid) => (realOutputFile(p, SID, taskId, uid) as { error: string }).error;
  assert.match(err(file, TASK, myUid + 1), /unexpected place/, 'claude-<uid> must be the folder of this user');
  assert.match(err(path.join(tasks, 'bmissing1.output'), 'bmissing1'), /no longer exists/);
  // a task output that is a link elsewhere (as an agent's output is a link to its transcript)
  const elsewhere = path.join(tmp, 'transcript.jsonl');
  fs.writeFileSync(elsewhere, '');
  fs.symlinkSync(elsewhere, path.join(tasks, 'b7777777.output'));
  assert.match(err(path.join(tasks, 'b7777777.output'), 'b7777777'), /unexpected place/);
  // a hard link to another file of the user (a daemon's log)
  const log = path.join(tmp, 'daemon.log');
  fs.writeFileSync(log, '');
  fs.linkSync(log, path.join(tasks, 'b8888888.output'));
  assert.match(err(path.join(tasks, 'b8888888.output'), 'b8888888'), /hard links/);
  // not under claude-<uid>
  const plain = path.join(tmp, 'other', 'proj', SID, 'tasks');
  fs.mkdirSync(plain, { recursive: true });
  fs.writeFileSync(path.join(plain, `${TASK}.output`), '');
  assert.match(err(path.join(plain, `${TASK}.output`)), /unexpected place/);
});

test('taskProcess: lookupTaskWriters protects sessions, the extension host, its ancestors and its children, and fails closed', async () => {
  const { file } = outputFile();
  const target = targetOf(file);
  const config = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-cfg-'));
  fs.mkdirSync(path.join(config, 'sessions'));
  fs.writeFileSync(path.join(config, 'sessions', '700.json'), JSON.stringify({ pid: 700, sessionId: SID }));
  const lsofOut = withInode(['p500', 'R700', 'csh', `u${UID}`, 'f1', 'aw', 'p700', 'R100', 'cclaude', `u${UID}`, 'f1', 'aw', 'p150', 'R100', 'cchild', `u${UID}`, 'f2', 'aw', 'p160', 'R100', 'cnew', `u${UID}`, 'f2', 'aw', 'p100', 'R50', 'ccode', `u${UID}`, 'f1', 'aw', 'p50', 'R1', 'cvscode', `u${UID}`, 'f2', 'aw', ''].join('\n'), target.id.ino);
  // 160 started after the table was read: protected by the parent lsof reports
  const psParents = '  1 0\n 50 1\n100 50\n150 100\n700 100\n500 700\n';
  const runner: Runner = async (cmd, args) => (cmd.endsWith('lsof') ? res({ stdout: lsofOut }) : args[0] === '-A' ? res({ stdout: psParents }) : res({ code: 1 }));
  const ctx = { configDir: config, uid: UID, selfPid: 100, selfPpid: 50, run: runner, platform: 'darwin' as const, stat: rootTool };
  const r = await lookupTaskWriters(target, ctx);
  assert.equal(r.error, undefined);
  assert.deepEqual(r.writers.map((w) => w.pid), [500]);
  assert.deepEqual(Object.fromEntries(r.skipped.map((s) => [s.pid, s.reason])), {
    700: 'a Claude Code session (it is listed in the sessions folder)',
    150: 'a process the VS Code extension host started (such as Claude Code itself)',
    160: 'a process the VS Code extension host started (such as Claude Code itself)',
    100: 'the VS Code extension host (Workflow Lens itself)',
    50: 'an ancestor of the VS Code extension host',
  });
  // without the process table, nothing can be told apart: an error, no writers
  const noPs: Runner = async (cmd) => (cmd.endsWith('lsof') ? res({ stdout: lsofOut }) : res({ code: -1, missing: true }));
  const r2 = await lookupTaskWriters(target, { ...ctx, run: noPs });
  assert.deepEqual(r2.writers, []);
  assert.match(r2.error ?? '', /process table could not be read/);
  // lsof fails
  assert.match((await lookupTaskWriters(target, { ...ctx, run: async () => res({ code: 3 }) })).error ?? '', /lsof failed/);
  // the path now names another file (replaced since it was checked): refused before lsof runs
  let ran = false;
  const spy: Runner = async (cmd, args) => ((ran = true), runner(cmd, args));
  fs.writeFileSync(`${file}.new`, '');
  fs.renameSync(`${file}.new`, file);
  const r3 = await lookupTaskWriters(target, { ...ctx, run: spy });
  assert.match(r3.error ?? '', /changed since it was checked/);
  assert.ok(!ran);
});

test('taskProcess: signals go to the listed pids only; gone and refused ones are reported', () => {
  const sent: Array<[number, string]> = [];
  const kill = (pid: number, sig: NodeJS.Signals) => {
    if (pid === 3) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    if (pid === 4) throw Object.assign(new Error('nope'), { code: 'EPERM' });
    sent.push([pid, sig]);
  };
  const r = signalAll([2, 3, 4, 1, 0, -5], 'SIGTERM', kill);
  assert.deepEqual(sent, [[2, 'SIGTERM']]);
  assert.deepEqual(r, { sent: [2], gone: [3], failed: [{ pid: 4, error: 'EPERM' }, { pid: 1, error: 'refused' }, { pid: 0, error: 'refused' }, { pid: -5, error: 'refused' }] });
});


// ---------------------------------------------------------------- the kill flow

const w = (pid: number, name = `p${pid}`): TaskWriter => ({ pid, name, fds: ['1'] });
const found = (...pids: number[]): WriterLookup => ({ writers: pids.map((p) => w(p)), skipped: [] });

/** A scripted flow: lookups in order, confirmations in order, a fake clock and signal log. */
function script(lookups: WriterLookup[], answers: boolean[], o: { alive?: (pid: number) => boolean } = {}) {
  const log: string[] = [];
  const confirms: Array<{ message: string; detail: string; button: string }> = [];
  const deps: KillDeps = {
    lookup: async () => {
      const next = lookups.shift();
      assert.ok(next, 'no lookup left');
      log.push('lookup');
      return next;
    },
    commands: async (pids) => new Map(pids.map((p) => [p, `cmd-${p} [x](command:evil)`])),
    confirm: async (message, detail, button) => {
      confirms.push({ message, detail, button });
      log.push(`confirm ${button}`);
      return answers.shift() ?? false;
    },
    text: (s, max) => s.replace(/[[\]]/g, '').slice(0, max),
    signal: (pids, sig) => {
      log.push(`${sig} ${pids.join(',')}`);
      return { sent: [...pids], gone: [], failed: [] };
    },
    alive: o.alive ?? (() => false),
    sleep: async () => undefined,
    termWaitMs: 0,
    killWaitMs: 0,
  };
  return { deps, log, confirms };
}

test('killTaskProcesses: lists, confirms, looks up again and signals only processes found by both lookups', async () => {
  const s = script([found(500, 501), found(501, 502), found()], [true]);
  const out = await killTaskProcesses('background command "[run](command:x)" (b1)', true, s.deps);
  assert.deepEqual(s.log, ['lookup', 'confirm Send SIGTERM', 'lookup', 'SIGTERM 501', 'lookup']);
  assert.deepEqual(out, { kind: 'done', ended: [501], lingering: [], left: [], failed: [], sigkill: 'not-needed' });
  const c = s.confirms[0];
  assert.equal(c.message, 'Kill the 2 processes of the background command "run(command:x)" (b1)?');
  assert.match(c.detail, /^These processes write the command’s output file, so they are the command:\n\nPID 500: cmd-500 x\(command:evil\)\nPID 501: cmd-501 x\(command:evil\)\n\n/);
  assert.match(c.detail, /Stop asks it to end the command instead/);
});

test('killTaskProcesses: refusals, cancelling and lookups that fail before a signal send nothing', async () => {
  let s = script([{ writers: [], skipped: [{ pid: 43991, name: 'claude', reason: 'a Claude Code session' }] }], []);
  assert.deepEqual(await killTaskProcesses('t', false, s.deps), { kind: 'refused', reason: 'the task is not running or its process cannot be identified (left alone: PID 43991 (claude): a Claude Code session)' });
  s = script([{ writers: [], skipped: [], error: 'lsof is not installed' }], []);
  assert.deepEqual(await killTaskProcesses('t', false, s.deps), { kind: 'refused', reason: 'lsof is not installed' });
  s = script([found(...Array.from({ length: MAX_KILL + 1 }, (_, i) => 1000 + i))], []);
  assert.match(((await killTaskProcesses('t', false, s.deps)) as { reason: string }).reason, /more than the 64/);
  s = script([found(500)], [false]);
  assert.deepEqual(await killTaskProcesses('t', false, s.deps), { kind: 'cancelled' });
  s = script([found(500), { writers: [], skipped: [], error: 'its output file changed since it was checked' }], [true]);
  assert.deepEqual(await killTaskProcesses('t', false, s.deps), { kind: 'refused', reason: 'its output file changed since it was checked (nothing was sent)' });
  s = script([found(500), found(600)], [true]);
  assert.deepEqual(await killTaskProcesses('t', false, s.deps), { kind: 'already-ended' });
  for (const x of [script([found(500)], [false]), s]) assert.ok(!x.log.some((l) => l.startsWith('SIG')), x.log.join(' '));
});

test('killTaskProcesses: SIGKILL is offered for processes still writing, and sent only to those the next lookup finds', async () => {
  // still writing after SIGTERM; SIGKILL confirmed; the pre-SIGKILL lookup still finds 500 (not 501, which stopped writing)
  let s = script([found(500, 501), found(500, 501), found(500, 501), found(500), found()], [true, true]);
  let out = await killTaskProcesses('t', false, s.deps);
  assert.deepEqual(s.log, ['lookup', 'confirm Send SIGTERM', 'lookup', 'SIGTERM 500,501', 'lookup', 'confirm Send SIGKILL', 'lookup', 'SIGKILL 500', 'lookup']);
  assert.deepEqual(out, { kind: 'done', ended: [500, 501], lingering: [], left: [], failed: [], sigkill: 'sent' });
  assert.match(s.confirms[1].message, /^2 processes of the t are still running after SIGTERM\. Send SIGKILL\?$/);
  // declined
  s = script([found(500), found(500), found(500)], [true, false]);
  out = await killTaskProcesses('t', false, s.deps);
  assert.deepEqual(out, { kind: 'done', ended: [], lingering: [], left: [500], failed: [], sigkill: 'declined' });
  // the pre-SIGKILL lookup fails: not sent
  s = script([found(500), found(500), found(500), { writers: [], skipped: [], error: 'lsof did not answer in time' }], [true, true]);
  out = await killTaskProcesses('t', false, s.deps);
  assert.deepEqual(out, { kind: 'done', ended: [], lingering: [], left: [500], failed: [], sigkill: 'not-sent', note: 'lsof did not answer in time' });
  assert.ok(!s.log.includes('SIGKILL 500'));
  // a process that no longer writes the file but still exists is reported apart
  s = script([found(500, 501), found(500, 501), found()], [true], { alive: (p) => p === 501 });
  out = await killTaskProcesses('t', false, s.deps);
  assert.deepEqual(out, { kind: 'done', ended: [500], lingering: [501], left: [], failed: [], sigkill: 'not-needed' });
  // a lookup that fails after SIGTERM: the report falls back to "does it still exist"
  s = script([found(500, 501), found(500, 501), { writers: [], skipped: [], error: 'x' }], [true, false], { alive: (p) => p === 501 });
  out = await killTaskProcesses('t', false, s.deps);
  assert.deepEqual(out, { kind: 'done', ended: [500], lingering: [], left: [501], failed: [], sigkill: 'declined' });
});

test('killTaskProcesses: the confirmation lists every process, the first twelve with their command line', async () => {
  const pids = Array.from({ length: 14 }, (_, i) => 2000 + i);
  const s = script([found(...pids)], [false]);
  await killTaskProcesses('t', false, s.deps);
  const lines = s.confirms[0].detail.split('\n');
  assert.equal(lines.filter((l) => /^PID \d+: cmd-/.test(l)).length, 12);
  assert.ok(lines.includes('Also: PID 2012 (p2012), PID 2013 (p2013)'), s.confirms[0].detail);
});

const canLookUp = process.platform === 'linux' || (process.platform !== 'win32' && !!systemTool(LSOF_PATHS));

test('taskProcess: end to end, the process writing a task output file is found and ended', { skip: !canLookUp && 'no lsof' }, async () => {
  const { file } = outputFile('b1e2e3e4e');
  const fd = fs.openSync(file, 'w');
  const child = spawn('/bin/sleep', ['30'], { stdio: ['ignore', fd, fd] });
  fs.closeSync(fd);
  try {
    await new Promise((r) => setTimeout(r, 300));
    const target = targetOf(file, 'b1e2e3e4e');
    const config = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-cfg-'));
    // the real lsof; ps too, unless a sandbox refuses it (then a table with just this process tree)
    const run: Runner = async (cmd, args, opts) => {
      const r = await realRun(cmd, args, opts);
      return cmd.endsWith('/ps') && args[0] === '-A' && r.code !== 0 ? res({ stdout: `${child.pid} ${process.pid}\n` }) : r;
    };
    // selfPid: not this test process, whose children are protected like the extension host's
    const ctx = { configDir: config, uid: myUid, selfPid: 2 ** 31 - 2, run };
    const r = await lookupTaskWriters(target, ctx);
    assert.equal(r.error, undefined);
    assert.deepEqual(r.writers.map((x) => x.pid), [child.pid]);
    const exited = new Promise((resolve) => child.once('exit', (_code, sig) => resolve(sig)));
    assert.deepEqual(signalAll(stillWriting(r.writers, (await lookupTaskWriters(target, ctx)).writers).map((x) => x.pid), 'SIGTERM').sent, [child.pid]);
    assert.equal(await exited, 'SIGTERM');
    assert.deepEqual((await lookupTaskWriters(target, ctx)).writers, []);
  } finally {
    child.kill('SIGKILL');
  }
});
