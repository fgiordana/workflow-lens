import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { FollowSession, OutputFollower, followIsDone, planFollow } from '../src/data/follow';
import { OUTPUT_MAX_BYTES, OUTPUT_PAGE_BYTES, clampWindowBytes, openOutputFile, parseOutputBytes, readOutputTail, readOutputWindow } from '../src/data/output';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wflens-follow-'));
const O = { fromStart: false, tailBytes: 100, maxChunk: 1000 };
const ST = (size: number, ino = 1, dev = 1) => ({ size, ino, dev });

// ------------------------------------------------------------------ planFollow (pure)

test('planFollow: first read starts at the tail or the start; appends, truncation and replacement', () => {
  assert.deepEqual(planFollow(undefined, ST(50), O), { kind: 'read', from: 0, to: 50, first: true }, 'a file smaller than the tail is read whole');
  assert.deepEqual(planFollow(undefined, ST(5000), O), { kind: 'read', from: 4900, to: 5000, first: true });
  assert.deepEqual(planFollow(undefined, ST(5000), { ...O, fromStart: true }), { kind: 'read', from: 0, to: 1000, first: true }, 'from the start, a chunk at a time');
  assert.deepEqual(planFollow(undefined, ST(0), O), { kind: 'idle' });
  // appends continue where the last read ended, a chunk at a time
  const st = { offset: 100, id: { ino: 1, dev: 1 } };
  assert.deepEqual(planFollow(st, ST(100), O), { kind: 'idle' });
  assert.deepEqual(planFollow(st, ST(130), O), { kind: 'read', from: 100, to: 130 });
  assert.deepEqual(planFollow(st, ST(5000), O), { kind: 'read', from: 100, to: 1100 });
  // truncated: smaller than the offset -> start again
  assert.deepEqual(planFollow(st, ST(20), O), { kind: 'read', from: 0, to: 20, reset: 'truncated' });
  assert.deepEqual(planFollow(st, ST(0), O), { kind: 'idle' }, 'truncated to nothing: nothing to read yet');
  // replaced: another inode (or device), even when it is bigger
  assert.deepEqual(planFollow(st, ST(500, 2), O), { kind: 'read', from: 0, to: 500, reset: 'replaced' });
  assert.deepEqual(planFollow(st, ST(500, 1, 9), O), { kind: 'read', from: 0, to: 500, reset: 'replaced' });
  assert.deepEqual(planFollow({ offset: 0 }, ST(10), O), { kind: 'read', from: 0, to: 10 }, 'no identity yet: not a replacement');
});

test('followIsDone: only a finished task whose file stopped growing', () => {
  assert.equal(followIsDone(true, 100), false, 'a running task is never done');
  assert.equal(followIsDone(false, 0), false, 'it just grew');
  assert.equal(followIsDone(false, 1), false);
  assert.equal(followIsDone(false, 2), true);
  assert.equal(followIsDone(false, 1, 1), true);
});

// ------------------------------------------------------------------ OutputFollower / FollowSession (files)

test('OutputFollower: tail start at a line boundary, appends, split UTF-8, truncation, replacement, missing file', () => {
  const dir = tmp();
  const f = path.join(dir, 'x.output');
  fs.writeFileSync(f, `${'a'.repeat(30)}\nline two\nline three\n`);
  const fl = new OutputFollower(f, { tailBytes: 20, maxChunk: 4096 });
  const first = fl.poll();
  assert.equal(first.text, 'line three\n', 'the partial first line is dropped');
  assert.match(first.notes[0], /showing the end/);
  assert.equal(fl.poll().grew, false);
  fs.appendFileSync(f, 'more\n');
  assert.equal(fl.poll().text, 'more\n');
  // a multibyte character split between two writes is kept whole
  const euro = Buffer.from('€'); // e2 82 ac
  fs.appendFileSync(f, euro.subarray(0, 2));
  assert.equal(fl.poll().text, '');
  fs.appendFileSync(f, Buffer.concat([euro.subarray(2), Buffer.from('\n')]));
  assert.equal(fl.poll().text, '€\n');
  // truncation (the command restarted the file)
  fs.writeFileSync(f, 'fresh\n');
  const t = fl.poll();
  assert.equal(t.text, 'fresh\n');
  assert.match(t.notes[0], /truncated/);
  // replacement by a new file of the same or bigger size
  fs.rmSync(f);
  assert.equal(fl.poll().missing, true);
  fs.writeFileSync(f, 'replacement file, longer than the old one\n');
  const r = fl.poll();
  assert.equal(r.text, 'replacement file, longer than the old one\n');
  assert.match(r.notes[0], /replaced/);
  fs.rmSync(dir, { recursive: true });
});

