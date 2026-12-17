import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import {
  SessionsMonitor,
  TranscriptState,
  checkResumeDir,
  checkTranscriptPath,
  detectWaiting,
  findExecutable,
  isInsideDir,
  parseSessionFile,
  resumeCwd,
  stateOf,
  toolDetail,
  type PendingTool,
} from '../src/data/liveSessions';
import { claimFile, claimOnce, pruneClaims } from '../src/data/claims';
import { liveSessions, sameStart } from '../src/data/live';
import { projectSlug } from '../src/data/store';
import { compareSessions, contextWindowOf, noLinks, parseSessionAction, resumeCommand, waitKindOf, waitText, type LiveSessionView } from '../src/shared/sessions';

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wflens-live-')));
const SID = '11111111-2222-4333-8444-555555555555';
const SID2 = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const iso = (t: number) => new Date(t).toISOString();
const line = (o: unknown) => `${JSON.stringify(o)}\n`;

const assistant = (at: number, content: unknown[], extra: Record<string, unknown> = {}) => ({
  type: 'assistant',
  timestamp: iso(at),
  isSidechain: false,
  requestedModel: 'claude-opus-5-5[1m]',
  effort: 'high',
  cwd: '/work/app',
  version: '2.1.341',
  entrypoint: 'cli',
  message: { model: 'claude-opus-5-5', id: `msg_${at}`, role: 'assistant', content, usage: { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 90, output_tokens: 5 } },
  ...extra,
});
const toolUse = (id: string, name: string, input: unknown = {}) => ({ type: 'tool_use', id, name, input });
const toolResult = (at: number, id: string) => ({ type: 'user', timestamp: iso(at), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });

// ---------------------------------------------------------------- the session file

test('parseSessionFile validates the pid, the session id and the folder, and cleans text', () => {
  const ok = parseSessionFile({ pid: 4242, sessionId: SID, cwd: '/work/app', name: 'fix\u0007the\nbug', status: 'idle', statusUpdatedAt: 1000, kind: 'interactive', entrypoint: 'cli', extra: 1 });
  assert.deepEqual(ok, {
    pid: 4242,
    sessionId: SID,
    cwd: '/work/app',
    name: 'fix the bug',
    nameSource: undefined,
    kind: 'interactive',
    entrypoint: 'cli',
    version: undefined,
    status: 'idle',
    statusUpdatedAt: 1000,
    updatedAt: undefined,
    startedAt: undefined,
  });
  assert.equal(parseSessionFile({ pid: 0, sessionId: SID }), undefined);
  assert.equal(parseSessionFile({ pid: 1.5, sessionId: SID }), undefined);
  assert.equal(parseSessionFile({ pid: 12, sessionId: '../etc' }), undefined);
  assert.equal(parseSessionFile(null), undefined);
  assert.equal(parseSessionFile({ pid: 12, sessionId: SID, cwd: 'relative/dir' })?.cwd, undefined);
  assert.equal(parseSessionFile({ pid: 12, sessionId: SID, cwd: '/work/app\nIn: /elsewhere' })?.cwd, undefined);
  assert.equal(parseSessionFile({ pid: 12, sessionId: SID, statusUpdatedAt: 'soon' })?.statusUpdatedAt, undefined);
  assert.equal(parseSessionFile({ pid: 12, sessionId: SID, status: 'x'.repeat(100) })?.status?.length, 20);
});

test('toolDetail never shows a command or file contents', () => {
  assert.equal(toolDetail('Bash', { command: 'curl -H "Authorization: Bearer secret" x', description: 'Fetch the page' }), 'Fetch the page');
  assert.equal(toolDetail('Bash', { command: 'rm -rf /' }), undefined);
  assert.equal(toolDetail('Write', { file_path: '/a/b/secrets.env', content: 'TOKEN=1' }), 'secrets.env');
  assert.equal(toolDetail('WebFetch', { url: 'https://user:pw@example.com/path?q=1' }), 'example.com');
  assert.equal(toolDetail('WebFetch', { url: 'not a url' }), undefined);
  assert.equal(toolDetail('AskUserQuestion', { questions: [{ question: 'Which\ndatabase?' }] }), 'Which database?');
  assert.equal(toolDetail('mcp__x__y', { token: 'abc' }), undefined);
  assert.equal(toolDetail('Read', null), undefined);
});

// ---------------------------------------------------------------- the transcript

