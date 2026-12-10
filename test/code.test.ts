import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import {
  CodeScanner,
  commitDir,
  displayPath,
  fileOp,
  findCommit,
  inferQuietCommit,
  isGitCommitCommand,
  isPrCreateCommand,
  mergePrs,
  parseCommitLines,
  parseWorktreeState,
  prUrlsIn,
  sessionCommits,
} from '../src/data/codeLinks';
import { classifyGhError, cleanGhMessage, fetchPrStatus, isFresh, parseGhPr, statusTtl } from '../src/data/gh';
import type { ExecResult } from '../src/data/exec';
import { applyCodeUpdate, codeTotal } from '../src/webview/components/Code';
import {
  checksText,
  claudeWorktreeName,
  filterCodeSessions,
  fmtSize,
  MAX_CLEANUP_BATCH,
  noteText,
  parseCodeRequest,
  parsePrUrl,
  prStateLabel,
  staleReason,
  summarizeChecks,
  worktreeRunId,
  type PrStatus,
  type SessionCode,
} from '../src/shared/code';

const S1 = '11111111-1111-4111-8111-111111111111';
const S2 = '22222222-2222-4222-8222-222222222222';

const made: string[] = [];
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-code-'));
  made.push(d);
  return d;
}

// ---------------------------------------------------------------- commands and outputs

test('git commit commands are recognized, commit-tree and look-alikes are not', () => {
  for (const c of [
    'git commit -m "x"',
    'git add -A && git commit -q -F - <<EOF\nmsg\nEOF',
    'cd repo; git -C sub commit --amend --no-edit',
    'git -c user.name=x -c commit.gpgsign=false commit -m y',
    '(git commit -am wip)',
    'git --no-pager commit -m z',
  ]) {
    assert.ok(isGitCommitCommand(c), c);
  }
  for (const c of ['git commit-tree abc -m x', 'git log --grep commit', 'echo git committed', 'mygit commit', 'git status', 42]) {
    assert.ok(!isGitCommitCommand(c), String(c));
  }
  assert.ok(isPrCreateCommand('git push && gh pr create --fill'));
  assert.ok(!isPrCreateCommand('gh pr view 3'));
});

test('commit output lines: branch, root commit, detached HEAD', () => {
  const out = [
    '[main 1a2b3c4] Fix the thing',
    ' 1 file changed, 2 insertions(+)',
    '[feat/x (root-commit) 0123456789abcdef] Initial commit',
    '[detached HEAD fedcba9] Try something',
    'not [a commit] line',
  ].join('\n');
  assert.deepEqual(parseCommitLines(out), [
    { sha: '1a2b3c4', branch: 'main', subject: 'Fix the thing' },
    { sha: '0123456789abcdef', branch: 'feat/x', subject: 'Initial commit' },
    { sha: 'fedcba9', branch: undefined, subject: 'Try something' },
  ]);
  assert.deepEqual(parseCommitLines(''), []);
});

test('a quiet commit followed by git log gives the commit, unless it failed', () => {
  const cmd = 'git add -A; git commit -q -m "Add x"\ngit log --oneline -1';
  assert.deepEqual(inferQuietCommit(cmd, 'abc1234 Add x\n', false), { sha: 'abc1234', subject: 'Add x' });
  assert.equal(inferQuietCommit(cmd, 'nothing to commit, working tree clean\nabc1234 Old\n', false), undefined);
  assert.equal(inferQuietCommit(cmd, 'abc1234 Add x', true), undefined, 'the call failed');
  assert.equal(inferQuietCommit('git log --oneline -1; git commit -q -m x', 'abc1234 Old', false), undefined, 'log before the commit');
  assert.equal(inferQuietCommit('git commit -q -m x', 'abc1234 Add x', false), undefined, 'no git log');
});

test('the folder a commit runs in follows cd steps and git -C', () => {
  const home = '/home/me';
  assert.equal(commitDir('git commit -m x', '/w/repo', home), '/w/repo');
  assert.equal(commitDir('cd /tmp/r2 && git commit -m x', '/w/repo', home), '/tmp/r2');
  assert.equal(commitDir('cd sub && cd ../other; git commit -m x', '/w/repo', home), '/w/repo/other');
  assert.equal(commitDir('cd ~/dev/x && git commit -m x', '/w', home), '/home/me/dev/x');
  assert.equal(commitDir('cd "/a b/c" && git commit -m x', '/w', home), '/a b/c');
  assert.equal(commitDir('git -C ../lib commit -m x', '/w/repo', home), '/w/lib');
  assert.equal(commitDir('cd $DIR && git commit -m x', '/w', home), undefined, 'a variable cannot be resolved');
  assert.equal(commitDir('git commit -m x && cd /elsewhere', '/w', home), '/w', 'a cd after the commit does not count');
});

