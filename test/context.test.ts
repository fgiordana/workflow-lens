import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import {
  MAX_IMPORT_DEPTH,
  appendIndexLine,
  checkContextDeletable,
  checkMemoryDir,
  claudeMdPathFor,
  createClaudeMd,
  createMemory,
  compileGlobs,
  excludedBy,
  folderChain,
  gitMainRoot,
  globMatch,
  indexTargetPath,
  latestSessionInstructions,
  memoryDirFor,
  memoryFileFor,
  memoryIndexLine,
  memoryDirProblem,
  memoryMetaOf,
  memoryTemplate,
  memoryTitleOf,
  parseImports,
  parseMemoryIndex,
  readContextContent,
  removeIndexLines,
  resolveImport,
  rulePathsOf,
  scanContext,
  stripCode,
  validateMemoryName,
  writeAtomic,
} from '../src/data/context';
import { projectSlug } from '../src/data/store';
import { CONTEXT_ID_RE, estimateTokens, fmtChars, noticeText, parseContextAction, parseContextView, parseSettingsPath, settingsGroup } from '../src/shared/context';
import type { ContextFile, ContextMemoryView } from '../src/shared/context';

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wflens-context-')));
const write = (p: string, text: string) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
};
const byPath = (v: ContextMemoryView, p: string): ContextFile => {
  const f = v.files.find((x) => x.path === p);
  assert.ok(f, `expected ${p} in ${v.files.map((x) => x.path).join(', ')}`);
  return f!;
};

// ---------------------------------------------------------------- globs, imports

test('globMatch and excludedBy follow picomatch-style globs on absolute paths', () => {
  assert.ok(globMatch('**/CLAUDE.md', '/a/b/CLAUDE.md'));
  assert.ok(globMatch('**/CLAUDE.md', 'CLAUDE.md'));
  assert.ok(!globMatch('**/CLAUDE.md', '/a/b/CLAUDE.md.bak'));
  assert.ok(!globMatch('/a/*/x.md', '/a/b/c/x.md'));
  assert.ok(globMatch('/a/*/x.md', '/a/b/x.md'));
  assert.ok(globMatch('/a/**', '/a/b/c'));
  assert.ok(globMatch('/a/**/x.md', '/a/x.md'));
  assert.ok(globMatch('/a/**/x.md', '/a/b/c/x.md'));
  assert.ok(!globMatch('/a/**/x.md', '/a/bx.md'));
  assert.ok(globMatch('/a/*.md', '/a/.md'));
  assert.ok(!globMatch('/a/*', '/a/b/c'));
  assert.ok(globMatch('/r/{docs,src}/**', '/r/src/deep/CLAUDE.md'));
  assert.ok(globMatch('/r/{docs,src/{a,b}}/x', '/r/src/b/x'));
  assert.ok(!globMatch('/r/{docs,src}/**', '/r/lib/CLAUDE.md'));
  assert.ok(globMatch('/r/{x}.md', '/r/{x}.md'), 'a single alternative is literal');
  assert.ok(globMatch('/r/file?.md', '/r/file1.md'));
  assert.ok(!globMatch('/r/file?.md', '/r/file/.md'));
  assert.ok(globMatch('/r/[ab].md', '/r/a.md'));
  assert.ok(globMatch('/r/[a-c].md', '/r/b.md'));
  assert.ok(!globMatch('/r/[!a-c].md', '/r/b.md'));
  assert.ok(globMatch('/r/a.b(c)+$^.md', '/r/a.b(c)+$^.md'), 'regex characters are literal');
  assert.ok(globMatch('/r/*/**/*.md', '/r/a/b/c.md'));
  assert.ok(!globMatch('', '/r'));
  assert.equal(excludedBy(['/x/CLAUDE.md'], '/x/CLAUDE.md'), '/x/CLAUDE.md');
  assert.equal(excludedBy(['**/other/**'], '/x/CLAUDE.md'), undefined);
  assert.equal(excludedBy(undefined, '/x/CLAUDE.md'), undefined);
  assert.equal(excludedBy(['**/vendor/**'], '/r/vendor/lib/CLAUDE.md'), '**/vendor/**');
});

test('glob matching takes linear time on pathological patterns, and over-long or exploding globs are ignored', () => {
  const longPath = `/${'a/'.repeat(400)}CLAUDE.md`;
  const pathological = ['**'.repeat(9) + 'Z', '*a'.repeat(200) + 'Z', `${'**/'.repeat(100)}Z`, `/${'*/'.repeat(150)}Z`, `${'?'.repeat(300)}Z`, `${'{a,'.repeat(10)}b${'}'.repeat(10)}`];
  const t0 = Date.now();
  for (const pat of pathological) assert.equal(globMatch(pat, longPath), false, pat.slice(0, 20));
  const many = compileGlobs(Array.from({ length: 500 }, (_, i) => `*a${'*a'.repeat(20)}${i}`));
  for (let i = 0; i < 400; i++) many.match(`/${'a'.repeat(100)}/CLAUDE${i}.md`);
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
  assert.ok(many.ignored > 0, 'patterns past the count and token budget are ignored');
  const c = compileGlobs(['x'.repeat(600), '{a,b}{c,d}{e,f}{g,h}{i,j}{k,l}', '/ok/**', 7]);
  assert.equal(c.ignored, 2);
  assert.equal(c.match('/ok/CLAUDE.md'), '/ok/**');
  assert.equal(c.match(`/ok/${'a'.repeat(5000)}`), undefined, 'paths beyond the length cap match nothing');
});

test('parseImports skips code blocks, inline code and e-mail addresses; resolveImport is relative to the file', () => {
  const text = [
    'See @docs/guide.md and @./notes.md#section, also @~/shared/prefs.md.',
    'Mail me at someone@example.com.',
    'Inline `@not/this.md` is code.',
    '```',
    '@inside/fence.md',
    '```',
    '@/abs/path.md and @docs/guide.md again, and @@double and @',
    'Escaped: @my\\ file.md',
  ].join('\n');
  assert.deepEqual(parseImports(text), ['docs/guide.md', './notes.md', '~/shared/prefs.md', '/abs/path.md', 'my file.md']);
  assert.equal(stripCode('a `b` c').includes('b'), false);
  assert.equal(resolveImport('docs/a.md', '/r/CLAUDE.md', '/h'), path.resolve('/r/docs/a.md'));
  assert.equal(resolveImport('../x.md', '/r/docs/a.md', '/h'), path.resolve('/r/x.md'));
  assert.equal(resolveImport('~/p.md', '/r/CLAUDE.md', '/h'), path.join('/h', 'p.md'));
  assert.equal(resolveImport('/abs.md', '/r/CLAUDE.md', '/h'), path.normalize('/abs.md'));
  assert.equal(resolveImport('a\0b', '/r/CLAUDE.md', '/h'), undefined);
});

