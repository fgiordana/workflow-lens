import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { liveSessions } from '../src/data/live';
import { cleanTerminalText, readOutputTail } from '../src/data/output';
import { JsonlTail } from '../src/data/jsonl';
import { WorkflowStore, defaultConfigDir, defaultProjectsDir } from '../src/data/store';
import { BackgroundTaskTracker, checkTaskOutputPath, describeSummary, exitCodeOf, parseTaskNotification, taskStatus, taskView } from '../src/data/tasks';
import { DEFAULT_PRICES, buildPriceTable, sumCosts } from '../src/shared/pricing';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wflens-tasks-'));
const approx = (actual: number, expected: number, msg?: string) => assert.ok(Math.abs(actual - expected) < 1e-9, `${msg ?? ''} expected ${expected}, got ${actual}`);
const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const ts = (s: number) => new Date(T0 + s * 1000).toISOString();

const SID = '11111111-2222-4333-8444-555555555555';
const note = (body: string) => `<task-notification>\n${body}\n</task-notification>`;

// ------------------------------------------------------------------ notifications

test('parseTaskNotification: commands, monitors, agents, orphans, malformed', () => {
  const ok = parseTaskNotification(
    note(`<task-id>bexit0aa</task-id>
<tool-use-id>toolu_1</tool-use-id>
<output-file>/tmp/x/${SID}/tasks/bexit0aa.output</output-file>
<status>completed</status>
<summary>Background command "Run &quot;all&quot; tests &lt;fast&gt;" completed (exit code 0)</summary>`),
  )!;
  assert.deepEqual(ok.taskIds, ['bexit0aa']);
  assert.equal(ok.toolUseId, 'toolu_1');
  assert.equal(ok.status, 'completed');
  assert.equal(ok.summary, 'Background command "Run "all" tests <fast>" completed (exit code 0)');
  assert.equal(exitCodeOf(ok.summary), 0);
  assert.equal(describeSummary(ok.summary), 'Run "all" tests <fast>');

  const bad = parseTaskNotification(note('<task-id>bexit1aa</task-id>\n<status>failed</status>\n<summary>Background command "Build" failed with exit code 2</summary>'))!;
  assert.equal(bad.status, 'failed');
  assert.equal(exitCodeOf(bad.summary), 2);

  const killed = parseTaskNotification(note('<task-id>bkill0aa</task-id>\n<status>killed</status>\n<summary>Background command "Serve" was stopped</summary>'))!;
  assert.equal(killed.status, 'killed');
  assert.equal(exitCodeOf(killed.summary), undefined);

  // A Monitor event has no status; its event text may contain tag-like content.
  const ev = parseTaskNotification(note('<task-id>bmon00aa</task-id>\n<summary>Monitor event: "CI jobs"</summary>\n<event>job <status>failed</status> at 10:02</event>'))!;
  assert.equal(ev.status, undefined);
  assert.equal(ev.event, 'job <status>failed</status> at 10:02');
  assert.equal(describeSummary(ev.summary), 'CI jobs');

  const ended = parseTaskNotification(note('<task-id>bmon00aa</task-id>\n<status>completed</status>\n<summary>Monitor "CI jobs" stream ended</summary>\n<event>exit 0</event>'))!;
  assert.equal(ended.status, 'completed');
  assert.equal(ended.event, 'exit 0');

  // An agent's result is free text: tags inside it must not be read as the header.
  const agent = parseTaskNotification(
    note(`<task-id>a0123456789abcdef</task-id>
<status>completed</status>
<summary>Agent "Review" finished</summary>
<note>may notify more than once</note>
<result>Done. <status>failed</status> was a string in the code.</result>
<usage><subagent_tokens>306916</subagent_tokens><tool_uses>39</tool_uses><duration_ms>478975</duration_ms></usage>`),
  )!;
  assert.equal(agent.status, 'completed');
  assert.match(agent.result!, /was a string/);
  assert.deepEqual(agent.usage, { tokens: 306916, toolUses: 39, durationMs: 478975 });

  const agentFail = parseTaskNotification(note('<task-id>a0123456789abcdee</task-id>\n<status>failed</status>\n<summary>Agent "Fix" failed: Agent terminated early due to an API error</summary>'))!;
  assert.equal(agentFail.status, 'failed');

  const orphans = parseTaskNotification(
    note(`<task-id>borph1aa</task-id>
<task-id>borph2aa</task-id>
<task-id>__orphan_summary__:shell</task-id>
<status>stopped</status>
<summary>2 background shell command tasks didn't finish before the previous session ended. Task ids: borph1aa, borph2aa.</summary>`),
  )!;
  assert.deepEqual(orphans.taskIds, ['borph1aa', 'borph2aa']);

  // Rendered inside a system reminder, with surrounding text.
  assert.equal(parseTaskNotification(`<system-reminder>\nnoise\n${note('<task-id>bwrap0aa</task-id>\n<status>completed</status>')}\n</system-reminder>`)?.taskIds[0], 'bwrap0aa');

  assert.equal(parseTaskNotification(undefined), undefined);
  assert.equal(parseTaskNotification(42), undefined);
  assert.equal(parseTaskNotification('plain text'), undefined);
  assert.equal(parseTaskNotification(note('<summary>Stop hook feedback</summary>')), undefined, 'no task id');
  assert.equal(parseTaskNotification(note('<task-id>../etc</task-id><status>completed</status>')), undefined, 'invalid task id');
  assert.equal(parseTaskNotification('<task-notification><task-id>btrunc0a</task-id><status>compl')?.taskIds[0], 'btrunc0a', 'truncated: still parsed');
});