test('pull request URLs: found in text, normalized, validated', () => {
  assert.deepEqual(prUrlsIn('Created https://github.com/o/r/pull/12\nsee https://GitHub.com/o/r/pull/12 and https://ghe.corp.net/a/b/pull/3/files'), [
    'https://github.com/o/r/pull/12',
    'https://ghe.corp.net/a/b/pull/3',
  ]);
  assert.deepEqual(prUrlsIn('https://github.com/o/r/pull/new/branch'), []);
  assert.deepEqual(parsePrUrl('https://GitHub.com/o/r/pull/7/'), { url: 'https://github.com/o/r/pull/7', host: 'github.com', repo: 'o/r', number: 7 });
  assert.equal(parsePrUrl('http://github.com/o/r/pull/7'), undefined);
  assert.equal(parsePrUrl('https://github.com/o/r/pull/0'), undefined);
  assert.equal(parsePrUrl('https://github.com/o/r/issues/7'), undefined);
  assert.equal(parsePrUrl('https://github.com/-o/r/pull/7 --json x'), undefined);
});

test('file operations and display paths', () => {
  assert.deepEqual(fileOp('Write', { file_path: '/w/a.ts' }), { path: '/w/a.ts', op: 'write' });
  assert.deepEqual(fileOp('NotebookEdit', { notebook_path: '/w/n.ipynb' }), { path: '/w/n.ipynb', op: 'edit' });
  assert.equal(fileOp('Read', { file_path: '/w/a.ts' }), undefined);
  assert.equal(displayPath('/w/src/a.ts', '/w', '/home/me'), path.join('src', 'a.ts'));
  assert.equal(displayPath('/home/me/x', undefined, '/home/me'), '~/x');
});

test('worktree-state records', () => {
  const e = { type: 'worktree-state', worktreeSession: { worktreePath: '/r/.claude/worktrees/x', worktreeName: 'x', worktreeBranch: 'worktree-x', originalBranch: 'main', sessionId: S2 } };
  assert.deepEqual(parseWorktreeState(e, S1, 5), {
    path: '/r/.claude/worktrees/x',
    name: 'x',
    branch: 'worktree-x',
    originalBranch: 'main',
    originalHead: undefined,
    originalCwd: undefined,
    sessionId: S2,
    at: 5,
  });
  assert.equal(parseWorktreeState({ worktreeSession: null }, S1), undefined);
  assert.equal(parseWorktreeState({ worktreeSession: { worktreePath: 'relative' } }, S1), undefined);
});

// ---------------------------------------------------------------- the scanner

const line = (o: unknown) => JSON.stringify(o) + '\n';
const ts = (n: number) => new Date(Date.UTC(2026, 10, 1, 0, 0, n)).toISOString();
const bash = (id: string, command: string, at: number, cwd = '/w/repo') => line({ type: 'assistant', cwd, timestamp: ts(at), message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
const result = (id: string, text: string, at: number, isError = false) =>
  line({ type: 'user', timestamp: ts(at), message: { content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: isError }] } });

