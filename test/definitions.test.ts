import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import {
  COMPLEX,
  agentTemplate,
  applyListingDelta,
  checkDeletable,
  definitionFromText,
  definitionId,
  discoverDefinitions,
  enabledPlugins,
  mergeDefinitions,
  newListing,
  parseFrontmatter,
  parseListingLine,
  scanDefinitionFiles,
  splitPluginKey,
  validateAgentName,
  validateDescription,
} from '../src/data/definitions';
import { WorkflowStore, projectSlug } from '../src/data/store';
import { DEF_ID_RE, defRef, findDef, parseDefRef, resolveDef, sameDef, usageByAgentType, withUsage } from '../src/shared/definitions';
import { emptyCost } from '../src/shared/pricing';
import type { AgentDefinition, StandaloneAgentView } from '../src/shared/protocol';
import { emptyTokens } from '../src/shared/protocol';

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wflens-defs-')));
const write = (p: string, s: string) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, s);
};
const fm = (s: string) => parseFrontmatter(s);

// ------------------------------------------------------------------ frontmatter

test('parseFrontmatter: scalars, quotes, comments, CRLF, body', () => {
  const r = fm('---\r\nname: reviewer\r\ndescription: Reviews code # a comment\r\n# a full-line comment\r\nmodel: "sonnet"\r\ncolor: \'blue\'\r\nmaxTurns: 80\r\nomitClaudeMd: true\r\n---\r\n\r\nYou are a reviewer.\r\nSecond line.\r\n');
  assert.equal(r.error, undefined);
  assert.equal(r.hasFrontmatter, true);
  assert.deepEqual(r.data, { name: 'reviewer', description: 'Reviews code', model: 'sonnet', color: 'blue', maxTurns: 80, omitClaudeMd: true });
  assert.equal(r.body, 'You are a reviewer.\nSecond line.\n');
  // BOM, and '...' closing the document
  assert.deepEqual(fm('﻿---\nname: a\n...\nbody').data, { name: 'a' });
});

test('parseFrontmatter: block scalars, lists, multi-line quoted and plain scalars', () => {
  const r = fm(`---
name: agent-creator
description: |
  Use this agent when the user asks.

  <example>
  user: "Create an agent"
  </example>
folded: >-
  one
  two

  three
tools: ["Write", 'Read', Grep, "a #b"]   # trailing comment
disallowedTools:
  - Edit
  - "NotebookEdit"   # comment
  - "x #y"
skills:
- a
- b
quoted: "first
  second\\tline \\u00e9"
single: 'it''s
  folded'
plain: starts here
  and continues
---
body`);
  assert.equal(r.error, undefined);
  assert.equal(r.data.description, 'Use this agent when the user asks.\n\n<example>\nuser: "Create an agent"\n</example>\n');
  assert.equal(r.data.folded, 'one two\nthree');
  assert.deepEqual(r.data.tools, ['Write', 'Read', 'Grep', 'a #b']);
  assert.deepEqual(r.data.disallowedTools, ['Edit', 'NotebookEdit', 'x #y']);
  assert.deepEqual(r.data.skills, ['a', 'b']);
  assert.equal(r.data.quoted, 'first second\tline é');
  assert.equal(r.data.single, "it's folded");
  assert.equal(r.data.plain, 'starts here and continues');
  assert.equal(r.body, 'body');
});

test('parseFrontmatter: nested settings are kept as complex, broken YAML is reported', () => {
  const nested = fm('---\nname: a\ndescription: b\nhooks:\n  PreToolUse:\n    - matcher: Bash\nmcpServers: {x: 1}\n---\n');
  assert.equal(nested.error, undefined);
  assert.equal(nested.data.hooks, COMPLEX);
  assert.equal(nested.data.mcpServers, COMPLEX);

  assert.match(fm('no frontmatter here').error!, /No frontmatter/);
  assert.match(fm('---\nname: a\n').error!, /not closed/);
  assert.match(fm('---\nname: a\nname: b\n---\n').error!, /duplicate key "name"/);
  assert.match(fm('---\njust text\n---\n').error!, /expected "key: value"/);
  assert.match(fm('---\ndescription: "unterminated\n---\n').error!, /unterminated/);
  assert.match(fm('---\ndescription: "a" trailing\n---\n').error!, /after the closing quote/);
  assert.match(fm('---\ntools: [a, [b]]\n---\n').error!, /nested/);
  assert.match(fm('---\n  indented: x\n---\n').error!, /line 2/);
  // Keys that would touch the prototype are dropped.
  const proto = fm('---\n__proto__: x\nname: a\n---\n');
  assert.equal(Object.getPrototypeOf(proto.data), Object.prototype);
  assert.deepEqual(Object.keys(proto.data), ['name']);
});

