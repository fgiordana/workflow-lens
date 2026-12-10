// Reads the `export const meta = { … }` literal of a workflow script without evaluating it: a
// small tokenizer (strings with escapes, template literals, line and block comments, regular
// expression literals) and a parser for the object literal. Every step consumes input and
// nothing backtracks, so any text, however crafted, is read in linear time. Only static values
// are kept: strings (also 'a' + 'b' and template literals without ${…}), numbers, booleans,
// null, arrays and objects; anything else (identifiers, calls, spreads, interpolated templates)
// is skipped. No VS Code dependency.
import type { PhaseView } from '../shared/protocol';

export interface ScriptMeta {
  name?: string;
  description?: string;
  phases: PhaseView[];
}

type Tok =
  | { t: 'str'; v: string } // a string, or a template literal without interpolation
  | { t: 'tpl' } // a template literal with ${…}: not a static value
  | { t: 'id'; v: string }
  | { t: 'num'; v: number }
  | { t: 're' }
  | { t: 'bad' } // an unterminated string
  | { t: 'p'; v: string }; // punctuation: one character, or '...'

const MAX_DEPTH = 64;
const MAX_NAME = 300;
const MAX_DESCRIPTION = 4000;
const MAX_TITLE = 300;
const MAX_DETAIL = 2000;
const MAX_PHASES = 200;

const C = {
  tab: 9,
  lf: 10,
  vt: 11,
  ff: 12,
  cr: 13,
  space: 32,
  dquote: 34,
  dollar: 36,
  quote: 39,
  star: 42,
  plus: 43,
  minus: 45,
  dot: 46,
  slash: 47,
  zero: 48,
  nine: 57,
  lbracket: 91,
  backslash: 92,
  rbracket: 93,
  backtick: 96,
  lbrace: 123,
  rbrace: 125,
};

const isDigit = (c: number) => c >= C.zero && c <= C.nine;
const isIdStart = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 36 || c === 95 || c > 127;
const isIdPart = (c: number) => isIdStart(c) || isDigit(c);
const isSpace = (c: number) => c === C.space || c === C.tab || c === C.lf || c === C.cr || c === C.vt || c === C.ff || c === 0xa0 || c === 0xfeff || c === 0x2028 || c === 0x2029;
const hex = (s: string) => (/^[0-9a-fA-F]+$/.test(s) ? parseInt(s, 16) : NaN);

/** The escape sequence at s[j] === '\\': what it stands for and where it ends. */
function readEscape(s: string, j: number): { text: string; end: number } {
  const c = s[j + 1];
  switch (c) {
    case undefined:
      return { text: '', end: j + 1 };
    case 'n':
      return { text: '\n', end: j + 2 };
    case 't':
      return { text: '\t', end: j + 2 };
    case 'r':
      return { text: '\r', end: j + 2 };
    case 'b':
      return { text: '\b', end: j + 2 };
    case 'f':
      return { text: '\f', end: j + 2 };
    case 'v':
      return { text: '\v', end: j + 2 };
    case '0':
      return isDigit(s.charCodeAt(j + 2)) ? { text: '0', end: j + 2 } : { text: '\0', end: j + 2 };
    case 'x': {
      const v = hex(s.slice(j + 2, j + 4));
      return isNaN(v) || s.slice(j + 2, j + 4).length < 2 ? { text: 'x', end: j + 2 } : { text: String.fromCharCode(v), end: j + 4 };
    }
    case 'u': {
      if (s[j + 2] === '{') {
        // At most 7 characters between the braces: look no further (never to the end of the text).
        const at = s.slice(j + 3, j + 11).indexOf('}');
        const close = at < 0 ? -1 : j + 3 + at;
        const v = close > 0 ? hex(s.slice(j + 3, close)) : NaN;
        return isNaN(v) || v > 0x10ffff ? { text: 'u', end: j + 2 } : { text: String.fromCodePoint(v), end: close + 1 };
      }
      const v = hex(s.slice(j + 2, j + 6));
      return isNaN(v) || s.slice(j + 2, j + 6).length < 4 ? { text: 'u', end: j + 2 } : { text: String.fromCharCode(v), end: j + 6 };
    }
    case '\r': // line continuation
      return { text: '', end: s[j + 2] === '\n' ? j + 3 : j + 2 };
    case '\n':
    case ' ':
    case ' ':
      return { text: '', end: j + 2 };
    default: {
      // Any other character stands for itself (\' \" \\ \` \$ …), surrogate pairs included.
      const cp = s.codePointAt(j + 1)!;
      const ch = String.fromCodePoint(cp);
      return { text: ch, end: j + 1 + ch.length };
    }
  }
}

