// The decisions of Pause and Resume (src/data/pauseSteps.ts), with a fake clock: when Pause stops
// the run or saves at once, how it waits for the stop and for the files, the one notification that
// ends it, and which checks Resume runs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WAIT, ownerClosed, pauseStart, pauseToast, resumeGate, settle, waitStopped, type ResumeState, type WaitDeps } from '../src/data/pauseSteps';
import type { PauseBody } from '../src/data/pauses';
import type { ControlRequestState, RunStatus } from '../src/shared/protocol';

const S = 'abcd1234-0000-1111-2222-333344445555';
const live = (...ids: string[]) => new Set(ids);

function clock() {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => void (t += ms), advance: (ms: number) => void (t += ms) };
}

test('pause start: stop a running run; save at once when its session is closed or it is not running; nothing without interrupted agents', () => {
  assert.equal(pauseStart({ status: 'running', sessionId: S }, live(S), 1), 'stop');
  assert.equal(pauseStart({ status: 'stalled', sessionId: S }, null, 0), 'stop', 'open sessions unknown: try the stop');
  assert.equal(pauseStart({ status: 'running', sessionId: S }, live('other'), 2), 'save-closed');
  assert.equal(pauseStart({ status: 'running', sessionId: S }, live(), 0), 'nothing');
  assert.equal(pauseStart({ status: 'stopped', sessionId: S }, live(S), 1), 'save-stopped');
  assert.equal(pauseStart({ status: 'failed', sessionId: S }, live(S), 0), 'nothing');
  assert.equal(ownerClosed(S, null), false);
  assert.equal(ownerClosed(S, live()), true);
});

type Run = { status: RunStatus; endedAt?: number; lastActivity?: number };
function waiter(steps: { run?: (t: number) => Run | undefined; request?: (t: number) => Partial<ControlRequestState> | undefined; cancelAt?: number }) {
  const c = clock();
  let fallbacks = 0;
  const d: WaitDeps = {
    now: c.now,
    sleep: c.sleep,
    run: () => (steps.run ? steps.run(c.now()) : { status: 'running' }),
    request: () => steps.request?.(c.now()) as ControlRequestState | undefined,
    cancelled: () => steps.cancelAt !== undefined && c.now() >= steps.cancelAt,
    onFallback: () => void fallbacks++,
  };
  return { d, c, fallbacks: () => fallbacks };
}

test('wait for the stop: stopped, failed, timed out, cancelled, the chat fallback, a done acknowledgement, and the time limit', async () => {
  // seen stopped after 3 s: its end time
  let w = waiter({ run: (t) => (t >= 3000 ? { status: 'stopped', endedAt: 1234 } : { status: 'running' }) });
  assert.deepEqual(await waitStopped(w.d), { stoppedAt: 1234, status: 'stopped' });
  // completed meanwhile: the status says so
  w = waiter({ run: () => ({ status: 'completed', lastActivity: 99 }) });
  assert.deepEqual(await waitStopped(w.d), { stoppedAt: 99, status: 'completed' });
  // the request failed or timed out: at once, nothing saved
  w = waiter({ request: () => ({ state: 'failed', note: 'unknown task' }) });
  assert.deepEqual(await waitStopped(w.d), { error: 'unknown task' });
  w = waiter({ request: () => ({ state: 'timeout' }) });
  assert.deepEqual(await waitStopped(w.d), { error: 'Claude did not confirm the stop' });
  // the run is gone
  w = waiter({ run: () => undefined });
  assert.deepEqual(await waitStopped(w.d), { error: 'the run is no longer tracked' });
  // cancelled while waiting for the chat
  w = waiter({ request: () => ({ state: 'fallback' }), cancelAt: 5000 });
  assert.deepEqual(await waitStopped(w.d), { error: 'cancelled', cancelled: true });
  assert.equal(w.fallbacks(), 1, 'the fallback is reported once');
  // the chat message never sent
  w = waiter({ request: () => ({ state: 'fallback' }) });
  assert.deepEqual(await waitStopped(w.d), { error: 'the prefilled stop message was not sent in time' });
  assert.ok(w.c.now() >= WAIT.maxMs);
  // acknowledged as done while the run still looks active: counts as stopped after the grace time
  w = waiter({ request: (t) => (t >= 2000 ? { state: 'done' } : { state: 'delivered' }) });
  assert.deepEqual(await waitStopped(w.d), { stoppedAt: 2000 });
  assert.equal(w.c.now(), 2000 + WAIT.doneGraceMs);
  // delivered but never done: the run did not stop
  w = waiter({ request: () => ({ state: 'delivered' }) });
  assert.deepEqual(await waitStopped(w.d), { error: 'the run did not stop' });
});