test('definitionFromText: fields, tool lists, plugin prefix, required fields, other settings', () => {
  const d = definitionFromText('---\nname: explore\ndescription: Read-only explorer\nmodel: sonnet\ncolor: Cyan\ntools: Read, Glob, Bash(git log:*, git diff:*), Grep\ndisallowedTools: [Write]\neffort: xhigh\nhooks:\n  a: b\n---\nPrompt', '/p/agents/explore.md', 'plugin', 'claude-security');
  assert.equal(d.name, 'claude-security:explore');
  assert.equal(d.description, 'Read-only explorer');
  assert.equal(d.model, 'sonnet');
  assert.equal(d.color, 'cyan');
  assert.deepEqual(d.tools, ['Read', 'Glob', 'Bash(git log:*, git diff:*)', 'Grep']);
  assert.deepEqual(d.disallowedTools, ['Write']);
  assert.deepEqual(d.settings, [
    ['effort', 'xhigh'],
    ['hooks', '(nested settings)'],
  ]);
  assert.equal(d.editable, false);
  assert.equal(d.prompt, 'Prompt');
  assert.equal(d.parseError, undefined);

  const missing = definitionFromText('---\nmodel: opus\n---\nx', '/u/agents/my-agent.md', 'user');
  assert.equal(missing.name, 'my-agent', 'falls back to the file name');
  assert.match(missing.parseError!, /"name"/);
  assert.match(missing.parseError!, /"description"/);
  assert.equal(missing.editable, true);

  const badTools = definitionFromText('---\nname: a\ndescription: b\ntools:\n  x: y\n---\n', '/u/a.md', 'user');
  assert.match(badTools.parseError!, /"tools" must be a list/);
});

// ------------------------------------------------------------------ names and template

test('validateAgentName and validateDescription', () => {
  for (const ok of ['a', 'code-reviewer', 'a1', 'x'.repeat(64)]) assert.equal(validateAgentName(ok), undefined, ok);
  for (const bad of ['../x', 'A', 'a_b', '-a', 'a-', '', 'x'.repeat(65), 'a b', 'a/b', 'a.md', undefined]) assert.ok(validateAgentName(bad), String(bad));
  assert.equal(validateDescription('Use when reviewing code.'), undefined);
  assert.ok(validateDescription('  '));
  assert.ok(validateDescription('two\nlines'));
  assert.ok(validateDescription('x'.repeat(1025)));
});

test('agentTemplate round-trips quotes, colons and hashes in the description', () => {
  const description = 'Use when: the user says "review" #now, or \\ backslashes; ünïcode — fine';
  const text = agentTemplate({ name: 'code-reviewer', description, model: 'sonnet' });
  const d = definitionFromText(text, '/ws/.claude/agents/code-reviewer.md', 'project');
  assert.equal(d.parseError, undefined);
  assert.equal(d.name, 'code-reviewer');
  assert.equal(d.description, description);
  assert.equal(d.model, 'sonnet');
  assert.equal(d.tools, undefined, 'the tools line is a comment');
  assert.match(d.prompt!, /^You are a/);
});

// ------------------------------------------------------------------ listing

