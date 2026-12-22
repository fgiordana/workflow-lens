// The preview page's fixture, stand-in host and server (scripts/preview/). The fixture is typed
// with the protocol's types (tsc); these tests check what types cannot: the ids pass the host's
// validators (the webview sends them back), every state the preview promises is in it, it holds
// nothing of this machine, the stand-in host answers each request like the real one, and the
// server stays on 127.0.0.1 inside preview/ and dist/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildFixture, emptyFixture } from '../scripts/preview/fixture';
import { R, S } from '../scripts/preview/fixtureCore';
import { createPreviewHost, initialUiState } from '../scripts/preview/host';
import { PREVIEW_HOST, allowedHost, resolveStatic, startPreviewServer } from '../scripts/preview/serve';
import type { HostToWebview, WebviewToHost } from '../src/shared/protocol';
import { AGENT_ID_RE, RUN_ID_RE, SESSION_ID_RE, parseAgentRef } from '../src/data/store';
import { STOPPABLE_AGENT_RE, STOPPABLE_TASK_RE, stopAgentProblem, stopTaskProblem } from '../src/shared/remote';
import { HEALTH_ID_RE, parseHealthAction, parseHealthViewRequest } from '../src/shared/health';
import { CONTEXT_ID_RE, SETTINGS_SOURCE_ID_RE, parseContextAction, parseContextView } from '../src/shared/context';
import { CLEANUP_DAYS, CODE_ID_RE, PR_URL_RE, parseCodeRequest } from '../src/shared/code';
import { SCRIPT_ID_RE, parseLibraryAction } from '../src/shared/library';
import { parseSessionAction } from '../src/shared/sessions';
import { DEF_ID_RE } from '../src/shared/definitions';
import { SKILL_ID_RE } from '../src/shared/skills';

const NOW = Date.UTC(2026, 11, 10, 15, 30);
const fx = buildFixture(NOW);

test('fixture: deterministic, JSON-safe, and nothing from this machine', () => {
  const json = JSON.stringify(fx);
  assert.equal(JSON.stringify(buildFixture(NOW)), json);
  assert.equal(JSON.stringify(JSON.parse(json)), json);
  const home = os.homedir();
  if (home && home !== '/Users/dev') assert.ok(!json.includes(home), 'the fixture contains this machine’s home folder');
  // The user name as a path segment (common names such as "node" or "vscode" appear as words).
  const user = os.userInfo().username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (user && user !== 'dev') assert.ok(!new RegExp(`/(?:Users|home)/${user}(?:/|")`).test(json), 'the fixture contains this machine’s user name');
  // Paths are under the invented home; tokens are recognisably fake.
  for (const m of json.matchAll(/"(\/Users\/[^/"]+)/g)) assert.equal(m[1], '/Users/dev');
  assert.ok(!/sk-ant-|ghp_(?!preview)/.test(json));
});

test('fixture: workflow, task, agent, definition, skill and library ids pass the host’s validators', () => {
  for (const r of fx.runs) {
    assert.match(r.runId, RUN_ID_RE);
    assert.match(r.sessionId, SESSION_ID_RE);
    for (const a of r.agents) assert.ok(parseAgentRef({ scope: 'run', runId: r.runId, agentKey: a.key }), a.key);
  }
  const flat = <T extends { children?: T[] }>(l: T[]): T[] => l.flatMap((a) => [a, ...flat(a.children ?? [])]);
  for (const a of flat(fx.agents)) assert.match(a.agentId, AGENT_ID_RE);
  for (const d of fx.defs) assert.match(d.id, DEF_ID_RE);
  for (const s of fx.skills) assert.match(s.id, SKILL_ID_RE);
  for (const g of fx.library.groups) {
    for (const s of g.scripts) assert.ok(parseLibraryAction({ action: 'open', scriptId: s.id }), s.id);
    for (const r of g.runs) if (r.scriptId) assert.match(r.scriptId, SCRIPT_ID_RE);
  }
  // A running background command, a Monitor and a background agent that can be stopped.
  const running = fx.tasks.filter((t) => t.status === 'running');
  assert.ok(running.some((t) => t.kind === 'bash') && running.some((t) => t.kind === 'monitor'));
  for (const t of running) {
    assert.match(t.id, STOPPABLE_TASK_RE);
    assert.equal(stopTaskProblem(t), '');
  }
  const bg = flat(fx.agents).filter((a) => a.background && a.status === 'running' && !a.parentAgentId);
  assert.ok(bg.length > 0);
  for (const a of bg) {
    assert.match(a.agentId, STOPPABLE_AGENT_RE);
    assert.equal(stopAgentProblem(a), '');
  }
  assert.ok(new Set(fx.runs.map((r) => r.status)).size >= 5, 'runs in most states');
});