// ---------------------------------------------------------------- frontmatter

test('memoryMetaOf reads name, description and metadata.type (and an older top-level type)', () => {
  const m = memoryMetaOf('---\nname: test-commands\ndescription: How to run tests\nmetadata:\n  type: feedback\n  originSessionId: abc\n---\nBody\n');
  assert.equal(m.name, 'test-commands');
  assert.equal(m.description, 'How to run tests');
  assert.equal(m.type, 'feedback');
  assert.equal(m.typeValid, true);
  assert.equal(m.problem, undefined);
  assert.deepEqual(m.other, [['metadata.originSessionId', 'abc']]);
  const legacy = memoryMetaOf('---\nname: x\ndescription: y\ntype: project\n---\n');
  assert.equal(legacy.type, 'project');
  assert.equal(legacy.typeValid, true);
  const bad = memoryMetaOf('---\nname: x\nmetadata:\n  type: opinion\n---\n');
  assert.equal(bad.typeValid, false);
  assert.match(bad.problem!, /description/);
  assert.match(bad.problem!, /Unknown type "opinion"/);
  const quoted = memoryMetaOf(memoryTemplate({ name: 'null', description: 'x', type: 'user' }));
  assert.equal(quoted.name, 'null', 'the template quotes the name, so YAML keeps it a string');
  assert.match(memoryTemplate({ name: '123', description: 'x', type: 'user' }), /^name: "123"$/m);
  const none = memoryMetaOf('Just text');
  assert.match(none.problem!, /frontmatter/);
});

test('rulePathsOf reads a list or a comma-separated string', () => {
  assert.deepEqual(rulePathsOf('---\npaths:\n  - "src/**/*.ts"\n  - test/**\n---\nx'), ['src/**/*.ts', 'test/**']);
  assert.deepEqual(rulePathsOf('---\npaths: src/**, lib/*.js\n---\n'), ['src/**', 'lib/*.js']);
  assert.equal(rulePathsOf('No frontmatter'), undefined);
  assert.equal(rulePathsOf('---\ntitle: x\n---\n'), undefined);
});

// ---------------------------------------------------------------- MEMORY.md

test('parseMemoryIndex reads index lines and skips links that are not memory files', () => {
  const text = [
    '# Memory',
    '- [Testing](testing.md) — run npm test',
    '* [Deploys](deploys.md) - every Friday',
    '- [Plain](plain.md)',
    '- [Web](https://example.com/x.md) — not a file',
    '- [Anchor](#top)',
    'Some prose [Inline](inline.md) is not an index line.',
  ].join('\n');
  const e = parseMemoryIndex(text);
  assert.deepEqual(
    e.map((x) => [x.line, x.title, x.target, x.hook]),
    [
      [2, 'Testing', 'testing.md', 'run npm test'],
      [3, 'Deploys', 'deploys.md', 'every Friday'],
      [4, 'Plain', 'plain.md', undefined],
    ],
  );
  assert.equal(indexTargetPath('/m', '../escape.md'), undefined);
  assert.equal(indexTargetPath('/m', '/abs.md'), undefined);
  assert.equal(indexTargetPath('/m', 'my%20file.md'), path.resolve('/m/my file.md'));
});

test('removeIndexLines removes only the lines that point to the file and keeps line endings', () => {
  const text = '# Memory\r\n- [A](a.md) — one\r\n- [B](b.md) — two\r\n- [A again](./a.md)\r\n';
  const r = removeIndexLines(text, '/m', '/m/a.md');
  assert.deepEqual(r.removed, [
    { line: 2, text: '- [A](a.md) — one' },
    { line: 4, text: '- [A again](./a.md)' },
  ]);
  assert.equal(r.text, '# Memory\r\n- [B](b.md) — two\r\n');
  assert.deepEqual(removeIndexLines(text, '/m', '/m/c.md'), { text, removed: [] });
});

test('memoryIndexLine and appendIndexLine write the index format', () => {
  assert.equal(memoryIndexLine('Test commands', 'test-commands.md', 'Run npm test\nfirst'), '- [Test commands](test-commands.md) — Run npm test first');
  assert.equal(memoryIndexLine('A]b', 'x.md', ''), '- [A b](x.md)');
  assert.equal(appendIndexLine('', 'L'), 'L\n');
  assert.equal(appendIndexLine('# M', 'L'), '# M\nL\n');
  assert.equal(appendIndexLine('# M\n', 'L'), '# M\nL\n');
  assert.equal(appendIndexLine('# M\r\n', 'L'), '# M\r\nL\r\n');
  assert.equal(memoryTitleOf('paused-workflows'), 'Paused workflows');
});

// ---------------------------------------------------------------- where memory lives

test('gitMainRoot resolves a linked worktree to its main checkout and a submodule to itself', () => {
  const t = tmp();
  const main = path.join(t, 'main');
  fs.mkdirSync(path.join(main, '.git', 'worktrees', 'wt'), { recursive: true });
  fs.writeFileSync(path.join(main, '.git', 'worktrees', 'wt', 'commondir'), '../..\n');
  const wt = path.join(main, '.claude', 'worktrees', 'wt');
  write(path.join(wt, '.git'), `gitdir: ${path.join(main, '.git', 'worktrees', 'wt')}\n`);
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
  assert.equal(gitMainRoot(path.join(wt, 'src')), main);
  assert.equal(gitMainRoot(main), main);
  // A submodule: its gitdir has no commondir.
  fs.mkdirSync(path.join(main, '.git', 'modules', 'sub'), { recursive: true });
  write(path.join(main, 'sub', '.git'), 'gitdir: ../.git/modules/sub\n');
  assert.equal(gitMainRoot(path.join(main, 'sub')), path.join(main, 'sub'));
  const plain = path.join(t, 'plain');
  fs.mkdirSync(plain);
  // tmp dirs are not inside a repository (unless the system's tmp is: then this finds that one).
  assert.ok(gitMainRoot(plain) === undefined || !gitMainRoot(plain)!.startsWith(t));
});

test('memoryDirFor uses the main checkout slug, or autoMemoryDirectory with ~ expanded', () => {
  const t = tmp();
  const repo = path.join(t, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'pkg'));
  const projects = path.join(t, 'cfg', 'projects');
  assert.equal(memoryDirFor({ folder: path.join(repo, 'pkg'), projectsDir: projects }), path.join(projects, projectSlug(repo), 'memory'));
  assert.equal(memoryDirFor({ folder: repo, projectsDir: projects, autoMemoryDirectory: '~/mem', home: t }), path.join(t, 'mem'));
  assert.equal(memoryDirFor({ folder: repo, projectsDir: projects, autoMemoryDirectory: 'relative/x' }), path.join(projects, projectSlug(repo), 'memory'), 'a relative directory is ignored');
});