test('OutputFollower: from the start, in chunks; refuses a symbolic link', () => {
  const dir = tmp();
  const f = path.join(dir, 'x.output');
  fs.writeFileSync(f, 'l1\nl2\nl3\nl4\n');
  const fl = new OutputFollower(f, { fromStart: true, maxChunk: 6 });
  const a = fl.poll();
  assert.equal(a.text, 'l1\nl2\n');
  assert.equal(a.more, true, 'a backlog is read in steps');
  assert.deepEqual([fl.poll().text, fl.poll().more], ['l3\nl4\n', false]);
  // a symlink in place of the file is never followed
  const target = path.join(dir, 'secret');
  fs.writeFileSync(target, 'secret\n');
  const link = path.join(dir, 'link.output');
  fs.symlinkSync(target, link);
  if ((fs.constants as Record<string, number>).O_NOFOLLOW) {
    const r = new OutputFollower(link).poll();
    assert.equal(r.text, '');
    assert.ok(r.error, 'reported, not read');
    assert.throws(() => openOutputFile(link));
  }
  // not a regular file
  assert.throws(() => openOutputFile(dir));
  fs.rmSync(dir, { recursive: true });
});

test('FollowSession: sanitizes, announces file changes, and stops when the task ended and the file stopped growing', () => {
  const dir = tmp();
  const f = path.join(dir, 'x.output');
  fs.writeFileSync(f, '\x1b[32mgreen\x1b[0m\n\x1b]52;c;ZXZpbA==\x07\x1b[2Jplain\n');
  const s = new FollowSession(f, { fromStart: true });
  const a = s.tick(true);
  assert.equal(a.text, '\x1b[32mgreen\x1b[0m\r\nplain\r\n', 'colours kept, other escapes dropped, CR LF');
  assert.equal(a.done, false);
  assert.equal(s.tick(true).done, false, 'a running task keeps the stream open however long it is quiet');
  assert.equal(s.tick(true).done, false);
  // the task ends while output is still arriving: it is read first
  fs.appendFileSync(f, 'last words\n');
  const b = s.tick(false);
  assert.equal(b.text, 'last words\r\n');
  assert.equal(b.done, false, 'it just grew');
  assert.equal(s.tick(false).done, false, 'one quiet poll is not enough');
  const end = s.tick(false);
  assert.equal(end.done, true);
  assert.match(end.text, /task has ended/);
  assert.deepEqual(s.tick(false), { text: '', done: true, more: false }, 'nothing after the end');
  fs.rmSync(dir, { recursive: true });

  // a file that never appears, for a finished task
  const none = new FollowSession(path.join(os.tmpdir(), 'wflens-nonexistent-xyz.output'));
  const m = none.tick(false);
  assert.match(m.text, /no output file/);
  assert.equal(none.tick(false).done, true);
});

test('FollowSession: truncation is announced and the sanitizer restarts', () => {
  const dir = tmp();
  const f = path.join(dir, 'x.output');
  fs.writeFileSync(f, 'one\ntwo\nthree\n');
  const s = new FollowSession(f, { fromStart: true });
  s.tick(true);
  fs.writeFileSync(f, 'x\n');
  const r = s.tick(true);
  assert.match(r.text, /truncated/);
  assert.ok(r.text.endsWith('x\r\n'));
  fs.rmSync(dir, { recursive: true });
});