test('fixture: sessions in every state, with context meters', () => {
  const { live, closed } = fx.liveSessions;
  for (const s of [...live, ...closed]) assert.ok(parseSessionAction({ action: 'openTranscript', sessionId: s.sessionId }), s.sessionId);
  assert.deepEqual(new Set(live.map((s) => s.state)), new Set(['waiting', 'busy', 'shell', 'idle', 'unknown']));
  assert.deepEqual(new Set(live.flatMap((s) => (s.waiting ? [s.waiting.kind] : []))), new Set(['permission', 'plan', 'question']));
  assert.ok(closed.length >= 3 && closed.every((s) => s.state === 'closed' && !s.live));
  const pct = live.filter((s) => s.contextTokens && s.contextWindow).map((s) => s.contextTokens! / s.contextWindow!);
  assert.ok(pct.some((p) => p >= 0.9) && pct.some((p) => p >= 0.7 && p < 0.9) && pct.some((p) => p < 0.5), `context meters: ${pct.map((p) => p.toFixed(2))}`);
});

test('fixture: spend over 7/30/90 days with budgets at 50 / 85 / 105 %', () => {
  for (const range of [7, 30, 90] as const) {
    const v = fx.spend[range];
    assert.equal(v.days.length, range);
    const sum = (rows: Array<{ usd: number }>) => rows.reduce((n, r) => n + r.usd, 0);
    assert.ok(Math.abs(sum(v.byKind) - v.total.usd) < 1, `${range}: by kind adds up`);
    assert.ok(Math.abs(sum(v.byProject) - v.total.usd) < 1, `${range}: by project adds up`);
    const ratio = Object.fromEntries((v.budgets ?? []).map((b) => [b.period, Math.round((b.spent / b.limit) * 100)]));
    assert.deepEqual(ratio, { daily: 50, weekly: 85, monthly: 105 });
    for (const r of v.topRuns) if (fx.runs.some((x) => x.runId === r.runId)) assert.match(r.runId!, RUN_ID_RE);
  }
  assert.ok(fx.spend[30].anomaly, 'today is an anomaly');
});