test('folderChain lists the folder and its parents below the home folder, outermost first', () => {
  assert.deepEqual(folderChain('/h/dev/a/b', '/h'), ['/h/dev', '/h/dev/a', '/h/dev/a/b'].map((p) => path.resolve(p)));
  assert.deepEqual(folderChain('/h', '/h'), [path.resolve('/h')]);
  assert.deepEqual(folderChain('/opt/x', '/h'), ['/opt', '/opt/x'].map((p) => path.resolve(p)));
});

// ---------------------------------------------------------------- the scan

function fixture() {
  const t = tmp();
  const home = t;
  const configDir = path.join(t, '.claude');
  const projectsDir = path.join(configDir, 'projects');
  const managedDir = path.join(t, 'managed');
  const parent = path.join(t, 'work');
  const folder = path.join(parent, 'repo');
  fs.mkdirSync(path.join(folder, '.git'), { recursive: true });
  write(path.join(managedDir, 'CLAUDE.md'), '# Policy\n');
  write(path.join(configDir, 'CLAUDE.md'), '# Me\nSee @~/shared.md\n');
  write(path.join(t, 'shared.md'), 'shared prefs\n');
  write(path.join(configDir, 'rules', 'style.md'), 'Use tabs.\n');
  write(path.join(parent, 'CLAUDE.md'), '# Parent\n');
  write(path.join(parent, 'CLAUDE.local.md'), 'parent local\n');
  write(path.join(folder, 'CLAUDE.md'), '# Repo\n@docs/a.md\n@missing/file.md\n@someone\n');
  write(path.join(folder, 'docs', 'a.md'), 'A imports @b.md\n');
  write(path.join(folder, 'docs', 'b.md'), 'B imports @../CLAUDE.md (a cycle) and @d1.md\n');
  for (let i = 1; i <= 6; i++) write(path.join(folder, 'docs', `d${i}.md`), `deep ${i} @d${i + 1}.md\n`);
  write(path.join(folder, 'AGENTS.md'), 'agents here\n');
  write(path.join(folder, 'CLAUDE.local.md'), 'mine\n');
  write(path.join(folder, '.claude', 'rules', 'general.md'), 'General rule\n');
  write(path.join(folder, '.claude', 'rules', 'api', 'api.md'), '---\npaths:\n  - "src/api/**"\n---\nAPI rule\n');
  write(path.join(folder, 'src', 'CLAUDE.md'), 'nested\n');
  write(path.join(folder, 'pkg', 'AGENTS.md'), 'pkg agents\n');
  write(path.join(folder, 'node_modules', 'x', 'CLAUDE.md'), 'skipped\n');
  write(path.join(folder, '.hidden', 'CLAUDE.md'), 'skipped\n');
  const memDir = path.join(projectsDir, projectSlug(folder), 'memory');
  write(path.join(memDir, 'MEMORY.md'), '- [Testing](testing.md) — run the tests\n- [Gone](gone.md) — deleted\n');
  write(path.join(memDir, 'testing.md'), '---\nname: testing\ndescription: Run npm test\nmetadata:\n  type: feedback\n---\nRun npm test.\n');
  write(path.join(memDir, 'loose.md'), '---\nname: loose\ndescription: Not indexed\ntype: user\n---\nx\n');
  return { t, home, configDir, projectsDir, managedDir, parent, folder, memDir };
}

test('scanContext lists what loads at startup, on demand, or not at all', () => {
  const x = fixture();
  const v = scanContext({ folder: x.folder, configDir: x.configDir, projectsDir: x.projectsDir, managedDir: x.managedDir, home: x.home });
  const f = (p: string) => byPath(v, p);
  assert.equal(f(path.join(x.managedDir, 'CLAUDE.md')).scope, 'managed');
  assert.equal(f(path.join(x.managedDir, 'CLAUDE.md')).readOnly, true);
  assert.equal(f(path.join(x.managedDir, 'CLAUDE.md')).deletable, false);
  assert.equal(f(path.join(x.configDir, 'CLAUDE.md')).scope, 'user');
  assert.equal(f(path.join(x.configDir, 'CLAUDE.md')).deletable, true);
  assert.equal(f(path.join(x.configDir, 'rules', 'style.md')).kind, 'rule');
  assert.equal(f(path.join(x.configDir, 'rules', 'style.md')).load, 'startup');
  // The user file's import of ~/shared.md.
  assert.equal(f(path.join(x.t, 'shared.md')).kind, 'import');
  assert.equal(f(path.join(x.t, 'shared.md')).scope, 'user');
  // Parent folder: loaded at startup, never deletable from here.
  const parentMd = f(path.join(x.parent, 'CLAUDE.md'));
  assert.deepEqual([parentMd.where, parentMd.load, parentMd.deletable], ['parent', 'startup', false]);
  assert.equal(f(path.join(x.parent, 'CLAUDE.local.md')).scope, 'local');
  // The folder.
  const root = f(path.join(x.folder, 'CLAUDE.md'));
  assert.deepEqual([root.where, root.load, root.deletable, root.display], ['root', 'startup', true, 'CLAUDE.md']);
  assert.equal(f(path.join(x.folder, 'CLAUDE.local.md')).scope, 'local');
  const agents = f(path.join(x.folder, 'AGENTS.md'));
  assert.equal(agents.load, 'off', 'AGENTS.md is not loaded where the folder has a CLAUDE.md');
  assert.match(agents.loadNote!, /CLAUDE\.md/);
  assert.equal(f(path.join(x.folder, '.claude', 'rules', 'general.md')).load, 'startup');
  const api = f(path.join(x.folder, '.claude', 'rules', 'api', 'api.md'));
  assert.equal(api.load, 'demand');
  assert.deepEqual(api.rulePaths, ['src/api/**']);
  // Nested folders: on demand; AGENTS.md loads where there is no CLAUDE.md; skipped folders.
  const nested = f(path.join(x.folder, 'src', 'CLAUDE.md'));
  assert.deepEqual([nested.where, nested.load, nested.deletable], ['nested', 'demand', true]);
  assert.equal(f(path.join(x.folder, 'pkg', 'AGENTS.md')).load, 'demand');
  assert.ok(!v.files.some((y) => y.path.includes('node_modules') || y.path.includes('.hidden')));
  // Imports: depth, cycles, missing paths, @mentions.
  const a = f(path.join(x.folder, 'docs', 'a.md'));
  assert.deepEqual([a.kind, a.depth, a.load, a.importedBy], ['import', 1, 'startup', [root.id]]);
  assert.deepEqual(
    root.imports?.map((i) => [i.raw, !!i.id, !!i.missing]),
    [
      ['docs/a.md', true, false],
      ['missing/file.md', false, true],
    ],
    '@someone is a mention, not a missing import',
  );
  const b = f(path.join(x.folder, 'docs', 'b.md'));
  assert.ok(b.imports?.some((i) => i.raw === '../CLAUDE.md' && i.cycle && i.id === root.id));
  const deepest = MAX_IMPORT_DEPTH; // a.md is depth 1, b.md 2, d1 3, …
  const last = v.files.filter((y) => y.kind === 'import' && y.path.includes(`${path.sep}docs${path.sep}d`));
  assert.equal(Math.max(...last.map((y) => y.depth!)), deepest);
  assert.ok(v.files.some((y) => y.imports?.some((i) => i.tooDeep)), 'an import beyond the depth limit is flagged');
  assert.ok(!v.files.some((y) => y.path.endsWith(`d${deepest}.md`) && y.depth! > deepest));
  // Memory.
  assert.equal(v.memoryDir, x.memDir);
  assert.equal(v.memoryDirExists, true);
  assert.equal(v.memoryEnabled, true);
  const index = f(path.join(x.memDir, 'MEMORY.md'));
  assert.deepEqual([index.kind, index.load, index.deletable], ['memory-index', 'startup', false]);
  const testing = f(path.join(x.memDir, 'testing.md'));
  assert.deepEqual([testing.kind, testing.load, testing.deletable, testing.memory?.inIndex, testing.memory?.indexTitle, testing.memory?.type], ['memory', 'demand', true, true, 'Testing', 'feedback']);
  const loose = f(path.join(x.memDir, 'loose.md'));
  assert.equal(loose.memory?.inIndex, false);
  assert.deepEqual(v.memoryIndex?.unindexed, [loose.id]);
  assert.deepEqual(
    v.memoryIndex?.entries.map((e) => [e.target, e.missing, e.id]),
    [
      ['testing.md', false, testing.id],
      ['gone.md', true, undefined],
    ],
  );
  // Totals: every startup file, no on-demand one.
  const startup = v.files.filter((y) => y.load === 'startup').reduce((n, y) => n + y.chars, 0);
  assert.equal(v.startupChars, startup);
  assert.equal(v.startupTokens, estimateTokens(startup));
  assert.ok(v.files.every((y) => CONTEXT_ID_RE.test(y.id)));
  assert.equal(new Set(v.files.map((y) => y.id)).size, v.files.length);
  assert.deepEqual(v.canCreate, { project: false, local: false, user: false, memory: true });
});

