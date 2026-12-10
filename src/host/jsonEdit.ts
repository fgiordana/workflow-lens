// Minimal-edit JSON editing for Claude Code settings files (vscode-free; unit-tested in
// test/install.test.ts).
//
// Only strict JSON is accepted (no comments, no trailing commas): anything JSON.parse would reject
// is refused with the line and column of the problem. parseJson() returns the value together with
// a tree of source ranges, and every edit only rewrites the bytes of the value it changes (or the
// separator around an inserted or removed one), so the rest of the file keeps its formatting. New
// values follow the file's indentation, line endings and, for one-line files, its compact style.

export type JNode = JObject | JArray | JScalar;
export interface JObject {
  kind: 'object';
  start: number;
  end: number;
  props: JProp[];
}
export interface JArray {
  kind: 'array';
  start: number;
  end: number;
  items: JNode[];
}
export interface JScalar {
  kind: 'scalar';
  start: number;
  end: number;
}
/** `start` is the offset of the key's opening quote. */
export interface JProp {
  key: string;
  start: number;
  value: JNode;
}

export class JsonError extends Error {
  constructor(
    message: string,
    readonly offset = -1,
  ) {
    super(message);
  }
}

const BOM = '\uFEFF';
const STRING_RE = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
const SCALAR_RE = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;
const MAX_DEPTH = 200;

class Parser {
  private i = 0;
  constructor(private readonly s: string) {}

  document(): JNode {
    this.ws();
    if (this.i >= this.s.length) this.fail('the file is empty');
    const v = this.value(0);
    this.ws();
    if (this.i < this.s.length) this.fail('unexpected text after the JSON value');
    return v;
  }

  private fail(what: string): never {
    if (this.s.startsWith('//', this.i) || this.s.startsWith('/*', this.i)) what = 'comments are not allowed in JSON';
    throw new JsonError(what, this.i);
  }

  private ws() {
    for (; this.i < this.s.length; this.i++) {
      const c = this.s.charCodeAt(this.i);
      if (c !== 32 && c !== 9 && c !== 10 && c !== 13) break;
    }
  }

  private value(depth: number): JNode {
    if (depth > MAX_DEPTH) this.fail('the JSON is nested too deeply');
    const c = this.s[this.i];
    if (c === '{') return this.object(depth);
    if (c === '[') return this.array(depth);
    const start = this.i;
    if (c === '"') {
      this.string();
      return { kind: 'scalar', start, end: this.i };
    }
    SCALAR_RE.lastIndex = this.i;
    const m = SCALAR_RE.exec(this.s);
    if (!m) this.fail(this.i >= this.s.length ? 'unexpected end of the file' : 'expected a JSON value');
    this.i += m[0].length;
    return { kind: 'scalar', start, end: this.i };
  }

  private string(): string {
    STRING_RE.lastIndex = this.i;
    const m = STRING_RE.exec(this.s);
    if (!m) this.fail('invalid string');
    this.i += m[0].length;
    return m[0];
  }

  private object(depth: number): JObject {
    const start = this.i++;
    const props: JProp[] = [];
    this.ws();
    if (this.s[this.i] === '}') return { kind: 'object', start, end: ++this.i, props };
    for (;;) {
      this.ws();
      if (this.s[this.i] !== '"') this.fail(props.length && this.s[this.i] === '}' ? 'trailing comma' : 'expected a property name in double quotes');
      const keyStart = this.i;
      const key = JSON.parse(this.string()) as string;
      this.ws();
      if (this.s[this.i] !== ':') this.fail("expected ':'");
      this.i++;
      this.ws();
      props.push({ key, start: keyStart, value: this.value(depth + 1) });
      this.ws();
      if (this.s[this.i] === ',') {
        this.i++;
        continue;
      }
      if (this.s[this.i] === '}') return { kind: 'object', start, end: ++this.i, props };
      this.fail("expected ',' or '}'");
    }
  }

  private array(depth: number): JArray {
    const start = this.i++;
    const items: JNode[] = [];
    this.ws();
    if (this.s[this.i] === ']') return { kind: 'array', start, end: ++this.i, items };
    for (;;) {
      this.ws();
      if (this.s[this.i] === ']' && items.length) this.fail('trailing comma');
      items.push(this.value(depth + 1));
      this.ws();
      if (this.s[this.i] === ',') {
        this.i++;
        continue;
      }
      if (this.s[this.i] === ']') return { kind: 'array', start, end: ++this.i, items };
      this.fail("expected ',' or ']'");
    }
  }
}

/** "line 3, column 5" for an offset. */
export function lineCol(text: string, offset: number): string {
  const before = text.slice(0, Math.max(0, offset));
  const line = before.split('\n').length;
  return `line ${line}, column ${offset - (before.lastIndexOf('\n') + 1) + 1}`;
}

export interface ParsedJson {
  value: unknown;
  tree: JNode;
  /** The text without a leading byte order mark; every offset refers to it. */
  text: string;
  bom: boolean;
}