test('applyListingDelta: initial resets, deltas add and remove, duplicates are not changes', () => {
  const l = newListing();
  const initial = {
    type: 'agent_listing_delta',
    isInitial: true,
    addedTypes: ['Explore', 'general-purpose', 'mine', 'managed:client'],
    addedLines: ['- Explore: Read-only search agent. (Tools: All tools except Edit, Write)', '- general-purpose: General agent. (Tools: *)', '- mine: My agent (Tools: Read, Grep)', '- managed:client: Client half: device (Tools: Bash, Read)'],
    builtInTypes: ['Explore', 'general-purpose'],
    builtInPluginTypes: [],
    removedTypes: [],
  };
  assert.equal(applyListingDelta(l, initial, 1), true);
  assert.equal(l.version, 1);
  assert.equal(applyListingDelta(l, initial, 2), false, 'the same initial listing again');
  assert.equal(l.version, 1);
  assert.equal(applyListingDelta(l, { type: 'agent_listing_delta', isInitial: false, addedTypes: ['managed:edge'], addedLines: ['- managed:edge: Edge'], removedTypes: ['mine'], builtInTypes: [] }, 3), true);
  assert.deepEqual([...l.types.keys()].sort(), ['Explore', 'general-purpose', 'managed:client', 'managed:edge']);
  assert.deepEqual(l.builtIn, ['Explore', 'general-purpose'], 'an empty builtInTypes in a delta keeps the list');
  assert.equal(l.at, 3);
  assert.equal(applyListingDelta(l, { type: 'something_else' }), false);
  assert.equal(applyListingDelta(l, null), false);
  applyListingDelta(l, { type: 'agent_listing_delta', isInitial: true, addedTypes: ['Plan', '../bad type'], addedLines: [], builtInTypes: ['Plan'] });
  assert.deepEqual([...l.types.keys()], ['Plan'], 'reset, invalid type names dropped');

  assert.deepEqual(parseListingLine('Explore', initial.addedLines[0]), { description: 'Read-only search agent.', tools: undefined, disallowedTools: ['Edit', 'Write'] });
  assert.deepEqual(parseListingLine('general-purpose', initial.addedLines[1]), { description: 'General agent.', tools: undefined, disallowedTools: undefined });
  assert.deepEqual(parseListingLine('managed:client', initial.addedLines[3]).tools, ['Bash', 'Read']);
  assert.deepEqual(parseListingLine('x', undefined), {});
  assert.deepEqual(parseListingLine('sec:scan', '- sec:scan: Scans (deeply). (Tools: Read, Agent(sec:explore), Bash(git log:*, git diff:*))'), {
    description: 'Scans (deeply).',
    tools: ['Read', 'Agent(sec:explore)', 'Bash(git log:*, git diff:*)'],
    disallowedTools: undefined,
  });
  assert.equal(parseListingLine('plain', '- plain: No tools group here (really)').description, 'No tools group here (really)');
});

// ------------------------------------------------------------------ discovery and precedence

const def = (name: string, source: AgentDefinition['source'], extra: Partial<AgentDefinition> = {}): AgentDefinition => ({ id: '', name, source, editable: source === 'project' || source === 'user', path: source === 'builtin' ? undefined : `/${source}/${name}.md`, ...extra });

test('mergeDefinitions: precedence, shadowing, built-ins, listing-only types', () => {
  const listing = newListing();
  applyListingDelta(listing, {
    type: 'agent_listing_delta',
    isInitial: true,
    addedTypes: ['Explore', 'Plan', 'reviewer', 'managed:client', 'gone'],
    addedLines: ['- Explore: Searches. (Tools: Read)', '- managed:client: Client specialist (Tools: Bash)'],
    builtInTypes: ['Explore', 'Plan'],
  });
  const files = [
    def('reviewer', 'user'),
    def('reviewer', 'project'),
    def('Explore', 'user', { description: 'my explore' }),
    def('broken', 'project', { parseError: 'Missing required field "description".' }),
    def('broken', 'user'),
    def('dup', 'project', { path: '/project/b/dup.md' }),
    def('dup', 'project', { path: '/project/a/dup.md' }),
    def('plug:x', 'plugin', { plugin: 'plug' }),
  ];
  const out = mergeDefinitions(files, listing);
  const by = (name: string, source: string, p?: string) => out.find((d) => d.name === name && d.source === source && (p === undefined || d.path === p))!;
  assert.equal(by('reviewer', 'project').shadowedBy, undefined);
  assert.equal(by('reviewer', 'user').shadowedBy, 'project');
  assert.equal(by('Explore', 'user').shadowedBy, undefined, 'a user file overrides a built-in');
  assert.equal(by('Explore', 'builtin').shadowedBy, 'user');
  assert.equal(by('Explore', 'builtin').description, 'Searches.', 'built-in description from the listing');
  assert.deepEqual(by('Explore', 'builtin').tools, ['Read']);
  assert.equal(by('Plan', 'builtin').shadowedBy, undefined);
  assert.equal(by('broken', 'user').shadowedBy, undefined, 'a file Claude Code cannot load shadows nothing');
  assert.equal(by('broken', 'project').shadowedBy, undefined);
  assert.equal(by('dup', 'project', '/project/a/dup.md').shadowedBy, undefined, 'first path wins within a source');
  assert.equal(by('dup', 'project', '/project/b/dup.md').shadowedBy, 'project');
  const managed = by('managed:client', 'plugin');
  assert.equal(managed.fromListingOnly, true);
  assert.equal(managed.plugin, 'managed');
  assert.equal(managed.path, undefined);
  assert.equal(managed.description, 'Client specialist');
  const gone = by('gone', 'listed');
  assert.equal(gone.fromListingOnly, true, 'no file and no plugin prefix: listed only, not a plugin');
  assert.equal(gone.plugin, undefined);
  assert.equal(out.filter((d) => d.name === 'reviewer').length, 2, 'files named in the listing are not duplicated');
  // Sorted: project, user, plugin, built-in, listed only.
  const ranks = out.map((d) => ['project', 'user', 'plugin', 'builtin', 'listed'].indexOf(d.source));
  assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b));

  // Without a listing: the fallback built-ins.
  const plain = mergeDefinitions([]);
  assert.deepEqual(plain.map((d) => d.name).sort(), ['claude-code-guide', 'Explore', 'general-purpose', 'Plan', 'statusline-setup'].sort());
  assert.ok(plain.every((d) => d.source === 'builtin' && !d.editable && d.description));
});