test('scanContext applies claudeMdExcludes, instructionFiles, the disable flags and the managed claudeMd', () => {
  const x = fixture();
  const base = { folder: x.folder, configDir: x.configDir, projectsDir: x.projectsDir, managedDir: x.managedDir, home: x.home };
  const ex = scanContext({ ...base, flags: { claudeMdExcludes: ['**/CLAUDE.local.md'] } });
  const local = byPath(ex, path.join(x.folder, 'CLAUDE.local.md'));
  assert.equal(local.load, 'off');
  assert.match(local.loadNote!, /claudeMdExcludes/);
  assert.equal(byPath(ex, path.join(x.folder, 'CLAUDE.md')).load, 'startup');
  assert.ok(ex.notes.some((n) => /claudeMdExcludes/.test(n)));
  const both = scanContext({ ...base, flags: { instructionFiles: 'claude-md-and-agents-md' } });
  assert.equal(byPath(both, path.join(x.folder, 'AGENTS.md')).load, 'startup');
  const managedOnly = scanContext({ ...base, flags: { instructionFiles: 'managed-only' } });
  assert.equal(byPath(managedOnly, path.join(x.folder, 'CLAUDE.md')).load, 'off');
  assert.equal(byPath(managedOnly, path.join(x.managedDir, 'CLAUDE.md')).load, 'startup');
  assert.equal(byPath(managedOnly, path.join(x.memDir, 'MEMORY.md')).load, 'startup', 'auto memory still loads');
  const off = scanContext({ ...base, flags: { disableClaudeMds: true, disableAutoMemory: true } });
  assert.ok(off.files.filter((f) => f.kind !== 'memory').every((f) => f.load === 'off'));
  assert.equal(off.memoryEnabled, false);
  assert.equal(off.startupChars, 0);
  const custom = path.join(x.t, 'custom-mem');
  const moved = scanContext({ ...base, flags: { autoMemoryDirectory: custom, managedClaudeMd: { text: 'Be careful.', file: path.join(x.managedDir, 'managed-settings.json') } } });
  assert.equal(moved.memoryDir, custom);
  assert.equal(moved.memoryDirExists, false);
  const mc = moved.files.find((f) => f.kind === 'managed-setting');
  assert.deepEqual([mc?.load, mc?.chars, mc?.readOnly, mc?.deletable], ['startup', 11, true, false]);
});

test('an import loads its target as early as the importing file, whatever its kind, unless a setting leaves it out', () => {
  const x = fixture();
  write(path.join(x.folder, 'CLAUDE.md'), '# Repo\n@AGENTS.md\n@src/CLAUDE.md\n@.claude/rules/api/api.md\n@pkg/AGENTS.md\n');
  write(path.join(x.folder, 'AGENTS.md'), 'agents here, see @docs/agents-extra.md\n');
  write(path.join(x.folder, 'docs', 'agents-extra.md'), 'extra\n');
  write(path.join(x.folder, 'src', 'CLAUDE.md'), 'nested, see @notes.md\n');
  write(path.join(x.folder, 'src', 'notes.md'), 'notes\n');
  const v = scanContext({ folder: x.folder, configDir: x.configDir, projectsDir: x.projectsDir, managedDir: x.managedDir, home: x.home, flags: { claudeMdExcludes: ['**/pkg/**'] } });
  const f = (p: string) => byPath(v, p);
  const agents = f(path.join(x.folder, 'AGENTS.md'));
  assert.equal(agents.kind, 'agents-md');
  assert.equal(agents.load, 'startup', 'AGENTS.md imported by the root CLAUDE.md loads with it');
  assert.match(agents.loadNote!, /because CLAUDE\.md imports it/);
  assert.match(agents.loadNote!, /by itself: not at all/);
  assert.equal(f(path.join(x.folder, 'docs', 'agents-extra.md')).load, 'startup', 'and so do its own imports');
  const nested = f(path.join(x.folder, 'src', 'CLAUDE.md'));
  assert.deepEqual([nested.where, nested.load], ['nested', 'startup']);
  assert.match(nested.loadNote!, /imports it/);
  assert.equal(f(path.join(x.folder, 'src', 'notes.md')).load, 'startup');
  assert.equal(f(path.join(x.folder, '.claude', 'rules', 'api', 'api.md')).load, 'startup', 'a path-scoped rule imported by the root');
  const excluded = f(path.join(x.folder, 'pkg', 'AGENTS.md'));
  assert.equal(excluded.load, 'off', 'claudeMdExcludes wins over an import');
  assert.match(excluded.loadNote!, /claudeMdExcludes/);
  const startup = v.files.filter((y) => y.load === 'startup').reduce((n, y) => n + y.chars, 0);
  assert.equal(v.startupChars, startup);
  assert.ok(v.startupChars >= agents.chars + nested.chars);
  // A nested file only raises its imports to its own load (on demand).
  write(path.join(x.folder, 'CLAUDE.md'), '# Repo\n');
  const plain = scanContext({ folder: x.folder, configDir: x.configDir, projectsDir: x.projectsDir, managedDir: x.managedDir, home: x.home });
  assert.equal(byPath(plain, path.join(x.folder, 'AGENTS.md')).load, 'off');
  assert.equal(byPath(plain, path.join(x.folder, 'src', 'CLAUDE.md')).load, 'demand');
  assert.equal(byPath(plain, path.join(x.folder, 'src', 'notes.md')).load, 'demand');
});

