import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  SIDEBAR_MAX,
  SIDEBAR_MIN,
  activitySignal,
  buttonProps,
  clampSidebarWidth,
  followAfterScroll,
  inspectorPhase,
  isAtBottom,
  listNavIndex,
  onActivateKey,
  optionId,
  sidebarKeyWidth,
  tabNavIndex,
  uniqueKeys,
} from '../src/webview/a11y';
import { escapeRawHtml, fileHrefPath, renderMarkdown, safeDecodeURI } from '../src/webview/mdrender';

// ---------------------------------------------------------------- markdown

test('markdown: XML-style block tags show verbatim as text, with their line breaks', () => {
  const html = renderMarkdown('<context>\nRepo: X\nGoal: **Y**\n</context>\n\nAfter.');
  assert.ok(html.includes('&lt;context&gt;'), html);
  assert.ok(html.includes('&lt;/context&gt;'), html);
  assert.ok(html.includes('Repo: X\nGoal: **Y**'), 'block content is kept as written');
  assert.ok(html.includes('class="md-html"'), 'pre-wrap block');
  assert.ok(!/<context>/i.test(html), 'no raw tag reaches the sanitizer');
  assert.ok(html.includes('<p>After.</p>'), 'markdown after the block still renders');
});

test('markdown: inline tags (Promise<void>) are escaped, code spans and blocks unchanged', () => {
  const html = renderMarkdown('Returns Promise<void> or `Promise<void>`.\n\n```ts\nconst x: Array<string> = [];\n```');
  assert.ok(html.includes('Returns Promise&lt;void&gt; or'), html);
  assert.ok(html.includes('<code>Promise&lt;void&gt;</code>'), 'code span as before');
  assert.ok(html.includes('<pre><code class="language-ts">const x: Array&lt;string&gt; = [];\n</code></pre>'), 'code block as before');
});

test('markdown: text after an inline <script>, <pre>, <code> or <kbd> tag is still escaped', () => {
  // marked treats the text after these inline tags as raw HTML; a bare `<` there would open a tag
  // in the browser and the rest of the paragraph would vanish.
  const cases: Array<[string, string]> = [
    ['Add a <script> tag where x<y and a & b', 'Add a &lt;script&gt; tag where x&lt;y and a &amp; b'],
    ['Use <pre> then 1 <b and <c', 'Use &lt;pre&gt; then 1 &lt;b and &lt;c'],
    ['wrap in <code>a<b</code> ok', 'wrap in &lt;code&gt;a&lt;b&lt;/code&gt; ok'],
    ['<kbd>"q"</kbd> it\'s', '&lt;kbd&gt;&quot;q&quot;&lt;/kbd&gt; it&#39;s'],
  ];
  for (const [src, want] of cases) assert.equal(renderMarkdown(src), `<p>${want}</p>\n`, src);
  for (const [src] of cases) assert.ok(!/<(?!\/?p>)/.test(renderMarkdown(src)), `no raw '<' besides the paragraph: ${src}`);
});

test('markdown: entities and backslash escapes in text render as before', () => {
  const html = renderMarkdown('Fish &amp; chips, &#60;tag&#62;, &copy;, R&D, \\<x\\> \\&');
  assert.equal(html, '<p>Fish &amp; chips, &lt;tag&gt;, &copy;, R&amp;D, &lt;x&gt; &amp;</p>\n');
  assert.ok(renderMarkdown('- item <b>x</b> & y\n- two').includes('<li>item &lt;b&gt;x&lt;/b&gt; &amp; y</li>'), 'list items too');
});

test('markdown: active HTML never passes through', () => {
  for (const src of ['<script>alert(1)</script>', 'x <img src=x onerror=alert(1)> y', '<div onclick="alert(1)">hi</div>', '<!-- note -->', '<style>*{}</style>']) {
    const html = renderMarkdown(src);
    assert.ok(!/<(script|img|div|style|!--)/i.test(html), `${src} -> ${html}`);
    assert.ok(html.includes('&lt;'), `${src} shows as text`);
  }
});

test('markdown: tables, lists and emphasis still render', () => {
  const html = renderMarkdown('| a | b |\n|---|---|\n| 1 | x<br>y |\n\n- **one**\n- two');
  assert.ok(html.includes('<table>') && html.includes('<td>x&lt;br&gt;y</td>'), html);
  assert.ok(html.includes('<li><strong>one</strong></li>'), html);
});

