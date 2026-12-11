// Navigation follow-ups: the PR chips (pull requests per transcript, from the store's own reads),
// the session filter of the Workflows / Agents / Tasks lists, and the squash-merge signals of the
// Code section's Worktrees tab that are not git itself (stale rule, gh parsing, requests).
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { PrTracker, mergeUrls } from '../src/data/prTracker';
import { WorkflowStore } from '../src/data/store';
import { fetchMergedPrsOfBranch, ghHosts, ghHostsFile, parseGhHostsYml, parseGhPr, parseGhPrList } from '../src/data/gh';
import type { ExecResult } from '../src/data/exec';
import { STALE_LABEL, mergeState, parseCodeRequest, staleReason } from '../src/shared/code';
import { firstSessionSection, inSession, isSessionId, keepsSessionFilter, sessionFilterInfo, sessionItemCounts, showSessionItems } from '../src/webview/sessionFilter';
import type { BackgroundTaskView, RunView, SessionView, StandaloneAgentView } from '../src/shared/protocol';

const T = Date.parse('2026-12-01T10:00:00Z');
const at = (s: number) => new Date(T + s * 1000).toISOString();
const SID = '5e551234-5678-4000-8000-0000000000a1';
const OTHER = '5e551234-5678-4000-8000-0000000000b2';
const PR = (n: number, repo = 'o/r') => `https://github.com/${repo}/pull/${n}`;