test('fixture: health problems of each kind and fix, hooks with runs, MCP servers in each status', () => {
  const h = fx.health;
  assert.deepEqual(new Set(h.problems.map((g) => g.kind)), new Set(['denied', 'sandbox', 'hook', 'mcp', 'tool', 'api']));
  assert.deepEqual(new Set(h.problems.flatMap((g) => (g.fix ? [g.fix.kind] : []))), new Set(['allowRule', 'copyRule', 'sandboxNetwork', 'sandboxFs', 'hook', 'mcp', 'hint']));
  assert.ok(h.problems.some((g) => g.noFix) && h.problems.some((g) => !g.fix && !g.noFix));
  const allow = h.problems.find((g) => g.fix?.kind === 'allowRule')!;
  assert.ok(parseHealthAction({ action: 'allowRule', group: allow.id }));
  for (const g of h.problems) {
    assert.match(g.id, HEALTH_ID_RE);
    for (const e of g.examples) assert.ok(parseHealthAction({ action: 'openExample', id: e.id }), e.id);
  }
  for (const k of h.hooks.hooks) assert.ok(parseHealthAction({ action: 'openHook', id: k.id }), k.id);
  assert.deepEqual(new Set(h.hooks.hooks.flatMap((k) => k.runs?.recent.map((r) => r.status) ?? [])), new Set(['ok', 'failed', 'blocked', 'cancelled', 'timeout']));
  assert.deepEqual(new Set(h.hooks.hooks.map((k) => k.type)), new Set(['command', 'http', 'prompt', 'mcp_tool']));
  assert.ok(h.hooks.unmatched.length && h.hooks.sources.some((s) => s.error));
  for (const s of h.mcp.servers) assert.ok(parseHealthAction({ action: 'openMcpSource', id: s.id, index: 0 }), s.id);
  assert.deepEqual(new Set(h.mcp.servers.map((s) => s.status)), new Set(['connected', 'failed', 'needs-auth', 'pending', 'unknown']));
  assert.ok(h.mcp.servers.some((s) => !s.configured));
});

test('fixture: context memory files, read-only memory folder, effective settings with overrides and a redacted env', () => {
  const c = fx.context;
  const api = c.memory[c.folders[0].path];
  const files = Object.values(c.memory).flatMap((m) => m.files);
  for (const f of files) {
    assert.match(f.id, CONTEXT_ID_RE);
    assert.ok(c.files[f.id], `content of ${f.display}`);
    assert.ok(parseContextAction({ action: 'open', id: f.id, folder: api.folder }));
  }
  assert.deepEqual(new Set(api.files.map((f) => f.load)), new Set(['startup', 'demand', 'off']));
  assert.ok(api.files.some((f) => f.readOnly) && api.files.some((f) => f.external) && api.memoryIndex?.entries.some((e) => e.missing) && api.memoryIndex.unindexed.length);
  assert.ok(Object.values(c.memory).some((m) => m.memoryReadOnly && m.truncated));
  for (const s of Object.values(c.settings)) {
    for (const src of s.sources) assert.match(src.id, SETTINGS_SOURCE_ID_RE);
    for (const e of s.entries) assert.ok(s.sources.some((x) => x.id === e.source), `${e.path.join('.')}: source ${e.source}`);
  }
  const entries = c.settings[api.folder!].entries;
  assert.ok(entries.some((e) => e.overridden.length) && entries.some((e) => e.value.secret === 'redacted') && entries.some((e) => e.value.secret === 'hidden'));
  const env = entries.filter((e) => e.value.secret === 'env');
  assert.ok(env.length && env.every((e) => e.value.text === '' && c.env[`${e.source}\0${e.path[1]}`]), 'env values are left out and revealable');
  assert.ok(parseContextAction({ action: 'revealEnv', source: env[0].source, key: env[0].path[1], folder: api.folder }));
});