test('TranscriptState folds the main conversation: title, model, effort, context, mode, compactions, pending calls', () => {
  const s = new TranscriptState();
  const t0 = Date.parse('2026-12-01T10:00:00Z');
  s.ingest({ type: 'ai-title', aiTitle: 'Fix the login bug' });
  s.ingest({ type: 'user', timestamp: iso(t0), permissionMode: 'acceptEdits', message: { role: 'user', content: 'please fix it' } });
  s.ingest(assistant(t0 + 1000, [toolUse('t1', 'Bash', { command: 'make', description: 'Build' }), toolUse('t2', 'Read', { file_path: '/x/y.ts' })]));
  assert.equal(s.title, 'Fix the login bug');
  assert.equal(s.model, 'claude-opus-5-5');
  assert.equal(s.requestedModel, 'claude-opus-5-5[1m]');
  assert.equal(s.effort, 'high');
  assert.equal(s.permissionMode, 'acceptEdits');
  assert.equal(s.contextTokens, 1100);
  assert.deepEqual(s.cwds, ['/work/app']);
  assert.deepEqual(
    s.pendingTools().map((p) => [p.name, p.detail]),
    [
      ['Bash', 'Build'],
      ['Read', 'y.ts'],
    ],
  );
  s.ingest(toolResult(t0 + 2000, 't1'));
  assert.deepEqual(
    s.pendingTools().map((p) => p.id),
    ['t2'],
  );
  // Sidechain records (a forked agent's) do not touch the main conversation.
  s.ingest({ ...assistant(t0 + 2500, [toolUse('t9', 'Bash')]), isSidechain: true });
  assert.equal(s.pending.has('t9'), false);
  s.ingest({ type: 'system', subtype: 'compact_boundary', timestamp: iso(t0 + 3000) });
  assert.equal(s.lastCompactAt, t0 + 3000);
  // The turn ends: nothing is pending any more.
  s.ingest({ type: 'system', subtype: 'stop_hook_summary', timestamp: iso(t0 + 4000) });
  assert.equal(s.pending.size, 0);
  // An interrupted call: a new (non-meta) prompt clears it too.
  s.ingest(assistant(t0 + 5000, [toolUse('t3', 'Edit', { file_path: '/x/z.ts' })]));
  s.ingest({ type: 'user', timestamp: iso(t0 + 6000), isMeta: true, message: { role: 'user', content: [{ type: 'text', text: 'meta' }] } });
  assert.equal(s.pending.size, 1);
  s.ingest({ type: 'user', timestamp: iso(t0 + 7000), message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } });
  assert.equal(s.pending.size, 0);
  assert.equal(s.lastAt, t0 + 7000);
});

// ---------------------------------------------------------------- waiting

const pend = (name: string, at: number, id = `id-${name}`, detail?: string): PendingTool => ({ id, name, at, detail });

test('detectWaiting: busy and shell never wait, whatever is pending', () => {
  assert.equal(detectWaiting({ status: 'busy', statusUpdatedAt: 100 }, [pend('AskUserQuestion', 50)], 1000), undefined);
  assert.equal(detectWaiting({ status: 'shell', statusUpdatedAt: 100 }, [pend('Bash', 50)], 1000), undefined);
});

test('detectWaiting: status "waiting" is authoritative; the pending call says for what', () => {
  assert.deepEqual(detectWaiting({ status: 'waiting', statusUpdatedAt: 500 }, [], 1000), { kind: 'input', tool: undefined, detail: undefined, since: 500, episode: 'status:500' });
  const w = detectWaiting({ status: 'waiting', statusUpdatedAt: 520 }, [pend('Bash', 400, 'b1', 'Build')], 1000)!;
  assert.equal(w.kind, 'permission');
  assert.equal(w.detail, 'Build');
  assert.equal(w.since, 520);
  assert.equal(w.episode, 'tool:b1@520');
  assert.equal(w.inferred, undefined);
  assert.equal(detectWaiting({ status: 'waiting', statusUpdatedAt: 520 }, [pend('ExitPlanMode', 400)], 1000)!.kind, 'plan');
});

test('detectWaiting: idle with a call made before the status was written is an inferred wait; idle alone is not', () => {
  assert.equal(detectWaiting({ status: 'idle', statusUpdatedAt: 900 }, [], 1000), undefined);
  const w = detectWaiting({ status: 'idle', statusUpdatedAt: 900 }, [pend('AskUserQuestion', 880, 'q1', 'Which one?')], 1000)!;
  assert.deepEqual(w, { kind: 'question', tool: 'AskUserQuestion', detail: 'Which one?', since: 880, episode: 'tool:q1@900', inferred: true });
  // The status predates the call by more than the slack: it says nothing about it.
  assert.equal(detectWaiting({ status: 'idle', statusUpdatedAt: 1000 }, [pend('Bash', 5000)], 6000), undefined);
});