function fixture() {
  const root = tmp();
  const projectsDir = path.join(root, 'projects');
  const proj = path.join(projectsDir, '-w-repo');
  fs.mkdirSync(path.join(proj, S1, 'subagents', 'workflows', 'wf_abcdef12-345'), { recursive: true });
  fs.writeFileSync(
    path.join(proj, `${S1}.jsonl`),
    line({ type: 'ai-title', aiTitle: 'Ship the feature', sessionId: S1 }) +
      line({ type: 'pr-link', sessionId: S1, prNumber: 4, prUrl: 'https://github.com/o/r/pull/4', prRepository: 'o/r', timestamp: ts(50) }) +
      line({ type: 'pr-link', sessionId: S1, prNumber: 4, prUrl: 'https://github.com/o/r/pull/4', prRepository: 'o/r', timestamp: ts(60) }) +
      // A call and its result in the same chunk (the reader filters a chunk before anything is ingested).
      bash('toolu_1', 'git add -A && git commit -m "Add a"', 10) +
      result('toolu_1', '[main 1a2b3c4] Add a\n 1 file changed', 11) +
      bash('toolu_2', 'cd /tmp/split && git commit -q -m b && git log --oneline -1', 12) +
      result('toolu_2', 'bbbbbbb b', 13) +
      line({ type: 'assistant', timestamp: ts(14), message: { content: [{ type: 'tool_use', id: 'toolu_3', name: 'Edit', input: { file_path: '/w/repo/src/a.ts' } }] } }) +
      line({ type: 'worktree-state', sessionId: S1, worktreeSession: { worktreePath: '/w/repo/.claude/worktrees/feat', worktreeName: 'feat', sessionId: S1 }, timestamp: ts(15) }) +
      // A failed commit: nothing is recorded.
      bash('toolu_4', 'git commit -m nothing', 16) +
      result('toolu_4', 'nothing to commit, working tree clean', 17),
  );
  // An Agent-tool agent that created a pull request.
  fs.writeFileSync(path.join(proj, S1, 'subagents', 'agent-a1234567.jsonl'), bash('toolu_9', 'git push -u origin x && gh pr create --fill', 40) + result('toolu_9', 'https://github.com/o/r/pull/4\n', 41));
  fs.writeFileSync(path.join(proj, S1, 'subagents', 'agent-a1234567.meta.json'), JSON.stringify({ agentType: 'general-purpose', description: 'Open the PR' }));
  // A workflow agent that committed.
  const run = path.join(proj, S1, 'subagents', 'workflows', 'wf_abcdef12-345');
  fs.writeFileSync(path.join(run, 'agent-b7654321.jsonl'), bash('toolu_7', 'git commit -m "From the workflow"', 30) + result('toolu_7', '[feat 7777777] From the workflow', 31));
  fs.writeFileSync(path.join(run, 'journal.jsonl'), line({ type: 'started', key: 'k1', agentId: 'b7654321', label: 'implement', phase: 'Build' }));
  // Another project, outside the scope.
  fs.mkdirSync(path.join(projectsDir, '-other'), { recursive: true });
  fs.writeFileSync(path.join(projectsDir, '-other', `${S2}.jsonl`), line({ type: 'pr-link', prUrl: 'https://github.com/o/other/pull/1', timestamp: ts(1) }));
  return { root, projectsDir, proj };
}

function scanAll(sc: CodeScanner) {
  for (let i = 0; i < 100; i++) if (!sc.step(1 << 20).more) break;
}