test('discoverDefinitions: project (nested), user, enabled plugins via installed_plugins.json and fallbacks', () => {
  const root = tmp();
  const ws = path.join(root, 'ws');
  const config = path.join(root, 'config');
  const agentMd = (name: string, desc = `${name} agent`) => `---\nname: ${name}\ndescription: ${desc}\n---\nPrompt of ${name}\n`;
  write(path.join(ws, '.claude', 'agents', 'reviewer.md'), agentMd('reviewer'));
  write(path.join(ws, '.claude', 'agents', 'team', 'nested.md'), agentMd('nested'));
  write(path.join(ws, '.claude', 'agents', 'a', 'b', 'c', 'too-deep.md'), agentMd('too-deep'));
  write(path.join(ws, '.claude', 'agents', 'notes.txt'), 'ignored');
  write(path.join(config, 'agents', 'reviewer.md'), agentMd('reviewer', 'user reviewer'));
  write(path.join(config, 'agents', 'helper.md'), agentMd('helper'));
  // Plugins: one installed (installed_plugins.json v2, with a project-scoped entry for another project),
  // one found in the cache, one in a marketplace checkout via marketplace.json, one disabled, one unsafe key.
  const installed = path.join(root, 'installs', 'alpha');
  write(path.join(installed, 'agents', 'scan.md'), agentMd('scan'));
  write(path.join(installed, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'alpha', agents: ['./extra/', '../../outside.md'] }));
  write(path.join(installed, 'extra', 'more.md'), agentMd('more'));
  write(path.join(root, 'outside.md'), agentMd('outside'));
  write(
    path.join(config, 'plugins', 'installed_plugins.json'),
    JSON.stringify({
      version: 2,
      plugins: {
        'alpha@mkt': [
          { scope: 'project', projectPath: '/some/other/project', installPath: path.join(root, 'nope') },
          { scope: 'user', installPath: installed },
        ],
      },
    }),
  );
  write(path.join(config, 'plugins', 'cache', 'mkt', 'beta', '1.0.0', 'agents', 'b.md'), agentMd('b'));
  const mkt = path.join(config, 'plugins', 'marketplaces', 'mkt');
  write(path.join(mkt, '.claude-plugin', 'marketplace.json'), JSON.stringify({ plugins: [{ name: 'gamma', source: './external/gamma' }] }));
  write(path.join(mkt, 'external', 'gamma', 'agents', 'g.md'), agentMd('g'));
  write(path.join(mkt, 'plugins', 'off', 'agents', 'o.md'), agentMd('o'));
  write(path.join(config, 'settings.json'), JSON.stringify({ enabledPlugins: { 'alpha@mkt': true, 'beta@mkt': true, 'off@mkt': true, '../../x@mkt': true } }));
  write(path.join(ws, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'gamma@mkt': true } }));
  write(path.join(ws, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'off@mkt': false } }));

  const scope = { workspaceRoot: ws, configDir: config, home: root };
  assert.deepEqual(enabledPlugins(scope).sort(), ['alpha@mkt', 'beta@mkt', 'gamma@mkt']);
  const files = scanDefinitionFiles(scope);
  const names = (src: string) => files.filter((d) => d.source === src).map((d) => d.name).sort();
  assert.deepEqual(names('project'), ['nested', 'reviewer']);
  assert.deepEqual(names('user'), ['helper', 'reviewer']);
  assert.deepEqual(names('plugin'), ['alpha:more', 'alpha:scan', 'beta:b', 'gamma:g']);
  const proj = files.find((d) => d.name === 'reviewer' && d.source === 'project')!;
  assert.equal(proj.display, path.join('.claude', 'agents', 'reviewer.md'));
  assert.equal(files.find((d) => d.name === 'helper')!.display, `~${path.sep}${path.join('config', 'agents', 'helper.md')}`);
  assert.equal(files.find((d) => d.name === 'alpha:scan')!.editable, false);
  assert.equal(proj.prompt, 'Prompt of reviewer\n');

  const all = discoverDefinitions(scope);
  assert.equal(all.find((d) => d.name === 'reviewer' && d.source === 'user')!.shadowedBy, 'project');
  assert.ok(all.some((d) => d.source === 'builtin' && d.name === 'Explore'));

  // Without a workspace: no project definitions, project settings ignored.
  const noWs = scanDefinitionFiles({ configDir: config, home: root });
  assert.equal(noWs.filter((d) => d.source === 'project').length, 0);
  assert.ok(!noWs.some((d) => d.name === 'gamma:g'));
  assert.ok(noWs.some((d) => d.name === 'beta:b'));

  assert.deepEqual(splitPluginKey('p@m'), { plugin: 'p', marketplace: 'm' });
  assert.equal(splitPluginKey('../p@m'), undefined);
  assert.equal(splitPluginKey('p@..'), undefined);
});