test('detectWaiting: calls older than the process (before a resume) never count', () => {
  const file = { status: 'idle', statusUpdatedAt: 10_000, startedAt: 9_000 };
  assert.equal(detectWaiting(file, [pend('AskUserQuestion', 2_000)], 11_000), undefined);
  assert.ok(detectWaiting(file, [pend('AskUserQuestion', 9_500)], 11_000));
});

test('detectWaiting: without a status only AskUserQuestion / ExitPlanMode wait; unknown statuses must read like a wait', () => {
  assert.equal(detectWaiting({}, [pend('Bash', 100)], 1000), undefined);
  assert.equal(detectWaiting({}, [pend('ExitPlanMode', 100)], 1000)!.kind, 'plan');
  assert.equal(detectWaiting({ status: 'awaiting_permission', statusUpdatedAt: 300 }, [], 1000)!.since, 300);
  assert.equal(detectWaiting({ status: 'compacting', statusUpdatedAt: 300 }, [pend('Bash', 100)], 1000), undefined);
});

test('stateOf maps known statuses and leaves the rest unknown', () => {
  assert.equal(stateOf('busy'), 'busy');
  assert.equal(stateOf('waiting'), 'waiting');
  assert.equal(stateOf('weird'), 'unknown');
  assert.equal(stateOf(undefined), 'unknown');
});

// ---------------------------------------------------------------- the monitor

