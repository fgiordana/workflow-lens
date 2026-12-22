// Render check: the real webview, fed by the preview host with the synthetic fixture, rendered
// into a fake DOM. Every section, tab and the first items of each list must render without a
// runtime error, show the fixture's data (so the preview host answers each section's requests),
// and never show NaN / undefined / [object Object].
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFixture } from '../scripts/preview/fixture';
import { R } from '../scripts/preview/fixtureCore';
import type { Section } from '../src/shared/protocol';
import { mountWebview, walkSections } from './previewRender';

const fx = buildFixture(Date.UTC(2026, 11, 10, 15, 30));
const h = mountWebview(fx, '?section=runs');

test.after(() => h.dispose());

test('every section renders its fixture data without errors', async () => {
  await h.settle();
  const expect: Array<[Parameters<typeof h.post>[0], string[]]> = [
    [{ type: 'select', section: 'runs' }, ['triage-issues', 'Stop']],
    [{ type: 'select', section: 'tasks' }, ['Run the unit tests in watch mode', 'Watch CI for PR #418']],
    [{ type: 'select', section: 'agents' }, ['Investigate the flaky checkout test']],
    [{ type: 'select', section: 'defs' }, ['code-reviewer']],
    [{ type: 'select', section: 'skills' }, ['release-checklist', 'pdf-forms']],
    [{ type: 'select', section: 'sessions' }, ['Refactor the auth middleware', 'Investigate invoice rounding']],
    [{ type: 'select', section: 'spend' }, ['atlas-api', '$']],
    [{ type: 'select', section: 'health' }, ['registry.npmjs.org', 'Overloaded']],
    [{ type: 'select', section: 'context' }, ['CLAUDE.md', 'MEMORY.md']],
    [{ type: 'select', section: 'code' }, ['Fix flaky checkout test']],
  ];
  for (const [msg, words] of expect) {
    await h.post(msg);
    await h.settle();
    h.check(String((msg as { section?: string }).section));
    const text = h.text();
    for (const w of words) assert.ok(text.includes(w), `${(msg as { section?: string }).section}: "${w}" is not shown`);
  }
  assert.deepEqual(h.errors, []);
});

test('counts have thousands separators and agree with their noun', async () => {
  const expect: Array<[Section, string[]]> = [
    ['tasks', ['1,105 events']],
    ['agents', ['1,033 tools']],
    ['spend', ['Per-run budget $5.00: 1 run or agent over it in this range.']],
    ['health', ['1,240', '1,241', '1,288']],
    ['code', ['1,031']],
  ];
  for (const [section, words] of expect) {
    await h.post({ type: 'select', section });
    h.check(section);
    const text = h.text();
    for (const w of words) assert.ok(text.includes(w), `${section}: "${w}" is not shown`);
  }
  assert.deepEqual(h.errors, []);
  assert.deepEqual(h.problems, []);
});

test('walking every section, tab and list item: no runtime errors, no NaN / undefined on screen', async (t) => {
  await walkSections(h);
  t.diagnostic(`${h.steps} screens checked`);
  if (process.env.PREVIEW_DUMP) for (const p of [...h.errors, ...h.problems]) t.diagnostic(p);
  assert.ok(h.steps > 150, `only ${h.steps} screens checked`);
  assert.deepEqual(h.errors, []);
  assert.deepEqual(h.problems, []);
});

test('Stop on a running background task goes through the request states', async () => {
  const task = fx.tasks.find((t) => t.status === 'running' && !t.ownerAgentId)!;
  await h.post({ type: 'select', section: 'tasks', task: { sessionId: task.sessionId, taskId: task.id } });
  const stop = h.find('main button', /^\s*Stop\b/);
  assert.ok(stop, 'no Stop button on the running task');
  await h.click(stop!, 'tasks › Stop');
  await h.settle(30);
  const req = h.host.requests().find((r) => r.action === 'stop-task' && r.taskId === task.id);
  assert.equal(req?.state, 'done');
  assert.match(h.text(h.app.querySelector('main')!), /killed|stopped/i);
  assert.deepEqual(h.errors, []);
});

test('Pause on a running run: the request, then the saved progress card', async () => {
  await h.post({ type: 'select', section: 'runs', runId: R.triage });
  await h.settle();
  const pause = h.find('main button', /^\s*Pause\b/);
  assert.ok(pause, 'no Pause button on the running run');
  await h.click(pause!, 'runs › Pause');
  await h.settle(60);
  const text = h.text(h.app.querySelector('main')!);
  assert.match(text, /Saved progress/);
  assert.match(text, /Paused/);
  assert.match(text, /waiting for Resume/);
  assert.deepEqual(h.errors, []);
});

test('Compare and the Library render', async () => {
  await h.post({ type: 'compare', runIds: [R.triageDone, R.triageFailed] });
  assert.ok(h.text().includes('Duration'), 'the comparison is not shown');
  h.check('compare');
  await h.post({ type: 'select', section: 'runs', runId: R.triage });
  const lib = h.find('[role="tab"]', 'Library');
  assert.ok(lib, 'no Library tab');
  await h.click(lib!, 'library');
  assert.ok(h.text().includes('bump-deps'), 'the Library groups are not shown');
  assert.deepEqual(h.errors, []);
  assert.deepEqual(h.problems, []);
});