test('settle: quiet transcripts and the same git status twice; at most 30 s; cancelled', async () => {
  let c = clock();
  let digests = ['a', 'b', 'b'];
  let writeAt = 0;
  const deps = (cancelled = () => false) => ({ now: c.now, sleep: c.sleep, cancelled, newestWrite: () => writeAt, digest: async () => digests.shift() ?? 'b' });
  assert.equal(await settle(deps()), true);
  assert.equal(c.now(), 3000, 'two steps');
  // still being written: not quiet until 3 s after the last write
  c = clock();
  digests = [];
  writeAt = 4000;
  assert.equal(await settle(deps()), true);
  assert.ok(c.now() >= 7000);
  // never settles
  c = clock();
  let n = 0;
  const changing = { now: c.now, sleep: c.sleep, cancelled: () => false, newestWrite: () => 0, digest: async () => String(n++) };
  assert.equal(await settle(changing), false);
  assert.ok(c.now() >= 30_000 && c.now() < 32_000);
  // an empty digest (git failed) never counts as quiet
  c = clock();
  assert.equal(await settle({ ...changing, now: c.now, sleep: c.sleep, digest: async () => '' }), false);
  c = clock();
  assert.equal(await settle({ ...changing, now: c.now, sleep: c.sleep, cancelled: () => true }), false);
});

const rec = (o: Partial<PauseBody> = {}): PauseBody =>
  ({
    runId: 'wf_abc123-def',
    project: '-p',
    sessionId: S,
    workflowName: 'w',
    seq: 1,
    settled: true,
    stoppedAt: '',
    savedAt: '',
    lateMs: 0,
    journalSeq: 0,
    trees: [{ id: 'checkout', kind: 'checkout', root: '/r', snapshot: 'a'.repeat(40), base: 'b'.repeat(40), changes: [{ path: 'x' }, { path: 'y' }], skipped: [], error: null }],
    calls: [{ key: 'k' }],
    unattributed: [],
    setAside: [],
    snapshotsDeleted: false,
    ...o,
  }) as PauseBody;

test('the notification that ends a Pause: one per outcome', () => {
  assert.equal(pauseToast('w', { cancelled: true }), undefined);
  let t = pauseToast('w', { stopError: 'unknown task', stillActive: true })!;
  assert.deepEqual([t.level, t.actions], ['warn', []]);
  assert.match(t.text, /Pause "w" failed: unknown task\. Nothing was saved, and the run is still running\./);
  assert.deepEqual(pauseToast('w', { stopError: 'x' })!.actions, ['Save Progress']);
  assert.match(pauseToast('w', { status: 'completed' })!.text, /completed before it could be paused/);
  assert.match(pauseToast('w', {})!.text, /No agent was running, so there was nothing to save/);
  t = pauseToast('w', { result: { error: 'the record could not be written' } })!;
  assert.deepEqual([t.level, t.actions], ['warn', ['Open', 'Save Progress']]);
  assert.match(t.text, /Your files were not changed/);
  const ok = { body: rec(), snapshots: [] };
  t = pauseToast('w', { result: ok })!;
  assert.equal(t.text, 'Workflow "w" paused: saved the progress of 1 agent (2 changed files). On Resume, Claude Code continues each interrupted agent where it stopped.');
  assert.doesNotMatch(t.text, /start(s)? again|from scratch|brief/);
  const none = { body: rec({ trees: [{ id: 'checkout', kind: 'checkout', root: '/r', changes: [], skipped: [], error: 'conflicts' }] }), snapshots: [] };
  t = pauseToast('w', { result: none })!;
  assert.equal(t.level, 'warn');
  assert.match(t.text, /no snapshot was saved \(the repository had unresolved merge conflicts\)/);
  const some = { body: rec({ trees: [...rec().trees, { id: 'wt-1', kind: 'worktree', root: '/w', changes: [], skipped: [], error: 'ref-failed' }] }), snapshots: [] };
  t = pauseToast('w', { result: some })!;
  assert.match(t.text, /1 working tree could not be saved \(its git ref could not be written\)\. On Resume, Claude Code continues/);
});

test('Resume: the closed session first, then the files when progress was saved', () => {
  const s = (o: Partial<ResumeState> = {}): ResumeState => ({ fresh: true, interrupted: 1, ownerClosed: false, ...o });
  assert.equal(resumeGate(s({ ownerClosed: true })), 'owner-closed');
  assert.equal(resumeGate(s({ ownerClosed: true, fresh: false })), 'owner-closed', 'interrupted agents: only their session continues them');
  assert.equal(resumeGate(s({ ownerClosed: true, fresh: false, interrupted: 0 })), 'send', 'nothing to lose: any session');
  assert.equal(resumeGate(s({ fresh: false })), 'send', 'nothing saved to check');
  assert.equal(resumeGate(s()), 'files');
});