test('memoryDirProblem: a custom memory folder from project or local settings, and protected folders, are read-only', () => {
  const t = tmp();
  const home = path.join(t, 'home');
  const configDir = path.join(home, '.claude');
  const projectsDir = path.join(configDir, 'projects');
  fs.mkdirSync(path.join(configDir, 'rules'), { recursive: true });
  fs.mkdirSync(projectsDir, { recursive: true });
  const user = { scope: 'user', file: path.join(configDir, 'settings.json') };
  const p = (d: string, from?: { scope: string; file: string }) => memoryDirProblem(d, { configDir, projectsDir, home, from });
  assert.equal(p(path.join(projectsDir, '-x-repo', 'memory')), undefined, 'the default location');
  assert.equal(p(path.join(t, 'notes', 'memory'), user), undefined, 'a custom folder from user settings');
  assert.equal(p(path.join(t, 'notes', 'memory'), { scope: 'managed', file: '/managed-settings.json' }), undefined);
  assert.match(p(path.join(t, 'notes'), { scope: 'local', file: '/r/.claude/settings.local.json' })!, /settings\.local\.json.*read-only/);
  assert.match(p(path.join(t, 'notes'), { scope: 'project', file: '/r/.claude/settings.json' })!, /read-only/);
  const refused = [
    path.parse(t).root,
    home,
    configDir,
    path.dirname(home),
    path.join(configDir, 'rules'),
    path.join(configDir, 'rules', 'x'),
    path.join(configDir, 'skills', 'a'),
    path.join(configDir, 'plugins'),
    projectsDir,
    path.join(projectsDir, 'foo'),
    path.join(projectsDir, 'foo', 'bar'),
    path.join(projectsDir, 'foo', 'memory', 'deeper'),
  ];
  for (const d of refused) assert.ok(p(d, user), `${d} should be read-only`);
  // A link into a protected folder is resolved first.
  fs.symlinkSync(path.join(configDir, 'rules'), path.join(t, 'sneaky'));
  assert.match(p(path.join(t, 'sneaky', 'memory'), user)!, /holds something else/);
});

test('scanContext keeps a custom memory folder from local settings read-only, and lists memories past the file cap', () => {
  const x = fixture();
  const base = { folder: x.folder, configDir: x.configDir, projectsDir: x.projectsDir, managedDir: x.managedDir, home: x.home };
  const custom = path.join(x.t, 'team-mem');
  write(path.join(custom, 'MEMORY.md'), '- [A](a.md) — a\n');
  write(path.join(custom, 'a.md'), '---\nname: a\ndescription: a\nmetadata:\n  type: user\n---\nx\n');
  const local = scanContext({ ...base, flags: { autoMemoryDirectory: custom, autoMemoryDirectoryFrom: { scope: 'local', file: path.join(x.folder, '.claude', 'settings.local.json') } } });
  assert.equal(local.memoryDir, custom);
  assert.match(local.memoryReadOnly!, /settings\.local\.json/);
  assert.equal(byPath(local, path.join(custom, 'a.md')).deletable, false);
  assert.equal(local.canCreate.memory, false);
  const mine = scanContext({ ...base, flags: { autoMemoryDirectory: custom, autoMemoryDirectoryFrom: { scope: 'user', file: path.join(x.configDir, 'settings.json') } } });
  assert.equal(mine.memoryReadOnly, undefined);
  assert.equal(byPath(mine, path.join(custom, 'a.md')).deletable, true);
  assert.equal(mine.canCreate.memory, true);
  const rules = scanContext({ ...base, flags: { autoMemoryDirectory: path.join(x.configDir, 'rules'), autoMemoryDirectoryFrom: { scope: 'user', file: path.join(x.configDir, 'settings.json') } } });
  assert.match(rules.memoryReadOnly!, /holds something else/);
  assert.equal(rules.canCreate.memory, false);
  assert.ok(rules.files.every((f) => !f.deletable || f.kind !== 'memory'));
  // Hundreds of instruction files do not push the memories out: each has its own cap, and the view says which cap was hit.
  for (let i = 0; i < 260; i++) write(path.join(x.configDir, 'rules', `r${i}.md`), 'x\n');
  for (let i = 0; i < 260; i++) write(path.join(x.folder, '.claude', 'rules', `p${i}.md`), 'x\n');
  const big = scanContext(base);
  assert.ok(big.limits?.some((l) => /instruction files \(400\)/.test(l)), JSON.stringify(big.limits));
  assert.equal(big.truncated, true);
  assert.equal(byPath(big, path.join(x.memDir, 'MEMORY.md')).kind, 'memory-index');
  assert.equal(byPath(big, path.join(x.memDir, 'testing.md')).kind, 'memory');
  assert.equal(byPath(big, path.join(x.memDir, 'loose.md')).kind, 'memory');
  assert.equal(scanContext({ ...base, folder: undefined }).limits, undefined);
});

test('scanContext without a folder lists user and managed files only', () => {
  const x = fixture();
  const v = scanContext({ configDir: x.configDir, projectsDir: x.projectsDir, managedDir: x.managedDir, home: x.home });
  assert.equal(v.folder, null);
  assert.ok(v.files.every((f) => f.scope === 'user' || f.scope === 'managed'));
  assert.equal(v.memoryDir, undefined);
  assert.deepEqual(v.canCreate, { project: false, local: false, user: false, memory: false });
});