// ------------------------------------------------------------------ delete guard

test('checkDeletable: only regular .md files inside the real agents folder', () => {
  const root = tmp();
  const dir = path.join(root, 'agents');
  write(path.join(dir, 'ok.md'), 'x');
  write(path.join(dir, 'sub', 'nested.md'), 'x');
  write(path.join(dir, 'notes.txt'), 'x');
  write(path.join(root, 'outside.md'), 'x');
  fs.symlinkSync(path.join(root, 'outside.md'), path.join(dir, 'link.md'));
  fs.mkdirSync(path.join(dir, 'folder.md'));
  fs.symlinkSync(root, path.join(dir, 'escape'));

  assert.deepEqual(checkDeletable(path.join(dir, 'ok.md'), dir), { path: path.join(dir, 'ok.md') });
  assert.deepEqual(checkDeletable(path.join(dir, 'sub', 'nested.md'), dir), { path: path.join(dir, 'sub', 'nested.md') });
  assert.match((checkDeletable(path.join(dir, 'link.md'), dir) as { error: string }).error, /symbolic link/);
  assert.match((checkDeletable(path.join(dir, 'notes.txt'), dir) as { error: string }).error, /\.md/);
  assert.match((checkDeletable(path.join(root, 'outside.md'), dir) as { error: string }).error, /not inside/);
  assert.match((checkDeletable(path.join(dir, '..', 'outside.md'), dir) as { error: string }).error, /not inside/);
  assert.match((checkDeletable(path.join(dir, 'escape', 'outside.md'), dir) as { error: string }).error, /not inside/, 'a symlinked folder leading out');
  assert.match((checkDeletable(path.join(dir, 'folder.md'), dir) as { error: string }).error, /regular file/);
  assert.match((checkDeletable(path.join(dir, 'missing.md'), dir) as { error: string }).error, /no longer exists/);
  assert.match((checkDeletable('relative.md', dir) as { error: string }).error, /absolute/);

  // The agents folder itself may be a symbolic link (a shared folder): its real path counts.
  const linkedDir = path.join(root, 'linked-agents');
  fs.symlinkSync(dir, linkedDir);
  assert.deepEqual(checkDeletable(path.join(linkedDir, 'ok.md'), linkedDir), { path: path.join(dir, 'ok.md') });
});