// ------------------------------------------------------------------ tracker

const bashUse = (id: string, s: number, input: object) => ({ type: 'assistant', timestamp: ts(s), message: { id: `m-${id}`, content: [{ type: 'tool_use', id, name: 'Bash', input }] } });
const result = (toolUseId: string, s: number, toolUseResult: object | undefined, text = '') => ({
  type: 'user',
  timestamp: ts(s),
  toolUseResult,
  message: { content: [{ type: 'tool_result', tool_use_id: toolUseId, content: text }] },
});
const enqueue = (s: number, body: string) => ({ type: 'queue-operation', operation: 'enqueue', timestamp: ts(s), content: note(body) });
const queued = (s: number, body: string) => ({ type: 'attachment', timestamp: ts(s), attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: note(body) } });
const delivered = (s: number, body: string) => ({ type: 'user', timestamp: ts(s), origin: { kind: 'task-notification' }, message: { content: note(body) } });

test('BackgroundTaskTracker: launch -> result -> notification, duplicates, owner', () => {
  const tr = new BackgroundTaskTracker();
  const out = `/private/tmp/claude-501/p/${SID}/tasks/bbuild01.output`;
  tr.ingest(bashUse('toolu_b1', 0, { command: 'npm test\n--all', description: 'Run the tests', run_in_background: true }));
  tr.ingest(result('toolu_b1', 1, { stdout: '', backgroundTaskId: 'bbuild01', backgroundOutputPath: out }, 'Command running in background with ID: bbuild01.'));
  const body = '<task-id>bbuild01</task-id>\n<tool-use-id>toolu_b1</tool-use-id>\n<status>completed</status>\n<summary>Background command "Run the tests" completed (exit code 3)</summary>';
  tr.ingest(enqueue(90, body));
  assert.equal(tr.ingest(queued(91, body)), false, 'the attachment copy is a duplicate');
  assert.equal(tr.ingest(delivered(92, body)), false, 'the delivered copy is a duplicate');
  const t = tr.tasks.get('bbuild01')!;
  assert.equal(t.kind, 'bash');
  assert.equal(t.command, 'npm test\n--all');
  assert.equal(t.description, 'Run the tests');
  assert.equal(t.outputPath, out);
  assert.equal(t.toolUseId, 'toolu_b1');
  assert.equal(t.startedAt, T0, 'started when the tool was called');
  assert.equal(t.endedAt, T0 + 90_000);
  assert.equal(t.exitCode, 3);
  assert.equal(taskStatus(t, true, T0 + 100_000), 'failed', 'completed with a non-zero exit code');
  const v = taskView(t, { sessionId: SID, project: 'p', live: false, now: T0 + 100_000 });
  assert.equal(v.status, 'failed');
  assert.equal(v.endedAt, T0 + 90_000);

  // Text fallback (no toolUseResult), launched by an agent.
  tr.ingest(bashUse('toolu_b2', 10, { command: 'sleep 100', run_in_background: true }), 'aowner00001');
  tr.ingest(result('toolu_b2', 11, undefined, `Command running in background with ID: bsleep01. Output is being written to: /private/tmp/claude-501/p/${SID}/tasks/bsleep01.output. You will be notified.`), 'aowner00001');
  const s2 = tr.tasks.get('bsleep01')!;
  assert.equal(s2.ownerAgentId, 'aowner00001');
  assert.equal(s2.outputPath, `/private/tmp/claude-501/p/${SID}/tasks/bsleep01.output`);
  assert.equal(taskStatus(s2, true, T0), 'running');
  assert.equal(taskStatus(s2, false, T0), 'unknown', 'session not live and no notification');

  // TaskStop: the call alone changes nothing; a failed stop leaves the task running; a successful one kills it.
  const stopUse = (id: string, s: number) => ({ type: 'assistant', timestamp: ts(s), message: { content: [{ type: 'tool_use', id, name: 'TaskStop', input: { task_id: 'bsleep01' } }] } });
  tr.ingest(stopUse('toolu_s0', 19));
  assert.equal(taskStatus(s2, true, T0), 'running', 'a pending stop is not a stop');
  tr.ingest({ type: 'user', timestamp: ts(19), toolUseResult: 'Error: No task found', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_s0', is_error: true, content: '<tool_use_error>No task found with ID: bsleep01</tool_use_error>' }] } });
  assert.equal(taskStatus(s2, true, T0), 'running', 'a failed stop leaves it running');
  tr.ingest(stopUse('toolu_s', 20));
  tr.ingest(result('toolu_s', 21, { message: 'Successfully stopped task: bsleep01 (sleep 100)', task_id: 'bsleep01', task_type: 'local_bash' }, '{"message":"Successfully stopped task"}'));
  assert.equal(taskStatus(s2, true, T0), 'killed');
  // A stop whose result has no structured part still counts when it is not an error.
  tr.ingest(bashUse('toolu_b3', 22, { command: 'sleep 200', run_in_background: true }));
  tr.ingest(result('toolu_b3', 23, { backgroundTaskId: 'bsleep02' }));
  tr.ingest({ type: 'assistant', timestamp: ts(24), message: { content: [{ type: 'tool_use', id: 'toolu_k', name: 'KillShell', input: { shell_id: 'bsleep02' } }] } });
  tr.ingest(result('toolu_k', 25, undefined, 'Shell bsleep02 killed'));
  assert.equal(taskStatus(tr.tasks.get('bsleep02')!, true, T0), 'killed');

  // A plain (foreground) Bash call never becomes a task.
  tr.ingest(bashUse('toolu_fg', 30, { command: 'ls' }));
  tr.ingest(result('toolu_fg', 31, { stdout: 'a\nb' }, 'a\nb'));
  assert.equal(tr.tasks.size, 3);
});

test('BackgroundTaskTracker: tool output that quotes the launch message is not a launch', () => {
  const tr = new BackgroundTaskTracker();
  const quote = `Command running in background with ID: bxyz1234. Output is being written to: /private/tmp/claude-501/p/${SID}/tasks/bxyz1234.output`;
  // A foreground grep over a transcript: the structured result has no backgroundTaskId.
  tr.ingest(bashUse('toolu_g', 0, { command: 'grep -h "running in background" *.jsonl', description: 'Search transcripts' }));
  tr.ingest(result('toolu_g', 1, { stdout: quote, stderr: '', interrupted: false }, quote));
  // A Read of a test file, with the sentence in the middle.
  tr.ingest({ type: 'assistant', timestamp: ts(2), message: { content: [{ type: 'tool_use', id: 'toolu_r', name: 'Read', input: { file_path: '/x/test.ts' } }] } });
  tr.ingest(result('toolu_r', 3, { type: 'text', file: { content: quote } }, `12\t${quote}`));
  // A foreground agent whose report quotes it: still recorded as an agent result.
  tr.ingest(result('toolu_ag', 4, { status: 'completed', agentId: 'aquoter000001', totalDurationMs: 5 }, `I saw "${quote}" in the logs.`));
  // No structured result, but not a background launch (no run_in_background), or not at the start.
  tr.ingest(bashUse('toolu_f2', 5, { command: 'cat notes.txt' }));
  tr.ingest(result('toolu_f2', 6, undefined, quote));
  tr.ingest(bashUse('toolu_f3', 7, { command: 'sleep 1', run_in_background: true }));
  tr.ingest(result('toolu_f3', 8, undefined, `note: ${quote}`));
  // No pending launch at all (the call was never seen).
  tr.ingest(result('toolu_unknown', 9, undefined, quote));
  assert.equal(tr.tasks.size, 0, 'no phantom task');
  assert.equal(tr.agentLaunches.get('aquoter000001')?.returned, true, 'the agent result is not swallowed');
  assert.equal(tr.returnedToolUses.get('toolu_ag')?.isError, false);
  // The real thing, both shapes: a structured result, and the text-only fallback.
  tr.ingest(bashUse('toolu_ok', 10, { command: 'npm run dev', run_in_background: true }));
  tr.ingest(result('toolu_ok', 11, { stdout: '', backgroundTaskId: 'breal0001' }, 'Command running in background with ID: breal0001.'));
  tr.ingest(bashUse('toolu_ok2', 12, { command: 'npm run watch', run_in_background: true }));
  tr.ingest(result('toolu_ok2', 13, undefined, quote.replace(/bxyz1234/g, 'breal0002')));
  assert.deepEqual([...tr.tasks.keys()].sort(), ['breal0001', 'breal0002']);
  assert.equal(tr.tasks.get('breal0002')!.outputPath, `/private/tmp/claude-501/p/${SID}/tasks/breal0002.output`);
  // Moved to the background after a timeout: only the structured result says so.
  tr.ingest(bashUse('toolu_mv', 14, { command: 'make all', timeout: 120000 }));
  tr.ingest(result('toolu_mv', 15, { stdout: '', backgroundTaskId: 'bmoved001', timedOutAfterMs: 120000 }, 'Command did not complete within its 120s timeout and was moved to the background (ID: bmoved001).'));
  assert.equal(tr.tasks.get('bmoved001')?.command, 'make all');
});

test('BackgroundTaskTracker: task_status snapshots, Monitors, agents and workflows', () => {
  const tr = new BackgroundTaskTracker();
  // Only a running snapshot (the launch happened before the transcript tail we read).
  tr.ingest({
    type: 'attachment',
    timestamp: ts(5),
    attachment: { type: 'task_status', taskId: 'bsnap001', taskType: 'local_bash', description: 'Serve the site', status: 'running', outputFilePath: '/x/tasks/bsnap001.output', shell: { command: 'python3 -m http.server', kind: 'bash', toolUseId: 'toolu_x' } },
  });
  const snap = tr.tasks.get('bsnap001')!;
  assert.equal(snap.description, 'Serve the site');
  assert.equal(snap.command, 'python3 -m http.server');
  assert.equal(taskStatus(snap, true, T0), 'running');

  // Monitor: events, then expiry.
  tr.ingest({ type: 'assistant', timestamp: ts(0), message: { content: [{ type: 'tool_use', id: 'toolu_m', name: 'Monitor', input: { command: 'tail -f log', description: 'Watch the log', timeout_ms: 60_000 } }] } });
  tr.ingest(result('toolu_m', 1, { taskId: 'bmonit01', timeoutMs: 60_000, persistent: false }, 'Monitor started (task bmonit01, expires in 1m)'));
  tr.ingest(enqueue(10, '<task-id>bmonit01</task-id>\n<summary>Monitor event: "Watch the log"</summary>\n<event>ERROR one</event>'));
  tr.ingest(queued(11, '<task-id>bmonit01</task-id>\n<summary>Monitor event: "Watch the log"</summary>\n<event>ERROR one</event>'));
  tr.ingest(enqueue(20, '<task-id>bmonit01</task-id>\n<summary>Monitor event: "Watch the log"</summary>\n<event>ERROR two</event>'));
  const m = tr.tasks.get('bmonit01')!;
  assert.equal(m.kind, 'monitor');
  assert.equal(m.events, 2, 'the duplicate event is counted once');
  assert.equal(m.lastEvent, 'ERROR two');
  assert.equal(m.expiresAt, T0 + 61_000);
  assert.equal(taskStatus(m, true, T0 + 30_000), 'running');
  assert.equal(taskStatus(m, true, T0 + 62_000), 'expired');
  // A persistent Monitor never expires.
  tr.ingest({ type: 'assistant', timestamp: ts(0), message: { content: [{ type: 'tool_use', id: 'toolu_p', name: 'Monitor', input: { command: 'x', persistent: true } }] } });
  tr.ingest(result('toolu_p', 1, { taskId: 'bpersi01', timeoutMs: 60_000, persistent: true }));
  assert.equal(taskStatus(tr.tasks.get('bpersi01')!, true, T0 + 1e9), 'running');

  // Orphans after a restart.
  tr.ingest(enqueue(40, "<task-id>bsnap001</task-id>\n<task-id>bpersi01</task-id>\n<status>stopped</status>\n<summary>2 background shell command tasks didn't finish before the previous session ended. Task ids: bsnap001, bpersi01.</summary>"));
  assert.equal(taskStatus(tr.tasks.get('bsnap001')!, true, T0), 'stopped');
  assert.equal(tr.tasks.get('bsnap001')!.description, 'Serve the site', 'a multi-task summary does not replace the description');

  // Background agent: launch result and completion are routed to agents, not tasks.
  tr.ingest(result('toolu_a', 50, { isAsync: true, status: 'async_launched', agentId: 'abgagent00001', outputFile: '/x' }));
  tr.ingest(enqueue(60, '<task-id>abgagent00001</task-id>\n<status>completed</status>\n<summary>Agent "Look" finished</summary>'));
  assert.equal(tr.agentLaunches.get('abgagent00001')?.async, true);
  assert.equal(tr.agentTasks.get('abgagent00001')?.status, 'completed');
  // Foreground agent result.
  tr.ingest(result('toolu_f', 70, { status: 'completed', agentId: 'afgagent00001', totalDurationMs: 5 }, 'done'));
  assert.equal(tr.returnedToolUses.get('toolu_f')?.isError, false);
  // Workflow launch and notification.
  tr.ingest(result('toolu_w', 80, { status: 'async_launched', taskId: 'wflow0001', taskType: 'local_workflow', runId: 'wf_abc123-def' }));
  tr.ingest(enqueue(90, '<task-id>wflow0001</task-id>\n<status>completed</status>\n<summary>Dynamic workflow "x" completed</summary>'));
  assert.equal(tr.workflowTaskOf('wf_abc123-def'), 'wflow0001');
  assert.equal(tr.workflowTasks.get('wflow0001')?.status, 'completed');
  // A resume is a new launch with its own task id: its time is kept apart from status times.
  tr.ingest(result('toolu_w2', 100, { status: 'async_launched', taskId: 'wflow0002', taskType: 'local_workflow', runId: 'wf_abc123-def' }));
  tr.ingest(enqueue(110, '<task-id>wflow0002</task-id>\n<status>killed</status>\n<summary>Dynamic workflow "x" stopped</summary>'));
  const launchesOf = (runId: string) => [...tr.workflowTasks.values()].filter((w) => w.runId === runId).map((w) => w.launchedAt);
  assert.deepEqual(launchesOf('wf_abc123-def'), [T0 + 80_000, T0 + 100_000]);
  assert.equal(tr.workflowTaskOf('wf_abc123-def'), 'wflow0002', 'the latest launch');
  assert.deepEqual(launchesOf('wf_other-run1'), []);
  // Run ids follow the shared layout rule (claude-layout.mjs): one the store never lists is not recorded.
  const long = `wf_${'x'.repeat(41)}`;
  tr.ingest(result('toolu_w3', 120, { status: 'async_launched', taskId: 'wflow0003', taskType: 'local_workflow', runId: long }));
  tr.ingest(enqueue(130, '<task-id>wflow0004</task-id>\n<status>completed</status>\n<summary>Dynamic workflow "y" (run wf_bad) completed</summary>'));
  assert.equal(tr.workflowTasks.get('wflow0003')?.runId, undefined);
  assert.equal(tr.workflowTasks.get('wflow0004')?.runId, undefined);
  tr.ingest(enqueue(140, '<task-id>wflow0005</task-id>\n<status>completed</status>\n<summary>Dynamic workflow "z" (run wf_good01-abc) completed</summary>'));
  assert.equal(tr.workflowTasks.get('wflow0005')?.runId, 'wf_good01-abc');
  assert.deepEqual([...tr.tasks.keys()].sort(), ['bmonit01', 'bpersi01', 'bsnap001']);

  // Garbage is tolerated.
  for (const g of [null, 1, 'x', { type: 'user', message: { content: [null, 1] } }, { type: 'attachment', attachment: { type: 'task_status', taskId: '../x' } }]) tr.ingest(g);
});

// ------------------------------------------------------------------ store

const usage = (out: number) => ({ input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: out });
const asst = (id: string, s: number, out: number, content: object[] = [], extra: object = {}) => ({
  type: 'assistant',
  timestamp: ts(s),
  ...extra,
  message: { id, model: 'claude-opus-5-5', usage: usage(out), content },
});
const write = (f: string, lines: object[]) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
};
// 1M output tokens of claude-opus-5-5 = $20.
const M = 1_000_000;

function fixture(opts: { live: boolean }) {
  const root = tmp();
  const projects = path.join(root, 'projects');
  const proj = path.join(projects, 'proj');
  const sdir = path.join(proj, SID);
  const out = path.join(root, 'tmp', 'proj', SID, 'tasks', 'bbuild01.output');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, 'line 1\nline 2\n');
  write(path.join(proj, `${SID}.jsonl`), [
    { type: 'ai-title', aiTitle: 'Fix the build' },
    asst('main-1', 0, M, [{ type: 'tool_use', id: 'toolu_b1', name: 'Bash', input: { command: 'make', description: 'Build it', run_in_background: true } }]),
    asst('main-1', 0, M), // the same response split across two entries: counted once
    result('toolu_b1', 1, { backgroundTaskId: 'bbuild01', backgroundOutputPath: out }),
    result('toolu_a1', 2, { isAsync: true, status: 'async_launched', agentId: 'abgagent00001' }),
    result('toolu_w1', 3, { status: 'async_launched', taskId: 'wflow0001', taskType: 'local_workflow', runId: 'wf_test-run1' }),
    enqueue(50, '<task-id>abgagent00001</task-id>\n<status>completed</status>\n<summary>Agent "Look around" finished</summary>'),
    // a sidechain record in the main file is not main-thread cost
    asst('side-1', 4, M, [], { isSidechain: true }),
  ]);
  // Background agent (launched by the main thread) and an agent it spawned.
  const sub = path.join(sdir, 'subagents');
  write(path.join(sub, 'agent-abgagent00001.jsonl'), [
    { type: 'user', timestamp: ts(2), message: { content: 'Look around' } },
    asst('a1-1', 3, M, [{ type: 'tool_use', id: 'toolu_c1', name: 'Agent', input: { description: 'Dig deeper' } }]),
    result('toolu_c1', 9, { status: 'completed', agentId: 'achild0000001' }, 'found it'),
    asst('a1-2', 10, 0, [{ type: 'text', text: 'Final answer' }]),
  ]);
  fs.writeFileSync(
    path.join(sub, 'agent-abgagent00001.meta.json'),
    JSON.stringify({ agentType: 'Explore', isBuiltIn: true, description: 'Look around', toolUseId: 'toolu_a1', spawnDepth: 1, requestShape: 'background', model: 'claude-opus-5-5' }),
  );
  write(path.join(sub, 'agent-achild0000001.jsonl'), [asst('c1-1', 4, M / 2)]);
  fs.writeFileSync(path.join(sub, 'agent-achild0000001.meta.json'), JSON.stringify({ agentType: 'general-purpose', isBuiltIn: true, description: 'Dig deeper', toolUseId: 'toolu_c1', parentAgentId: 'abgagent00001', spawnDepth: 2, requestShape: 'foreground' }));
  // A workflow run whose agent spawned a nested agent (that agent's files sit in subagents/).
  const runDir = path.join(sub, 'workflows', 'wf_test-run1');
  write(path.join(runDir, 'journal.jsonl'), [{ type: 'launched' }, { type: 'started', key: 'k1', agentId: 'awfagent00001', label: 'one' }, { type: 'result', key: 'k1', agentId: 'awfagent00001', result: 'ok' }]);
  write(path.join(runDir, 'agent-awfagent00001.jsonl'), [asst('w1-1', 5, M)]);
  write(path.join(sub, 'agent-anested000001.jsonl'), [asst('n1-1', 6, M / 4)]);
  fs.writeFileSync(path.join(sub, 'agent-anested000001.meta.json'), JSON.stringify({ agentType: 'general-purpose', parentAgentId: 'awfagent00001', inWorkflowRun: true, spawnDepth: 2, requestShape: 'foreground' }));
  fs.mkdirSync(path.join(root, 'sessions'), { recursive: true });
  if (opts.live) fs.writeFileSync(path.join(root, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: SID, status: 'busy' }));
  return { root, projects, out };
}