test('scanner: pull requests, commits, files, worktrees and who did what', () => {
  const { projectsDir, proj } = fixture();
  const sc = new CodeScanner({ projectsDir, projects: ['-w-repo'], workspaceRoot: '/w/repo' });
  scanAll(sc);
  const sessions = sc.sessions();
  assert.equal(sessions.length, 1);
  const s = sessions[0];
  assert.equal(s.title, 'Ship the feature');
  const prs = mergePrs(sessions, (t) => t.actor());
  assert.equal(prs.length, 1, 'once per URL');
  assert.equal(prs[0].url, 'https://github.com/o/r/pull/4');
  assert.deepEqual(prs[0].sessions, [S1]);
  assert.equal(prs[0].createdBy?.kind, 'agent');
  assert.equal(prs[0].createdBy?.agentId, 'a1234567');
  const commits = sessionCommits(s, (t) => t.actor(), (d) => d);
  assert.deepEqual(
    commits.map((c) => [c.sha, c.branch, c.subject, c.repo, c.actor.kind, !!c.inferred]),
    [
      ['7777777', 'feat', 'From the workflow', '/w/repo', 'run', false],
      ['bbbbbbb', undefined, 'b', '/tmp/split', 'session', true],
      ['1a2b3c4', 'main', 'Add a', '/w/repo', 'session', false],
    ],
  );
  const runCommit = commits[0];
  assert.equal(runCommit.actor.runId, 'wf_abcdef12-345');
  assert.equal(sc.agentLabel(runCommit.actor, '-w-repo'), 'implement');
  assert.equal(sc.agentLabel({ kind: 'agent', sessionId: S1, agentId: 'a1234567' }, '-w-repo'), 'Open the PR');
  // Commit ids resolve back to the hash and its folders.
  assert.deepEqual(findCommit(sessions, commits[1].id), { sha: 'bbbbbbb', subject: 'b', dirs: ['/tmp/split', '/w/repo'] });
  assert.equal(findCommit(sessions, 'f'.repeat(24)), undefined);
  const main = s.transcripts.find((t) => t.kind === 'main')!;
  assert.deepEqual([...main.files.keys()], ['/w/repo/src/a.ts']);
  assert.equal(main.files.get('/w/repo/src/a.ts')!.display, path.join('src', 'a.ts'));
  assert.deepEqual([...sc.worktreeEntries().keys()], ['/w/repo/.claude/worktrees/feat']);
  assert.deepEqual(sc.sessionsInWorktree('/w/repo/.claude/worktrees/feat'), [S1], 'entered and not left');
  // Leaving the worktree (a null record) means the session is no longer in it.
  fs.appendFileSync(path.join(proj, `${S1}.jsonl`), line({ type: 'worktree-state', worktreeSession: null, sessionId: S1 }));
  scanAll(sc);
  assert.deepEqual(sc.sessionsInWorktree('/w/repo/.claude/worktrees/feat'), []);
  assert.deepEqual([...sc.worktreeEntries().keys()], ['/w/repo/.claude/worktrees/feat'], 'who created it is kept');
  // Appends are read incrementally; a replaced file is read again from the start.
  fs.appendFileSync(path.join(proj, `${S1}.jsonl`), bash('toolu_5', 'git commit -m c', 70) + result('toolu_5', '[main ccccccc] c', 71));
  scanAll(sc);
  assert.ok(sessionCommits(sc.sessions()[0], (t) => t.actor(), (d) => d).some((c) => c.sha === 'ccccccc'));
  fs.writeFileSync(path.join(proj, `${S1}.jsonl`), line({ type: 'ai-title', aiTitle: 'Rewritten' }));
  scanAll(sc);
  const again = sc.sessions()[0];
  assert.equal(again.title, 'Rewritten');
  assert.ok(!sessionCommits(again, (t) => t.actor(), (d) => d).some((c) => c.sha === '1a2b3c4'));
});

test('scanner: scope changes keep what was read for projects still in scope', () => {
  const { projectsDir } = fixture();
  const sc = new CodeScanner({ projectsDir, projects: ['-w-repo'] });
  scanAll(sc);
  assert.equal(mergePrs(sc.sessions(), (t) => t.actor()).length, 1);
  sc.setOptions({ projectsDir, projects: null });
  scanAll(sc);
  assert.equal(mergePrs(sc.sessions(), (t) => t.actor()).length, 2);
  sc.setOptions({ projectsDir, projects: ['-other'] });
  scanAll(sc);
  assert.deepEqual(
    mergePrs(sc.sessions(), (t) => t.actor()).map((p) => p.repo),
    ['o/other'],
  );
  assert.ok(sc.progress().total > 0);
});

// ---------------------------------------------------------------- webview requests (untrusted)