test('markdown: only absolute local paths stay links; other links are inert text', () => {
  const html = renderMarkdown('[file](/Users/me/src/a.ts#L3) [web](https://example.com "Example") [js](javascript:alert(1)) [rel](src/a.ts) <https://auto.example> [furl](file:///tmp/b.ts)');
  assert.ok(html.includes('<a href="/Users/me/src/a.ts" data-path="/Users/me/src/a.ts" class="md-file" title="Open /Users/me/src/a.ts">file</a>'), html);
  assert.ok(html.includes('<span class="md-link" title="Example\nhttps://example.com">web</span>'), html);
  assert.ok(html.includes('<span class="md-link" title="javascript:alert(1)">js</span>'), html);
  assert.ok(html.includes('<span class="md-link" title="src/a.ts">rel</span>'), html);
  assert.ok(html.includes('<span class="md-link" title="https://auto.example">https://auto.example</span>'), html);
  assert.ok(html.includes('data-path="/tmp/b.ts"'), 'file:// URL to a local path');
  assert.equal((html.match(/<a /g) ?? []).length, 2, 'two links: the absolute path and the file URL');
  assert.ok(!html.includes('href="https') && !html.includes('href="javascript'), html);
});

test('markdown: malformed percent escapes in links do not throw', () => {
  const html = renderMarkdown('[report](/tmp/100%.txt) and [ok](/tmp/a%20b.txt) and [bad](/tmp/%E0%A4%A.txt)');
  assert.ok(html.includes('data-path="/tmp/100%.txt"'), html);
  assert.ok(html.includes('data-path="/tmp/a b.txt"'), html);
  assert.ok(html.includes('data-path="/tmp/%E0%A4%A.txt"'), html);
  assert.equal(safeDecodeURI('/x/100%.txt'), '/x/100%.txt');
  assert.equal(safeDecodeURI('/x/a%20b'), '/x/a b');
});

test('markdown: images show their alt text instead of an <img>', () => {
  const html = renderMarkdown('![a chart](https://example.com/c.png) ![](/tmp/x.png)');
  assert.ok(!html.includes('<img'), html);
  assert.ok(html.includes('>a chart</span>') && html.includes('>image</span>'), html);
});

test('markdown: attribute values are escaped', () => {
  const html = renderMarkdown('[x](/tmp/a"b<c>.ts) [y](https://e.com/?q="><script>)');
  assert.ok(!html.includes('"b<c>'), html);
  assert.ok(html.includes('data-path="/tmp/a&quot;b&lt;c&gt;.ts"'), html);
  assert.ok(!html.includes('<script>'), html);
});

test('markdown: fileHrefPath accepts only absolute local paths', () => {
  assert.equal(fileHrefPath('/a/b.ts#L1'), '/a/b.ts');
  assert.equal(fileHrefPath('file:///a/b.ts'), '/a/b.ts');
  assert.equal(fileHrefPath('file://localhost/a/b.ts'), '/a/b.ts');
  assert.equal(fileHrefPath('//evil.example/x'), undefined);
  assert.equal(fileHrefPath('https://example.com/a'), undefined);
  assert.equal(fileHrefPath('a/b.ts'), undefined);
  assert.equal(fileHrefPath('/'), undefined);
  assert.equal(fileHrefPath('/a%00b'), undefined, 'no NUL after decoding');
});

test('markdown: escapeRawHtml marks tags and escapes everything', () => {
  assert.equal(escapeRawHtml('a <b x="1">&</b>'), 'a <span class="md-tag">&lt;b x=&quot;1&quot;&gt;</span>&amp;<span class="md-tag">&lt;/b&gt;</span>');
  assert.equal(escapeRawHtml('1 < 2 > 0'), '1 &lt; 2 &gt; 0');
  assert.equal(escapeRawHtml('<!-- a --> <!---->x'), '<span class="md-tag">&lt;!-- a --&gt;</span> <span class="md-tag">&lt;!----&gt;</span>x');
  // A comment that never closes is text, and the tags after it are still marked.
  assert.equal(escapeRawHtml('<!-- open <b> <!-- </b>'), '&lt;!-- open <span class="md-tag">&lt;b&gt;</span> &lt;!-- <span class="md-tag">&lt;/b&gt;</span>');
  assert.equal(escapeRawHtml('<!--> <a'), '&lt;!--&gt; &lt;a');
});

test('markdown: unclosed comments are not rescanned to the end of the text (linear time)', () => {
  // Before: each '<!--' without a '-->' scanned to the end (2 s at 160 KB, minutes at 1-2 MB).
  const text = '<!--'.repeat(256 * 1024); // 1 MB, the size of a kept prompt
  escapeRawHtml(text.slice(0, 400));
  renderMarkdown(text.slice(0, 400));
  for (const [label, fn] of [['escapeRawHtml', () => escapeRawHtml(text)], ['renderMarkdown', () => renderMarkdown(text)]] as const) {
    const t = performance.now();
    const html = fn();
    const took = performance.now() - t;
    assert.ok(took < 1500, `${label}: ${took.toFixed(0)} ms`);
    assert.ok(!html.includes('<!--'), `${label}: escaped`);
  }
});