test('WorkflowStore: tasks, standalone agents, nesting and session totals', () => {
  const { projects, out } = fixture({ live: true });
  const store = new WorkflowStore({ projectsDir: projects, projects: ['proj'], historyDays: 3650, now: () => T0 + 60_000 });
  store.refresh();
  const snap = store.getSnapshot();

  // The background agent appears once, in agents (never as a task); its child is nested under it.
  assert.deepEqual(snap.agents.map((a) => a.agentId), ['abgagent00001']);
  const bg = snap.agents[0];
  assert.equal(bg.background, true);
  assert.equal(bg.agentType, 'Explore');
  assert.equal(bg.status, 'done');
  assert.equal(bg.taskStatus, 'completed');
  approx(bg.cost.usd, 20);
  assert.deepEqual(bg.children?.map((c) => [c.agentId, c.status, c.background]), [['achild0000001', 'done', false]]);
  assert.deepEqual(snap.tasks.map((t) => t.id), ['bbuild01']);

  // The task: running (live session, no notification), with its output size.
  const t = snap.tasks[0];
  assert.equal(t.status, 'running');
  assert.equal(t.description, 'Build it');
  assert.equal(t.outputSize, 14);
  assert.equal(store.taskOutputPath(SID, 'bbuild01'), out);
  assert.equal(store.taskOutputPath(SID, 'bnothere1'), undefined);
  assert.equal(store.taskOutputPath('not-a-session', 'bbuild01'), undefined);

  // The nested agent attaches to its workflow agent, and counts in the run's total.
  const run = store.getRun('wf_test-run1')!;
  assert.equal(run.taskId, 'wflow0001');
  assert.deepEqual(run.agents[0].children?.map((c) => [c.agentId, c.status]), [['anested000001', 'done']]);
  approx(run.totals.cost.usd, 20 + 5);

  // Session total = main thread + runs + agents; each transcript counted once.
  const s = snap.sessions.find((x) => x.sessionId === SID)!;
  assert.equal(s.title, 'Fix the build');
  assert.equal(s.live, true);
  approx(s.mainCost.usd, 20, 'main thread: one response, sidechain excluded');
  approx(s.totalCost.usd, 20 + 25 + 30);
  approx(s.totalCost.usd, sumCosts([s.mainCost, run.totals.cost, bg.cost, bg.children![0].cost]).usd);
  assert.deepEqual(s.runIds, ['wf_test-run1']);
  assert.equal(s.agentCount, 2);
  assert.equal(s.taskCount, 1);

  // Details resolve by session reference (standalone and nested agents alike).
  const d = store.getAgentDetail({ scope: 'session', sessionId: SID, agentId: 'abgagent00001' })!;
  assert.equal(d.result, 'Final answer');
  assert.equal(d.prompt[0].text, 'Look around');
  assert.ok(d.transcriptPath?.endsWith('agent-abgagent00001.jsonl'));
  assert.ok(store.getAgentDetail({ scope: 'session', sessionId: SID, agentId: 'anested000001' }));
  assert.equal(store.getAgentDetail({ scope: 'session', sessionId: SID, agentId: 'awfagent00001' }), null, 'a workflow agent is addressed through its run');
  assert.equal(store.getAgentDetail({ scope: 'session', sessionId: SID, agentId: 'amissing00001' }), null);
  store.dispose();
});