// ------------------------------------------------------------------ usage and the session listing

const agent = (agentType: string, extra: Partial<StandaloneAgentView> = {}): StandaloneAgentView => ({
  key: extra.agentId ?? agentType,
  agentId: extra.agentId ?? 'aaaaaaaa',
  label: agentType,
  phase: '',
  status: 'done',
  toolCalls: 0,
  tokens: emptyTokens(),
  cost: { ...emptyCost(), usd: 1, parts: { input: 0, cacheRead: 0, cacheWrite: 0, output: 1, webSearch: 0 } },
  cached: false,
  sessionId: 's',
  project: 'p',
  agentType,
  builtInType: false,
  fork: false,
  background: false,
  spawnDepth: 1,
  ...extra,
});

test('usageByAgentType and withUsage: counts nested agents, credits the effective definition', () => {
  const agents = [agent('reviewer', { lastActivity: 5, children: [agent('Explore', { status: 'running', lastActivity: 9 })] }), agent('reviewer', { lastActivity: 7 })];
  const runs = [{ agents: [{ children: [agent('Explore')] }] }] as never;
  const usage = usageByAgentType(agents, runs);
  assert.equal(usage.get('reviewer')!.count, 2);
  assert.equal(usage.get('reviewer')!.lastAt, 7);
  assert.equal(usage.get('reviewer')!.cost.usd, 2);
  assert.equal(usage.get('Explore')!.count, 2, 'nested under an agent and under a workflow agent');
  assert.equal(usage.get('Explore')!.running, 1);
  const defs = withUsage([def('reviewer', 'project'), def('reviewer', 'user', { shadowedBy: 'project' })], usage);
  assert.equal(defs[0].usage!.count, 2);
  assert.equal(defs[1].usage, undefined);
  assert.equal(findDef(defs, { source: 'user', name: 'reviewer' }), defs[1]);
  assert.equal(findDef(defs, { source: 'plugin', name: 'reviewer' }), undefined);
});

test('definition ids: unique per file, stable across renames, resolved strictly', () => {
  const listing = newListing();
  applyListingDelta(listing, { type: 'agent_listing_delta', isInitial: true, addedTypes: ['dup', 'bundled', 'removed-one'], builtInPluginTypes: ['bundled'], builtInTypes: ['Explore'] });
  const files = [
    def('dup', 'project', { path: '/ws/.claude/agents/a.md' }),
    def('dup', 'project', { path: '/ws/.claude/agents/sub/b.md' }),
    def('My Reviewer', 'user', { path: '/home/.claude/agents/my-reviewer.md' }),
  ];
  const out = mergeDefinitions(files, listing);
  const a = out.find((d) => d.path === '/ws/.claude/agents/a.md')!;
  const b = out.find((d) => d.path === '/ws/.claude/agents/sub/b.md')!;
  assert.equal(b.shadowedBy, 'project');
  assert.notEqual(a.id, b.id, 'same name, different files');
  assert.equal(new Set(out.map((d) => d.id)).size, out.length, 'ids are unique');
  assert.ok(out.every((d) => DEF_ID_RE.test(d.id)));
  // The shadowed file is the one acted on when its row is clicked.
  assert.equal(resolveDef(out, { id: b.id }), b);
  assert.equal(findDef(out, defRef(b)), b);
  assert.ok(sameDef(b, defRef(b)) && !sameDef(a, defRef(b)), 'one row selected, not both');
  // Without an id, a name lookup must be unambiguous.
  assert.equal(resolveDef(out, { source: 'project', name: 'dup' }), undefined, 'ambiguous');
  assert.equal(resolveDef(out, { source: 'user', name: 'My Reviewer' })?.path, '/home/.claude/agents/my-reviewer.md');
  assert.equal(resolveDef(out, { id: 'd0000000000000000' }), undefined);
  // An id follows the file: renaming the frontmatter name keeps it.
  assert.equal(mergeDefinitions([def('renamed', 'project', { path: '/ws/.claude/agents/a.md' })]).find((d) => d.source === 'project')!.id, a.id);
  // Listing-only types: a built-in plugin type is a plugin; an unprefixed one is "listed".
  assert.equal(out.find((d) => d.name === 'bundled')!.source, 'plugin');
  assert.equal(out.find((d) => d.name === 'removed-one')!.source, 'listed');
  // A name deleted from the extension stays hidden while that listing is current.
  assert.equal(mergeDefinitions(files, listing, { hideListed: new Set(['removed-one']) }).some((d) => d.name === 'removed-one'), false);
  assert.ok(mergeDefinitions(files, listing, { hideListed: new Set(['dup']) }).some((d) => d.name === 'dup'), 'only listing-only entries are hidden');
});