test('scanContext flags MEMORY.md beyond 200 lines and counts only those lines at startup', () => {
  const x = fixture();
  const lines = Array.from({ length: 250 }, (_, i) => `- [M${i}](m${i}.md) — hook ${i}`);
  write(path.join(x.memDir, 'MEMORY.md'), `${lines.join('\n')}\n`);
  const v = scanContext({ folder: x.folder, configDir: x.configDir, projectsDir: x.projectsDir, managedDir: x.managedDir, home: x.home });
  assert.equal(v.memoryIndex?.tooLong, true);
  assert.equal(v.memoryIndex?.lines, 250);
  const index = byPath(v, path.join(x.memDir, 'MEMORY.md'));
  const others = v.files.filter((f) => f.load === 'startup' && f !== index).reduce((n, f) => n + f.chars, 0);
  assert.equal(v.startupChars - others, lines.slice(0, 200).join('\n').length);
});

test('latestSessionInstructions reads the newest transcript head and scanContext marks what it loaded', () => {
  const x = fixture();
  const projectDir = path.join(x.projectsDir, projectSlug(x.folder));
  const sid = '11111111-2222-3333-4444-555555555555';
  const old = '99999999-2222-3333-4444-555555555555';
  const at = new Date(Date.now() + 60_000).toISOString();
  const rec = (o: unknown) => JSON.stringify(o);
  write(path.join(projectDir, `${old}.jsonl`), rec({ type: 'attachment', attachment: { type: 'instructions', files: [{ path: '/old', type: 'Project' }] } }) + '\n');
  fs.utimesSync(path.join(projectDir, `${old}.jsonl`), new Date(Date.now() - 100_000), new Date(Date.now() - 100_000));
  write(
    path.join(projectDir, `${sid}.jsonl`),
    [
      rec({ type: 'user', message: { content: 'hi' } }),
      rec({ type: 'attachment', timestamp: at, attachment: { type: 'instructions', files: [{ path: path.join(x.folder, 'CLAUDE.md'), type: 'Project', content: '# Repo' }, { path: '/remote/policy.md', type: 'Managed' }] } }),
      rec({ type: 'attachment', attachment: { type: 'nested_memory', path: path.join(x.folder, 'src', 'CLAUDE.md'), content: { path: 'x', type: 'Project', content: 'nested' } } }),
      'not json "attachment" "instructions"',
    ].join('\n') + '\n',
  );
  const cache = new Map();
  const info = latestSessionInstructions(projectDir, cache);
  assert.equal(info?.sessionId, sid);
  assert.equal(info?.at, Date.parse(at));
  assert.deepEqual(info?.files.map((f) => f.type), ['Project', 'Managed']);
  assert.deepEqual(info?.nested, [path.join(x.folder, 'src', 'CLAUDE.md')]);
  assert.equal(latestSessionInstructions(projectDir, cache), info, 'cached by file and size');
  assert.equal(latestSessionInstructions(path.join(x.t, 'nope')), undefined);
  const v = scanContext({ folder: x.folder, configDir: x.configDir, projectsDir: x.projectsDir, managedDir: x.managedDir, home: x.home, session: info });
  assert.equal(byPath(v, path.join(x.folder, 'CLAUDE.md')).session, 'loaded');
  assert.equal(byPath(v, path.join(x.folder, 'src', 'CLAUDE.md')).session, 'loaded');
  assert.equal(byPath(v, path.join(x.configDir, 'CLAUDE.md')).session, 'absent');
  assert.equal(byPath(v, path.join(x.memDir, 'testing.md')).session, undefined, 'memories are recalled, not listed');
  assert.deepEqual(v.session?.unknown, [{ path: '/remote/policy.md', type: 'Managed' }]);
});