/** Parses strict JSON. Throws JsonError (with a line and column) for anything JSON.parse rejects. */
export function parseJson(raw: string): ParsedJson {
  const bom = raw.startsWith(BOM);
  const text = bom ? raw.slice(1) : raw;
  let tree: JNode;
  try {
    tree = new Parser(text).document();
  } catch (e) {
    if (e instanceof JsonError) throw new JsonError(`${e.message} (${lineCol(text, e.offset)})`, e.offset);
    throw e;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (e) {
    throw new JsonError(e instanceof Error ? e.message : String(e));
  }
  return { value, tree, text, bom };
}

/** The value of a node (the text is valid JSON there). */
export const nodeValue = (text: string, n: JNode): unknown => JSON.parse(text.slice(n.start, n.end));

/** The property `key` of an object node (the last one, as JSON.parse does with duplicate keys). */
export function getProp(n: JNode | undefined, key: string): JProp | undefined {
  if (n?.kind !== 'object') return undefined;
  for (let i = n.props.length - 1; i >= 0; i--) if (n.props[i].key === key) return n.props[i];
  return undefined;
}

// ------------------------------------------------------------------ formatting

export interface Fmt {
  /** One level of indentation. */
  unit: string;
  eol: string;
  /** The whole file is on one line: inserted values are compact too. */
  compact: boolean;
}

export function detectFormat(text: string): Fmt {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const compact = !text.trim().includes('\n');
  const m = /\n([ \t]+)\S/.exec(text);
  let unit = '  ';
  if (m) unit = m[1].startsWith('\t') ? '\t' : ' '.repeat(Math.min(8, m[1].length));
  return { unit, eol, compact };
}

const lineStart = (text: string, off: number) => text.lastIndexOf('\n', off - 1) + 1;
/** The indentation of the line `off` is on. */
const lineIndent = (text: string, off: number) => /^[ \t]*/.exec(text.slice(lineStart(text, off), off))![0];
/** Whether only whitespace precedes `off` on its line. */
const startsLine = (text: string, off: number) => text.slice(lineStart(text, off), off).trim() === '';

function stringify(value: unknown, indent: string, fmt: Fmt, inline: boolean): string {
  if (inline || fmt.compact) return JSON.stringify(value);
  return JSON.stringify(value, null, fmt.unit).replace(/\n/g, fmt.eol + indent);
}

const splice = (text: string, from: number, to: number, insert: string) => text.slice(0, from) + insert + text.slice(to);

type Kid = { start: number; end: number };
const kidsOf = (c: JObject | JArray): Kid[] => (c.kind === 'object' ? c.props.map((p) => ({ start: p.start, end: p.value.end })) : c.items.map((n) => ({ start: n.start, end: n.end })));

/** Appends a child to an object or array; `piece` renders it for an indentation (inline: compact). */
function insertChild(text: string, c: JObject | JArray, fmt: Fmt, piece: (indent: string, inline: boolean) => string): string {
  const kids = kidsOf(c);
  if (kids.length) {
    const last = kids[kids.length - 1];
    if (fmt.compact || !startsLine(text, kids[0].start)) return splice(text, last.end, last.end, `${fmt.compact ? ',' : ', '}${piece('', true)}`);
    const indent = lineIndent(text, kids[0].start);
    return splice(text, last.end, last.end, `,${fmt.eol}${indent}${piece(indent, false)}`);
  }
  if (fmt.compact) return splice(text, c.start + 1, c.end - 1, piece('', true));
  const outer = lineIndent(text, c.start);
  const indent = outer + fmt.unit;
  return splice(text, c.start + 1, c.end - 1, `${fmt.eol}${indent}${piece(indent, false)}${fmt.eol}${outer}`);
}

/** Adds `key: value` at the end of an object (the caller checks that the key is not there yet). */
export function addProperty(text: string, obj: JObject, key: string, value: unknown, fmt: Fmt): string {
  return insertChild(text, obj, fmt, (indent, inline) => `${JSON.stringify(key)}:${inline ? '' : ' '}${stringify(value, indent, fmt, inline)}`);
}

export function appendItem(text: string, arr: JArray, value: unknown, fmt: Fmt): string {
  return insertChild(text, arr, fmt, (indent, inline) => stringify(value, indent, fmt, inline));
}

/** Replaces a value: multi-line when the old one was, else on one line. */
export function replaceNode(text: string, n: JNode, value: unknown, fmt: Fmt): string {
  const multiline = text.slice(n.start, n.end).includes('\n');
  return splice(text, n.start, n.end, stringify(value, lineIndent(text, n.start), fmt, !multiline));
}

/** Removes the child at `index` of an object or array, with its separator. */
export function removeChild(text: string, c: JObject | JArray, index: number): string {
  const kids = kidsOf(c);
  if (index < 0 || index >= kids.length) return text;
  if (kids.length === 1) return splice(text, c.start + 1, c.end - 1, '');
  if (index > 0) return splice(text, kids[index - 1].end, kids[index].end, '');
  return splice(text, kids[0].start, kids[1].start, '');
}
