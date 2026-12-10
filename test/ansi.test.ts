import assert from 'node:assert/strict';
import { test } from 'node:test';
import { styleOf } from '../src/webview/ansiStyle';
import { TerminalSanitizer, applySgr, cssColor, findMatches, parseAnsi, segmentLine } from '../src/shared/ansi';

const runsOf = (s: string) => parseAnsi(s).lines.map((l) => l.map((r) => [r.text, r.style]));

test('parseAnsi: plain text, newlines, trailing newline, empty input', () => {
  assert.deepEqual(parseAnsi('a\nb\n').lines.map((l) => l.map((r) => r.text)), [['a'], ['b']]);
  assert.equal(parseAnsi('a\nb').plain, 'a\nb');
  assert.deepEqual(parseAnsi('').lines, [[]]);
  assert.equal(parseAnsi('x\r\ny').plain, 'x\ny', 'CR LF is one newline');
  assert.equal(parseAnsi('a\n\nb').plain, 'a\n\nb', 'blank lines stay');
});

test('parseAnsi: 16, 256 and truecolor colours, bold, dim, italic, underline, resets', () => {
  const [line] = runsOf('\x1b[1;31mred\x1b[0m \x1b[2;3;4mfx\x1b[22;23;24m \x1b[38;5;196mc256\x1b[39m\x1b[48;2;1;2;3mtrue\x1b[0m\x1b[92mbright\x1b[49m');
  const style = (i: number) => line[i][1] as Record<string, unknown>;
  assert.deepEqual(line.map((r) => r[0]), ['red', ' ', 'fx', ' ', 'c256', 'true', 'bright']);
  assert.deepEqual(style(0), { bold: true, fg: { idx: 1 } });
  assert.equal(line[1][1], undefined, 'reset gives the default style');
  assert.deepEqual(style(2), { dim: true, italic: true, underline: true });
  assert.equal(line[3][1], undefined, '22/23/24 switch them off');
  assert.deepEqual(style(4), { fg: { r: 255, g: 0, b: 0 } }, '256-colour cube index 196 is red');
  assert.deepEqual(style(5), { bg: { r: 1, g: 2, b: 3 } });
  assert.deepEqual(style(6), { fg: { idx: 10 } }, '92 is bright green (palette 10)');
  // 256 palette: first 16 map to the theme palette, 232+ are greys
  assert.deepEqual(applySgr({}, [38, 5, 9]).fg, { idx: 9 });
  assert.deepEqual(applySgr({}, [38, 5, 232]).fg, { r: 8, g: 8, b: 8 });
  assert.deepEqual(applySgr({}, [48, 5, 16]).bg, { r: 0, g: 0, b: 0 });
  // the style continues over a newline
  const two = parseAnsi('\x1b[32mone\ntwo\x1b[0m');
  assert.deepEqual(two.lines[1][0].style, { fg: { idx: 2 } });
});

test('parseAnsi: out-of-range and malformed colour parameters are clamped or ignored', () => {
  assert.deepEqual(applySgr({}, [38, 2, 999, -5, 300]).fg, { r: 255, g: 0, b: 255 });
  assert.equal(applySgr({}, [38, 5, 999]).fg, undefined);
  assert.equal(applySgr({}, [38, 2, 1]).fg, undefined, 'truncated truecolor');
  assert.equal(applySgr({}, [38, 7, 1, 2, 3]).fg, undefined, 'unknown extended-colour mode');
  assert.deepEqual(applySgr({ bold: true }, [5, 7, 53, 21]), { bold: true }, 'blink, reverse and the rest are ignored');
  const huge = `\x1b[${Array(500).fill('1').join(';')}mx`;
  assert.equal(parseAnsi(huge).plain, 'x');
  assert.equal(parseAnsi('\x1b[99999999999999999999mx').plain, 'x');
});