/** The quoted string at s[i]: its value and end; `ok` false when it is not terminated on its line. */
function readString(s: string, i: number): { value: string; end: number; ok: boolean } {
  const q = s.charCodeAt(i);
  let out = '';
  let from = i + 1;
  let j = from;
  while (j < s.length) {
    const c = s.charCodeAt(j);
    if (c === q) return { value: out + s.slice(from, j), end: j + 1, ok: true };
    if (c === C.backslash) {
      out += s.slice(from, j);
      const e = readEscape(s, j);
      out += e.text;
      j = from = e.end;
      continue;
    }
    if (c === C.lf || c === C.cr) return { value: '', end: j, ok: false };
    j++;
  }
  return { value: '', end: s.length, ok: false };
}

/**
 * The template literal at s[i]. Interpolations are skipped as code (strings, comments, nested
 * templates and braces tracked with an explicit stack); only a template without them has a value.
 */
function readTemplate(s: string, i: number): { value: string; end: number; static: boolean } {
  const n = s.length;
  // 'T': template text; 'C': the code of a ${…}; '{': a brace inside that code.
  const stack: string[] = ['T'];
  let interp = false;
  let out = '';
  let from = i + 1;
  let j = from;
  const raw = (a: number, b: number) => s.slice(a, b).replace(/\r\n?/g, '\n');
  while (j < n) {
    const top = stack[stack.length - 1];
    const c = s.charCodeAt(j);
    if (top === 'T') {
      if (c === C.backslash) {
        if (stack.length === 1 && !interp) {
          out += raw(from, j);
          const e = readEscape(s, j);
          out += e.text;
          j = from = e.end;
        } else j += 2;
      } else if (c === C.backtick) {
        stack.pop();
        j++;
        if (!stack.length) return { value: interp ? '' : out + raw(from, j - 1), end: j, static: !interp };
      } else if (c === C.dollar && s.charCodeAt(j + 1) === C.lbrace) {
        interp = true;
        stack.push('C');
        j += 2;
      } else j++;
      continue;
    }
    if (c === C.quote || c === C.dquote) j = Math.max(j + 1, readString(s, j).end);
    else if (c === C.backtick) {
      stack.push('T');
      j++;
    } else if (c === C.slash && s.charCodeAt(j + 1) === C.slash) {
      const e = s.indexOf('\n', j + 2);
      j = e < 0 ? n : e + 1;
    } else if (c === C.slash && s.charCodeAt(j + 1) === C.star) {
      const e = s.indexOf('*/', j + 2);
      j = e < 0 ? n : e + 2;
    } else if (c === C.lbrace) {
      stack.push('{');
      j++;
    } else if (c === C.rbrace) {
      stack.pop(); // back to the template text when it closes the ${
      j++;
    } else j++;
  }
  return { value: '', end: n, static: false };
}

/**
 * The end of the regular expression literal at s[i] === '/', or -1 when there is none on the line.
 *
 * `seen` keeps, per position, the states (inside a character class or not) in which an earlier
 * scan read that character. The scan's path is fixed by its position and that state, so a scan
 * that reaches a pair already seen follows an earlier scan from there. Only a failed scan can
 * have left that pair: a scan that found its end was consumed by the lexer, and later scans start
 * past it. So this one fails too, and stops at once. Each pair is read once per text, so the many
 * '/' of a line whose class never closes ('/[/[/[…') cost linear time, not a rescan each.
 */
function endOfRegex(s: string, i: number, seen: Uint8Array): number {
  let inClass = false;
  for (let j = i + 1; j < s.length; j++) {
    const bit = inClass ? 2 : 1;
    if (seen[j] & bit) return -1;
    seen[j] |= bit;
    const c = s.charCodeAt(j);
    if (c === C.lf || c === C.cr) return -1;
    if (c === C.backslash) j++;
    else if (c === C.lbracket) inClass = true;
    else if (c === C.rbracket) inClass = false;
    else if (c === C.slash && !inClass) {
      let k = j + 1;
      while (k < s.length && isIdPart(s.charCodeAt(k))) k++;
      return k;
    }
  }
  return -1;
}

const REGEX_AFTER = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);

class Lexer {
  private i = 0;
  private prev: Tok | null = null;
  /** See endOfRegex; allocated by the first regular expression scan. */
  private reSeen?: Uint8Array;

  constructor(private readonly s: string) {}