test('fixture: pull requests in each state, commits, worktrees, storage and cleanup lists', () => {
  const c = fx.code;
  const prs = c.prs.all.prs;
  for (const p of prs) {
    assert.match(p.url, PR_URL_RE);
    assert.ok(parseCodeRequest({ action: 'openPr', url: p.url }));
  }
  const st = c.statuses;
  assert.deepEqual(new Set(st.flatMap((s) => (s.state ? [s.state] : []))), new Set(['OPEN', 'MERGED', 'CLOSED']));
  assert.ok(st.some((s) => s.isDraft) && st.some((s) => s.pending) && st.some((s) => s.error?.kind === 'auth') && st.some((s) => s.error?.kind === 'notfound'));
  assert.ok(st.some((s) => s.checks && s.checks.fail && s.checks.pending));
  for (const s of c.prs.all.sessions) for (const k of s.commits) assert.ok(parseCodeRequest({ action: 'openCommit', id: k.id }), k.id);
  const trees = c.worktrees.repos.flatMap((r) => r.worktrees);
  for (const w of trees) assert.ok(parseCodeRequest({ action: 'worktree', op: 'open', id: w.id }), w.id);
  assert.ok(trees.some((w) => w.dirty) && trees.some((w) => w.locked) && trees.some((w) => w.prunable) && trees.some((w) => w.detached));
  assert.deepEqual(new Set(trees.flatMap((w) => (w.stale ? [w.stale] : []))), new Set(['idle', 'merged', 'missing']));
  // Squash-merged: git does not see it merged, but its pull request (same head branch) is.
  const merged = st.filter((s) => s.state === 'MERGED').map((s) => s.head);
  assert.ok(trees.some((w) => w.merged === false && w.ahead && merged.includes(w.branch)));
  for (const days of CLEANUP_DAYS) for (const p of c.storage.projects) assert.ok(c.cleanup[`${p.slug}:${days}`], `${p.slug}:${days}`);
  assert.ok(Object.values(c.cleanup).some((l) => l.sessions.length) && Object.values(c.cleanup).some((l) => l.error));
  for (const id of [CODE_ID_RE]) assert.ok(trees.every((w) => id.test(w.id)));
});

/** A host whose replies are collected; timers run when `flush` is called. */
function harness(query = '') {
  const sent: HostToWebview[] = [];
  const timers: Array<() => void> = [];
  const host = createPreviewHost(fx, new URLSearchParams(query), (m) => sent.push(m), { schedule: (fn) => void timers.push(fn), requestStepMs: 1 });
  const post = (m: WebviewToHost) => {
    sent.length = 0;
    host.api.postMessage(m);
    while (timers.length) timers.shift()!();
    return [...sent];
  };
  return { host, post };
}

test('host: ready sends state (logs left out, like the real host), definitions, skills and open sessions', () => {
  const { post } = harness();
  const out = post({ type: 'ready' });
  assert.deepEqual(out.map((m) => m.type), ['state', 'definitions', 'skills', 'liveSessions']);
  const state = out[0] as Extract<HostToWebview, { type: 'state' }>;
  assert.ok(state.runs.every((r) => r.logs.length === 0 && typeof r.logCount === 'number'));
  assert.ok(state.tasks.every((t) => t.eventLog === undefined));
  const live = out[3] as Extract<HostToWebview, { type: 'liveSessions' }>;
  assert.equal(live.view.closed, null);
  assert.equal(live.view.waitingCount, 2, 'waiting sessions of the workspace');
});