test('parseAnsi: other escape sequences and control characters are dropped, text is never markup', () => {
  const evil = [
    '\x1b]52;c;ZXZpbA==\x07clip', // OSC 52 clipboard write
    '\x1b]0;title\x1b\\ok', // OSC title with ST
    '\x1b]8;;http://evil/\x07link\x1b]8;;\x07', // hyperlink
    '\x1b[2J\x1b[H\x1b[3Aup', // erase and cursor movement
    '\x1b[?1049hscreen', // private mode
    '\x1bPdcs\x1b\\dcs',
    '\x1b(Bcharset',
    '\x1bcreset',
    '\x07bell\x00nul\x08bs\x7fdel\u009bC1',
  ].join('|');
  assert.equal(parseAnsi(evil).plain, 'clip|ok|link|up|screen|dcs|charset|reset|bellnulbsdelC1');
  const html = '<script>alert(1)</script> <img src=x onerror=alert(1)> &amp; "quotes"';
  const p = parseAnsi(`\x1b[31m${html}\x1b[0m`);
  assert.equal(p.plain, html, 'HTML-looking text is kept verbatim as text (the view escapes it)');
  assert.equal(p.lines[0][0].text, html);
  // a style never carries text
  assert.deepEqual(Object.keys(p.lines[0][0].style!), ['fg']);
  assert.match(cssColor({ idx: 1 }), /^var\(--vscode-terminal-ansiRed, #[0-9a-f]+\)$/);
  assert.equal(cssColor({ r: 1, g: 2, b: 3 }), 'rgb(1,2,3)');
  assert.equal(cssColor({ r: 1e9, g: NaN, b: -3 }), 'rgb(255,0,0)');
});

test('parseAnsi: unterminated and oversized sequences do not swallow the text or hang', () => {
  assert.equal(parseAnsi('a\x1b[31').plain, 'a', 'an unfinished sequence at the end is dropped');
  assert.equal(parseAnsi('a\x1b').plain, 'a');
  assert.equal(parseAnsi('a\x1b]0;never ended').plain, 'a');
  const longCsi = `\x1b[${'1;'.repeat(400)}`;
  assert.equal(parseAnsi(`${longCsi}${'1;'.repeat(2000)}\nvisible`).plain.endsWith('\nvisible'), true, 'text after an over-long sequence is kept');
  const t0 = Date.now();
  parseAnsi('\x1b['.repeat(200_000) + 'x');
  parseAnsi('\x1b]'.repeat(100_000));
  assert.ok(Date.now() - t0 < 3000, 'linear time on hostile input');
});

test('parseAnsi: carriage-return redraws collapse like a terminal', () => {
  assert.equal(parseAnsi('10%\r50%\r100%\ndone').plain, '100%\ndone');
  assert.equal(parseAnsi('progress\r').plain, 'progress', 'a trailing CR keeps the line');
  const redraw = parseAnsi('\x1b[32mold\r\x1b[31mnew\x1b[0m').lines[0];
  assert.deepEqual(redraw.map((r) => r.text), ['new']);
  assert.deepEqual(redraw[0].style, { fg: { idx: 1 } });
});

test('findMatches and segmentLine: case-insensitive search split over styled runs', () => {
  const p = parseAnsi('Error: one\n\x1b[31mwarn ERROR\x1b[0m two error');
  assert.deepEqual(findMatches(p.plain, 'error'), [0, 16, 26], 'matches by plain-text offset');
  assert.deepEqual(findMatches(p.plain, ''), []);
  assert.deepEqual(findMatches('aaaa', 'aa'), [0, 2], 'matches do not overlap');
  assert.equal(findMatches('x'.repeat(10_000), 'x', 50).length, 50, 'capped');
  const matches = findMatches(p.plain, 'error');
  let from = 0;
  let offset = 0;
  const lines = p.lines.map((runs) => {
    const r = segmentLine(runs, offset, matches, 5, from);
    from = r.next;
    offset += runs.reduce((n, x) => n + x.text.length, 0) + 1;
    return r.segments.map((s) => `${s.match !== undefined ? '[' + s.match + ':' : ''}${s.text}${s.match !== undefined ? ']' : ''}`);
  });
  assert.deepEqual(lines[0], ['[0:Error]', ': one']);
  assert.deepEqual(lines[1], ['warn ', '[1:ERROR]', ' two ', '[2:error]'], 'the styled run is split around the match, the plain run after it too');
  // a match across two runs of different styles is drawn in two pieces with the same index
  const across = parseAnsi('ab\x1b[1mcd');
  const seg = segmentLine(across.lines[0], 0, [1], 2, 0).segments;
  assert.deepEqual(seg.map((s) => [s.text, s.match]), [['a', undefined], ['b', 0], ['c', 0], ['d', undefined]]);
  assert.equal(seg[2].style?.bold, true);
});

test('TerminalSanitizer: keeps colours, drops everything that could act on the terminal', () => {
  const s = new TerminalSanitizer();
  assert.equal(s.push('\x1b[1;31mred\x1b[0m\nnext\r\nwin\n'), '\x1b[1;31mred\x1b[0m\r\nnext\r\nwin\r\n', 'newlines become CR LF, a CR LF stays one');
  assert.equal(s.push('\x1b]52;c;ZXZpbA==\x07\x1b]0;t\x1b\\\x1b[2J\x1b[Hx\x1b[?1049h\x07\x00y'), 'xy');
  assert.equal(s.push('a\x1b[38;2;1;2;3mb'), 'a\x1b[38;2;1;2;3mb');
  assert.equal(s.push('p\r50%\r100%'), 'p\r50%\r100%', 'progress redraws keep working');
  assert.equal(s.push('\x1b[31mbad\x1b[31;'), '\x1b[31mbad', 'an unfinished sequence waits for its end');
  assert.equal(s.push('1mz'), '\x1b[31;1mz', 'and is completed by the next chunk');
  assert.equal(s.push('\x1b'), '');
  assert.equal(s.push(']0;x\x07ok'), 'ok', 'an OSC split over chunks is dropped whole');
  assert.equal(s.push('\x1b[31'), '');
  assert.equal(s.flush(), '', 'what is still held back at the end is dropped');
  assert.equal(new TerminalSanitizer().push('\x1b[31;5;9;1mx'), '\x1b[31;5;9;1mx', 'only digits, ; and : reach the terminal');
  assert.equal(new TerminalSanitizer().push('\x1b[3\x1b[1mx'), '\x1b[1mx', 'a sequence cut by another ESC is dropped');
});

test('styleOf: only colours, weights and decorations built from numbers, whatever the text says', () => {
  const p = parseAnsi('\x1b[1;2;3;4;38;2;10;20;30;48;5;9mx;background:url(http://evil)\x1b[0m');
  const st = styleOf(p.lines[0][0].style)!;
  assert.deepEqual(st, { color: 'rgb(10,20,30)', backgroundColor: 'var(--vscode-terminal-ansiBrightRed, #f14c4c)', fontWeight: 'bold', opacity: 0.65, fontStyle: 'italic', textDecoration: 'underline' });
  assert.equal(styleOf(undefined), undefined);
  assert.equal(p.plain, 'x;background:url(http://evil)', 'the text stays text');
});
