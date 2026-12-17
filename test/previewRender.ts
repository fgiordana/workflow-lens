// Renders the real webview (src/webview/main.tsx) into the fake DOM, driven by the preview host
// and a fixture, and walks it: every section, every tab, the first items of every list, the
// expandable parts. It records runtime errors and text that should never reach the screen
// (NaN, undefined, [object Object], Infinity). Used by preview-render*.test.ts (one process
// each: the webview renders itself once, when it is imported).
import { options } from 'preact';
import { FakeElement, FakeEvent, FakeNode, FakeText, asyncErrors, installFakeDom, type FakeDom } from './fakeDom';
import type { PreviewFixture } from '../scripts/preview/fixture';
import { createPreviewHost, type PreviewHost } from '../scripts/preview/host';
import type { HostToWebview, Section } from '../src/shared/protocol';

export const SECTIONS: Section[] = ['runs', 'tasks', 'agents', 'defs', 'skills', 'sessions', 'spend', 'health', 'context', 'code'];
// Values that leaked as text, and a duplicated "ago" (fmtAgo already ends with it).
const BAD_TEXT = /\bNaN\b|\bundefined\b|\[object Object\]|\bInfinity\b|\bago ago\b|just now ago/;
// A count and a noun that disagree ("1 runs", "1 run or agents") or a count without thousands
// separators ("1180 runs"). Up to two words may sit between them ("1 older events").
const COUNT_NOUNS = 'runs|agents|files|sessions|events|tools|calls|problems|loads|issues|entries|lines|errors|failures|hooks|scripts|commits|messages|blocks|definitions|skills|days|tasks|times|workflows|repos|projects|transcripts|folders|worktrees|chars';
const BAD_COUNT = new RegExp(`(?<![\\d.,:])(?:1|\\d{4,}) (?:[a-z]+ ){0,2}(?:${COUNT_NOUNS})\\b`);
const badText = (t: string) => BAD_TEXT.exec(t) ?? BAD_COUNT.exec(t);
const CHECKED_ATTRS = ['title', 'aria-label', 'placeholder', 'alt', 'class', 'value'];

export interface Harness {
  dom: FakeDom;
  host: PreviewHost;
  app: FakeElement;
  /** Problems found so far: "<step>: <where>: <text>". */
  problems: string[];
  /** Runtime errors so far (thrown while rendering, in effects, in handlers, console.error). */
  errors: string[];
  steps: number;
  settle(turns?: number): Promise<void>;
  /** Checks the current screen, labelled `step`. */
  check(step: string): void;
  post(m: HostToWebview): Promise<void>;
  click(el: FakeElement, step: string, init?: ConstructorParameters<typeof FakeEvent>[1]): Promise<void>;
  /** The visible text of an element (default: the whole app). */
  text(el?: FakeElement): string;
  all(sel: string, root?: FakeElement): FakeElement[];
  /** The first element matching `sel` whose text includes `label`. */
  find(sel: string, label: string | RegExp, root?: FakeElement): FakeElement | undefined;
  dispose(): void;
}

const where = (el: FakeNode | null): string => {
  const parts: string[] = [];
  for (let n = el; n && parts.length < 3; n = n.parentNode) {
    if (n instanceof FakeElement) {
      const cls = (n.getAttribute('class') ?? '').split(/\s+/).filter(Boolean).slice(0, 2).join('.');
      parts.unshift(`${n.localName}${cls ? `.${cls}` : ''}`);
    }
  }
  return parts.join(' > ');
};