const bash = (id: string, s: number, command: string) => ({ type: 'assistant', timestamp: at(s), message: { id: `m-${id}`, content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
const result = (id: string, s: number, text: string, isError = false) => ({ type: 'user', timestamp: at(s), message: { content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: isError }] } });
const prLink = (s: number, url: string) => ({ type: 'pr-link', sessionId: SID, prNumber: 1, prUrl: url, prRepository: 'o/r', timestamp: at(s) });

// ---------------------------------------------------------------- PR tracker

test('PR tracker: pr-link records and the URLs gh pr create printed, newest first', () => {
  const t = new PrTracker();
  assert.equal(t.ingest(prLink(1, `${PR(4)}/files`)), true, 'normalized');
  assert.equal(t.ingest(prLink(2, PR(4))), false, 'once per URL');
  t.ingest(bash('b1', 3, 'git push -u origin feat && gh pr create --fill'));
  assert.equal(t.ingest(result('b1', 4, `Creating pull request…\n${PR(9)}\n`)), true);
  // Not gh pr create; a failed call; a result of a call that was not watched.
  t.ingest(bash('b2', 5, 'gh pr view 3'));
  assert.equal(t.ingest(result('b2', 6, PR(3))), false);
  t.ingest(bash('b3', 7, 'gh pr create'));
  assert.equal(t.ingest(result('b3', 8, `a pull request for branch "x" already exists:\n${PR(5)}`, true)), false);
  assert.equal(t.ingest(result('zz', 9, PR(6))), false);
  // Junk.
  assert.equal(t.ingest(prLink(10, 'https://github.com/o/r/issues/1')), false);
  assert.equal(t.ingest({ type: 'pr-link', prUrl: 'javascript:alert(1)//github.com/o/r/pull/1' }), false);
  assert.equal(t.ingest(null), false);
  assert.deepEqual(t.urls(), [PR(9), PR(4)]);
  assert.equal(t.size, 2);
  // Bounded: the oldest go first.
  const many = new PrTracker();
  for (let i = 1; i <= 60; i++) many.ingest(prLink(i, PR(i)));
  assert.equal(many.size, 50);
  assert.equal(many.urls()[0], PR(60));
  assert.ok(!many.urls().includes(PR(1)));
  assert.equal(many.ingest(prLink(0, PR(99))), false, 'older than all it keeps: not kept');
  assert.ok(!many.urls().includes(PR(99)) && many.urls().includes(PR(11)));
  assert.deepEqual(mergeUrls([[PR(1), PR(2)], undefined, [PR(2), PR(3)]]), [PR(1), PR(2), PR(3)]);
  assert.deepEqual(mergeUrls([[PR(1), PR(2), PR(3)]], 2), [PR(1), PR(2)]);
});

test('WorkflowStore: PR chips of a session, its agents, its workflow run and a nested agent, from the transcripts it reads', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-prs-'));
  const projects = path.join(root, 'projects');
  const sdir = path.join(projects, 'proj', SID);
  const write = (p: string, text: string) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  };
  const jsonl = (p: string, rows: object[]) => write(p, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  jsonl(`${sdir}.jsonl`, [{ type: 'user', timestamp: at(0), message: { content: 'hello' } }, prLink(1, PR(1)), prLink(2, PR(1))]);
  const sub = path.join(sdir, 'subagents');
  jsonl(path.join(sub, 'agent-aloose000001.jsonl'), [{ type: 'user', timestamp: at(10), message: { content: 'Open a PR' } }, bash('t1', 11, 'gh pr create -t x -b y'), result('t1', 12, PR(2))]);
  write(path.join(sub, 'agent-aloose000001.meta.json'), JSON.stringify({ agentType: 'general-purpose', description: 'Open a PR', spawnDepth: 1 }));
  const runDir = path.join(sub, 'workflows', 'wf_test-run1');
  jsonl(path.join(runDir, 'journal.jsonl'), [{ type: 'launched' }, { type: 'started', key: 'k1', agentId: 'awf00000001', label: 'one' }, { type: 'result', key: 'k1', agentId: 'awf00000001', result: 'ok' }]);
  jsonl(path.join(runDir, 'agent-awf00000001.jsonl'), [{ type: 'user', timestamp: at(20), message: { content: 'Task' } }, bash('w1', 21, 'cd repo && gh pr create --fill'), result('w1', 22, PR(3, 'o/other'))]);
  jsonl(path.join(sub, 'agent-anested00001.jsonl'), [{ type: 'user', timestamp: at(30), message: { content: 'Sub task' } }, bash('n1', 31, 'gh pr create --draft'), result('n1', 32, PR(4))]);
  write(path.join(sub, 'agent-anested00001.meta.json'), JSON.stringify({ agentType: 'general-purpose', parentAgentId: 'awf00000001', inWorkflowRun: true, spawnDepth: 2 }));

  const store = new WorkflowStore({ projectsDir: projects, projects: ['proj'], historyDays: 3650, now: () => T + 3600_000 });
  store.refresh();
  const snap = store.getSnapshot();
  const loose = snap.agents.find((a) => a.agentId === 'aloose000001')!;
  assert.deepEqual(loose.prs, [PR(2)]);
  const run = snap.runs.find((r) => r.runId === 'wf_test-run1')!;
  assert.deepEqual(run.agents[0].prs, [PR(3, 'o/other')]);
  assert.deepEqual(run.agents[0].children?.[0].prs, [PR(4)]);
  assert.deepEqual(new Set(run.prs), new Set([PR(3, 'o/other'), PR(4)]), 'the run: its agents and the agents they spawned');
  const session = snap.sessions.find((s) => s.sessionId === SID)!;
  assert.deepEqual(new Set(session.prs), new Set([PR(1), PR(2), PR(3, 'o/other'), PR(4)]), 'the session: linked, and created by its runs and agents');
  assert.deepEqual(store.getAgentDetail({ scope: 'session', sessionId: SID, agentId: 'aloose000001' })?.prs, [PR(2)], 'the inspector header');
  assert.deepEqual(store.getAgentDetail({ scope: 'run', runId: 'wf_test-run1', agentKey: 'k1' })?.prs, [PR(3, 'o/other')]);
  // Appended records are picked up by the next incremental read.
  fs.appendFileSync(`${sdir}.jsonl`, JSON.stringify(prLink(40, PR(7))) + '\n');
  store.refresh();
  assert.ok(store.getSnapshot().sessions.find((s) => s.sessionId === SID)!.prs!.includes(PR(7)));
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------- session filter

const run = (runId: string, sessionId: string) => ({ runId, sessionId }) as RunView;
const agent = (agentId: string, sessionId: string) => ({ agentId, sessionId }) as StandaloneAgentView;
const task = (id: string, sessionId: string) => ({ id, sessionId }) as BackgroundTaskView;

test('session filter: ids, the title and whether the session is known', () => {
  assert.ok(isSessionId(SID));
  for (const bad of ['', 'x', SID.toUpperCase(), `${SID} `, '../5e551234', 42, null]) assert.ok(!isSessionId(bad), String(bad));
  assert.ok(inSession(null, SID) && inSession(undefined, OTHER) && inSession(SID, SID) && !inSession(SID, OTHER));
  const data = { sessions: [{ sessionId: SID, title: 'Fix login' } as SessionView], runs: [run('wf_a', SID)], agents: [agent('a1', OTHER)], tasks: [] };
  assert.deepEqual(sessionFilterInfo(SID, data), { id: SID, title: 'Fix login', known: true });
  assert.deepEqual(sessionFilterInfo(OTHER, data), { id: OTHER, title: 'Session 5e551234', known: true }, 'known from its agents');
  assert.deepEqual(sessionFilterInfo(OTHER, { ...data, titles: () => 'From the Sessions section' })?.title, 'From the Sessions section');
  const unknown = '5e551234-5678-4000-8000-0000000000c3';
  assert.deepEqual(sessionFilterInfo(unknown, data), { id: unknown, title: 'Session 5e551234', known: false });
  assert.equal(sessionFilterInfo(null, data), null);
  assert.equal(sessionFilterInfo('not-an-id', data), null);
});

test('session filter: entry points select the session, clear the search, and pick the first section with items', () => {
  const runs = [run('wf_new', SID), run('wf_x', OTHER), run('wf_old', SID)];
  const data = { runs, agents: [agent('a1', OTHER)], tasks: [task('b1', SID), task('b2', SID)] };
  assert.deepEqual(sessionItemCounts(SID, data), { runs: 2, agents: 0, tasks: 2 });
  assert.deepEqual(showSessionItems('runs', SID, runs), { section: 'runs', sessionFilter: SID, filter: 'all', search: '', runsView: 'runs', compare: null, agentKey: null, runId: 'wf_new' });
  assert.deepEqual(showSessionItems('agents', OTHER, runs), { section: 'agents', sessionFilter: OTHER, filter: 'all', search: '', compare: null, agentRef: null });
  assert.deepEqual(showSessionItems('tasks', SID, runs), { section: 'tasks', sessionFilter: SID, filter: 'all', search: '', compare: null, task: null });
  assert.equal(firstSessionSection(SID, data), 'runs');
  assert.equal(firstSessionSection(OTHER, { ...data, runs: [] }), 'agents');
  assert.equal(firstSessionSection('5e551234-5678-4000-8000-0000000000c3', data), undefined);
});

test('session filter: a link to a run, agent or task of another session leaves it', () => {
  const runs = [run('wf_a', SID), run('wf_b', OTHER)];
  assert.ok(keepsSessionFilter({ runId: 'wf_a' }, SID, runs));
  assert.ok(!keepsSessionFilter({ runId: 'wf_b' }, SID, runs));
  assert.ok(keepsSessionFilter({ runId: 'wf_unknown' }, SID, runs), 'nothing to show anyway');
  assert.ok(!keepsSessionFilter({ agentRef: { scope: 'session', sessionId: OTHER, agentId: 'a' } }, SID, runs));
  assert.ok(!keepsSessionFilter({ agentRef: { scope: 'run', runId: 'wf_b', agentKey: 'k' } }, SID, runs));
  assert.ok(keepsSessionFilter({ agentRef: { scope: 'run', runId: 'wf_a', agentKey: 'k' } }, SID, runs));
  assert.ok(keepsSessionFilter({ agentRef: null, task: null }, SID, runs), 'closing a selection keeps it');
  assert.ok(!keepsSessionFilter({ task: { sessionId: OTHER, taskId: 'b1' } }, SID, runs));
  assert.ok(!keepsSessionFilter({ compare: ['wf_a', 'wf_b'] }, SID, runs));
  assert.ok(keepsSessionFilter({ section: 'skills' } as object, SID, runs));
});

// ---------------------------------------------------------------- requests, stale rule, gh

test('Code requests: chip pull requests are validated like the visible rows', () => {
  assert.deepEqual(parseCodeRequest({ action: 'chipPrs', urls: [PR(1), 'javascript:x', 7, `${PR(2)}?x`, 'https://github.com/o/r/pull/0'] }), { action: 'chipPrs', urls: [PR(1)] });
  assert.equal(parseCodeRequest({ action: 'chipPrs', urls: 'x' }), undefined);
  assert.equal((parseCodeRequest({ action: 'chipPrs', urls: Array.from({ length: 500 }, (_, i) => PR(i + 1)) }) as { urls: string[] }).urls.length, 200);
});

test('stale rule: a squash-merged branch (patch or merged PR) counts as merged, labelled apart', () => {
  const now = T;
  const base = { main: false, dirty: 0, branch: 'feat', activeAt: now - 5 * 86400e3, lastCommitAt: now - 5 * 86400e3 };
  const opts = { staleDays: 14, now, defaultBranch: 'main' };
  assert.equal(staleReason({ ...base, merged: true }, opts), 'merged');
  assert.equal(staleReason({ ...base, merged: false, squashMerged: true }, opts), 'squashed');
  assert.equal(staleReason({ ...base, merged: false, mergedPr: { number: 3, url: PR(3) } }, opts), 'squashed');
  assert.equal(staleReason({ ...base, merged: false }, opts), undefined);
  assert.equal(staleReason({ ...base, merged: false, squashMerged: true, dirty: 2 }, opts), undefined, 'uncommitted work');
  assert.equal(staleReason({ ...base, merged: false, squashMerged: true, activeAt: now - 3600e3 }, opts), undefined, 'recently active');
  assert.equal(staleReason({ ...base, main: true, squashMerged: true }, opts), undefined);
  assert.equal(STALE_LABEL.squashed, 'squash-merged');
  assert.equal(mergeState({ merged: true, squashMerged: true }), 'merged');
  assert.equal(mergeState({ merged: false, squashMerged: true }), 'squash-merged');
  assert.equal(mergeState({ merged: false, mergedPr: { number: 1, url: PR(1) } }), 'squash-merged');
  assert.equal(mergeState({ merged: false }), undefined);
});

test('gh: the head commit of a PR, and the merged PRs of a branch', async () => {
  const oid = 'a'.repeat(40);
  assert.equal(parseGhPr(PR(7), JSON.stringify({ state: 'MERGED', headRefName: 'feat', baseRefName: 'main', headRefOid: oid }))?.headOid, oid);
  assert.equal(parseGhPr(PR(7), JSON.stringify({ state: 'MERGED', headRefOid: 'HEAD~1' }))?.headOid, undefined);
  const list = parseGhPrList(
    JSON.stringify([
      { number: 7, url: PR(7), headRefOid: oid, baseRefName: 'main' },
      { number: 8, url: PR(9), headRefOid: oid, baseRefName: 'main' },
      { number: 10, url: 'https://evil.example/o/r/issues/10', headRefOid: oid, baseRefName: 'main' },
      { number: 11, url: PR(11), headRefOid: 'nope', baseRefName: 'main' },
      null,
    ]),
  );
  assert.deepEqual(list, [{ number: 7, url: PR(7), headOid: oid, base: 'main' }], 'number must match the URL; only well-formed entries');
  assert.equal(parseGhPrList('{"not":"a list"}'), undefined);
  assert.equal(parseGhPrList('nope'), undefined);
  let seen: { cmd: string; args: string[]; cwd?: string } | undefined;
  const exec = async (cmd: string, args: string[], o?: { cwd?: string }): Promise<ExecResult> => {
    seen = { cmd, args, cwd: o?.cwd };
    return { code: 0, stdout: JSON.stringify([{ number: 7, url: PR(7), headRefOid: oid, baseRefName: 'main' }]), stderr: '' };
  };
  const r = await fetchMergedPrsOfBranch('/repo', 'feat/x', { exec });
  assert.deepEqual(r, { prs: [{ number: 7, url: PR(7), headOid: oid, base: 'main' }] });
  assert.deepEqual(seen, { cmd: 'gh', args: ['pr', 'list', '--head', 'feat/x', '--state', 'merged', '--json', 'number,url,headRefOid,baseRefName', '--limit', '20'], cwd: '/repo' });
  seen = undefined;
  assert.ok('error' in (await fetchMergedPrsOfBranch('/repo', '--repo=evil/x', { exec })));
  assert.equal(seen, undefined, 'an option-like branch never reaches gh');
  const missing = await fetchMergedPrsOfBranch('/repo', 'feat', { exec: async () => ({ code: -1, stdout: '', stderr: '', missing: true }) });
  assert.ok('error' in missing && missing.error.kind === 'missing');
});

test('gh hosts: only github.com, GH_HOST and the hosts gh is logged in to are asked about', () => {
  const yml = 'github.com:\n    users:\n        me:\n    git_protocol: https\n    user: me\nGHE.Example.com:\n    user: me\n"quoted.example:8443":\n  user: x\n# comment:\nbad host:\n';
  assert.deepEqual(parseGhHostsYml(yml), ['github.com', 'ghe.example.com', 'quoted.example:8443']);
  assert.equal(ghHostsFile({ GH_CONFIG_DIR: '/c' }, '/h', 'linux'), path.join('/c', 'hosts.yml'));
  assert.equal(ghHostsFile({ XDG_CONFIG_HOME: '/x' }, '/h', 'linux'), path.join('/x', 'gh', 'hosts.yml'));
  assert.equal(ghHostsFile({ APPDATA: 'C:/A' }, 'C:/h', 'win32'), path.join('C:/A', 'GitHub CLI', 'hosts.yml'));
  assert.equal(ghHostsFile({}, '/h', 'darwin'), path.join('/h', '.config', 'gh', 'hosts.yml'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-gh-'));
  try {
    const file = path.join(dir, 'hosts.yml');
    assert.deepEqual([...ghHosts({}, file)], ['github.com'], 'no hosts file yet');
    fs.writeFileSync(file, yml);
    const hosts = ghHosts({ GH_HOST: 'Own.Example' }, file);
    assert.ok(hosts.has('github.com') && hosts.has('own.example') && hosts.has('ghe.example.com'));
    assert.ok(!hosts.has('attacker.example'));
    assert.ok(!ghHosts({ GH_HOST: 'bad host' }, file).has('bad host'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