function setup() {
  const root = tmp();
  const configDir = path.join(root, 'claude');
  const projectsDir = path.join(configDir, 'projects');
  const work = path.join(root, 'work', 'my-app');
  fs.mkdirSync(path.join(configDir, 'sessions'), { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  const projectDir = path.join(projectsDir, projectSlug(work));
  fs.mkdirSync(projectDir, { recursive: true });
  const transcript = path.join(projectDir, `${SID}.jsonl`);
  const sessionFile = path.join(configDir, 'sessions', '4242.json');
  const writeStatus = (status: string, at: number) =>
    fs.writeFileSync(sessionFile, JSON.stringify({ pid: 4242, sessionId: SID, cwd: work, name: 'derived-name', kind: 'interactive', entrypoint: 'claude-vscode', version: '2.1.341', status, statusUpdatedAt: at, startedAt: 1000 }));
  return { root, configDir, projectsDir, work, projectDir, transcript, sessionFile, writeStatus };
}

test('SessionsMonitor: an open session, its transcript facts, and a wait that starts and ends', () => {
  const e = setup();
  const t0 = Date.now() - 60_000;
  fs.writeFileSync(
    e.transcript,
    line({ type: 'ai-title', aiTitle: 'Ship the feature' }) +
      line({ type: 'user', timestamp: iso(t0), permissionMode: 'plan', cwd: e.work, message: { role: 'user', content: 'go' } }) +
      line(assistant(t0 + 1000, [toolUse('q1', 'AskUserQuestion', { questions: [{ question: 'Which API?' }] })], { cwd: e.work })),
  );
  e.writeStatus('idle', t0 + 1500);
  let alive = true;
  const m = new SessionsMonitor({ configDir: e.configDir, projectsDir: e.projectsDir, live: { probe: () => alive, bootAt: 0 } });
  assert.equal(m.poll(), true);
  let [v] = m.liveViews();
  assert.equal(v.sessionId, SID);
  assert.equal(v.title, 'Ship the feature');
  assert.equal(v.project, projectSlug(e.work));
  assert.equal(v.projectLabel, 'my-app');
  assert.equal(v.state, 'waiting');
  assert.equal(v.waiting?.kind, 'question');
  assert.equal(v.waiting?.detail, 'Which API?');
  assert.equal(v.waiting?.inferred, true);
  assert.equal(v.permissionMode, 'plan');
  assert.equal(v.model, 'claude-opus-5-5');
  assert.equal(v.contextWindow, 1_000_000);
  assert.equal(v.entrypoint, 'claude-vscode');
  assert.equal(m.transcriptPath(SID), e.transcript);
  assert.equal(m.isLive(SID), true);
  assert.equal(m.poll(), false, 'nothing changed');

  // The user answers; the turn goes on (busy), then ends (idle with nothing pending).
  fs.appendFileSync(e.transcript, line(toolResult(t0 + 5000, 'q1')));
  e.writeStatus('busy', t0 + 5000);
  assert.equal(m.poll(), true);
  [v] = m.liveViews();
  assert.equal(v.state, 'busy');
  assert.equal(v.waiting, undefined);
  e.writeStatus('idle', t0 + 9000);
  m.poll();
  assert.equal(m.liveViews()[0].state, 'idle');

  // The process exits: the session is no longer open and shows up as recently closed.
  alive = false;
  assert.equal(m.poll(), true);
  assert.deepEqual(m.liveViews(), []);
  const { views } = m.closedViews();
  assert.equal(views.length, 1);
  assert.equal(views[0].state, 'closed');
  assert.equal(views[0].title, 'Ship the feature');
  assert.equal(views[0].cwd, e.work);
  assert.equal(m.transcriptPath(SID), e.transcript);
});

test('SessionsMonitor: a dead pid is not open; a session file that is being rewritten keeps the last state', () => {
  const e = setup();
  e.writeStatus('busy', Date.now());
  const dead = new SessionsMonitor({ configDir: e.configDir, projectsDir: e.projectsDir, live: { probe: () => false, bootAt: 0 } });
  dead.poll();
  assert.deepEqual(dead.liveViews(), []);
  const m = new SessionsMonitor({ configDir: e.configDir, projectsDir: e.projectsDir, live: { probe: () => true, bootAt: 0 } });
  m.poll();
  assert.equal(m.liveViews()[0].state, 'busy');
  assert.equal(m.liveViews()[0].title, 'derived-name', 'no transcript yet: the name from the session file');
  // Caught mid-write: the session stays, with its last known state, for a few polls.
  fs.writeFileSync(e.sessionFile, '{"pid": 4242, "sessionId": "');
  m.poll();
  assert.equal(m.liveViews()[0]?.state, 'busy');
  e.writeStatus('idle', Date.now());
  m.poll();
  assert.equal(m.liveViews()[0].state, 'idle');
  // A file that stays broken is dropped after a few polls; a removed one at once.
  fs.writeFileSync(e.sessionFile, 'not json');
  for (let i = 0; i < 3; i++) m.poll();
  assert.equal(m.liveViews().length, 1);
  m.poll();
  assert.equal(m.liveViews().length, 0);
  e.writeStatus('idle', Date.now());
  m.poll();
  assert.equal(m.liveViews().length, 1);
  fs.rmSync(e.sessionFile);
  m.poll();
  assert.equal(m.liveViews().length, 0);
});

test('SessionsMonitor.closedViews lists only recent transcripts that no process has open', () => {
  const e = setup();
  fs.writeFileSync(path.join(e.projectDir, `${SID2}.jsonl`), line({ type: 'ai-title', aiTitle: 'Old one' }));
  const old = Date.now() / 1000 - 30 * 86400;
  fs.utimesSync(path.join(e.projectDir, `${SID2}.jsonl`), old, old);
  fs.writeFileSync(e.transcript, line({ type: 'ai-title', aiTitle: 'Recent' }));
  fs.writeFileSync(path.join(e.projectDir, 'notes.jsonl'), '{}\n');
  const m = new SessionsMonitor({ configDir: e.configDir, projectsDir: e.projectsDir, live: { probe: () => false, bootAt: 0 } });
  m.poll();
  const { views } = m.closedViews(7);
  assert.deepEqual(
    views.map((v) => v.title),
    ['Recent'],
  );
});

// ---------------------------------------------------------------- action safety checks

test('checkTranscriptPath accepts only <sessionId>.jsonl directly in a project folder (no symlink escape)', () => {
  const e = setup();
  fs.writeFileSync(e.transcript, '{}\n');
  assert.equal(checkTranscriptPath(e.projectsDir, e.transcript, SID), e.transcript);
  assert.equal(checkTranscriptPath(e.projectsDir, e.transcript, SID2), undefined, 'another session id');
  assert.equal(checkTranscriptPath(e.projectsDir, undefined, SID), undefined);
  // A symbolic link inside the projects folder pointing outside it.
  const outside = path.join(e.root, `${SID2}.jsonl`);
  fs.writeFileSync(outside, '{}\n');
  const link = path.join(e.projectDir, `${SID2}.jsonl`);
  fs.symlinkSync(outside, link);
  assert.equal(checkTranscriptPath(e.projectsDir, link, SID2), undefined);
  // Deeper than a project folder (an agent's transcript has another name anyway).
  const deep = path.join(e.projectDir, SID, 'x', `${SID}.jsonl`);
  fs.mkdirSync(path.dirname(deep), { recursive: true });
  fs.writeFileSync(deep, '{}\n');
  assert.equal(checkTranscriptPath(e.projectsDir, deep, SID), undefined);
  // A path that climbs out with '..'.
  assert.equal(checkTranscriptPath(e.projectsDir, path.join(e.projectDir, '..', '..', '..', `${SID2}.jsonl`), SID2), undefined);
});

test('checkResumeDir wants an existing absolute directory', () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'f'), '');
  assert.equal(checkResumeDir(root), root);
  assert.equal(checkResumeDir(path.join(root, 'f')), undefined);
  assert.equal(checkResumeDir(path.join(root, 'missing')), undefined);
  assert.equal(checkResumeDir('relative'), undefined);
  assert.equal(checkResumeDir(`${root}\0x`), undefined);
  assert.equal(checkResumeDir(`${root}\nIn: /tmp`), undefined);
  // A symbolic link resolves to the real folder (which the confirmation shows).
  fs.mkdirSync(path.join(root, 'real'));
  fs.symlinkSync(path.join(root, 'real'), path.join(root, 'link'));
  assert.equal(checkResumeDir(path.join(root, 'link')), path.join(root, 'real'));
  assert.equal(checkResumeDir(undefined), undefined);
});

