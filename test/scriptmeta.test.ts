import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseScriptMeta } from '../src/data/scriptmeta';

/** Runs `fn` and asserts it took less than `ms` (the old regex parser took seconds to forever). */
function fast<T>(label: string, fn: () => T, ms = 50): T {
  const t = performance.now();
  const out = fn();
  const took = performance.now() - t;
  assert.ok(took < ms, `${label}: ${took.toFixed(1)} ms`);
  return out;
}

test('parseScriptMeta: crafted inputs that made the old regexes backtrack finish in linear time', () => {
  // The old patterns ((?:\\.|(?!\1).)*)\1 took 12 s on 20 backslash pairs without a closing
  // quote, and doubled with each pair; these are a thousand times longer.
  const bs = '\\\\'.repeat(20_000);
  const cases: Record<string, string> = {
    name: `export const meta = { name: '${bs}`,
    description: `export const meta = { description: "${bs}`,
    template: `export const meta = { description: \`${bs}`,
    phaseTitle: `export const meta = { phases: [{ title: '${bs}`,
    phaseDetail: `export const meta = { phases: [{ title: 'x', detail: '${bs}`,
    quotesAndBraces: `export const meta = { name: ${"'{' + '}' + ".repeat(10_000)}`,
    nestedArrays: `export const meta = { phases: ${'['.repeat(20_000)}`,
    nestedObjects: `export const meta = { a: ${'{a:'.repeat(20_000)}`,
    interpolations: 'export const meta = { description: `' + '${`'.repeat(20_000),
    comments: `export const meta = { ${'/* it\'s */ // "x\n'.repeat(20_000)} name: 'ok' }`,
    unterminatedComment: `export const meta = { name: 'a', /* ${'x'.repeat(40_000)}`,
    manyDeclarations: 'export const meta '.repeat(10_000),
  };
  for (const [label, src] of Object.entries(cases)) {
    // Warm up once on a short version so the timing is not the JIT's.
    parseScriptMeta(src.slice(0, 200));
    const m = fast(label, () => parseScriptMeta(src));
    assert.ok(Array.isArray(m.phases), label);
  }
  assert.equal(parseScriptMeta(cases.comments).name, 'ok', 'comments are skipped, whatever they contain');
});

test('parseScriptMeta: regex literals that never close and \\u{ escapes are not rescanned (1 MB in linear time)', () => {
  // Before: every '/' of a line whose character class never closes rescanned that line (14 s at
  // 160 KB, minutes at 1 MB), and each '\u{' looked for a '}' up to the end of the text.
  const MB = 1024 * 1024;
  const cases: Record<string, string> = {
    openClasses: `${'/['.repeat(MB / 2)}\nexport const meta = { name: 'after' }`,
    parenClasses: `export const meta = { name: (/[${'(/['.repeat(MB / 3)}`,
    escapeInString: `export const meta = { name: ${'"\\u{'.repeat(MB / 4)}`,
    escapeInTemplate: `export const meta = { name: \`${'\\u{'.repeat(MB / 3)}`,
  };
  for (const [label, src] of Object.entries(cases)) {
    parseScriptMeta(src.slice(0, 200));
    const m = fast(label, () => parseScriptMeta(src), 400);
    assert.ok(Array.isArray(m.phases), label);
  }
  assert.equal(parseScriptMeta(cases.openClasses).name, 'after', 'the meta after such a line is still found');
});

test('parseScriptMeta: a regex scan that failed does not hide a later regex on the same line', () => {
  // The first '/' opens a class that never closes; the regex after it (with a quote in it) must
  // still be read as one, or the quote would start a string and the meta would be lost.
  assert.equal(parseScriptMeta(`a = /[x ; b = /'/; export const meta = { name: "ok" }`).name, 'ok');
  assert.equal(parseScriptMeta(`export const meta = { name: 'x\\u{1F600}\\u{41}', description: '\\u{12345678}' }`).name, 'x\u{1F600}A');
  assert.equal(parseScriptMeta(`export const meta = { name: 'a\\u{}b\\u{110000}c' }`).name, 'au{}bu{110000}c', 'invalid code points stand for the letter');
});

test('parseScriptMeta: comments with quotes and braces inside the literal', () => {
  const src = `// a header comment that's got an apostrophe and a { brace
/* and a block comment: "quoted" { } */
export const meta = {
  // don't trip on this apostrophe, or on name: 'fake'
  name: 'real-name', /* it's fine } */
  description: 'Uses \\'escaped\\' quotes and "doubles" and a // not-a-comment',
  phases: [
    { title: 'Scan' }, // can't
    /* { title: 'Hidden' }, */
    { title: 'Fix', detail: "won't break" },
  ],
};`;
  const m = parseScriptMeta(src);
  assert.equal(m.name, 'real-name');
  assert.equal(m.description, `Uses 'escaped' quotes and "doubles" and a // not-a-comment`);
  assert.deepEqual(m.phases, [
    { index: 1, title: 'Scan', detail: undefined },
    { index: 2, title: 'Fix', detail: "won't break" },
  ]);
});