test('readContextContent strips memory and rule frontmatter into fields', () => {
  const x = fixture();
  const v = scanContext({ folder: x.folder, configDir: x.configDir, projectsDir: x.projectsDir, managedDir: x.managedDir, home: x.home });
  const mem = byPath(v, path.join(x.memDir, 'testing.md'));
  const c = readContextContent(mem);
  assert.equal(c.text.trim(), 'Run npm test.');
  assert.deepEqual(c.frontmatter, [
    ['name', 'testing'],
    ['description', 'Run npm test'],
    ['metadata.type', 'feedback'],
  ]);
  const md = readContextContent(byPath(v, path.join(x.folder, 'CLAUDE.md')));
  assert.match(md.text, /^# Repo/);
  assert.equal(md.frontmatter, undefined);
  assert.equal(readContextContent({ id: 'c0', path: path.join(x.t, 'none.md'), kind: 'claude-md' }).error !== undefined, true);
  assert.equal(readContextContent({ id: 'c0', path: '/x', kind: 'managed-setting' }, 'inline').text, 'inline');
});

// ---------------------------------------------------------------- create

test('createMemory writes the file with frontmatter and appends its index line', () => {
  const t = tmp();
  const root = path.join(t, 'projects');
  const memDir = path.join(root, '-x-repo', 'memory');
  const r = createMemory(memDir, { name: 'test-commands', description: 'Run npm test first', type: 'feedback' }, root);
  assert.ok('file' in r, JSON.stringify(r));
  if (!('file' in r)) return;
  const text = fs.readFileSync(r.file, 'utf8');
  assert.equal(text, memoryTemplate({ name: 'test-commands', description: 'Run npm test first', type: 'feedback' }));
  const meta = memoryMetaOf(text);
  assert.deepEqual([meta.name, meta.description, meta.type, meta.problem], ['test-commands', 'Run npm test first', 'feedback', undefined]);
  assert.equal(fs.readFileSync(path.join(memDir, 'MEMORY.md'), 'utf8'), '- [Test commands](test-commands.md) — Run npm test first\n');
  assert.equal(text.split('\n')[7], 'The fact, in one or two sentences.');
  // Never overwrites.
  const again = createMemory(memDir, { name: 'test-commands', description: 'x', type: 'user' }, root);
  assert.ok('error' in again && again.exists);
  // A second memory is appended.
  createMemory(memDir, { name: 'deploys', description: 'Fridays', type: 'project' }, root);
  assert.equal(fs.readFileSync(path.join(memDir, 'MEMORY.md'), 'utf8').split('\n').length, 3);
  // Invalid input.
  assert.ok('error' in createMemory(memDir, { name: '../escape', description: 'x', type: 'user' }, root));
  assert.ok('error' in createMemory(memDir, { name: 'ok-name', description: '', type: 'user' }, root));
  assert.ok('error' in createMemory(memDir, { name: 'ok-name', description: 'x', type: 'opinion' as never }, root));
  assert.ok('error' in memoryFileFor(memDir, 'a/b'));
  assert.ok('error' in memoryFileFor(memDir, '.hidden'));
});

test('createMemory refuses memory folders outside the root, symbolic links and a linked MEMORY.md', () => {
  const t = tmp();
  const root = path.join(t, 'projects');
  const outside = path.join(t, 'outside');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(outside);
  assert.match(checkMemoryDir(path.join(t, 'elsewhere', 'memory'), root).error!, /not inside/);
  // A linked slug folder would lead the new folder outside the root: refused before creating anything.
  fs.symlinkSync(outside, path.join(root, 'link'));
  const r = createMemory(path.join(root, 'link', 'memory'), { name: 'a', description: 'b', type: 'user' }, root);
  assert.ok('error' in r);
  assert.equal(fs.existsSync(path.join(outside, 'memory')), false, 'nothing was created outside the root');
  // The memory folder itself a link.
  fs.mkdirSync(path.join(root, 'real', 'memory'), { recursive: true });
  fs.symlinkSync(path.join(root, 'real', 'memory'), path.join(root, 'linked-mem'));
  assert.match(checkMemoryDir(path.join(root, 'linked-mem'), root).error!, /symbolic link/);
  // MEMORY.md a link: nothing written.
  const memDir = path.join(root, 'p', 'memory');
  fs.mkdirSync(memDir, { recursive: true });
  fs.writeFileSync(path.join(outside, 'target.md'), 'x');
  fs.symlinkSync(path.join(outside, 'target.md'), path.join(memDir, 'MEMORY.md'));
  const l = createMemory(memDir, { name: 'n', description: 'd', type: 'user' }, root);
  assert.ok('error' in l);
  assert.equal(fs.existsSync(path.join(memDir, 'n.md')), false);
  assert.equal(fs.readFileSync(path.join(outside, 'target.md'), 'utf8'), 'x');
  // A custom autoMemoryDirectory has no root.
  assert.deepEqual(checkMemoryDir(path.join(t, 'custom', 'memory')), {});
});

test('a memory is never the index: "memory" is reserved, memory.md is skipped and never deleted as a memory', () => {
  assert.match(validateMemoryName('memory')!, /MEMORY\.md/);
  assert.ok(validateMemoryName('MEMORY'));
  assert.ok(validateMemoryName('Memory'));
  assert.equal(validateMemoryName('memory-notes'), undefined);
  const t = tmp();
  const root = path.join(t, 'projects');
  const memDir = path.join(root, '-x-repo', 'memory');
  const r = createMemory(memDir, { name: 'memory', description: 'x', type: 'user' }, root);
  assert.ok('error' in r);
  assert.equal(fs.existsSync(path.join(memDir, 'MEMORY.md')), false, 'nothing was written');
  // The delete guard: memory.md in any case, and a hard link to the index.
  write(path.join(memDir, 'MEMORY.md'), '- [A](a.md) — a\n');
  write(path.join(memDir, 'a.md'), 'x');
  fs.linkSync(path.join(memDir, 'MEMORY.md'), path.join(memDir, 'alias.md'));
  for (const name of ['memory.md', 'Memory.md', 'alias.md']) {
    const c = checkContextDeletable(path.join(memDir, name), 'memory', memDir);
    assert.ok('error' in c && /index/.test(c.error), `${name} should be refused`);
  }
  assert.ok('path' in checkContextDeletable(path.join(memDir, 'a.md'), 'memory', memDir));
  // The scan lists the index once and never as a memory (a separate memory.md on a case-sensitive file system).
  const lowerIsIndex = (() => {
    try {
      return fs.statSync(path.join(memDir, 'memory.md')).ino === fs.statSync(path.join(memDir, 'MEMORY.md')).ino;
    } catch {
      return false;
    }
  })();
  if (!lowerIsIndex) write(path.join(memDir, 'memory.md'), '---\nname: memory\ndescription: x\n---\nx\n');
  const configDir = path.join(t, '.claude');
  const v = scanContext({ folder: path.join(t, 'x', 'repo'), configDir, projectsDir: root, managedDir: path.join(t, 'managed'), home: t, flags: { autoMemoryDirectory: memDir, autoMemoryDirectoryFrom: { scope: 'user', file: '/s.json' } } });
  const named = v.files.filter((f) => path.dirname(f.path) === memDir && path.basename(f.path).toLowerCase() === 'memory.md');
  assert.deepEqual(named.map((f) => f.kind), ['memory-index']);
  assert.equal(byPath(v, path.join(memDir, 'alias.md')).deletable, false, 'a hard link to the index is not offered for deletion');
  assert.equal(byPath(v, path.join(memDir, 'a.md')).deletable, true);
});

test('createClaudeMd never overwrites; claudeMdPathFor places the file', () => {
  const t = tmp();
  assert.equal(claudeMdPathFor('project', { folder: t, configDir: '/c' }), path.join(t, 'CLAUDE.md'));
  assert.equal(claudeMdPathFor('local', { folder: t, configDir: '/c' }), path.join(t, 'CLAUDE.local.md'));
  assert.equal(claudeMdPathFor('user', { configDir: '/c' }), path.join('/c', 'CLAUDE.md'));
  assert.equal(claudeMdPathFor('project', { configDir: '/c' }), undefined);
  const f = path.join(t, 'CLAUDE.md');
  assert.deepEqual(createClaudeMd(f, 'project'), { file: f });
  assert.match(fs.readFileSync(f, 'utf8'), /^# Project instructions/);
  fs.writeFileSync(f, 'mine');
  const again = createClaudeMd(f, 'project');
  assert.ok('error' in again && again.exists);
  assert.equal(fs.readFileSync(f, 'utf8'), 'mine');
});

test('writeAtomic replaces the file through a temporary file', () => {
  const t = tmp();
  const f = path.join(t, 'MEMORY.md');
  fs.writeFileSync(f, 'old');
  writeAtomic(f, 'new');
  assert.equal(fs.readFileSync(f, 'utf8'), 'new');
  assert.deepEqual(fs.readdirSync(t), ['MEMORY.md']);
});

// ---------------------------------------------------------------- delete guard

test('checkContextDeletable accepts only expected files inside their folder', () => {
  const t = tmp();
  const folder = path.join(t, 'repo');
  const memDir = path.join(t, 'mem');
  write(path.join(folder, 'CLAUDE.md'), 'x');
  write(path.join(folder, 'src', 'CLAUDE.local.md'), 'x');
  write(path.join(folder, '.claude', 'rules', 'r.md'), 'x');
  write(path.join(folder, 'notes.md'), 'x');
  write(path.join(memDir, 'MEMORY.md'), 'x');
  write(path.join(memDir, 'a.md'), 'x');
  write(path.join(memDir, 'sub', 'b.md'), 'x');
  write(path.join(t, 'outside', 'CLAUDE.md'), 'x');
  fs.symlinkSync(path.join(t, 'outside', 'CLAUDE.md'), path.join(folder, 'pkg-CLAUDE.md'));
  fs.mkdirSync(path.join(folder, 'linked'));
  fs.symlinkSync(path.join(t, 'outside', 'CLAUDE.md'), path.join(folder, 'linked', 'CLAUDE.md'));
  fs.symlinkSync(path.join(t, 'outside'), path.join(folder, 'via'));

  assert.deepEqual(checkContextDeletable(path.join(folder, 'CLAUDE.md'), 'claude-md', folder), { path: path.join(folder, 'CLAUDE.md') });
  assert.deepEqual(checkContextDeletable(path.join(folder, 'src', 'CLAUDE.local.md'), 'claude-md', folder), { path: path.join(folder, 'src', 'CLAUDE.local.md') });
  assert.ok('path' in checkContextDeletable(path.join(folder, '.claude', 'rules', 'r.md'), 'rule', folder));
  assert.ok('path' in checkContextDeletable(path.join(memDir, 'a.md'), 'memory', memDir));
  const no = (file: string, kind: Parameters<typeof checkContextDeletable>[1], root: string, re: RegExp) => {
    const r = checkContextDeletable(file, kind, root);
    assert.ok('error' in r, `${file} should be refused`);
    if ('error' in r) assert.match(r.error, re);
  };
  no(path.join(memDir, 'MEMORY.md'), 'memory', memDir, /index/);
  no(path.join(memDir, 'MEMORY.md'), 'memory-index', memDir, /index/);
  no(path.join(memDir, 'sub', 'b.md'), 'memory', memDir, /directly/);
  no(path.join(folder, 'notes.md'), 'claude-md', folder, /Only CLAUDE/);
  no(path.join(folder, 'notes.md'), 'rule', folder, /rules folder/);
  no(path.join(folder, 'notes.md'), 'import', folder, /cannot be deleted/);
  no(path.join(folder, 'linked', 'CLAUDE.md'), 'claude-md', folder, /symbolic link/);
  no(path.join(folder, 'via', 'CLAUDE.md'), 'claude-md', folder, /not inside/);
  no(path.join(t, 'outside', 'CLAUDE.md'), 'claude-md', folder, /not inside/);
  no(path.join(folder, 'gone', 'CLAUDE.md'), 'claude-md', folder, /no longer exists/);
  no('relative/CLAUDE.md', 'claude-md', folder, /absolute/);
  no(path.join(folder, 'x\0', 'CLAUDE.md'), 'claude-md', folder, /absolute/);
});

// ---------------------------------------------------------------- webview messages

test('parseContextAction and parseContextView validate every field', () => {
  const id = 'c0123456789abcdef';
  assert.deepEqual(parseContextAction({ action: 'open', id, folder: '/r' }), { action: 'open', id, folder: '/r' });
  assert.deepEqual(parseContextAction({ action: 'delete', id: `${id}-2`, folder: null }), { action: 'delete', id: `${id}-2`, folder: null });
  assert.equal(parseContextAction({ action: 'delete', id: '../x', folder: null }), undefined);
  assert.equal(parseContextAction({ action: 'delete', id: 'C0123456789ABCDEF', folder: null }), undefined);
  assert.equal(parseContextAction({ action: 'rm', id, folder: null }), undefined);
  assert.equal(parseContextAction({ action: 'refresh', folder: 5 }), undefined);
  assert.equal(parseContextAction({ action: 'refresh', folder: 'x'.repeat(5000) }), undefined);
  assert.deepEqual(parseContextAction({ action: 'newMemory' }), { action: 'newMemory', folder: null });
  assert.deepEqual(parseContextAction({ action: 'openSetting', source: 'dropin-0123456789ab', path: ['permissions', 'allow'], folder: null }), { action: 'openSetting', source: 'dropin-0123456789ab', path: ['permissions', 'allow'], folder: null });
  assert.deepEqual(parseContextAction({ action: 'openSetting', source: 'user', path: [], folder: null }), { action: 'openSetting', source: 'user', path: [], folder: null });
  assert.equal(parseContextAction({ action: 'openSetting', source: '/etc/passwd', path: ['a'], folder: null }), undefined);
  assert.equal(parseContextAction({ action: 'openSetting', source: 'dropin-3', path: ['a'], folder: null }), undefined, 'drop-in ids are hashed file names');
  assert.equal(parseContextAction({ action: 'openSetting', source: 'user', path: [1], folder: null }), undefined);
  assert.equal(parseContextAction({ action: 'openSetting', source: 'user', path: 'a', folder: null }), undefined);
  assert.deepEqual(parseContextAction({ action: 'revealEnv', source: 'local', key: 'API_URL', folder: null }), { action: 'revealEnv', source: 'local', key: 'API_URL', folder: null });
  assert.equal(parseContextAction({ action: 'revealEnv', source: 'local', key: 'a\nb', folder: null }), undefined);
  assert.equal(parseContextAction(null), undefined);
  assert.equal(parseSettingsPath(Array.from({ length: 13 }, () => 'a')), undefined);
  assert.equal(parseSettingsPath(['ok', '']), undefined);
  assert.deepEqual(parseContextView({ visible: true, folder: '/r', tab: 'settings', selected: id }), { visible: true, folder: '/r', tab: 'settings', selected: id });
  assert.deepEqual(parseContextView({ visible: false, folder: 3, tab: 'x', selected: '../' }), { visible: false, folder: null, tab: 'memory', selected: null });
  assert.equal(parseContextView({ folder: '/r' }), undefined);
});

test('noticeText keeps link syntax and control characters out of notifications', () => {
  assert.equal(noticeText('[click](command:x)'), 'click(command:x)');
  assert.equal(noticeText('a\nb\u0007c d'), 'a b c d');
  assert.equal(noticeText('x'.repeat(400)).length <= 301, true);
  assert.equal(noticeText('/Users/me/CLAUDE.md'), '/Users/me/CLAUDE.md');
  assert.equal(noticeText(undefined), '');
});

test('settingsGroup, estimateTokens and fmtChars', () => {
  assert.equal(settingsGroup(['permissions', 'allow']), 'permissions');
  assert.equal(settingsGroup(['defaultMode']), 'other');
  assert.equal(settingsGroup(['model']), 'model');
  assert.equal(settingsGroup(['hooks', 'PreToolUse']), 'hooks');
  assert.equal(settingsGroup(['enabledPlugins', 'x@y']), 'plugins');
  assert.equal(settingsGroup(['extraKnownMarketplaces', 'm']), 'plugins');
  assert.equal(settingsGroup(['env', 'A']), 'env');
  assert.equal(settingsGroup(['sandbox', 'enabled']), 'sandbox');
  assert.equal(settingsGroup(['statusLine', 'command']), 'statusLine');
  assert.equal(settingsGroup(['cleanupPeriodDays']), 'other');
  assert.equal(estimateTokens(0), 0);
  assert.equal(estimateTokens(9), 3);
  assert.equal(fmtChars(999), '999');
  assert.equal(fmtChars(1200), '1.2k');
  assert.equal(fmtChars(2000), '2k');
  assert.equal(fmtChars(250_000), '250k');
});