test('isInsideDir compares whole path segments', () => {
  assert.equal(isInsideDir('/a/b', '/a/b'), true);
  assert.equal(isInsideDir('/a/b', '/a/b/c/d'), true);
  assert.equal(isInsideDir('/a/b', '/a/bc'), false);
  assert.equal(isInsideDir('/a/b', '/a/b/../c'), false);
  assert.equal(isInsideDir('/a/b/', '/a/b/c'), true);
});

test('resumeCwd wants a folder of the transcript\'s project', () => {
  assert.equal(resumeCwd(['/w/app', '/w/app/sub'], projectSlug('/w/app')), '/w/app');
  assert.equal(resumeCwd(['/w/app', '/w/other'], 'unrelated'), undefined);
  assert.equal(resumeCwd([], 'x'), undefined);
});

test('findExecutable uses only absolute PATH entries outside the folder the terminal starts in', () => {
  const root = tmp();
  const bin = path.join(root, 'bin');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(repo, 'node_modules', '.bin'), { recursive: true });
  const planted = path.join(repo, 'node_modules', '.bin', 'claude');
  fs.writeFileSync(planted, '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(path.join(repo, 'claude'), '#!/bin/sh\n', { mode: 0o755 });
  // Only the planted copies: relative entries and entries inside the folder are skipped.
  assert.equal(findExecutable('claude', ['node_modules/.bin', '.', path.join(repo, 'node_modules', '.bin')].join(':'), repo, 'linux'), undefined);
  const real = path.join(bin, 'claude');
  fs.writeFileSync(real, '#!/bin/sh\n', { mode: 0o644 });
  assert.equal(findExecutable('claude', `node_modules/.bin:${bin}`, repo, 'linux'), undefined, 'not executable');
  fs.chmodSync(real, 0o755);
  assert.equal(findExecutable('claude', `node_modules/.bin:${path.join(repo, 'node_modules', '.bin')}:${bin}`, repo, 'linux'), real);
  assert.equal(findExecutable('claude', undefined, repo, 'linux'), undefined);
  assert.equal(findExecutable('../claude', bin, repo, 'linux'), undefined);
  // Windows: PATHEXT extensions, ';' separators.
  fs.writeFileSync(path.join(bin, 'claude.cmd'), '');
  assert.equal(findExecutable('claude', `${bin}`, repo, 'win32', '.EXE;.CMD')?.toLowerCase(), path.join(bin, 'claude.cmd').toLowerCase());
});

test('noLinks keeps transcript text from becoming links in notifications', () => {
  assert.equal(noLinks('[Approve](command:workbench.action.reloadWindow)'), 'Approve(command:workbench.action.reloadWindow)');
  assert.equal(noLinks('line\none\u0007'), 'lineone');
  assert.equal(noLinks(undefined), '');
});

// ---------------------------------------------------------------- shared helpers

test('parseSessionAction validates the action and the session id', () => {
  assert.deepEqual(parseSessionAction({ type: 'sessionAction', action: 'resume', sessionId: SID }), { action: 'resume', sessionId: SID });
  assert.equal(parseSessionAction({ action: 'delete', sessionId: SID }), undefined);
  assert.equal(parseSessionAction({ action: 'resume', sessionId: `${SID}; rm -rf ~` }), undefined);
  assert.equal(parseSessionAction({ action: 'resume', sessionId: SID2.toUpperCase() }), undefined);
  assert.equal(parseSessionAction('resume'), undefined);
  assert.equal(resumeCommand(SID), `claude --resume ${SID}`);
});