// ---------------------------------------------------------------- keyboard

const keyEvent = (key: string, extra: Partial<{ target: unknown; currentTarget: unknown; repeat: boolean }> = {}) => {
  const el = {};
  const e = { key, target: el, currentTarget: el, repeat: false, prevented: false, preventDefault() {
    e.prevented = true;
  }, ...extra };
  return e;
};

test('keyboard: Enter and Space activate a role=button element, Space without scrolling', () => {
  let n = 0;
  const h = onActivateKey(() => n++);
  for (const k of ['Enter', ' ', 'Spacebar']) {
    const e = keyEvent(k);
    h(e as never);
    assert.ok(e.prevented, `${JSON.stringify(k)} prevents the default (page scroll / form submit)`);
  }
  assert.equal(n, 3);
  const other = keyEvent('a');
  h(other as never);
  assert.equal(n, 3);
  assert.equal(other.prevented, false, 'other keys pass through');
  const nested = keyEvent('Enter', { target: {} });
  h(nested as never);
  assert.equal(n, 3, 'keys typed in a nested control are left to it');
  assert.equal(nested.prevented, false);
  const repeated = keyEvent(' ', { repeat: true });
  h(repeated as never);
  assert.equal(n, 3, 'auto-repeat does not toggle again');
  assert.ok(repeated.prevented);
});

test('keyboard: buttonProps makes an element focusable and operable', () => {
  let n = 0;
  const p = buttonProps(() => n++);
  assert.equal(p.role, 'button');
  assert.equal(p.tabIndex, 0);
  p.onClick();
  p.onKeyDown(keyEvent('Enter') as never);
  assert.equal(n, 2);
});

test('keyboard: listbox navigation keys', () => {
  assert.equal(listNavIndex('ArrowDown', -1, 5), 0);
  assert.equal(listNavIndex('ArrowUp', -1, 5), 0);
  assert.equal(listNavIndex('ArrowDown', 2, 5), 3);
  assert.equal(listNavIndex('ArrowDown', 4, 5), 4, 'stays on the last option');
  assert.equal(listNavIndex('ArrowUp', 0, 5), 0);
  assert.equal(listNavIndex('Home', 3, 5), 0);
  assert.equal(listNavIndex('End', 0, 5), 4);
  assert.equal(listNavIndex('PageDown', 0, 25), 10);
  assert.equal(listNavIndex('PageUp', 3, 25), 0);
  assert.equal(listNavIndex('Enter', 1, 5), undefined);
  assert.equal(listNavIndex('ArrowDown', -1, 0), undefined, 'empty list');
});

test('keyboard: tablist navigation wraps', () => {
  assert.equal(tabNavIndex('ArrowRight', 2, 3), 0);
  assert.equal(tabNavIndex('ArrowLeft', 0, 3), 2);
  assert.equal(tabNavIndex('ArrowRight', -1, 3), 1);
  assert.equal(tabNavIndex('Home', 2, 3), 0);
  assert.equal(tabNavIndex('End', 0, 3), 2);
  assert.equal(tabNavIndex('ArrowDown', 0, 3), undefined);
  assert.equal(tabNavIndex('ArrowRight', 0, 0), undefined);
});

test('keyboard: option ids are valid and distinct for distinct keys', () => {
  const keys = ['abc', 'a/b', 'a.2f.b', 'a b', 'a:b', 'sess-1/agent_2', 'a.b', 'é'];
  const ids = keys.map((k) => optionId('agent', k));
  assert.equal(new Set(ids).size, keys.length);
  for (const id of ids) assert.match(id, /^agent-[A-Za-z0-9_.-]+$/);
  assert.equal(optionId('run', 'r-1_x'), 'run-r-1_x');
});

// ---------------------------------------------------------------- activity feed

const items = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => ({ id: `toolu_${from + i}` }));

test('activity: follow signal changes when a full window slides (length stays 300)', () => {
  const a = { activity: items(0, 300), activityTotal: 300 };
  const b = { activity: items(1, 301), activityTotal: 301 };
  assert.equal(a.activity.length, b.activity.length);
  assert.notEqual(activitySignal(a, false), activitySignal(b, false));
  // A pending tool call that completes (same id, same total) also moves the feed.
  const pending = { activity: [{ id: 'x', pending: true }], activityTotal: 1 };
  const done = { activity: [{ id: 'x', pending: false, output: 'ok' }], activityTotal: 1 };
  assert.notEqual(activitySignal(pending, false), activitySignal(done, false));
  assert.equal(activitySignal(done, false), activitySignal({ ...done }, false), 'stable when nothing changed');
  assert.equal(activitySignal({ activity: [], activityTotal: 0 }, false), '0::0:0:0');
});