  /** A '/' starts a regular expression where a value is expected (the usual heuristic). */
  private regexAllowed(): boolean {
    const p = this.prev;
    if (!p) return true;
    if (p.t === 'p') return p.v !== ')' && p.v !== ']' && p.v !== '}';
    if (p.t === 'id') return REGEX_AFTER.has(p.v);
    return false;
  }

  private emit(t: Tok): Tok {
    this.prev = t;
    return t;
  }

  next(): Tok | null {
    const s = this.s;
    const n = s.length;
    while (this.i < n) {
      const i = this.i;
      const c = s.charCodeAt(i);
      if (isSpace(c)) {
        this.i++;
        continue;
      }
      if (c === C.slash) {
        const d = s.charCodeAt(i + 1);
        if (d === C.slash) {
          const e = s.indexOf('\n', i + 2);
          this.i = e < 0 ? n : e + 1;
          continue;
        }
        if (d === C.star) {
          const e = s.indexOf('*/', i + 2);
          this.i = e < 0 ? n : e + 2;
          continue;
        }
        const e = this.regexAllowed() ? endOfRegex(s, i, (this.reSeen ??= new Uint8Array(n + 1))) : -1;
        if (e > 0) {
          this.i = e;
          return this.emit({ t: 're' });
        }
        this.i++;
        return this.emit({ t: 'p', v: '/' });
      }
      if (c === C.quote || c === C.dquote) {
        const r = readString(s, i);
        this.i = Math.max(i + 1, r.end);
        return this.emit(r.ok ? { t: 'str', v: r.value } : { t: 'bad' });
      }
      if (c === C.backtick) {
        const r = readTemplate(s, i);
        this.i = r.end;
        return this.emit(r.static ? { t: 'str', v: r.value } : { t: 'tpl' });
      }
      if (isIdStart(c)) {
        let j = i + 1;
        while (j < n && isIdPart(s.charCodeAt(j))) j++;
        this.i = j;
        return this.emit({ t: 'id', v: s.slice(i, j) });
      }
      if (isDigit(c) || (c === C.dot && isDigit(s.charCodeAt(i + 1)))) {
        let j = i + 1;
        while (j < n) {
          const d = s.charCodeAt(j);
          const e = s.charCodeAt(j - 1);
          if (isIdPart(d) || d === C.dot || ((d === C.plus || d === C.minus) && (e === 101 || e === 69))) j++;
          else break;
        }
        this.i = j;
        return this.emit({ t: 'num', v: Number(s.slice(i, j).replace(/_/g, '')) });
      }
      if (c === C.dot && s.startsWith('...', i)) {
        this.i += 3;
        return this.emit({ t: 'p', v: '...' });
      }
      this.i++;
      return this.emit({ t: 'p', v: s[i] });
    }
    return null;
  }
}

const SKIP = Symbol('skip');
type Value = unknown;
const isP = (t: Tok | null, v: string): boolean => !!t && t.t === 'p' && t.v === v;
const ends = (t: Tok | null): boolean => !t || isP(t, ',') || isP(t, '}') || isP(t, ']') || isP(t, ')');

/** A recursive-descent reader of a literal, depth-limited; every loop consumes at least one token. */
class Parser {
  private buf: Tok | null | undefined;
  private taken = 0;

  constructor(private readonly lx: Lexer) {}

  peek(): Tok | null {
    if (this.buf === undefined) this.buf = this.lx.next();
    return this.buf;
  }

  take(): Tok | null {
    const t = this.peek();
    this.buf = undefined;
    this.taken++;
    return t;
  }

  /** Skips an expression: up to a ',' or a closing bracket at its own level (not consumed). */
  private skipExpr() {
    let depth = 0;
    for (let t = this.peek(); t; t = this.peek()) {
      if (t.t === 'p') {
        if (depth === 0 && ends(t)) return;
        if (t.v === '(' || t.v === '[' || t.v === '{') depth++;
        else if (t.v === ')' || t.v === ']' || t.v === '}') depth--;
      }
      this.take();
    }
  }

  /**
   * Skips the rest of a malformed entry of a list that ends with `closer`, consuming at least
   * one token since `at` unless the next one is a separator or that closer.
   */
  private recover(at: number, closer: string) {
    this.skipExpr();
    const t = this.peek();
    if (this.taken === at && t && !isP(t, ',') && !isP(t, closer)) this.take();
  }