test('Code requests are validated strictly', () => {
  assert.deepEqual(parseCodeRequest({ action: 'view', tab: 'prs', all: true, session: S1 }), { action: 'view', tab: 'prs', all: true, session: S1 });
  assert.deepEqual(parseCodeRequest({ action: 'view', tab: null }), { action: 'view', tab: null, all: false, session: null });
  assert.equal(parseCodeRequest({ action: 'view', tab: 'other' }), undefined);
  assert.equal(parseCodeRequest({ action: 'view', tab: 'prs', session: '../x' }), undefined);
  assert.deepEqual(parseCodeRequest({ action: 'visiblePrs', urls: ['https://github.com/o/r/pull/1', 'file:///etc/passwd', 3] }), { action: 'visiblePrs', urls: ['https://github.com/o/r/pull/1'] });
  assert.equal(parseCodeRequest({ action: 'openPr', url: 'https://evil.example/x' }), undefined);
  assert.equal(parseCodeRequest({ action: 'openCommit', id: '/etc/passwd' }), undefined);
  assert.deepEqual(parseCodeRequest({ action: 'worktree', op: 'remove', id: 'a'.repeat(24), deleteBranch: 'yes' }), { action: 'worktree', op: 'remove', id: 'a'.repeat(24), deleteBranch: false });
  assert.equal(parseCodeRequest({ action: 'worktree', op: 'rm -rf', id: 'a'.repeat(24) }), undefined);
  assert.deepEqual(parseCodeRequest({ action: 'cleanup', slug: '-w-repo', days: 60, sessions: [S1, S2], archive: true }), { action: 'cleanup', slug: '-w-repo', days: 60, sessions: [S1, S2], archive: true });
  assert.equal(parseCodeRequest({ action: 'cleanup', slug: '-w-repo', days: 7, sessions: [S1] }), undefined, 'only the offered ages');
  assert.equal(parseCodeRequest({ action: 'cleanup', slug: '../..', days: 60, sessions: [S1] }), undefined);
  assert.equal(parseCodeRequest({ action: 'cleanup', slug: '-w-repo', days: 60, sessions: [S1, 'x'] }), undefined, 'one bad id rejects the request');
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `${i.toString(16).padStart(8, '0')}-1111-4111-8111-111111111111`);
  assert.equal((parseCodeRequest({ action: 'cleanup', slug: '-w', days: 60, sessions: ids(MAX_CLEANUP_BATCH) }) as { sessions: string[] }).sessions.length, MAX_CLEANUP_BATCH);
  assert.equal(parseCodeRequest({ action: 'cleanup', slug: '-w', days: 60, sessions: ids(MAX_CLEANUP_BATCH + 1) }), undefined, 'more than a batch');
  assert.deepEqual(parseCodeRequest({ action: 'revealStorage', target: 'project', slug: '-w' }), { action: 'revealStorage', target: 'project', slug: '-w' });
  assert.equal(parseCodeRequest({ action: 'revealStorage', target: '/etc' }), undefined);
  assert.deepEqual(parseCodeRequest({ action: 'sizes' }), { action: 'sizes' });
  assert.equal(parseCodeRequest({ action: 'nope' }), undefined);
  assert.equal(parseCodeRequest(null), undefined);
});

// ---------------------------------------------------------------- shared helpers

