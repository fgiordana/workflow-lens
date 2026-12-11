// Render check of the empty states: the preview with ?empty=1 (no runs, sessions, problems, …),
// and the parts a --real export leaves empty. Runs in its own process (the webview mounts once).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyFixture } from '../scripts/preview/fixture';
import { h as el, render, type ComponentChild } from 'preact';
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
  // Once the host has answered, an empty list is "none", not a spinner that never stops.
  await h.post({ type: 'select', section: 'defs' });
  assert.match(h.text(h.app.querySelector('main')!), /No subagents found/);
  assert.match(h.text(), /No subagents found\./);
  assert.doesNotMatch(h.text(), /Loading/);
  await h.post({ type: 'select', section: 'skills' });
  assert.match(h.text(h.app.querySelector('main')!), /No skills found/);
  assert.doesNotMatch(h.text(), /Loading/);
  assert.deepEqual(h.errors, []);
  assert.deepEqual(h.problems, []);
});

test('Subagents and Skills show a spinner only until the host has answered', () => {
  // Loaded after the mount, as the webview is (its modules read the VS Code API when they load).
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { DefinitionsOverview } = require('../src/webview/components/Definitions') as typeof import('../src/webview/components/Definitions');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { SkillsOverview } = require('../src/webview/components/Skills') as typeof import('../src/webview/components/Skills');
  const box = h.dom.document.createElement('div');
  h.dom.document.body.appendChild(box);
  const shown = (node: ComponentChild) => {
    render(node, box as unknown as Element);
    return box.textContent;
  };
  const noop = () => undefined;
  assert.match(shown(el(DefinitionsOverview, { defs: [], loaded: false, projectScope: false, onSelect: noop })), /Loading subagents…/);
  assert.match(shown(el(DefinitionsOverview, { defs: [], loaded: true, projectScope: false, onSelect: noop })), /No subagents found/);
  assert.match(shown(el(SkillsOverview, { skills: [], loaded: false, projectScope: false, onSelect: noop })), /Loading skills…/);
  assert.match(shown(el(SkillsOverview, { skills: [], loaded: true, projectScope: false, onSelect: noop })), /No skills found/);
  render(null, box as unknown as Element);
  assert.deepEqual(h.errors, []);
});
