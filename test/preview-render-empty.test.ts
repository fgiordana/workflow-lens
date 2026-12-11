// Render check of the empty states: the preview with ?empty=1 (no runs, sessions, problems, …),
// and the parts a --real export leaves empty. Runs in its own process (the webview mounts once).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyFixture } from '../scripts/preview/fixture';
import { SECTIONS, mountWebview, walkSections } from './previewRender';

const h = mountWebview(emptyFixture(Date.UTC(2026, 11, 10, 15, 30)), '?empty=1');

test.after(() => h.dispose());

test('every section has an empty state without runtime errors or NaN / undefined', async () => {
  await h.settle();
  await walkSections(h);
  assert.ok(h.steps >= SECTIONS.length * 2, `only ${h.steps} screens checked`);
  for (const section of SECTIONS) {
    await h.post({ type: 'select', section });
    assert.ok(h.text(h.app.querySelector('main')!).trim().length > 0, `${section}: nothing in the main area`);
  }
  assert.deepEqual(h.errors, []);
  assert.deepEqual(h.problems, []);
});