  value(depth: number): Value | typeof SKIP {
    const t = this.peek();
    if (!t) return SKIP;
    if (depth > MAX_DEPTH) {
      this.skipExpr();
      return SKIP;
    }
    let v: Value | typeof SKIP = SKIP;
    if (isP(t, '{')) {
      this.take();
      v = this.object(depth + 1);
    } else if (isP(t, '[')) {
      this.take();
      v = this.array(depth + 1);
    } else if (t.t === 'str') {
      this.take();
      let text = t.v;
      // 'one ' + 'two' (a long description split over several lines)
      while (isP(this.peek(), '+')) {
        this.take();
        const u = this.peek();
        if (!u || u.t !== 'str') {
          this.skipExpr();
          return SKIP;
        }
        this.take();
        text += u.v;
      }
      v = text;
    } else if (t.t === 'num') {
      this.take();
      v = t.v;
    } else if (isP(t, '-') || isP(t, '+')) {
      this.take();
      const u = this.peek();
      if (u?.t === 'num') {
        this.take();
        v = isP(t, '-') ? -u.v : u.v;
      }
    } else if (t.t === 'id' && (t.v === 'true' || t.v === 'false' || t.v === 'null')) {
      this.take();
      v = t.v === 'true' ? true : t.v === 'false' ? false : null;
    }
    // Anything else, or a value used in a larger expression ('x'.trim(), a ? b : c): not static.
    if (v === SKIP || !ends(this.peek())) {
      this.skipExpr();
      return SKIP;
    }
    return v;
  }

  object(depth: number): Record<string, unknown> {
    const out: Record<string, unknown> = Object.create(null);
    for (;;) {
      const t = this.peek();
      if (!t) return out;
      const at = this.taken;
      if (isP(t, '}')) {
        this.take();
        return out;
      }
      if (isP(t, ',')) {
        this.take();
        continue;
      }
      let key: string | undefined;
      if (t.t === 'id' || t.t === 'str') key = t.v;
      else if (t.t === 'num') key = String(t.v);
      if (key === undefined) {
        // A spread, a computed key, a stray token.
        this.recover(at, '}');
        continue;
      }
      this.take();
      if (isP(this.peek(), ':')) {
        this.take();
        const v = this.value(depth);
        if (v !== SKIP) out[key] = v;
      }
      // Shorthand ({ name }), methods (run() {…}), accessors, or a malformed entry: skipped.
      if (!isP(this.peek(), ',') && !isP(this.peek(), '}')) this.recover(this.taken, '}');
    }
  }

  array(depth: number): unknown[] {
    const out: unknown[] = [];
    for (;;) {
      const t = this.peek();
      if (!t) return out;
      const at = this.taken;
      if (isP(t, ']')) {
        this.take();
        return out;
      }
      if (isP(t, ',')) {
        this.take();
        continue;
      }
      const v = this.value(depth);
      out.push(v === SKIP ? undefined : v);
      if (!isP(this.peek(), ',') && !isP(this.peek(), ']')) this.recover(at, ']');
    }
  }
}

function toMeta(o: Record<string, unknown>): ScriptMeta {
  const out: ScriptMeta = { phases: [] };
  if (typeof o.name === 'string') out.name = o.name.slice(0, MAX_NAME);
  if (typeof o.description === 'string') out.description = o.description.length > MAX_DESCRIPTION ? `${o.description.slice(0, MAX_DESCRIPTION)}…` : o.description;
  if (Array.isArray(o.phases)) {
    for (const p of o.phases) {
      if (out.phases.length >= MAX_PHASES) break;
      if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
      const { title, detail } = p as Record<string, unknown>;
      if (typeof title !== 'string') continue;
      out.phases.push({ index: out.phases.length + 1, title: title.slice(0, MAX_TITLE), detail: typeof detail === 'string' ? detail.slice(0, MAX_DETAIL) : undefined });
    }
  }
  return out;
}

/** Extracts name/description/phases from `export const meta = {...}` without evaluating code. */
export function parseScriptMeta(src: string): ScriptMeta {
  if (typeof src !== 'string' || !src.includes('meta')) return { phases: [] };
  const lx = new Lexer(src);
  let a: Tok | null = null;
  let b: Tok | null = null;
  let c: Tok | null = null;
  const id = (t: Tok | null, v: string) => !!t && t.t === 'id' && t.v === v;
  for (let t = lx.next(); t; t = lx.next()) {
    if (isP(t, '=') && id(c, 'meta') && id(b, 'const') && id(a, 'export')) {
      const p = new Parser(lx);
      if (isP(p.peek(), '(')) p.take(); // export const meta = ({ … })
      if (!isP(p.peek(), '{')) return { phases: [] };
      p.take();
      return toMeta(p.object(1));
    }
    a = b;
    b = c;
    c = t;
  }
  return { phases: [] };
}