/** Mounts the webview with `fx`; `query` is the preview page's query string (initial UI state). */
export function mountWebview(fx: PreviewFixture, query = ''): Harness {
  const dom = installFakeDom();
  const app = dom.document.createElement('div');
  app.setAttribute('id', 'app');
  dom.document.body.appendChild(app);
  const errors: string[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();
  const fmt = (e: unknown) => (e instanceof Error ? (e.stack ?? e.message).split('\n').slice(0, 4).join(' | ') : String(e));
  // "Now" is the fixture's time, as on the preview page.
  const realNow = Date.now;
  const offset = realNow() - fx.generatedAt;
  Date.now = () => realNow() - offset;
  const origError = console.error;
  console.error = (...a: unknown[]) => void errors.push(`console.error: ${a.map(fmt).join(' ')}`);
  // Renders are queued with queueMicrotask: catch what they throw.
  options.debounceRendering = (cb) =>
    queueMicrotask(() => {
      try {
        cb();
      } catch (e) {
        errors.push(`render: ${fmt(e)}`);
      }
    });
  const host = createPreviewHost(fx, new URLSearchParams(query), (m) => dom.postToPage(m), { delay: 0, requestStepMs: 1 });
  (globalThis as Record<string, unknown>).acquireVsCodeApi = () => host.api;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../src/webview/main');
  } catch (e) {
    errors.push(`initial render: ${fmt(e)}`);
  }
  const drain = () => {
    while (asyncErrors.length) errors.push(`async: ${fmt(asyncErrors.shift())}`);
  };
  const h: Harness = {
    dom,
    host,
    app,
    problems,
    errors,
    steps: 0,
    async settle(turns = 12) {
      await dom.settle(turns);
      drain();
    },
    check(step) {
      h.steps++;
      const visit = (n: FakeNode) => {
        if (n instanceof FakeText) {
          const m = badText(n.data);
          if (m) note(step, where(n.parentNode), n.data, m.index);
          return;
        }
        if (!(n instanceof FakeElement)) return;
        for (const a of CHECKED_ATTRS) {
          const v = n.getAttribute(a);
          const m = v && badText(v);
          if (m) note(step, `${where(n)} [${a}]`, v, m.index);
        }
        if (n.innerHTML) {
          const t = n.textContent;
          const m = badText(t);
          if (m) note(step, `${where(n)} (html)`, t, m.index);
        }
        n.childNodes.forEach(visit);
      };
      visit(app);
    },
    async post(m) {
      dom.postToPage(m);
      await h.settle();
    },
    async click(el, step, init) {
      el.dispatchEvent(new FakeEvent('click', init));
      await h.settle();
      h.check(step);
    },
    text: (el = app) => el.textContent,
    all: (sel, root = app) => root.querySelectorAll(sel),
    find: (sel, label, root = app) => root.querySelectorAll(sel).find((e) => (typeof label === 'string' ? e.textContent.includes(label) : label.test(e.textContent))),
    dispose() {
      try {
        // Unmount (runs effect cleanups: the clock interval, listeners).
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        (require('preact') as typeof import('preact')).render(null, app as unknown as Element);
      } catch (e) {
        errors.push(`unmount: ${fmt(e)}`);
      }
      dom.clearTimers();
      Date.now = realNow;
      console.error = origError;
      options.debounceRendering = undefined;
    },
  };
  function note(step: string, at: string, text: string, i: number) {
    const snippet = text.slice(Math.max(0, i - 50), i + 30).replace(/\s+/g, ' ');
    const key = `${at}|${snippet}`;
    if (seen.has(key)) return;
    seen.add(key);
    problems.push(`${step}: ${at}: "…${snippet}…"`);
  }
  return h;
}

/** Visits every section, its tabs, the first list items and the expandable parts. */
export async function walkSections(h: Harness, opts: { options?: number; deep?: number } = {}) {
  const maxOptions = opts.options ?? 10;
  const deep = opts.deep ?? 3;
  const tabLabel = (t: FakeElement) => t.textContent.trim().replace(/\s+\d+$/, '');
  const subTabs = () => h.all('[role="tab"]').filter((t) => !t.closest('.sections'));
  for (const section of SECTIONS) {
    await h.post({ type: 'select', section });
    h.check(section);
    const outer = [...new Set(subTabs().map(tabLabel))];
    for (const label of outer.length ? outer : ['']) {
      const tab = label ? subTabs().find((t) => tabLabel(t) === label) : undefined;
      if (label && !tab) continue;
      if (tab) await h.click(tab, `${section} › ${label}`);
      const n = Math.min(maxOptions, h.all('[role="option"]').length);
      for (let i = 0; i < n; i++) {
        const opt = h.all('[role="option"]')[i];
        if (!opt) break;
        const step = `${section} › ${label || '-'} › #${i} ${opt.textContent.trim().slice(0, 40)}`;
        await h.click(opt, step);
        if (i >= deep) continue;
        // Inner tabs (inspector, run panel, file viewer) and collapsed parts of what it shows.
        const inner = [...new Set(subTabs().map(tabLabel))].filter((l) => !outer.includes(l));
        for (const il of inner) {
          const t = subTabs().find((x) => tabLabel(x) === il);
          if (t) await h.click(t, `${step} › ${il}`);
        }
        for (const b of h.all('main [aria-expanded="false"]').slice(0, 12)) await h.click(b, `${step} › expand`);
      }
    }
  }
}