test('wait labels and kinds', () => {
  assert.equal(waitKindOf('AskUserQuestion'), 'question');
  assert.equal(waitKindOf('ExitPlanMode'), 'plan');
  assert.equal(waitKindOf('Bash'), 'permission');
  assert.equal(waitKindOf(undefined), 'input');
  assert.equal(waitText({ kind: 'permission', tool: 'Bash' }), 'permission for Bash');
  assert.equal(waitText({ kind: 'permission', tool: 'Agent' }), 'permission (in an agent)');
  assert.equal(waitText({ kind: 'question', tool: 'AskUserQuestion' }), 'an answer');
  assert.equal(waitText({ kind: 'plan' }), 'plan approval');
});

test('contextWindowOf: [1m] means 1M; current models 1M; older ones 200K', () => {
  assert.equal(contextWindowOf('claude-sonnet-4-5', 'claude-sonnet-4-5[1m]'), 1_000_000);
  assert.equal(contextWindowOf('claude-opus-5-5'), 1_000_000);
  assert.equal(contextWindowOf('claude-haiku-4-5-20251001'), 200_000);
  assert.equal(contextWindowOf(undefined, undefined), undefined);
});

test('contextWindowOf: bare aliases map through the same table; the concrete model wins', () => {
  for (const alias of ['opus', 'sonnet', 'haiku', 'fable', 'opusplan', 'Opus']) {
    assert.equal(contextWindowOf(undefined, alias), 1_000_000, alias);
    assert.equal(contextWindowOf(undefined, `${alias}[1m]`), 1_000_000, `${alias}[1m]`);
  }
  // What Claude Code records: a concrete requestedModel and message.model.
  assert.equal(contextWindowOf('claude-sonnet-5-5', 'claude-sonnet-5-5[1m]'), 1_000_000);
  assert.equal(contextWindowOf('claude-haiku-5-5', 'claude-haiku-5-5'), 1_000_000);
  // The answering model wins over the requested alias or id.
  assert.equal(contextWindowOf('claude-haiku-4-5-20251001', 'haiku'), 200_000);
  assert.equal(contextWindowOf('claude-opus-4-5', 'claude-opus-5-5'), 200_000);
  assert.equal(contextWindowOf('claude-opus-5-5', 'default'), 1_000_000);
  // An alias stands in when the model is missing or is a gateway's own name.
  assert.equal(contextWindowOf('my-gateway-model', 'sonnet'), 1_000_000);
  assert.equal(contextWindowOf('<synthetic>', 'opus'), 1_000_000);
  // Provider ids, releases newer than the table, older and unknown models.
  assert.equal(contextWindowOf('us.anthropic.claude-opus-5-5-v1:0'), 1_000_000);
  assert.equal(contextWindowOf('claude-sonnet-4-6@20260101'), 1_000_000);
  assert.equal(contextWindowOf('claude-opus-6'), 1_000_000);
  assert.equal(contextWindowOf('claude-3-5-sonnet-20241022'), 200_000);
  assert.equal(contextWindowOf('my-gateway-model'), 200_000);
  assert.equal(contextWindowOf(undefined, 'default'), undefined);
  assert.equal(contextWindowOf('', ''), undefined);
});

test('compareSessions: waiting first, then busy, then the rest; recent first', () => {
  const s = (id: string, state: LiveSessionView['state'], lastActivity: number): LiveSessionView => ({ sessionId: id, live: true, title: id, project: 'p', projectLabel: 'p', state, lastActivity });
  const sorted = [s('idle-new', 'idle', 9), s('busy', 'busy', 1), s('wait-old', 'waiting', 2), s('wait-new', 'waiting', 5), s('idle-old', 'idle', 3)].sort(compareSessions);
  assert.deepEqual(
    sorted.map((x) => x.sessionId),
    ['wait-new', 'wait-old', 'busy', 'idle-new', 'idle-old'],
  );
});

// ---------------------------------------------------------------- review fixes