// ------------------------------------------------------------------ paged output (full output viewer)

test('clampWindowBytes / parseOutputBytes: whole pages, within one page and the cap, junk rejected', () => {
  assert.equal(clampWindowBytes(1), OUTPUT_PAGE_BYTES);
  assert.equal(clampWindowBytes(OUTPUT_PAGE_BYTES + 1), 2 * OUTPUT_PAGE_BYTES);
  assert.equal(clampWindowBytes(1e12), OUTPUT_MAX_BYTES);
  assert.equal(OUTPUT_PAGE_BYTES, 256 * 1024);
  assert.equal(OUTPUT_MAX_BYTES, 8 * 1024 * 1024);
  assert.equal(clampWindowBytes(NaN), OUTPUT_PAGE_BYTES);
  assert.equal(parseOutputBytes(null), null);
  assert.equal(parseOutputBytes('1000'), null);
  assert.equal(parseOutputBytes(-5), null);
  assert.equal(parseOutputBytes(Infinity), null);
  assert.equal(parseOutputBytes(300_000), 2 * OUTPUT_PAGE_BYTES);
});

test('readOutputWindow: pages from the end, line-aligned, raw (ANSI kept), capped at 8 MB', () => {
  const dir = tmp();
  const f = path.join(dir, 'big.output');
  const line = '\x1b[31m' + 'x'.repeat(93) + '\x1b[0m\n'; // 100 bytes... plus escapes
  const lineBytes = Buffer.byteLength(line);
  const lines = Math.ceil((OUTPUT_PAGE_BYTES * 3) / lineBytes);
  fs.writeFileSync(f, line.repeat(lines));
  const size = fs.statSync(f).size;
  const w1 = readOutputWindow(f, 1);
  assert.equal(w1.size, size);
  assert.ok(w1.from > 0 && w1.text.length <= OUTPUT_PAGE_BYTES);
  assert.ok(w1.text.startsWith('\x1b[31m'), 'starts on a line boundary, escapes intact');
  assert.equal(w1.capped, false);
  const w2 = readOutputWindow(f, OUTPUT_PAGE_BYTES * 2);
  assert.ok(w2.text.length > w1.text.length && w2.from < w1.from, 'the next page reaches further back');
  assert.ok(w2.text.endsWith(w1.text), 'and ends with the same text');
  const all = readOutputWindow(f, OUTPUT_MAX_BYTES);
  assert.equal(all.from, 0, 'a file under the cap loads whole');
  assert.equal(all.capped, false);
  assert.equal(all.text.length, size);
  fs.rmSync(dir, { recursive: true });
});

test('readOutputWindow: a file over the cap loads its last 8 MB and says it is capped', () => {
  const dir = tmp();
  const f = path.join(dir, 'huge.output');
  const chunk = `${'y'.repeat(1022)}\n`;
  const fd = fs.openSync(f, 'w');
  for (let i = 0; i < 9 * 1024; i++) fs.writeSync(fd, chunk); // 9 MB
  fs.closeSync(fd);
  const w = readOutputWindow(f, 1e12);
  assert.equal(w.size, fs.statSync(f).size);
  assert.ok(w.size > OUTPUT_MAX_BYTES);
  assert.ok(w.text.length <= OUTPUT_MAX_BYTES && w.text.length > OUTPUT_MAX_BYTES - 8192);
  assert.equal(w.capped, true);
  assert.equal(w.from, w.size - w.text.length);
  const partial = readOutputWindow(f, OUTPUT_PAGE_BYTES);
  assert.equal(partial.capped, false, 'only the cap makes it "capped", not any partial window');
  fs.rmSync(dir, { recursive: true });
});

test('readOutputTail still works through the shared no-follow open', () => {
  const dir = tmp();
  const f = path.join(dir, 't.output');
  fs.writeFileSync(f, 'a\nb\nc\n');
  assert.deepEqual(readOutputTail(f, 4), { text: 'c\n', size: 6, truncated: true });
  fs.rmSync(dir, { recursive: true });
});
