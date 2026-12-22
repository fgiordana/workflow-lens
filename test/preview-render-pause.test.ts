// Render check of a paused run: the preview with ?pause=saved (the stopped run's saved progress
// card, its tree and its buttons), and the card and banner in each other state. Runs in its own
// process (the webview mounts once).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { h as el, render, type ComponentChild } from 'preact';
import { buildFixture } from '../scripts/preview/fixture';
import { R } from '../scripts/preview/fixtureCore';
import { applyPausePreview } from '../scripts/preview/fixturePause';
import type { RunView } from '../src/shared/protocol';
import { mountWebview } from './previewRender';

const NOW = Date.UTC(2026, 11, 10, 15, 30);
const fx = buildFixture(NOW);
const h = mountWebview(fx, `?section=runs&run=${R.refactor}&pause=saved`);

test.after(() => h.dispose());

test('a paused run: Paused, the saved progress card, and its requests', async () => {
  await h.settle();
  h.check('pause=saved');
  const main = () => h.text(h.app.querySelector('main')!);
  assert.match(main(), /Paused/);
  assert.match(main(), /Saved progress/);
  assert.match(main(), /pause #1/);
  assert.match(main(), /waiting for Resume/);
  assert.match(main(), /src\/auth\/apiKeyGuard\.ts/);
  assert.match(main(), /Claude Code continues each interrupted agent where it stopped/);
  // Set Aside goes to the host as a pauseOp (the host asks and does it)
  const aside = h.find('main button', /Set Aside/);
  assert.ok(aside);
  await h.click(aside!, 'runs › Set Aside');
  await h.settle();
  assert.match(main(), /3 files set aside at the pause/);
  // ... and Restore Set-Aside Files brings them back
  const restore = h.find('main button', /Restore Set-Aside Files/);
  assert.ok(restore);
  await h.click(restore!, 'runs › Restore Set-Aside Files');
  await h.settle();
  assert.doesNotMatch(main(), /set aside at the pause/);
  // the Active filter lists the paused run
  assert.deepEqual(h.errors, []);
});

test('the card and the banner in each state', () => {
  // Loaded after the mount, as the webview is (its modules read the VS Code API when they load).
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { SavedProgress, PausingBanner } = require('../src/webview/components/SavedProgress') as typeof import('../src/webview/components/SavedProgress');
  const box = h.dom.document.createElement('div');
  h.dom.document.body.appendChild(box);
  const shown = (node: ComponentChild) => {
    render(node, box as unknown as Element);
    return box.textContent ?? '';
  };
  const runIn = (q: string): RunView => {
    const runs = fx.runs.map((r) => ({ ...r }));
    applyPausePreview(runs, q, NOW);
    return runs.find((r) => r.pause || r.pausing)!;
  };
  assert.match(shown(el(PausingBanner, { run: runIn('stopping'), now: NOW })), /asking Claude to stop the run…/);
  assert.match(shown(el(PausingBanner, { run: runIn('stopping'), now: NOW, req: { id: 'r1', runId: R.refactor, action: 'stop', workflowName: 'x', state: 'delivered', requestedAt: NOW, updatedAt: NOW } })), /stop the run \(delivered, Claude is stopping it\)…/);
  assert.doesNotMatch(shown(el(PausingBanner, { run: runIn('stopping'), now: NOW })), /Cancel Pause/, 'a sent stop cannot be taken back');
  const chat = shown(el(PausingBanner, { run: runIn('waiting-chat'), now: NOW }));
  assert.match(chat, /Claude chat/);
  assert.match(chat, /Cancel Pause/);
  assert.match(shown(el(PausingBanner, { run: runIn('saving'), now: NOW })), /saving the interrupted agents’ progress/);
  assert.doesNotMatch(shown(el(PausingBanner, { run: runIn('saving'), now: NOW })), /Cancel Pause/);
  assert.match(shown(el(SavedProgress, { run: runIn('failed'), now: NOW })), /No snapshot: the repository had unresolved merge conflicts/);
  assert.match(shown(el(SavedProgress, { run: runIn('completed'), now: NOW })), /completed after the pause/);
  const closed = runIn('saved');
  closed.pause = { ...closed.pause!, ownerOpen: false };
  const t = shown(el(SavedProgress, { run: closed, now: NOW }));
  assert.match(t, /session that started this run is closed/);
  assert.match(t, /Reopen Session in Terminal/);
  // a failed tree: what to do, and Save Again
  const failed = shown(el(SavedProgress, { run: runIn('failed'), now: NOW }));
  assert.match(failed, /Resolve them, then Save Again\./);
  assert.match(failed, /Save Again/);
  // files set aside: the lead and its button
  const aside = runIn('saved');
  aside.pause = { ...aside.pause!, setAside: 2, setAsideList: ['a.ts', 'b.ts'] };
  const at = shown(el(SavedProgress, { run: aside, now: NOW }));
  assert.match(at, /2 files set aside at the pause are back at the committed version.*Resume restores them first/);
  assert.match(at, /Restore Set-Aside Files…/);
  // after Resume: each call's outcome, and no Resume hints
  const resumed = (outcome: 'continued' | 'finished' | 'new-run') => {
    const x = runIn('saved');
    x.pause = { ...x.pause!, calls: x.pause!.calls.map((c) => ({ ...c, outcome })) };
    return shown(el(SavedProgress, { run: x, now: NOW }));
  };
  assert.match(resumed('continued'), /continued after Resume/);
  assert.doesNotMatch(resumed('continued'), /waiting for Resume|Set Aside…/);
  assert.match(resumed('finished'), /finished after Resume/);
  assert.match(resumed('new-run'), /a new run started instead/);
  const unreadable = runIn('saved');
  unreadable.pause = { ...unreadable.pause!, unreadable: 'has an unexpected shape' };
  assert.match(shown(el(SavedProgress, { run: unreadable, now: NOW })), /Saved progress cannot be used/);
  // interrupted agents with nothing saved: offered for a run stopped in the last 24 hours only
  const interrupted = { ...fx.runs.find((r) => r.runId === R.refactor)!, status: 'stopped' as const, interrupted: 2, endedAt: NOW - 3_600_000 };
  assert.match(shown(el(SavedProgress, { run: interrupted, now: NOW })), /2 agents were interrupted.*Save Progress/);
  assert.match(shown(el(SavedProgress, { run: { ...interrupted, ownerClosed: true }, now: NOW })), /The session that ran it is closed/);
  assert.equal(shown(el(SavedProgress, { run: { ...interrupted, endedAt: NOW - 2 * 86_400_000 }, now: NOW })), '', 'an old stopped run: no card');
  render(null, box as unknown as Element);
  assert.deepEqual(h.errors, []);
});