test('host: each section’s request gets its data', () => {
  const { post } = harness();
  const one = <T extends HostToWebview['type']>(m: WebviewToHost, type: T) => {
    const out = post(m).filter((x) => x.type === type);
    assert.equal(out.length, 1, `${m.type} → ${type}`);
    return out[0] as Extract<HostToWebview, { type: T }>;
  };
  assert.ok(one({ type: 'selectRun', runId: R.triageDone }, 'runOutput').result);
  const run = fx.runs.find((r) => r.runId === R.triage)!;
  assert.ok(one({ type: 'selectAgent', ref: { scope: 'run', runId: run.runId, agentKey: run.agents[0].key } }, 'agentDetail').detail);
  assert.ok(one({ type: 'selectRequests', ref: { scope: 'run', runId: run.runId, agentKey: run.agents[0].key } }, 'agentRequests').view?.rows.length);
  const mon = fx.tasks.find((t) => t.kind === 'monitor' && t.status === 'running')!;
  assert.deepEqual(post({ type: 'selectTask', sessionId: mon.sessionId, taskId: mon.id }).map((m) => m.type), ['taskOutput', 'taskEvents']);
  assert.ok(one({ type: 'loadTaskOutput', sessionId: mon.sessionId, taskId: mon.id, bytes: 65536 }, 'taskOutputFull').text);
  assert.ok(one({ type: 'watchSessions', on: true }, 'liveSessions').view.closed?.length);
  assert.equal(one({ type: 'watchSpend', range: 90 }, 'spend').view.range, 90);
  assert.deepEqual(post({ type: 'watchSpend', range: null }), []);
  const hv = one({ type: 'healthView', visible: true, days: 30, allProjects: true }, 'health').view;
  assert.ok(parseHealthViewRequest({ visible: true, days: 30, allProjects: true }));
  assert.equal(hv.days, 30);
  assert.equal(hv.allProjects, true);
  assert.deepEqual(post({ type: 'healthView', visible: false }), []);
  const folder = fx.context.folders[0].path;
  const file = fx.context.memory[folder].files[0].id;
  const ctx = post({ type: 'contextView', visible: true, folder, tab: 'memory', selected: file });
  assert.ok(parseContextView({ visible: true, folder, tab: 'memory', selected: file }));
  assert.deepEqual(ctx.map((m) => m.type), ['context', 'contextFile']);
  assert.ok((ctx[0] as Extract<HostToWebview, { type: 'context' }>).view.memory?.files.length);
  assert.ok(one({ type: 'contextView', visible: true, folder, tab: 'settings', selected: null }, 'context').view.settings?.entries.length);
  assert.ok(one({ type: 'contextAction', folder, action: 'refresh' }, 'context').view.settings, 'refresh keeps the Settings tab');
  const envEntry = fx.context.settings[folder].entries.find((e) => e.value.secret === 'env')!;
  assert.ok(one({ type: 'contextAction', folder, action: 'revealEnv', source: envEntry.source, key: envEntry.path[1] }, 'contextEnvValue').value);
  assert.ok(one({ type: 'libraryVisible', visible: true }, 'library').view.groups.length);
  assert.deepEqual(post({ type: 'libraryVisible', visible: false }), []);
  const cmp = one({ type: 'compareRuns', runId: R.triageDone }, 'compare');
  assert.equal(fx.runs.find((r) => r.runId === cmp.runIds[1])?.name, 'triage-issues');
});

test('host: Code requests (tabs, the selected session’s files, statuses of visible rows, cleanup lists)', () => {
  const { post } = harness();
  const code = (m: WebviewToHost) => post(m).filter((x): x is Extract<HostToWebview, { type: 'code' }> => x.type === 'code');
  const [prs] = code({ type: 'code', action: 'view', tab: 'prs', all: false, session: S.main });
  assert.equal(prs.kind, 'prs');
  if (prs.kind === 'prs') {
    assert.equal(prs.view.scope, 'workspace');
    assert.ok(prs.view.sessions.find((s) => s.sessionId === S.main)?.files?.length);
    assert.ok(prs.view.sessions.filter((s) => s.sessionId !== S.main).every((s) => s.files === undefined));
  }
  const [all] = code({ type: 'code', action: 'view', tab: 'prs', all: true });
  assert.ok(all.kind === 'prs' && all.view.scope === 'all');
  const [again] = code({ type: 'code', action: 'refresh', tab: 'prs' });
  assert.ok(again.kind === 'prs' && again.view.scope === 'all', 'refresh keeps the scope');
  const urls = fx.code.prs.workspace.prs.slice(0, 2).map((p) => p.url);
  const [st] = code({ type: 'code', action: 'visiblePrs', urls });
  assert.ok(st.kind === 'status' && st.statuses.every((s) => urls.includes(s.url)) && st.statuses.length === 2);
  assert.equal(code({ type: 'code', action: 'view', tab: 'worktrees' })[0].kind, 'worktrees');
  assert.equal(code({ type: 'code', action: 'view', tab: 'storage' })[0].kind, 'storage');
  const slug = fx.code.storage.projects[0].slug;
  const [cl] = code({ type: 'code', action: 'cleanupList', slug, days: 60 });
  assert.ok(cl.kind === 'cleanup' && cl.list?.sessions.length);
  assert.ok(parseCodeRequest({ type: 'code', action: 'cleanupList', slug, days: 60 }));
});