test('checks summary from a statusCheckRollup', () => {
  const c = summarizeChecks([
    { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' },
    { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'FAILURE' },
    { __typename: 'CheckRun', status: 'IN_PROGRESS', conclusion: '' },
    { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SKIPPED' },
    { __typename: 'StatusContext', state: 'SUCCESS' },
    { __typename: 'StatusContext', state: 'PENDING' },
    { __typename: 'StatusContext', state: 'ERROR' },
    null,
  ]);
  assert.deepEqual(c, { pass: 2, fail: 2, pending: 2, skipped: 1, total: 7 });
  assert.equal(checksText(c), '2 passed · 2 failed · 2 pending · 1 skipped');
  assert.equal(summarizeChecks('x'), undefined);
});

test('stale worktrees: missing folder, merged branch, idle', () => {
  const now = Date.UTC(2026, 11, 1);
  const day = 86400e3;
  const base = { main: false, dirty: 0, branch: 'feat', lastCommitAt: now - 2 * day, activeAt: now - 2 * day };
  const o = { staleDays: 14, now, defaultBranch: 'main' };
  assert.equal(staleReason({ ...base, main: true, prunable: true }, o), undefined, 'never the main worktree');
  assert.equal(staleReason({ ...base, prunable: 'gitdir file points to non-existent location' }, o), 'missing');
  assert.equal(staleReason({ ...base, merged: true }, o), 'merged');
  assert.equal(staleReason({ ...base, merged: true, dirty: 3 }, o), undefined, 'uncommitted changes');
  assert.equal(staleReason({ ...base, merged: true, activeAt: now - 3600e3 }, o), undefined, 'used in the last day');
  assert.equal(staleReason({ ...base, merged: true, branch: 'main' }, o), undefined);
  assert.equal(staleReason({ ...base, lastCommitAt: now - 20 * day, activeAt: now - 15 * day }, o), 'idle');
  assert.equal(staleReason({ ...base, lastCommitAt: now - 20 * day, activeAt: now - 15 * day }, { ...o, staleDays: 30 }), undefined);
  assert.equal(staleReason({ ...base, dirty: undefined, lastCommitAt: now - 99 * day }, o), undefined, 'unknown changes');
  assert.equal(staleReason({ ...base, locked: true, merged: true }, o), undefined);
});

test('Claude worktree names and workflow run ids', () => {
  assert.equal(claudeWorktreeName('/r/.claude/worktrees/wf_7a2e9a98-31b-3'), 'wf_7a2e9a98-31b-3');
  assert.equal(claudeWorktreeName('/r/worktrees/x'), undefined);
  assert.equal(worktreeRunId('wf_7a2e9a98-31b-3'), 'wf_7a2e9a98-31b');
  assert.equal(worktreeRunId('wf_7a2e9a98-31b-10'), 'wf_7a2e9a98-31b');
  assert.equal(worktreeRunId('asset-management'), undefined);
  assert.equal(worktreeRunId(undefined), undefined);
});

test('sizes, PR state labels and the session filter', () => {
  assert.equal(fmtSize(512), '512 B');
  assert.equal(fmtSize(3 * 1024 * 1024 * 1024), '3.0 GB');
  assert.equal(fmtSize(-1), '–');
  assert.equal(prStateLabel({ state: 'OPEN', isDraft: true }), 'Draft');
  assert.equal(prStateLabel({ state: 'MERGED' }), 'Merged');
  const mk = (id: string, p: Partial<SessionCode>): SessionCode => ({ sessionId: id, project: '-w', prs: [], commits: [], fileCount: 0, ...p });
  const sessions = [
    mk(S1, { title: 'Ship it', prs: ['https://github.com/o/r/pull/4'] }),
    mk(S2, { title: 'Refactor', commits: [{ id: 'x', sha: 'abc1234', subject: 'Tidy imports', branch: 'chore/tidy', actor: { kind: 'session', sessionId: S2 } }] }),
  ];
  const prs = [{ url: 'https://github.com/o/r/pull/4', host: 'github.com', repo: 'o/r', number: 4, sessions: [S1] }];
  const st: Record<string, PrStatus> = { 'https://github.com/o/r/pull/4': { url: 'https://github.com/o/r/pull/4', title: 'Add login', head: 'feat/login' } };
  assert.deepEqual(filterCodeSessions(sessions, prs, st, 'prs', '').map((s) => s.sessionId), [S1]);
  assert.deepEqual(filterCodeSessions(sessions, prs, st, 'commits', '').map((s) => s.sessionId), [S2]);
  assert.deepEqual(filterCodeSessions(sessions, prs, st, 'all', 'login').map((s) => s.sessionId), [S1]);
  assert.deepEqual(filterCodeSessions(sessions, prs, st, 'all', 'o/r#4').map((s) => s.sessionId), [S1]);
  assert.deepEqual(filterCodeSessions(sessions, prs, st, 'all', 'abc12').map((s) => s.sessionId), [S2]);
  assert.deepEqual(filterCodeSessions(sessions, prs, st, 'all', 'tidy').map((s) => s.sessionId), [S2]);
});

test('notification text cannot form links or break lines', () => {
  assert.equal(noteText('not removing /r/[x](command:workbench.action.terminal.new): locked'), 'not removing /r/x(command:workbench.action.terminal.new): locked');
  assert.equal(noteText('a\u0000b\nc\u202ed\u0007'), 'a b c d');
  assert.equal(noteText('x'.repeat(2000)).length, 1000);
});

// ---------------------------------------------------------------- gh

test('gh: pull request JSON is parsed, other JSON is not', () => {
  const s = parseGhPr(
    'https://github.com/o/r/pull/7',
    JSON.stringify({ number: 7, title: 'T', state: 'OPEN', isDraft: true, mergedAt: null, reviewDecision: 'REVIEW_REQUIRED', statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }], headRefName: 'f', baseRefName: 'main', updatedAt: '2026-12-01T00:00:00Z' }),
    1000,
  )!;
  assert.equal(s.state, 'OPEN');
  assert.equal(s.isDraft, true);
  assert.equal(s.reviewDecision, 'REVIEW_REQUIRED');
  assert.deepEqual(s.checks, { pass: 1, fail: 0, pending: 0, skipped: 0, total: 1 });
  assert.equal(s.head, 'f');
  assert.equal(s.mergedAt, undefined);
  assert.equal(parseGhPr('u', '{"state":"WEIRD"}'), undefined);
  assert.equal(parseGhPr('u', 'not json'), undefined);
});