test('WorkflowStore: statuses when the session is not live', () => {
  const { projects } = fixture({ live: false });
  const store = new WorkflowStore({ projectsDir: projects, projects: ['proj'], historyDays: 3650, now: () => T0 + 60_000 });
  store.refresh();
  const snap = store.getSnapshot();
  assert.equal(snap.tasks[0].status, 'unknown');
  assert.equal(snap.sessions[0].live, false);
  assert.equal(snap.agents[0].status, 'done', 'the notification still settles it');
  store.dispose();
});

test('WorkflowStore: a byte budget reads big transcripts across ticks', () => {
  const root = tmp();
  const proj = path.join(root, 'projects', 'proj');
  const pad = 'x'.repeat(900);
  const lines = Array.from({ length: 60 }, (_, i) => asst(`m${i}`, i, 1000, [{ type: 'text', text: pad }]));
  write(path.join(proj, `${SID}.jsonl`), lines);
  const store = new WorkflowStore({ projectsDir: path.join(root, 'projects'), projects: ['proj'], historyDays: 3650, readBudgetBytes: 8 * 1024 });
  store.refresh();
  assert.equal(store.loading, true);
  const partial = store.getSnapshot().sessions[0];
  assert.equal(partial.loading, true);
  assert.ok(partial.mainCost.byModel[0].tokens.output < 60_000);
  let ticks = 1;
  while (store.loading && ticks < 100) {
    store.refresh();
    ticks++;
  }
  assert.ok(ticks > 3, `took ${ticks} ticks`);
  const full = store.getSnapshot().sessions[0];
  assert.equal(full.loading, undefined);
  assert.equal(full.mainCost.byModel[0].tokens.output, 60_000);
  // Appends are picked up afterwards.
  fs.appendFileSync(path.join(proj, `${SID}.jsonl`), JSON.stringify(asst('m-late', 100, 5)) + '\n');
  store.refresh();
  assert.equal(store.getSnapshot().sessions[0].mainCost.byModel[0].tokens.output, 60_005);
  store.dispose();
});