test('host: Stop walks a request through queued → delivered → done, then the task / agent / run stops', () => {
  const { host, post } = harness();
  const task = fx.tasks.find((t) => t.status === 'running')!;
  const out = post({ type: 'stopTask', sessionId: task.sessionId, taskId: task.id });
  const states = out.filter((m): m is Extract<HostToWebview, { type: 'state' }> => m.type === 'state');
  assert.deepEqual(
    states.map((s) => s.requests.find((r) => r.taskId === task.id)?.state),
    ['queued', 'delivered', 'done'],
  );
  assert.equal(states[2].tasks.find((t) => t.id === task.id)?.status, 'killed');
  const flat = <T extends { children?: T[] }>(l: T[]): T[] => l.flatMap((a) => [a, ...flat(a.children ?? [])]);
  const agent = flat(fx.agents).find((a) => a.background && a.status === 'running')!;
  const after = post({ type: 'stopAgent', sessionId: agent.sessionId, agentId: agent.agentId }).at(-1) as Extract<HostToWebview, { type: 'state' }>;
  assert.equal(flat(after.agents).find((a) => a.agentId === agent.agentId)?.status, 'stopped');
  const last = post({ type: 'action', runId: R.triage, action: 'stop' }).at(-1) as Extract<HostToWebview, { type: 'state' }>;
  const stopped = last.runs.find((r) => r.runId === R.triage)!;
  assert.equal(stopped.status, 'stopped');
  assert.ok(stopped.agents.every((a) => a.status !== 'running' && a.status !== 'queued'), 'no agent left running in a stopped run');
  // Resume starts a new run in the extension: here only the request goes through.
  const resumed = post({ type: 'action', runId: R.triageFailed, action: 'resume' }).at(-1) as Extract<HostToWebview, { type: 'state' }>;
  assert.equal(resumed.runs.find((r) => r.runId === R.triageFailed)?.status, 'failed');
  assert.equal(host.requests().length, 4);
  // The fixture itself is not changed (a reload starts over).
  assert.equal(fx.tasks.find((t) => t.id === task.id)?.status, 'running');
});

test('host: Pause is a stop request (purpose pause), then the run shows saved progress; ?pause= previews each state', () => {
  const { host, post } = harness();
  const out = post({ type: 'action', runId: R.triage, action: 'pause' });
  const states = out.filter((m): m is Extract<HostToWebview, { type: 'state' }> => m.type === 'state');
  const req = host.requests().find((r) => r.runId === R.triage)!;
  assert.equal(req.action, 'stop');
  assert.equal(req.purpose, 'pause');
  const last = states.at(-1)!.runs.find((r) => r.runId === R.triage)!;
  assert.equal(last.status, 'stopped');
  assert.equal(last.pausing, undefined);
  assert.ok(last.pause && last.pause.calls.length > 0 && last.pause.calls.every((c) => c.outcome === 'waiting'));
  const cancelled = post({ type: 'pauseOp', runId: R.triage, op: 'delete' }).at(-1) as Extract<HostToWebview, { type: 'state' }>;
  assert.equal(cancelled.runs.find((r) => r.runId === R.triage)?.pause, undefined);
  for (const q of ['stopping', 'waiting-chat', 'saving', 'saved', 'failed', 'completed']) {
    const st = harness(`?pause=${q}`).post({ type: 'ready' }).find((m): m is Extract<HostToWebview, { type: 'state' }> => m.type === 'state')!;
    const run = st.runs.find((r) => r.pause || r.pausing);
    assert.ok(run, q);
    if (['stopping', 'waiting-chat', 'saving'].includes(q)) assert.equal(run!.pausing?.state, q);
    else assert.ok(run!.pause, q);
    if (q === 'failed') assert.ok(run!.pause!.trees[0].error);
    if (q === 'completed') assert.ok(run!.pause!.completed);
  }
});