test('parseDefRef: ids are authoritative, names are free-form but bounded', () => {
  const id = 'd0123456789abcdef';
  assert.deepEqual(parseDefRef({ id, source: 'project', name: 'x' }), { id });
  assert.equal(parseDefRef({ id: '../etc', source: 'project', name: 'x' }), undefined, 'a bad id never falls back to the name');
  assert.equal(parseDefRef({ id: 42 }), undefined);
  assert.deepEqual(parseDefRef({ source: 'user', name: 'My Reviewer' }), { source: 'user', name: 'My Reviewer' });
  assert.deepEqual(parseDefRef({ source: 'project', name: '_helper/v2+' }), { source: 'project', name: '_helper/v2+' });
  assert.equal(parseDefRef({ source: 'user', name: 'a\nb' }), undefined);
  assert.equal(parseDefRef({ source: 'user', name: '' }), undefined);
  assert.equal(parseDefRef({ source: 'user', name: 'x'.repeat(301) }), undefined);
  assert.equal(parseDefRef({ source: 'nope', name: 'x' }), undefined);
  assert.equal(parseDefRef(null), undefined);
  assert.equal(definitionId('project', '/a.md', 'x'), definitionId('project', '/a.md', 'y'), 'files: by path');
  assert.notEqual(definitionId('project', '/a.md', 'x'), definitionId('user', '/a.md', 'x'), 'and source');
  assert.notEqual(definitionId('builtin', undefined, 'Explore'), definitionId('builtin', undefined, 'Plan'));
});

test('WorkflowStore.agentListing: cumulative listing of the most recent session of the project', () => {
  const root = tmp();
  const projectsDir = path.join(root, 'projects');
  const ws = '/work/space';
  const slug = projectSlug(ws);
  const sid = (n: number) => `${String(n).repeat(8)}-2222-4333-8444-555555555555`;
  const line = (o: object) => JSON.stringify(o) + '\n';
  const delta = (at: string, o: object) => line({ type: 'attachment', timestamp: at, isSidechain: false, attachment: { type: 'agent_listing_delta', ...o } });
  write(
    path.join(projectsDir, slug, `${sid(1)}.jsonl`),
    delta('2026-12-01T10:00:00Z', { isInitial: true, addedTypes: ['old'], addedLines: ['- old: Old'], builtInTypes: ['Explore'] }),
  );
  write(
    path.join(projectsDir, slug, `${sid(2)}.jsonl`),
    delta('2026-12-02T10:00:00Z', { isInitial: true, addedTypes: ['a', 'b'], addedLines: ['- a: A', '- b: B'], builtInTypes: ['Explore'] }) +
      line({ type: 'attachment', isSidechain: true, attachment: { type: 'agent_listing_delta', isInitial: true, addedTypes: ['sidechain'] } }) +
      delta('2026-12-02T11:00:00Z', { isInitial: false, addedTypes: ['c'], addedLines: ['- c: C'], removedTypes: ['a'] }),
  );
  write(path.join(projectsDir, 'other-project', `${sid(3)}.jsonl`), delta('2026-12-03T10:00:00Z', { isInitial: true, addedTypes: ['elsewhere'] }));
  const store = new WorkflowStore({ projectsDir, projects: null, configDir: path.join(root, 'cfg'), historyDays: 100000 });
  store.refresh();
  const l = store.agentListing(slug)!;
  assert.equal(l.sessionId, sid(2));
  assert.deepEqual([...l.listing.types.keys()].sort(), ['b', 'c']);
  assert.equal(store.agentListing()!.sessionId, sid(3), 'any project: the most recent');
  assert.equal(store.agentListing('nope'), undefined);
  store.dispose();
});
