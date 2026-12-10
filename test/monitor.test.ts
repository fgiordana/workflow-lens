import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BackgroundTaskTracker, MAX_EVENT_LOG, taskView } from '../src/data/tasks';

const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const ts = (s: number) => new Date(T0 + s * 1000).toISOString();
const SID = '11111111-2222-4333-8444-555555555555';
const note = (body: string) => `<task-notification>\n${body}\n</task-notification>`;
const enqueue = (s: number, body: string) => ({ type: 'queue-operation', operation: 'enqueue', timestamp: ts(s), content: note(body) });
const queued = (s: number, body: string) => ({ type: 'attachment', timestamp: ts(s), attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: note(body) } });
const ev = (id: string, text: string) => `<task-id>${id}</task-id>\n<summary>Monitor event: "Watch"</summary>\n<event>${text}</event>`;

function launchMonitor(tr: BackgroundTaskTracker, owner?: string) {
  tr.ingest({ type: 'assistant', timestamp: ts(0), cwd: '/work/project', message: { content: [{ type: 'tool_use', id: 'toolu_m', name: 'Monitor', input: { command: 'tail -f log', description: 'Watch', timeout_ms: 600_000 } }] } }, owner);
  tr.ingest({ type: 'user', timestamp: ts(1), toolUseResult: { taskId: 'bmonit01', timeoutMs: 600_000, persistent: false }, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_m', content: 'Monitor started (task bmonit01, expires in 10m)' }] } }, owner);
}

test('Monitor events: a bounded log of event texts and times, without duplicates', () => {
  const tr = new BackgroundTaskTracker();
  launchMonitor(tr);
  tr.ingest(enqueue(10, ev('bmonit01', 'ERROR one')));
  tr.ingest(queued(11, ev('bmonit01', 'ERROR one'))); // the same notification, attached
  tr.ingest(enqueue(20, ev('bmonit01', 'job &lt;a&gt; <status>failed</status>')));
  const t = tr.tasks.get('bmonit01')!;
  assert.equal(t.events, 2);
  assert.deepEqual(t.eventLog, [
    { at: T0 + 10_000, text: 'ERROR one' },
    { at: T0 + 20_000, text: 'job <a> <status>failed</status>' },
  ]);
  assert.equal(t.eventsDropped, 0);
  // the end of the stream is kept in the log, marked, and does not count as an event
  tr.ingest(enqueue(30, '<task-id>bmonit01</task-id>\n<status>completed</status>\n<summary>Monitor "Watch" stream ended</summary>\n<event>exit 0</event>'));
  assert.equal(t.events, 2);
  assert.deepEqual(t.eventLog[2], { at: T0 + 30_000, text: 'exit 0', end: true });
  const v = taskView(t, { sessionId: SID, project: 'p', live: true, now: T0 + 40_000 });
  assert.equal(v.eventLog?.length, 3);
  assert.equal(v.eventsDropped, undefined);
  assert.equal(v.launchTool, 'Monitor');
  assert.equal(v.cwd, '/work/project', 'the working directory recorded with the launching call');
  assert.notEqual(v.eventLog, t.eventLog, 'the view holds a copy');
});

test('Monitor events: the log keeps the newest MAX_EVENT_LOG and counts what it dropped', () => {
  const tr = new BackgroundTaskTracker();
  launchMonitor(tr);
  const n = MAX_EVENT_LOG + 25;
  for (let i = 0; i < n; i++) tr.ingest(enqueue(10 + i, ev('bmonit01', `event ${i}`)));
  const t = tr.tasks.get('bmonit01')!;
  assert.equal(t.events, n, 'the count is not capped');
  assert.equal(t.eventLog.length, MAX_EVENT_LOG);
  assert.equal(t.eventsDropped, 25);
  assert.equal(t.eventLog[0].text, 'event 25');
  assert.equal(t.eventLog[MAX_EVENT_LOG - 1].text, `event ${n - 1}`);
  const v = taskView(t, { sessionId: SID, project: 'p', live: true, now: T0 + 1e6 });
  assert.equal(v.eventsDropped, 25);
  // an event longer than the text cap is cut
  tr.ingest(enqueue(999, ev('bmonit01', 'x'.repeat(5000))));
  const last = t.eventLog[t.eventLog.length - 1];
  assert.ok(last.text.length <= 1001 && last.text.endsWith('…'));
});

test('Task details: the launching tool call, owner and working directory; tasks without events have no log', () => {
  const tr = new BackgroundTaskTracker();
  tr.ingest({ type: 'assistant', timestamp: ts(0), cwd: '/work/other', message: { content: [{ type: 'tool_use', id: 'toolu_b', name: 'Bash', input: { command: 'sleep 5', run_in_background: true } }] } }, 'aowner00001');
  tr.ingest({ type: 'user', timestamp: ts(1), toolUseResult: { backgroundTaskId: 'bsleep01', backgroundOutputPath: `/tmp/claude-1/p/${SID}/tasks/bsleep01.output` }, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_b', content: 'x' }] } }, 'aowner00001');
  const t = tr.tasks.get('bsleep01')!;
  const v = taskView(t, { sessionId: SID, project: 'p', live: true, now: T0 + 5000, outputSize: 12, outputMtime: T0 + 4000, ownerLabel: 'Explorer' });
  assert.equal(v.launchTool, 'Bash');
  assert.equal(v.toolUseId, 'toolu_b');
  assert.equal(v.ownerAgentId, 'aowner00001');
  assert.equal(v.ownerLabel, 'Explorer');
  assert.equal(v.cwd, '/work/other');
  assert.equal(v.outputMtime, T0 + 4000);
  assert.equal(v.eventLog, undefined);
  assert.equal(taskView(t, { sessionId: SID, project: 'p', live: true, now: 0 }).outputMtime, undefined, 'no size, no mtime');
  // no cwd recorded: nothing is invented
  const tr2 = new BackgroundTaskTracker();
  launchMonitor(tr2);
  tr2.tasks.get('bmonit01')!.cwd = undefined;
  assert.equal(taskView(tr2.tasks.get('bmonit01')!, { sessionId: SID, project: 'p', live: true, now: 0 }).cwd, undefined);
});