test('host: the query string picks the section, sub-tab and item (initial UI state)', () => {
  const ui = (q: string) => initialUiState(fx, new URLSearchParams(q));
  assert.equal(ui('').section, 'runs');
  assert.equal(ui('?section=health&sub=mcp&pick=sentry').health?.server, fx.health.mcp.servers.find((s) => s.name === 'sentry')!.id);
  assert.equal(ui('?section=health&sub=hooks').health?.tab, 'hooks');
  const c = ui('?section=context&sub=settings&folder=atlas-web').context!;
  assert.equal(c.tab, 'settings');
  assert.equal(c.folder, fx.context.folders[1].path);
  assert.equal(ui('?section=code&sub=worktrees&pick=docs-release-3.2').code?.worktree, fx.code.worktrees.repos[0].worktrees.find((w) => w.branch === 'docs/release-3.2')!.id);
  assert.equal(ui('?section=code&all=1').code?.all, true);
  assert.equal(ui('?section=spend&range=90&table=1').spendRange, 90);
  assert.equal(ui('?section=sessions&closed=1&pick=Release notes for 3.2').liveSession, S.release);
  assert.equal(ui('?compare=1&run=' + R.triageDone).compare?.[0], R.triageDone);
  assert.equal(ui('?view=library&lib=bump-deps').libraryName, 'bump-deps');
  assert.equal(ui('?task=Watch CI for PR %23418').section, 'tasks');
  // The empty fixture has every part (the page also fills an older fixture.json's missing parts).
  const empty = emptyFixture(NOW);
  for (const k of Object.keys(fx)) assert.ok(k in empty, k);
});

test('server: only preview/ and dist/ files, no traversal, no other hosts', () => {
  const root = path.resolve(__dirname, '..');
  assert.ok(resolveStatic(root, '/preview/index.html'));
  for (const bad of ['/package.json', '/preview/../package.json', '/preview/%2e%2e/package.json', '/dist/..%2fpackage.json', '/preview/', '/preview/.', '/src/shared/protocol.ts', '/preview/%00', '/dist/../../etc/passwd', '/preview/..\\package.json', '/node_modules/preact/package.json', '/preview/%E0%A4%A']) {
    assert.equal(resolveStatic(root, bad), undefined, bad);
  }
  assert.ok(allowedHost('127.0.0.1:5177', 5177) && allowedHost('localhost:5177', 5177));
  assert.ok(!allowedHost('evil.example:5177', 5177) && !allowedHost('127.0.0.1:80', 5177) && !allowedHost(undefined, 5177));
});

test('server: listens on 127.0.0.1 only and prints a 127.0.0.1 URL', async () => {
  const root = path.resolve(__dirname, '..');
  let started: Awaited<ReturnType<typeof startPreviewServer>>;
  try {
    started = await startPreviewServer(root, 0);
  } catch (e) {
    // A sandbox without sockets: the address checks above still ran.
    test.skip?.(`cannot listen here: ${(e as Error).message}`);
    return;
  }
  const { server, port, url } = started;
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    assert.equal(addr.address, PREVIEW_HOST);
    assert.equal(url, `http://127.0.0.1:${port}/preview/index.html`);
    const get = (p: string, host = `127.0.0.1:${port}`, method = 'GET') =>
      new Promise<{ status: number; body: string; type?: string }>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { Host: host } }, (res) => {
          let body = '';
          res.on('data', (c) => (body += c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body, type: res.headers['content-type'] }));
        });
        req.on('error', reject);
        req.end();
      });
    const page = await get('/preview/index.html');
    assert.equal(page.status, 200);
    assert.match(page.type ?? '', /text\/html/);
    assert.match(page.body, /dist\/preview\.js/);
    assert.equal((await get('/')).status, 302);
    assert.equal((await get('/package.json')).status, 404);
    assert.equal((await get('/preview/index.html', `evil.example:${port}`)).status, 421);
    assert.equal((await get('/preview/index.html', undefined, 'POST')).status, 405);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