test('parseScriptMeta: key order, quoted keys, other keys and values are free', () => {
  const src = `export const meta = {
    phases: [
      { detail: 'detail first', title: 'One' },
      { id: 2, model: MODEL, title: "Two", tags: ['a', 'b'] },
      { 'title': 'Three', "detail": \`quoted keys\` },
      { detail: 'no title' },
      'not an object',
      { title: 42 },
    ],
    defaults: { model: 'sonnet', retries: 2, nested: { deep: [1, { x: null }] } },
    run() { return { name: 'not this one' }; },
    ...extra,
    name: 'named-last',
    description: describe('computed'),
  }`;
  const m = parseScriptMeta(src);
  assert.equal(m.name, 'named-last');
  assert.equal(m.description, undefined, 'a computed value is not a static string');
  assert.deepEqual(m.phases, [
    { index: 1, title: 'One', detail: 'detail first' },
    { index: 2, title: 'Two', detail: undefined },
    { index: 3, title: 'Three', detail: 'quoted keys' },
  ]);
});

test('parseScriptMeta: multi-line strings, concatenation and escapes', () => {
  const src = [
    'export const meta = {',
    "  name: 'multi',",
    '  description: `First line',
    '  second line, with a \\` backtick and \\${not interpolation}`,',
    '  phases: [',
    "    { title: 'Concat', detail: 'one, ' +",
    "      'two, ' + \"three\" },",
    "    { title: 'Continued', detail: 'a \\",
    "b' },",
    "    { title: 'Escapes', detail: 'tab\\there \\u00e9 \\x41 \\u{1F600} \\n end' },",
    '  ],',
    '};',
  ].join('\r\n');
  const m = parseScriptMeta(src);
  assert.equal(m.description, 'First line\n  second line, with a ` backtick and ${not interpolation}');
  assert.deepEqual(
    m.phases.map((p) => p.detail),
    ['one, two, three', 'a b', 'tab\there é A 😀 \n end'],
  );
});

test('parseScriptMeta: interpolated templates and non-literal values are skipped, the rest is kept', () => {
  const src = 'export const meta = { name: `run-${id}`, description: `Uses ${a ? "}" : `{`} braces`, phases: [{ title: `T ${x}` }, { title: "Kept" }], }';
  const m = parseScriptMeta(src);
  assert.equal(m.name, undefined);
  assert.equal(m.description, undefined);
  assert.deepEqual(m.phases, [{ index: 1, title: 'Kept', detail: undefined }]);
  // Values used in a larger expression are not static either.
  assert.equal(parseScriptMeta("export const meta = { name: 'a'.toUpperCase() }").name, undefined);
  assert.equal(parseScriptMeta("export const meta = { name: flag ? 'a' : 'b' }").name, undefined);
});

test('parseScriptMeta: the declaration itself, not a mention of it', () => {
  // In a comment, a string, a template literal or a regular expression before the real one.
  const src = [
    "// export const meta = { name: 'in-comment' }",
    "const doc = 'export const meta = { name: \"in-string\" }';",
    'const tpl = `export const meta = { name: "in-template" }`;',
    "const re = /export const meta = { name: 'in-regex' }/;",
    "export const meta = ({ name: 'real' });",
  ].join('\n');
  assert.equal(parseScriptMeta(src).name, 'real');
});

test('parseScriptMeta: missing or malformed meta', () => {
  assert.deepEqual(parseScriptMeta('garbage'), { phases: [] });
  assert.deepEqual(parseScriptMeta(''), { phases: [] });
  assert.deepEqual(parseScriptMeta('export const metadata = { name: "x" }'), { phases: [] });
  assert.deepEqual(parseScriptMeta('export const meta = makeMeta({ name: "x" })'), { phases: [] });
  assert.deepEqual(parseScriptMeta('const meta = { name: "not exported" }'), { phases: [] });
  // Truncated in the middle: what was read so far.
  assert.deepEqual(parseScriptMeta("export const meta = { name: 'cut', phases: [{ title: 'A' }, { title: 'B"), { name: 'cut', phases: [{ index: 1, title: 'A', detail: undefined }] });
  // Stray tokens do not stop the parse.
  const m = parseScriptMeta("export const meta = { ) ] name: 'x', : , phases: [ } , { title: 'P' } ] }");
  assert.equal(m.name, 'x');
  assert.deepEqual(m.phases.map((p) => p.title), ['P']);
  // __proto__ is just a key.
  const p = parseScriptMeta("export const meta = { __proto__: { name: 'polluted' }, phases: [] }");
  assert.equal(p.name, undefined);
  assert.equal(({} as Record<string, unknown>).name, undefined);
});

test('parseScriptMeta: long values are bounded', () => {
  const m = parseScriptMeta(`export const meta = { name: '${'n'.repeat(5000)}', description: '${'d'.repeat(50_000)}', phases: [${"{ title: 't' },".repeat(1000)}] }`);
  assert.equal(m.name!.length, 300);
  assert.ok(m.description!.length <= 4001 && m.description!.endsWith('…'));
  assert.equal(m.phases.length, 200);
});