test('detectWaiting: each prompt inside one long call is its own episode, about the oldest pending call', () => {
  // A foreground Agent call stays pending while the agent asks for several permissions.
  const pending = [pend('Agent', 100, 'a1', 'Review'), pend('Bash', 300, 'b1', 'Build')];
  const first = detectWaiting({ status: 'waiting', statusUpdatedAt: 400 }, pending, 1000)!;
  assert.equal(first.tool, 'Agent');
  assert.equal(first.detail, 'Review');
  assert.equal(first.episode, 'tool:a1@400');
  const second = detectWaiting({ status: 'waiting', statusUpdatedAt: 900 }, pending, 1000)!;
  assert.equal(second.episode, 'tool:a1@900');
  assert.notEqual(first.episode, second.episode);
  // Inferred from idle: the latest call dates the status check; the oldest is reported.
  const idle = detectWaiting({ status: 'idle', statusUpdatedAt: 310 }, pending, 1000)!;
  assert.equal(idle.tool, 'Agent');
  assert.equal(idle.episode, 'tool:a1@310');
  // Without a status: the oldest question or plan.
  assert.equal(detectWaiting({}, [pend('Bash', 50), pend('AskUserQuestion', 60, 'q1'), pend('ExitPlanMode', 70, 'p1')], 1000)!.episode, 'tool:q1@60');
});

test('detectWaiting: a wait the file does not date keeps one start (first seen, else the file time)', () => {
  const a = detectWaiting({ status: 'waiting' }, [], 5000, 4000)!;
  const b = detectWaiting({ status: 'waiting' }, [], 9000, 4000)!;
  assert.equal(a.since, 4000);
  assert.equal(a.episode, b.episode);
  assert.equal(detectWaiting({ status: 'waiting', updatedAt: 3000 }, [], 9000)!.since, 3000);
  // A pending call without a time: first seen.
  assert.equal(detectWaiting({ status: 'waiting' }, [pend('Bash', 0, 'b0')], 9000, 4000)!.episode, 'tool:b0@4000');
});

test('SessionsMonitor: an undated wait has the same start and episode on every poll', () => {
  const e = setup();
  fs.writeFileSync(e.sessionFile, JSON.stringify({ pid: 4242, sessionId: SID, cwd: e.work, status: 'waiting' }));
  let t = 1_000_000;
  const m = new SessionsMonitor({ configDir: e.configDir, projectsDir: e.projectsDir, live: { probe: () => true, bootAt: 0 }, now: () => t });
  m.poll();
  const first = m.liveViews()[0].waiting!;
  t += 3000;
  m.poll();
  const second = m.liveViews()[0].waiting!;
  assert.equal(first.since, 1_000_000);
  assert.equal(second.since, first.since);
  assert.equal(second.episode, first.episode);
  // The status changes and comes back: a new wait.
  fs.writeFileSync(e.sessionFile, JSON.stringify({ pid: 4242, sessionId: SID, cwd: e.work, status: 'busy' }));
  t += 3000;
  m.poll();
  fs.writeFileSync(e.sessionFile, JSON.stringify({ pid: 4242, sessionId: SID, cwd: e.work, status: 'waiting' }));
  t += 3000;
  m.poll();
  assert.equal(m.liveViews()[0].waiting!.since, t);
});

test('SessionsMonitor: a first tail read is charged for the bytes it read, not the file size', () => {
  const e = setup();
  const pad = 'p'.repeat(1000);
  const ids = ['11111111-0000-4000-8000-000000000001', '11111111-0000-4000-8000-000000000002', '11111111-0000-4000-8000-000000000003'];
  ids.forEach((id, i) => {
    const pid = 5000 + i;
    fs.writeFileSync(path.join(e.configDir, 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId: id, cwd: e.work, status: 'idle' }));
    const body = Array.from({ length: 3000 }, () => line({ type: 'user', timestamp: iso(1000), pad })).join('');
    fs.writeFileSync(path.join(e.projectDir, `${id}.jsonl`), body + line({ type: 'ai-title', aiTitle: `Title ${i}` }));
  });
  // 3 MB each, 256 KB read from each: one 1 MB budget covers all three.
  const m = new SessionsMonitor({ configDir: e.configDir, projectsDir: e.projectsDir, tailBytes: 256 * 1024, live: { probe: () => true, bootAt: 0 } });
  m.poll(1024 * 1024);
  assert.deepEqual(
    m
      .liveViews()
      .map((v) => v.title)
      .sort(),
    ['Title 0', 'Title 1', 'Title 2'],
  );
});

test('text from transcripts and session files loses bidirectional formatting characters', () => {
  assert.equal(parseSessionFile({ pid: 12, sessionId: SID, name: 'abc‮def⁦x⁩' })?.name, 'abcdefx');
  assert.equal(parseSessionFile({ pid: 12, sessionId: SID, cwd: '/work/‮ppa' })?.cwd, undefined);
  assert.equal(noLinks('a‮b⁧c‏d'), 'abcd');
  const s = new TranscriptState();
  s.ingest({ type: 'ai-title', aiTitle: 'Fix ‮gol.exe' });
  assert.equal(s.title, 'Fix gol.exe');
});