test('gh: errors are classified and never carry tokens', () => {
  const r = (stderr: string, extra: Partial<ExecResult> = {}) => ({ code: 1, stderr, ...extra });
  assert.equal(classifyGhError(r('', { missing: true }), 'github.com').kind, 'missing');
  assert.equal(classifyGhError(r('', { timedOut: true }), 'github.com').kind, 'timeout');
  assert.equal(classifyGhError(r('API rate limit exceeded for user'), 'github.com').kind, 'rate');
  assert.equal(classifyGhError(r('To get started with GitHub CLI, please run:  gh auth login'), 'ghe.corp').kind, 'auth');
  assert.match(classifyGhError(r('HTTP 401: Bad credentials'), 'ghe.corp').message, /gh auth login --hostname ghe\.corp/);
  assert.equal(classifyGhError(r('GraphQL: Could not resolve to a PullRequest with the number of 9.'), 'github.com').kind, 'notfound');
  assert.equal(classifyGhError(r('HTTP 403: 403 Forbidden (https://git.corp/api/graphql)'), 'git.corp').kind, 'auth');
  assert.equal(classifyGhError(r('HTTP 405: 405 Method Not Allowed (https://example.com/api/graphql)'), 'example.com').kind, 'other');
  assert.ok(!cleanGhMessage('error: token ghp_abcdefghijklmnop rejected').includes('ghp_'));
  assert.ok(!cleanGhMessage('Authorization: Bearer abc.def').includes('abc.def'));
  assert.ok(!cleanGhMessage('authorization: token abc123 (more)').includes('abc123'));
  assert.ok(!cleanGhMessage('bad bearer xyz').includes('xyz'));
  assert.equal(cleanGhMessage('- a list item\nHTTP 404: Not Found'), 'HTTP 404: Not Found');
});

test('gh: lookups go through an argument list, and statuses expire', async () => {
  let seen: { cmd: string; args: string[] } | undefined;
  const exec = async (cmd: string, args: string[]): Promise<ExecResult> => {
    seen = { cmd, args };
    return { code: 0, stdout: JSON.stringify({ state: 'MERGED', mergedAt: '2026-12-01T00:00:00Z' }), stderr: '' };
  };
  const s = await fetchPrStatus('https://github.com/o/r/pull/7', { exec });
  assert.equal(seen?.cmd, 'gh');
  assert.deepEqual(seen?.args.slice(0, 3), ['pr', 'view', 'https://github.com/o/r/pull/7']);
  assert.equal(s.state, 'MERGED');
  const bad = await fetchPrStatus('https://github.com/o/r/pull/7; rm -rf /', { exec });
  assert.equal(bad.error?.kind, 'other');
  const failing = await fetchPrStatus('https://ghe.corp/o/r/pull/1', { exec: async () => ({ code: 1, stdout: '', stderr: 'HTTP 401: Bad credentials' }) });
  assert.equal(failing.error?.kind, 'auth');
  const now = Date.now();
  assert.ok(statusTtl({ url: 'u', state: 'OPEN' }) < statusTtl({ url: 'u', state: 'MERGED' }));
  assert.ok(isFresh({ url: 'u', state: 'OPEN', fetchedAt: now - 1000 }, now));
  assert.ok(!isFresh({ url: 'u', state: 'OPEN', fetchedAt: now - 3600e3 }, now));
  assert.ok(!isFresh({ url: 'u', state: 'OPEN', fetchedAt: 0 }, now));
  assert.ok(!isFresh(undefined, now));
});

// ---------------------------------------------------------------- webview store

test('the Code store: views replace, statuses merge, focus requests count up', () => {
  let s = applyCodeUpdate({ statuses: {} }, { kind: 'prs', view: { scope: 'workspace', loading: false, sessions: [], prs: [{ url: 'https://github.com/o/r/pull/1', host: 'github.com', repo: 'o/r', number: 1, sessions: [] }] } });
  assert.equal(codeTotal(s), 1);
  s = applyCodeUpdate(s, { kind: 'status', statuses: [{ url: 'a', state: 'OPEN' }] });
  s = applyCodeUpdate(s, { kind: 'status', statuses: [{ url: 'b', state: 'MERGED' }] });
  assert.deepEqual(Object.keys(s.statuses).sort(), ['a', 'b']);
  s = applyCodeUpdate(s, { kind: 'focus', tab: 'storage' });
  s = applyCodeUpdate(s, { kind: 'focus', tab: 'storage' });
  assert.deepEqual(s.focus, { tab: 'storage', n: 2 });
  assert.equal(applyCodeUpdate(s, { kind: 'cleanup', list: null }).cleanup, null);
});