test('WorkflowStore: an unreadable transcript does not keep the store loading', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const root = tmp();
  const proj = path.join(root, 'projects', 'proj');
  const f = path.join(proj, `${SID}.jsonl`);
  write(f, [asst('m0', 0, 10)]);
  fs.chmodSync(f, 0o000);
  try {
    const store = new WorkflowStore({ projectsDir: path.join(root, 'projects'), projects: ['proj'], historyDays: 3650 });
    store.refresh();
    assert.equal(store.loading, false, 'a read error is not "more to read"');
    store.refresh();
    assert.equal(store.loading, false);
    // Readable again: picked up on the next refresh.
    fs.chmodSync(f, 0o644);
    store.refresh();
    assert.equal(store.getSnapshot().sessions[0].mainCost.byModel[0]?.tokens.output, 10);
    store.dispose();
  } finally {
    fs.chmodSync(f, 0o644);
  }
});

test('JsonlTail: read errors report error, never more', () => {
  const root = tmp();
  const d = path.join(root, 'dir.jsonl');
  fs.mkdirSync(d);
  const r = new JsonlTail(d).readNew({ maxBytes: 10 });
  assert.equal(r.more, false);
  assert.equal(r.entries.length, 0);
  if (fs.statSync(d).size > 0) assert.ok(r.error, 'a directory cannot be read');
  assert.deepEqual(new JsonlTail(path.join(root, 'missing.jsonl')).readNew(), { entries: [], more: false });
});