test('activity: row keys are stable as the window slides, and unique', () => {
  const k1 = uniqueKeys(items(0, 300));
  const k2 = uniqueKeys(items(1, 301));
  assert.deepEqual(k1.slice(1), k2.slice(0, 299), 'an item keeps its key when older items drop out');
  assert.deepEqual(uniqueKeys([{ id: 'a' }, { id: 'b' }, { id: 'a' }, { id: 'a' }]), ['a', 'b', 'a#1', 'a#2']);
});

test('activity: scrolling up stops following; back at the end resumes it, unless switched off', () => {
  const on = { follow: true, pausedByScroll: false };
  const paused = followAfterScroll(on, false);
  assert.deepEqual(paused, { follow: false, pausedByScroll: true });
  assert.equal(followAfterScroll(on, true), on, 'at the end while following: no state change (no re-render)');
  assert.deepEqual(followAfterScroll(paused, true), { follow: true, pausedByScroll: false });
  assert.deepEqual(followAfterScroll(paused, false), paused);
  const off = { follow: false, pausedByScroll: false };
  assert.equal(followAfterScroll(off, true), off, 'the follow checkbox wins');
  assert.equal(isAtBottom({ scrollTop: 700, scrollHeight: 1000, clientHeight: 300 }), true);
  assert.equal(isAtBottom({ scrollTop: 695, scrollHeight: 1000, clientHeight: 300 }), true, 'within the slack');
  assert.equal(isAtBottom({ scrollTop: 500, scrollHeight: 1000, clientHeight: 300 }), false);
  assert.equal(isAtBottom({ scrollTop: 0, scrollHeight: 100, clientHeight: 300 }), true, 'content shorter than the view');
});

// ---------------------------------------------------------------- inspector

test('inspector: not found when the host answers without details or never answers', () => {
  assert.equal(inspectorPhase(null, 0), 'loading');
  assert.equal(inspectorPhase(null, 7999), 'loading');
  assert.equal(inspectorPhase(null, 8000), 'missing', 'no reply (e.g. a reference the host rejects)');
  assert.equal(inspectorPhase({ detail: null }, 0), 'missing', 'the host answered: no such agent');
  assert.equal(inspectorPhase({ detail: { label: 'a' } }, 60_000), 'ready', 'a late reply still shows');
});

// ---------------------------------------------------------------- resizable sidebar

test('sidebar: width is clamped to the minimum, the maximum, and the room the main area needs', () => {
  assert.equal(clampSidebarWidth(320.4, 1600), 320);
  assert.equal(clampSidebarWidth(50, 1600), SIDEBAR_MIN);
  assert.equal(clampSidebarWidth(5000, 1600), SIDEBAR_MAX);
  // 900 px window: at most 900 - 360 = 540 px.
  assert.equal(clampSidebarWidth(700, 900), 540);
  // A window too small for both still keeps the minimum sidebar width.
  assert.equal(clampSidebarWidth(400, 300), SIDEBAR_MIN);
  assert.equal(clampSidebarWidth(Infinity, 1600), SIDEBAR_MAX);
  assert.equal(clampSidebarWidth(NaN, 1600), SIDEBAR_MIN);
});

test('sidebar: separator keys move by 16 px (64 with Shift), Home/End jump to the limits, other keys do nothing', () => {
  assert.equal(sidebarKeyWidth('ArrowRight', false, 300, 1600), 316);
  assert.equal(sidebarKeyWidth('ArrowLeft', false, 300, 1600), 284);
  assert.equal(sidebarKeyWidth('ArrowRight', true, 300, 1600), 364);
  assert.equal(sidebarKeyWidth('ArrowLeft', true, 230, 1600), SIDEBAR_MIN);
  assert.equal(sidebarKeyWidth('Home', false, 300, 1600), SIDEBAR_MIN);
  assert.equal(sidebarKeyWidth('End', false, 300, 1600), SIDEBAR_MAX);
  assert.equal(sidebarKeyWidth('End', false, 300, 800), 440);
  assert.equal(sidebarKeyWidth('Enter', false, 300, 1600), null);
  assert.equal(sidebarKeyWidth('ArrowUp', false, 300, 1600), null);
});