test('liveSessions: a pid of ours does not keep a file from before the boot, or one whose process started at another time', () => {
  const root = tmp();
  const dir = path.join(root, 'sessions');
  fs.mkdirSync(dir);
  const now = Date.now();
  const bootAt = now - 3600e3;
  const ids = ['bbbbbbbb-0000-4000-8000-00000000000a', 'bbbbbbbb-0000-4000-8000-00000000000b', 'bbbbbbbb-0000-4000-8000-00000000000c', 'bbbbbbbb-0000-4000-8000-00000000000d', 'bbbbbbbb-0000-4000-8000-00000000000e'];
  const put = (pid: number, sessionId: string, extra: object, mtime: number) => {
    const f = path.join(dir, `${pid}.json`);
    fs.writeFileSync(f, JSON.stringify({ pid, sessionId, ...extra }));
    fs.utimesSync(f, new Date(mtime), new Date(mtime));
  };
  put(201, ids[0], { startedAt: now - 600e3 }, now - 60e3); // a session of this boot
  put(202, ids[1], { startedAt: now - 2 * 86400e3, updatedAt: now - 2 * 86400e3 }, now - 2 * 86400e3); // crash, reboot, pid reused
  put(203, ids[2], { startedAt: now - 600e3, procStart: 'Thu Dec 10 09:00:00 2026' }, now - 60e3); // same process
  put(204, ids[3], { startedAt: now - 600e3, procStart: 'Thu Dec 10 09:00:00 2026' }, now - 60e3); // reused by a later process
  put(205, ids[4], { startedAt: now - 600e3, procStart: 'Thu Dec 10 09:00:00 2026' }, now - 60e3); // start unknown
  const starts: Record<number, string | undefined> = { 203: 'Thu Dec 10 09:00:00 2026', 204: 'Thu Dec 10 09:47:13 2026', 205: undefined };
  const asked: number[] = [];
  const procStart = (pid: number) => {
    asked.push(pid);
    return starts[pid];
  };
  const live = liveSessions(root, { probe: () => 'alive', now, bootAt, procStart });
  assert.deepEqual([...live.keys()].sort(), [ids[0], ids[2], ids[4]]);
  assert.deepEqual(asked.sort(), [203, 204, 205], 'only files that record a start time ask for one');
});

test('sameStart: same start, also across time zones; unparsable values prove nothing', () => {
  assert.equal(sameStart('Mon Dec  7 19:39:23 2026', 'Mon Dec 7 19:39:23 2026'), true);
  assert.equal(sameStart('Mon Dec  7 19:39:23 2026', 'Mon Dec  7 19:39:24 2026'), true);
  assert.equal(sameStart('Mon Dec  7 19:39:23 2026', 'Mon Dec  7 11:39:23 2026'), true, 'UTC against local time');
  assert.equal(sameStart('Mon Dec  7 19:39:23 2026', 'Mon Dec  7 14:09:23 2026'), true, 'a half-hour zone');
  assert.equal(sameStart('Mon Dec  7 19:39:23 2026', 'Mon Dec  7 19:44:23 2026'), false);
  assert.equal(sameStart('Mon Dec  7 19:39:23 2026', 'Tue Dec  8 08:01:50 2026'), false);
  assert.equal(sameStart('lun. 7 déc. 19:39:23 2026', 'Mon Dec  7 08:01:50 2026'), true);
});

test('claimOnce: the first claim of a key wins, in any window; old claims are pruned', () => {
  const dir = path.join(tmp(), 'storage', 'claims');
  const now = Date.now();
  assert.equal(claimOnce(dir, `${SID}|tool:b1@520`, now), true);
  assert.equal(claimOnce(dir, `${SID}|tool:b1@520`, now), false);
  assert.equal(claimOnce(dir, `${SID}|tool:b1@900`, now), true);
  // Expired claims go; other files and links are left alone.
  const old = claimFile(dir, 'old');
  fs.writeFileSync(old, '');
  const past = new Date(now - 2 * 86400e3);
  fs.utimesSync(old, past, past);
  fs.writeFileSync(path.join(dir, 'notes.txt'), '');
  fs.utimesSync(path.join(dir, 'notes.txt'), past, past);
  pruneClaims(dir, now, true);
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(path.join(dir, 'notes.txt')), true);
  assert.equal(fs.existsSync(claimFile(dir, `${SID}|tool:b1@520`)), true);
  // A folder that cannot be created: notify anyway.
  const file = path.join(tmp(), 'a-file');
  fs.writeFileSync(file, '');
  assert.equal(claimOnce(path.join(file, 'claims'), 'k', now), true);
});