test('WorkflowStore: setOptions emits change when it re-prices', () => {
  const { projects } = fixture({ live: false });
  const store = new WorkflowStore({ projectsDir: projects, projects: ['proj'], historyDays: 3650, now: () => T0 + 60_000 });
  store.refresh();
  let changes = 0;
  store.on('change', () => changes++);
  assert.equal(store.setOptions({ historyDays: 3650 }), false);
  assert.equal(changes, 0);
  const before = store.getSnapshot().sessions[0].totalCost.usd;
  assert.equal(store.setOptions({ pricing: buildPriceTable(DEFAULT_PRICES, { 'claude-opus-5-5': { input: 0, output: 40 } }).table }), true);
  assert.equal(changes, 1, 'listeners (the dashboard) hear about the new prices');
  approx(store.getSnapshot().sessions[0].totalCost.usd, before * 2);
  store.dispose();
});

test('WorkflowStore: agents spawned inside an untracked workflow run are not listed as agents', () => {
  const { projects } = fixture({ live: false });
  // Remove the run: its nested agent (inWorkflowRun) must not become a standalone agent.
  fs.rmSync(path.join(projects, 'proj', SID, 'subagents', 'workflows'), { recursive: true });
  const store = new WorkflowStore({ projectsDir: projects, projects: ['proj'], historyDays: 3650, now: () => T0 + 60_000 });
  store.refresh();
  const snap = store.getSnapshot();
  assert.deepEqual(snap.agents.map((a) => a.agentId), ['abgagent00001']);
  assert.equal(snap.sessions[0].agentCount, 2, 'the background agent and its child only');
  approx(snap.sessions[0].totalCost.usd, 20 + 30, 'main thread + the agents outside workflows');
  store.dispose();
});

