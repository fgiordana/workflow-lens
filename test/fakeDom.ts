// A minimal DOM for rendering the webview's Preact components in node (the sandbox has no
// browser): nodes, attributes, a small selector engine, bubbling events, timers that can all be
// cleared. Just enough for Preact 11 and the DOM calls the webview makes; not a general DOM.
const HTML_NS = 'http://www.w3.org/1999/xhtml';

type Listener = { fn: (this: unknown, e: FakeEvent) => unknown; capture: boolean };

export class FakeEvent {
  target: FakeNode | null = null;
  currentTarget: unknown = null;
  defaultPrevented = false;
  stopped = false;
  key = '';
  code = '';
  ctrlKey = false;
  metaKey = false;
  shiftKey = false;
  altKey = false;
  button = 0;
  clientX = 0;
  clientY = 0;
  deltaY = 0;
  pointerId = 1;
  data: unknown;
  constructor(
    readonly type: string,
    init: Partial<Pick<FakeEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey' | 'data'>> & { bubbles?: boolean } = {},
    readonly bubbles = init.bubbles ?? true,
  ) {
    Object.assign(this, init);
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
  stopPropagation() {
    this.stopped = true;
  }
  stopImmediatePropagation() {
    this.stopped = true;
  }
}

/** Errors thrown by event listeners and timer callbacks (a browser reports them and goes on). */
export const asyncErrors: unknown[] = [];

class FakeEventTarget {
  private _ls = new Map<string, Listener[]>();
  addEventListener(type: string, fn: Listener['fn'], opts?: boolean | { capture?: boolean }) {
    const capture = typeof opts === 'boolean' ? opts : !!opts?.capture;
    const list = this._ls.get(type) ?? [];
    if (!list.some((l) => l.fn === fn && l.capture === capture)) list.push({ fn, capture });
    this._ls.set(type, list);
  }
  removeEventListener(type: string, fn: Listener['fn'], opts?: boolean | { capture?: boolean }) {
    const capture = typeof opts === 'boolean' ? opts : !!opts?.capture;
    this._ls.set(type, (this._ls.get(type) ?? []).filter((l) => !(l.fn === fn && l.capture === capture)));
  }
  _fire(e: FakeEvent, capture: boolean | null) {
    for (const l of [...(this._ls.get(e.type) ?? [])]) {
      if (capture !== null && l.capture !== capture) continue;
      e.currentTarget = this;
      try {
        l.fn.call(this, e);
      } catch (err) {
        asyncErrors.push(err);
      }
    }
  }
  /** Fires on this target only (window and document events). */
  dispatchEvent(e: FakeEvent) {
    e.target = e.target ?? (this as unknown as FakeNode);
    this._fire(e, null);
    return !e.defaultPrevented;
  }
}

export class FakeNode extends FakeEventTarget {
  parentNode: FakeElement | null = null;
  childNodes: FakeNode[] = [];
  constructor(
    readonly nodeType: number,
    readonly ownerDocument: FakeDocument | null,
  ) {
    super();
  }
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): FakeNode | null {
    const p = this.parentNode;
    return p ? (p.childNodes[p.childNodes.indexOf(this) + 1] ?? null) : null;
  }
  get previousSibling(): FakeNode | null {
    const p = this.parentNode;
    return p ? (p.childNodes[p.childNodes.indexOf(this) - 1] ?? null) : null;
  }
  get parentElement() {
    return this.parentNode;
  }
  get isConnected(): boolean {
    let n: FakeNode | null = this;
    while (n.parentNode) n = n.parentNode;
    return n === this.ownerDocument?.documentElement;
  }
  appendChild<T extends FakeNode>(c: T): T {
    return this.insertBefore(c, null);
  }
  insertBefore<T extends FakeNode>(c: T, ref: FakeNode | null): T {
    if (c.parentNode) c.parentNode.removeChild(c);
    const i = ref ? this.childNodes.indexOf(ref) : -1;
    if (i < 0) this.childNodes.push(c);
    else this.childNodes.splice(i, 0, c);
    c.parentNode = this as unknown as FakeElement;
    return c;
  }
  removeChild<T extends FakeNode>(c: T): T {
    const i = this.childNodes.indexOf(c);
    if (i >= 0) this.childNodes.splice(i, 1);
    c.parentNode = null;
    return c;
  }
  remove() {
    this.parentNode?.removeChild(this);
  }
  contains(n: FakeNode | null): boolean {
    for (let x = n; x; x = x.parentNode) if (x === this) return true;
    return false;
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(v: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (v) this.appendChild(new FakeText(String(v), this.ownerDocument));
  }
}

export class FakeText extends FakeNode {
  private _data = '';
  constructor(data: string, doc: FakeDocument | null) {
    super(3, doc);
    this.data = data;
  }
  /** Coerced to a string, as in a browser (Preact assigns numbers). */
  get data(): string {
    return this._data;
  }
  set data(v: string) {
    this._data = String(v);
  }
  get nodeValue() {
    return this.data;
  }
  override get textContent() {
    return this.data;
  }
  override set textContent(v: string) {
    this.data = v;
  }
}

const decode = (s: string) =>
  s
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');

export class FakeElement extends FakeNode {
  readonly localName: string;
  readonly tagName: string;
  private _attrs = new Map<string, string>();
  private _html: string | null = null;
  _listeners?: Record<string, unknown>;
  scrollTop = 0;
  scrollLeft = 0;
  readonly style: Record<string, string> & { cssText: string; setProperty(k: string, v: string): void; removeProperty(k: string): void };
  constructor(
    tag: string,
    readonly namespaceURI: string | null,
    doc: FakeDocument | null,
  ) {
    super(1, doc);
    this.localName = tag;
    this.tagName = tag.toUpperCase();
    const props: Record<string, string> = {};
    this.style = Object.assign(props, {
      cssText: '',
      setProperty: (k: string, v: string) => void (props[k] = v),
      removeProperty: (k: string) => void delete props[k],
    }) as FakeElement['style'];
  }
  get nodeName() {
    return this.tagName;
  }
  get attributes() {
    return [...this._attrs].map(([name, value]) => ({ name, value }));
  }
  get children(): FakeElement[] {
    return this.childNodes.filter((c): c is FakeElement => c instanceof FakeElement);
  }
  getAttribute(n: string) {
    return this._attrs.get(n) ?? null;
  }
  setAttribute(n: string, v: unknown) {
    this._attrs.set(n, String(v));
  }
  removeAttribute(n: string) {
    this._attrs.delete(n);
  }
  hasAttribute(n: string) {
    return this._attrs.has(n);
  }
  toggleAttribute(n: string, force?: boolean) {
    const on = force ?? !this._attrs.has(n);
    if (on) this._attrs.set(n, '');
    else this._attrs.delete(n);
    return on;
  }
  get classList() {
    const get = () => (this.getAttribute('class') ?? '').split(/\s+/).filter(Boolean);
    const set = (l: string[]) => this.setAttribute('class', l.join(' '));
    return {
      contains: (c: string) => get().includes(c),
      add: (...cs: string[]) => set([...new Set([...get(), ...cs])]),
      remove: (...cs: string[]) => set(get().filter((x) => !cs.includes(x))),
      toggle: (c: string, force?: boolean) => {
        const on = force ?? !get().includes(c);
        set(on ? [...new Set([...get(), c])] : get().filter((x) => x !== c));
        return on;
      },
    };
  }
  get dataset(): Record<string, string | undefined> {
    return new Proxy({} as Record<string, string | undefined>, {
      get: (_t, k) => (typeof k === 'string' ? (this.getAttribute(`data-${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`) ?? undefined) : undefined),
    });
  }
  get innerHTML() {
    return this._html ?? '';
  }
  set innerHTML(v: string) {
    this.textContent = '';
    this._html = v;
  }
  override get textContent(): string {
    return this._html !== null ? decode(this._html) : super.textContent;
  }
  override set textContent(v: string) {
    this._html = null;
    super.textContent = v;
  }
  override insertBefore<T extends FakeNode>(c: T, ref: FakeNode | null): T {
    this._html = null;
    return super.insertBefore(c, ref);
  }
  get clientHeight() {
    return 0;
  }
  get clientWidth() {
    return 0;
  }
  get scrollHeight() {
    return 0;
  }
  get offsetWidth() {
    return 0;
  }
  get offsetHeight() {
    return 0;
  }
  getBoundingClientRect() {
    return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }
  scrollIntoView() {}
  scrollTo() {}
  setPointerCapture() {}
  releasePointerCapture() {}
  hasPointerCapture() {
    return false;
  }
  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  blur() {
    if (this.ownerDocument?.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body;
  }
  select() {}
  click() {
    this.dispatchEvent(new FakeEvent('click'));
  }
  /** Capture from the root down, then the target, then bubbling up (when the event bubbles). */
  override dispatchEvent(e: FakeEvent) {
    e.target = this;
    const path: FakeNode[] = [];
    for (let n: FakeNode | null = this; n; n = n.parentNode) path.push(n);
    for (const n of [...path].reverse().slice(0, -1)) if (!e.stopped) n._fire(e, true);
    if (!e.stopped) this._fire(e, null);
    if (e.bubbles) for (const n of path.slice(1)) if (!e.stopped) n._fire(e, false);
    return !e.defaultPrevented;
  }
  matches(sel: string) {
    return parseSelector(sel).some((chain) => matchChain(this, chain));
  }
  closest(sel: string): FakeElement | null {
    for (let n: FakeElement | null = this; n; n = n.parentNode) if (n.matches(sel)) return n;
    return null;
  }
  querySelectorAll(sel: string): FakeElement[] {
    const chains = parseSelector(sel);
    const out: FakeElement[] = [];
    const walk = (n: FakeNode) => {
      for (const c of n.childNodes) {
        if (c instanceof FakeElement) {
          if (chains.some((ch) => matchChain(c, ch))) out.push(c);
          walk(c);
        }
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel: string) {
    return this.querySelectorAll(sel)[0] ?? null;
  }
}

// ---------------------------------------------------------------- selectors
// Compound selectors (tag, #id, .class, [attr], [attr="v"], :not(…)) joined by descendant spaces,
// in comma-separated lists. Enough for the webview's queries and the test's own.

type Simple = { tag?: string; id?: string; classes: string[]; attrs: Array<{ name: string; value?: string }>; not: Simple[] };

function splitTop(s: string, sep: (c: string) => boolean): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = '';
  let cur = '';
  for (const c of s) {
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '[' || c === '(') depth++;
    else if (c === ']' || c === ')') depth--;
    if (!quote && depth === 0 && sep(c)) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
    } else cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function parseCompound(s: string): Simple {
  const x: Simple = { classes: [], attrs: [], not: [] };
  const re = /^([a-zA-Z][\w-]*|\*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]|:not\(((?:[^()]|\([^()]*\))*)\)/g;
  let m: RegExpExecArray | null;
  let consumed = 0;
  while ((m = re.exec(s))) {
    if (m.index !== consumed) break;
    consumed = re.lastIndex;
    if (m[1] && m[1] !== '*') x.tag = m[1].toLowerCase();
    else if (m[2]) x.id = m[2];
    else if (m[3]) x.classes.push(m[3]);
    else if (m[4]) x.attrs.push({ name: m[4], value: m[5] ?? m[6] ?? m[7] });
    else if (m[8] !== undefined) x.not.push(parseCompound(m[8]));
  }
  if (consumed !== s.length) throw new Error(`fakeDom: unsupported selector "${s}"`);
  return x;
}

function parseSelector(sel: string): Simple[][] {
  return splitTop(sel, (c) => c === ',').map((part) => splitTop(part, (c) => /\s/.test(c)).map(parseCompound));
}

function matchSimple(el: FakeElement, s: Simple): boolean {
  if (s.tag && el.localName !== s.tag) return false;
  if (s.id && el.getAttribute('id') !== s.id) return false;
  for (const c of s.classes) if (!el.classList.contains(c)) return false;
  for (const a of s.attrs) {
    const v = el.getAttribute(a.name);
    if (v === null || (a.value !== undefined && v !== a.value)) return false;
  }
  return !s.not.some((n) => matchSimple(el, n));
}

function matchChain(el: FakeElement, chain: Simple[]): boolean {
  if (!matchSimple(el, chain[chain.length - 1])) return false;
  let i = chain.length - 2;
  for (let n = el.parentNode; n && i >= 0; n = n.parentNode) if (matchSimple(n, chain[i])) i--;
  return i < 0;
}

// ---------------------------------------------------------------- document, window, timers

export class FakeDocument extends FakeNode {
  readonly documentElement: FakeElement;
  readonly head: FakeElement;
  readonly body: FakeElement;
  activeElement: FakeElement;
  visibilityState: 'visible' | 'hidden' = 'visible';
  constructor() {
    super(9, null);
    this.documentElement = new FakeElement('html', HTML_NS, this);
    this.head = this.documentElement.appendChild(new FakeElement('head', HTML_NS, this));
    this.body = this.documentElement.appendChild(new FakeElement('body', HTML_NS, this));
    this.activeElement = this.body;
  }
  createElement(tag: string) {
    return new FakeElement(tag.toLowerCase(), HTML_NS, this);
  }
  createElementNS(ns: string | null, tag: string) {
    return new FakeElement(tag, ns ?? HTML_NS, this);
  }
  createTextNode(text: string) {
    return new FakeText(String(text), this);
  }
  createComment(text: string) {
    const c = new FakeText(String(text), this);
    (c as { nodeType: number }).nodeType = 8;
    return c;
  }
  getElementById(id: string) {
    return this.documentElement.querySelector(`#${id}`);
  }
  querySelector(sel: string) {
    return this.documentElement.querySelector(sel);
  }
  querySelectorAll(sel: string) {
    return this.documentElement.querySelectorAll(sel);
  }
}

export interface FakeDom {
  document: FakeDocument;
  window: FakeEventTarget & Record<string, unknown>;
  /** Clears every timer and interval started since install (so the test process can exit). */
  clearTimers(): void;
  /** Lets queued renders, effects and replies run (a few macrotask turns). */
  settle(turns?: number): Promise<void>;
  /** Posts a message to the page the way the extension host does. */
  postToPage(data: unknown): void;
}

/** Installs window, document and timers on globalThis (before importing the webview). */
export function installFakeDom(): FakeDom {
  const g = globalThis as Record<string, unknown>;
  const document = new FakeDocument();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const intervals = new Set<ReturnType<typeof setInterval>>();
  const realSetTimeout = setTimeout;
  const realSetInterval = setInterval;
  const st = (fn: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) => {
    const h = realSetTimeout(
      (...b: unknown[]) => {
        timers.delete(h);
        try {
          fn(...b);
        } catch (err) {
          asyncErrors.push(err);
        }
      },
      ms,
      ...a,
    );
    timers.add(h);
    return h;
  };
  const si = (fn: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) => {
    const h = realSetInterval(fn, ms, ...a);
    intervals.add(h);
    return h;
  };
  const win = Object.assign(new FakeEventTarget(), {
    document,
    innerWidth: 1400,
    innerHeight: 900,
    devicePixelRatio: 1,
    setTimeout: st,
    clearTimeout,
    setInterval: si,
    clearInterval,
    requestAnimationFrame: (fn: (t: number) => void) => st(() => fn(Date.now()), 0),
    cancelAnimationFrame: (h: ReturnType<typeof setTimeout>) => clearTimeout(h),
  }) as unknown as FakeEventTarget & Record<string, unknown>;
  win.window = win;
  g.window = win;
  g.document = document;
  g.setTimeout = st;
  g.setInterval = si;
  g.requestAnimationFrame = win.requestAnimationFrame;
  g.cancelAnimationFrame = win.cancelAnimationFrame;
  return {
    document,
    window: win,
    clearTimers() {
      for (const h of timers) clearTimeout(h);
      for (const h of intervals) clearInterval(h);
      timers.clear();
      intervals.clear();
    },
    async settle(turns = 12) {
      for (let i = 0; i < turns; i++) await new Promise<void>((r) => realSetTimeout(r, 0));
    },
    postToPage(data: unknown) {
      win.dispatchEvent(new FakeEvent('message', { data, bubbles: false }));
    },
  };
}