test('WorkflowStore: maxSessions keeps the most recent sessions', () => {
  const root = tmp();
  const proj = path.join(root, 'projects', 'proj');
  const ids = ['aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000002', 'aaaaaaaa-0000-4000-8000-000000000003'];
  ids.forEach((id, i) => {
    write(path.join(proj, `${id}.jsonl`), [asst(`m${i}`, i, 10)]);
    const t = new Date(Date.now() - (3 - i) * 60_000);
    fs.utimesSync(path.join(proj, `${id}.jsonl`), t, t);
  });
  fs.writeFileSync(path.join(proj, 'not-a-session.jsonl'), '{}\n');
  const store = new WorkflowStore({ projectsDir: path.join(root, 'projects'), projects: ['proj'], historyDays: 30, maxSessions: 2 });
  store.refresh();
  assert.deepEqual(store.getSnapshot().sessions.map((s) => s.sessionId).sort(), ids.slice(1));
  store.dispose();
});

// ------------------------------------------------------------------ paths and live sessions

test('checkTaskOutputPath: only plain <session>/tasks/<id>.output files', () => {
  const root = tmp();
  const tasks = path.join(root, SID, 'tasks');
  fs.mkdirSync(tasks, { recursive: true });
  const good = path.join(tasks, 'bgood001.output');
  fs.writeFileSync(good, 'ok');
  assert.equal(checkTaskOutputPath(good, SID, 'bgood001'), good);
  // A symlink (agent outputs are symlinks to transcripts).
  const target = path.join(root, 'secret.txt');
  fs.writeFileSync(target, 'secret');
  fs.symlinkSync(target, path.join(tasks, 'blink001.output'));
  assert.equal(checkTaskOutputPath(path.join(tasks, 'blink001.output'), SID, 'blink001'), undefined, 'symlink');
  // Wrong folders, ids or shapes.
  const other = path.join(root, 'elsewhere', 'tasks');
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(other, 'bgood001.output'), 'x');
  assert.equal(checkTaskOutputPath(path.join(other, 'bgood001.output'), SID, 'bgood001'), undefined, 'not under the session');
  assert.equal(checkTaskOutputPath(path.join(root, SID, 'bgood001.output'), SID, 'bgood001'), undefined, 'not in tasks/');
  assert.equal(checkTaskOutputPath(good, SID, 'bother01'), undefined, 'another task id');
  assert.equal(checkTaskOutputPath(`${tasks}/../tasks/bgood001.output`, SID, 'bgood001'), undefined, '..');
  assert.equal(checkTaskOutputPath('relative/tasks/bgood001.output', SID, 'bgood001'), undefined, 'relative');
  assert.equal(checkTaskOutputPath(path.join(tasks, 'bmissing.output'), SID, 'bmissing'), undefined, 'missing');
  fs.mkdirSync(path.join(tasks, 'bdir0001.output'));
  assert.equal(checkTaskOutputPath(path.join(tasks, 'bdir0001.output'), SID, 'bdir0001'), undefined, 'a directory');
  assert.equal(checkTaskOutputPath(`${good}\0`, SID, 'bgood001'), undefined, 'NUL');
  assert.equal(checkTaskOutputPath(42, SID, 'bgood001'), undefined);
});

test('liveSessions: a pid owned by another user counts only for a fresh file written since boot', () => {
  const root = tmp();
  const dir = path.join(root, 'sessions');
  fs.mkdirSync(dir);
  const now = Date.now();
  const bootAt = now - 3600e3; // booted an hour ago
  const ids = ['aaaaaaaa-0000-4000-8000-00000000000a', 'aaaaaaaa-0000-4000-8000-00000000000b', 'aaaaaaaa-0000-4000-8000-00000000000c', 'aaaaaaaa-0000-4000-8000-00000000000d'];
  const put = (pid: number, sessionId: string, extra: object, mtime: number) => {
    const f = path.join(dir, `${pid}.json`);
    fs.writeFileSync(f, JSON.stringify({ pid, sessionId, ...extra }));
    fs.utimesSync(f, new Date(mtime), new Date(mtime));
  };
  put(101, ids[0], { startedAt: now - 600e3 }, now - 60e3); // written since boot, recently: a sudo session
  put(102, ids[1], { startedAt: now - 3 * 86400e3 }, now - 2 * 86400e3); // before the reboot: reused pid
  put(103, ids[2], { startedAt: now - 1800e3, updatedAt: now - 1800e3 }, now - 1800e3);
  put(104, ids[3], { startedAt: bootAt - 1000 }, now - 60e3); // started before boot, rewritten since
  const live = liveSessions(root, { probe: () => 'foreign', now, bootAt });
  assert.deepEqual([...live.keys()].sort(), [ids[0], ids[2]]);
  // Too long ago (no update for a day), even after the boot.
  assert.equal(liveSessions(root, { probe: () => 'foreign', now: now + 2 * 86400e3, bootAt }).size, 0);
  // A process of ours is live whatever the file's age, unless the file predates the boot (a crash,
  // then a reboot that gave its pid to another of our processes).
  assert.deepEqual([...liveSessions(root, { probe: () => 'alive', now, bootAt }).keys()].sort(), [ids[0], ids[2]]);
  assert.equal(liveSessions(root, { probe: () => 'alive', now, bootAt: 0 }).size, 4);
  assert.equal(liveSessions(root, { probe: () => 'dead', now, bootAt }).size, 0);
});

test('liveSessions: confirms pids, ignores dead, malformed and key files', () => {
  const root = tmp();
  const dir = path.join(root, 'sessions');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: SID, status: 'idle' }));
  fs.writeFileSync(path.join(dir, '999999.json'), JSON.stringify({ pid: 999999, sessionId: 'aaaaaaaa-0000-4000-8000-000000000009' }));
  fs.writeFileSync(path.join(dir, '12.json'), '{not json');
  fs.writeFileSync(path.join(dir, '13.json'), JSON.stringify({ pid: process.pid, sessionId: '../../x' }));
  fs.writeFileSync(path.join(dir, `${process.pid}.abc.key`), 'never read');
  const live = liveSessions(root, (pid) => pid === process.pid);
  assert.deepEqual([...live.keys()], [SID]);
  assert.equal(live.get(SID)?.status, 'idle');
  assert.equal(liveSessions(path.join(root, 'missing')).size, 0);
});

test('readOutputTail / cleanTerminalText: last bytes, ANSI and control characters removed', () => {
  assert.equal(cleanTerminalText('\x1b[32mok\x1b[0m done\r\n'), 'ok done\n');
  assert.equal(cleanTerminalText('progress 10%\rprogress 50%\rprogress 100%\nnext'), 'progress 100%\nnext');
  assert.equal(cleanTerminalText('\x1b]0;title\x07a\tb\x00\x07c\x9b'), 'a\tbc');
  const root = tmp();
  const f = path.join(root, 'b.output');
  fs.writeFileSync(f, 'first line\n' + 'é'.repeat(100) + '\nlast line\n');
  const all = readOutputTail(f, 1 << 20);
  assert.equal(all.truncated, false);
  assert.match(all.text, /^first line\n/);
  const end = readOutputTail(f, 30);
  assert.equal(end.truncated, true);
  assert.equal(end.size, fs.statSync(f).size);
  assert.equal(end.text, 'last line\n', 'starts at a line boundary');
  if (process.platform !== 'win32') {
    fs.symlinkSync(f, path.join(root, 'link.output'));
    assert.throws(() => readOutputTail(path.join(root, 'link.output'), 100), 'symlinks are not followed');
  }
});

test('defaultConfigDir: CLAUDE_CONFIG_DIR when absolute, else ~/.claude', () => {
  assert.equal(defaultConfigDir({ CLAUDE_CONFIG_DIR: '/opt/claude/' }), path.normalize('/opt/claude/'));
  assert.equal(defaultProjectsDir({ CLAUDE_CONFIG_DIR: '/opt/claude' }), path.join('/opt/claude', 'projects'));
  assert.equal(defaultConfigDir({ CLAUDE_CONFIG_DIR: 'relative/dir' }), path.join(os.homedir(), '.claude'));
  assert.equal(defaultConfigDir({}), path.join(os.homedir(), '.claude'));
});
