import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import {
  SKILL_TEMPLATE_BODY_LINE,
  SkillTracker,
  applySkillListing,
  checkSkillDeletable,
  commandOf,
  createSkill,
  discoverSkills,
  folderFiles,
  mergeSkills,
  newSkillListing,
  scanSkillFiles,
  skillFolderFor,
  skillFromText,
  skillTemplate,
  skillUseViews,
  validateSkillDescription,
  validateSkillName,
} from '../src/data/skills';
import { SESSION_PREFILTER } from '../src/data/session';
import { WorkflowStore, projectSlug } from '../src/data/store';
import { DEFAULT_PRICES } from '../src/shared/pricing';
import type { SkillDefinition, SkillUse } from '../src/shared/protocol';
import {
  SKILL_ACTION_COMMAND,
  SKILL_ID_RE,
  findSkill,
  knownSkillNames,
  parseSkillAction,
  parseSkillRef,
  resolveSkill,
  skillForName,
  skillRef,
  skillUsage,
  skillUsageKey,
  usageSummary,
  usedSkillNames,
  withSkillUsage,
} from '../src/shared/skills';

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wflens-skills-')));
const write = (p: string, s: string) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, s);
};
const skillMd = (name: string, desc: string | null = `${name} skill`, body = `Instructions for ${name}.\n`) =>
  `---\nname: ${name}\n${desc === null ? '' : `description: ${desc}\n`}---\n${body}`;
const names = (list: SkillDefinition[], src?: string) => list.filter((s) => !src || s.source === src).map((s) => s.name).sort();

// ------------------------------------------------------------------ SKILL.md

test('skillFromText: folder name, frontmatter name as title, description, other keys, body', () => {
  const s = skillFromText(
    '---\nname: PDF Tools\ndescription: "Extracts text: tables and forms. Use for PDFs."\nallowed-tools: [Read, Bash]\nargument-hint: "[file]"\nmetadata:\n  team: docs\n---\n# PDF\n\nRead the file.\n',
    '/x/skills/pdf-tools',
    'user',
  );
  assert.equal(s.name, 'pdf-tools', 'the folder is the name');
  assert.equal(s.title, 'PDF Tools');
  assert.equal(s.description, 'Extracts text: tables and forms. Use for PDFs.');
  assert.equal(s.parseError, undefined);
  assert.equal(s.editable, true);
  assert.equal(s.path, path.join('/x/skills/pdf-tools', 'SKILL.md'));
  assert.equal(s.body, '# PDF\n\nRead the file.\n');
  assert.equal(s.bodyLength, s.body!.length);
  const settings = Object.fromEntries(s.settings ?? []);
  assert.equal(settings['allowed-tools'], 'Read, Bash');
  assert.equal(settings['argument-hint'], '[file]');
  assert.equal(settings.metadata, '(nested settings)');
  assert.ok(!('name' in settings) && !('description' in settings));
  assert.match(s.id, SKILL_ID_RE);

  // The same frontmatter name as the folder: no title. Plugins prefix the name and are read-only.
  const p = skillFromText(skillMd('scan'), '/p/skills/scan', 'plugin', 'alpha');
  assert.equal(p.name, 'alpha:scan');
  assert.equal(p.title, undefined);
  assert.equal(p.editable, false);

  // Claude Code cannot load these: no description, no frontmatter, broken frontmatter.
  assert.match(skillFromText(skillMd('a', null), '/x/a', 'user').parseError ?? '', /description/);
  assert.match(skillFromText('Just markdown, no frontmatter.\n', '/x/b', 'user').parseError ?? '', /frontmatter/i);
  assert.ok(skillFromText('---\nname: c\ndescription: [unclosed\n---\n', '/x/c', 'user').parseError);

  // A long body is clipped, with its full length kept.
  const long = skillFromText(skillMd('d', 'd', 'x'.repeat(30_000)), '/x/d', 'user');
  assert.ok(long.body!.length < 30_000);
  assert.equal(long.bodyLength, 30_000);
});

test('skillTemplate round-trips the name and a description with quotes, colons and hashes', () => {
  const description = 'Fills "forms": use for #tax PDFs, when asked: always';
  const s = skillFromText(skillTemplate({ name: 'pdf-forms', description }), '/x/pdf-forms', 'project');
  assert.equal(s.parseError, undefined);
  assert.equal(s.name, 'pdf-forms');
  assert.equal(s.title, undefined);
  assert.equal(s.description, description);
  assert.equal(s.settings, undefined, 'the commented-out keys are not settings');
  assert.match(skillTemplate({ name: 'pdf-forms', description }).split('\n')[SKILL_TEMPLATE_BODY_LINE], /What this skill does/);
});

test('folderFiles: names only, sorted, bounded, links listed and never followed', () => {
  const root = tmp();
  const dir = path.join(root, 'skill');
  write(path.join(dir, 'SKILL.md'), 'x');
  write(path.join(dir, 'scripts', 'run.py'), 'x');
  write(path.join(dir, 'a.txt'), 'x');
  write(path.join(dir, 'deep', '1', '2', '3', '4', 'far.txt'), 'x');
  fs.mkdirSync(path.join(root, 'elsewhere'));
  for (let i = 0; i < 5; i++) write(path.join(root, 'elsewhere', `f${i}`), 'x');
  fs.symlinkSync(path.join(root, 'elsewhere'), path.join(dir, 'linked'));
  const f = folderFiles(dir, { skip: 'SKILL.md' });
  assert.deepEqual(f.files, ['a.txt', 'linked', 'scripts/run.py']);
  assert.equal(f.count, 3);
  assert.equal(f.links, 1);
  assert.equal(f.truncated, true, 'the deep folder is beyond the depth bound');
  const few = folderFiles(dir, { maxNames: 1, skip: 'SKILL.md' });
  assert.deepEqual(few.files, ['a.txt']);
  assert.equal(few.truncated, true);
});

// ------------------------------------------------------------------ discovery and precedence

test('scanSkillFiles + mergeSkills: project, user and enabled plugin skills; precedence and shadowing', () => {
  const root = tmp();
  const ws = path.join(root, 'ws');
  const config = path.join(root, 'config');
  write(path.join(ws, '.claude', 'skills', 'review', 'SKILL.md'), skillMd('review', 'project review'));
  write(path.join(ws, '.claude', 'skills', 'review', 'checklist.md'), 'x');
  write(path.join(ws, '.claude', 'skills', 'notes', 'README.md'), 'no SKILL.md: not a skill');
  write(path.join(ws, '.claude', 'skills', '.hidden', 'SKILL.md'), skillMd('hidden'));
  write(path.join(ws, '.claude', 'skills', 'loose.md'), 'a file, not a folder');
  write(path.join(config, 'skills', 'review', 'SKILL.md'), skillMd('review', 'user review'));
  write(path.join(config, 'skills', 'pdf', 'SKILL.md'), skillMd('pdf'));
  write(path.join(config, 'skills', 'broken', 'SKILL.md'), skillMd('broken', null));
  // An enabled plugin (installed_plugins.json) with skills/ and a manifest path, one outside it.
  const plugin = path.join(root, 'installs', 'alpha');
  write(path.join(plugin, 'skills', 'scan', 'SKILL.md'), skillMd('scan'));
  write(path.join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'alpha', skills: ['./extra-skills', './one', '../../outside'] }));
  write(path.join(plugin, 'extra-skills', 'more', 'SKILL.md'), skillMd('more'));
  write(path.join(plugin, 'one', 'SKILL.md'), skillMd('one'));
  write(path.join(root, 'outside', 'SKILL.md'), skillMd('outside'));
  write(path.join(config, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'alpha@mkt': [{ scope: 'user', installPath: plugin }] } }));
  // Not enabled: never read.
  write(path.join(config, 'plugins', 'cache', 'mkt', 'off', '1.0.0', 'skills', 'nope', 'SKILL.md'), skillMd('nope'));
  write(path.join(config, 'settings.json'), JSON.stringify({ enabledPlugins: { 'alpha@mkt': true } }));

  const scope = { workspaceRoot: ws, configDir: config, home: root };
  const files = scanSkillFiles(scope);
  assert.deepEqual(names(files, 'project'), ['review']);
  assert.deepEqual(names(files, 'user'), ['broken', 'pdf', 'review']);
  assert.deepEqual(names(files, 'plugin'), ['alpha:more', 'alpha:one', 'alpha:scan']);
  const proj = files.find((s) => s.source === 'project')!;
  assert.equal(proj.display, path.join('.claude', 'skills', 'review'));
  assert.deepEqual(proj.files, ['checklist.md']);
  assert.equal(proj.fileCount, 1);
  assert.equal(files.find((s) => s.name === 'pdf')!.display, `~${path.sep}${path.join('config', 'skills', 'pdf')}`);

  const all = mergeSkills(files);
  const userReview = all.find((s) => s.name === 'review' && s.source === 'user')!;
  assert.equal(userReview.shadowedBy, 'project', 'project > user');
  assert.equal(all.find((s) => s.name === 'review' && s.source === 'project')!.shadowedBy, undefined);
  assert.ok(all.find((s) => s.name === 'broken')!.parseError);
  assert.equal(new Set(all.map((s) => s.id)).size, all.length, 'unique ids');
  for (const s of all) assert.match(s.id, SKILL_ID_RE);
  assert.deepEqual(
    all.map((s) => s.source),
    [...all.map((s) => s.source)].sort((a, b) => ['project', 'user', 'plugin', 'listed'].indexOf(a) - ['project', 'user', 'plugin', 'listed'].indexOf(b)),
    'sorted by source',
  );

  // An invalid skill shadows nothing.
  write(path.join(ws, '.claude', 'skills', 'pdf', 'SKILL.md'), 'no frontmatter');
  const again = mergeSkills(scanSkillFiles(scope));
  assert.equal(again.find((s) => s.name === 'pdf' && s.source === 'user')!.shadowedBy, undefined);

  // Without a workspace: no project skills.
  assert.equal(scanSkillFiles({ configDir: config, home: root }).filter((s) => s.source === 'project').length, 0);
});

test('mergeSkills with a listing: listed-only and plugin-only entries, notListed, hideListed, title aliases', () => {
  const files = [skillFromText(skillMd('fancy-alias'), '/c/skills/fancy', 'user'), skillFromText(skillMd('quiet'), '/c/skills/quiet', 'user')];
  const l = newSkillListing();
  applySkillListing(l, { type: 'skill_listing', isInitial: true, content: '- fancy-alias: alias\n- update-config: Configure the harness\n- scm:github-cli: Use gh\n- gone: removed' });
  const all = mergeSkills(files, l);
  const by = (n: string) => all.find((s) => s.name === n)!;
  assert.equal(by('fancy').notListed, undefined, 'listed by its frontmatter name');
  assert.equal(by('quiet').notListed, true);
  assert.deepEqual([by('update-config').source, by('update-config').fromListingOnly, by('update-config').description], ['listed', true, 'Configure the harness']);
  assert.deepEqual([by('scm:github-cli').source, by('scm:github-cli').plugin], ['plugin', 'scm']);
  assert.equal(all.some((s) => s.name === 'fancy-alias'), false, 'an alias is not listed again');
  const hidden = mergeSkills(files, l, { hideListed: new Set(['gone']) });
  assert.equal(hidden.some((s) => s.name === 'gone'), false);
  assert.equal(discoverSkills({ configDir: tmp(), listing: l }).length, 4);
  // Ids: stable per folder, by name without one; refs resolve strictly.
  assert.equal(mergeSkills(files, l).find((s) => s.name === 'quiet')!.id, by('quiet').id);
  assert.equal(resolveSkill(all, { id: by('gone').id })?.name, 'gone');
  assert.equal(resolveSkill(all, { source: 'listed', name: 'gone' })?.name, 'gone');
  assert.equal(resolveSkill(all, { id: 's0000000000000000' }), undefined);
  assert.equal(findSkill(all, skillRef(by('quiet')))?.name, 'quiet');
  assert.equal(skillForName(all, 'fancy-alias')?.name, 'fancy');
});

// ------------------------------------------------------------------ listing

test('applySkillListing: initial resets, later listings add, names and descriptions, bad names ignored', () => {
  const l = newSkillListing();
  assert.equal(applySkillListing(l, { type: 'agent_listing_delta' }), false);
  assert.equal(
    applySkillListing(l, { type: 'skill_listing', isInitial: true, names: ['a', 'p:b', 'bad name', '../x'], content: '- a: First: with a colon\n- p:b: Plugin skill\n- bad name: x' }, 1000),
    true,
  );
  assert.deepEqual([...l.skills], [
    ['a', 'First: with a colon'],
    ['p:b', 'Plugin skill'],
  ]);
  assert.equal(l.version, 1);
  assert.equal(l.at, 1000);
  assert.equal(applySkillListing(l, { type: 'skill_listing', isInitial: true, names: ['a', 'p:b'], content: '- a: First: with a colon\n- p:b: Plugin skill' }), false, 'a repeat is no change');
  assert.equal(l.version, 1);
  assert.equal(applySkillListing(l, { type: 'skill_listing', isInitial: false, names: ['c'], content: '- c: Third' }), true);
  assert.deepEqual([...l.skills.keys()], ['a', 'p:b', 'c']);
  // Without names, the content lines give them.
  applySkillListing(l, { type: 'skill_listing', isInitial: false, content: '- d: Fourth\nnot a line\n- e' });
  assert.deepEqual([...l.skills.keys()], ['a', 'p:b', 'c', 'd', 'e']);
  assert.equal(l.skills.get('e'), undefined);
  applySkillListing(l, { type: 'skill_listing', isInitial: true, names: ['z'] });
  assert.deepEqual([...l.skills.keys()], ['z'], 'a new initial listing starts over');
});

// ------------------------------------------------------------------ activations

const SID = '5e551234-5678-4000-8000-000000000001';
const T = Date.parse('2026-12-01T10:00:00Z');
const at = (s: number) => new Date(T + s * 1000).toISOString();
const skillCall = (id: string, s: number, skill: string, args?: string, extra: object = {}) => ({
  type: 'assistant',
  timestamp: at(s),
  ...extra,
  message: { id: `m-${id}`, model: 'claude-opus-5-5', usage: { output_tokens: 1 }, content: [{ type: 'tool_use', id, name: 'Skill', input: args ? { skill, args } : { skill } }] },
});
const skillResult = (id: string, s: number, skill: string, extra: object = {}) => ({
  type: 'user',
  timestamp: at(s),
  ...extra,
  toolUseResult: { success: true, commandName: skill },
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: `Launching skill: ${skill}` }] },
});
const skillBody = (id: string, s: number, chars: number, extra: object = {}) => ({
  type: 'user',
  timestamp: at(s),
  isMeta: true,
  sourceToolUseID: id,
  ...extra,
  message: { role: 'user', content: [{ type: 'text', text: 'b'.repeat(chars) }] },
});
const command = (s: number, name: string, args = '', extra: object = {}) => ({
  type: 'user',
  timestamp: at(s),
  ...extra,
  message: { role: 'user', content: `<command-name>/${name}</command-name>\n            <command-message>${name}</command-message>\n            <command-args>${args}</command-args>` },
});
const metaText = (s: number, chars: number) => ({ type: 'user', timestamp: at(s), isMeta: true, message: { role: 'user', content: [{ type: 'text', text: 'c'.repeat(chars) }] } });

test('commandOf: commands at the start of the text only; built-ins parse the same way', () => {
  assert.deepEqual(commandOf('<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>'), { name: 'model', args: 'opus' });
  assert.deepEqual(commandOf('<command-message>pdf</command-message>\n<command-name>pdf</command-name>\n<skill-format>true</skill-format>'), { name: 'pdf', args: undefined });
  assert.equal(commandOf('Please explain <command-name>/pdf</command-name> to me'), undefined);
  assert.equal(commandOf('<command-name>/../etc</command-name>'), undefined);
  assert.equal(commandOf('<command-name>/has space</command-name>'), undefined);
});

test('SkillTracker: Skill calls, loaded bodies, failures, user commands, prompt-attached skills, re-reads', () => {
  const t = new SkillTracker();
  const records = [
    skillCall('toolu_1', 0, 'pdf', 'report.pdf'),
    skillResult('toolu_1', 1, 'pdf'),
    skillBody('toolu_1', 2, 4000),
    skillCall('toolu_2', 3, 'missing'),
    { type: 'user', timestamp: at(4), message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_2', is_error: true, content: 'Unknown skill: missing' }] } },
    command(5, 'model', 'opus'),
    command(6, 'review', 'src/'),
    metaText(7, 800),
    { type: 'user', timestamp: at(8), isMeta: true, message: { content: '<command-message>helper</command-message>\n<command-name>helper</command-name>\n<skill-format>true</skill-format>' } },
    metaText(9, 400),
    // After a local-command caveat, in a content array.
    { type: 'user', timestamp: at(10), message: { content: [{ type: 'text', text: '<local-command-caveat>Caveat</local-command-caveat>\n' }, { type: 'text', text: '<command-name>/mcp</command-name>' }] } },
  ];
  for (const r of records) t.ingest(r);
  // The same records read again (a re-read) do not count twice.
  t.ingest(records[0]);
  t.ingest(records[2]);
  assert.deepEqual(
    t.uses.map((u) => [u.name, u.by, u.args, u.chars, u.failed ?? false]),
    [
      ['pdf', 'claude', 'report.pdf', 4000, false],
      ['missing', 'claude', undefined, undefined, true],
      ['model', 'user', 'opus', undefined, false],
      ['review', 'user', 'src/', 800, false],
      ['helper', 'auto', undefined, 400, false],
      ['mcp', 'user', undefined, undefined, false],
    ],
  );
  assert.equal(t.uses[0].model, 'claude-opus-5-5');
  const views = skillUseViews(t, undefined, DEFAULT_PRICES)!;
  assert.equal(views[0].tokens, 1000);
  assert.ok(Math.abs(views[0].usd! - 0.004) < 1e-9, 'input price of the calling model');
  assert.equal(views[3].tokens, 200);
  assert.equal(views[3].usd, undefined, 'no model known for a user command without a fallback');
  assert.ok(Math.abs(skillUseViews(t, 'claude-opus-5-5', DEFAULT_PRICES)![3].usd! - 0.0008) < 1e-9, 'the transcript model as fallback');
  assert.equal(skillUseViews(new SkillTracker(), 'x', DEFAULT_PRICES), undefined);
});

test('the session prefilter keeps every skill record of a main transcript', () => {
  const lines = [
    skillCall('toolu_1', 0, 'pdf'),
    skillResult('toolu_1', 1, 'pdf'),
    skillBody('toolu_1', 2, 10),
    command(3, 'review'),
    metaText(4, 10),
    { type: 'user', message: { content: [{ type: 'text', text: '<local-command-caveat>x</local-command-caveat>' }, { type: 'text', text: '<command-name>/mcp</command-name>' }] } },
    { type: 'attachment', attachment: { type: 'skill_listing', isInitial: true, names: ['a'], content: '- a: A' } },
  ].map((r) => JSON.stringify(r));
  for (const l of lines) assert.ok(SESSION_PREFILTER.some((m) => l.includes(m)), l.slice(0, 80));
});

test('WorkflowStore: skill loads of the main session, agents outside workflows, workflow agents and nested agents', () => {
  const root = tmp();
  const projects = path.join(root, 'projects');
  const sdir = path.join(projects, 'proj', SID);
  const jsonl = (p: string, rows: object[]) => write(p, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const side = { isSidechain: true };
  jsonl(`${sdir}.jsonl`, [
    { type: 'attachment', timestamp: at(0), isSidechain: false, attachment: { type: 'skill_listing', isInitial: true, names: ['pdf', 'review', 'unused-one'], content: '- pdf: PDFs\n- review: Reviews\n- unused-one: Never used' } },
    { type: 'attachment', timestamp: at(0), isSidechain: true, attachment: { type: 'skill_listing', isInitial: true, names: ['sidechain-only'] } },
    { type: 'user', timestamp: at(1), message: { content: 'hello' } },
    skillCall('toolu_m1', 2, 'pdf', 'a.pdf'),
    skillResult('toolu_m1', 3, 'pdf'),
    skillBody('toolu_m1', 4, 400),
    command(5, 'review'),
    metaText(6, 40),
    command(7, 'model', 'opus'),
    // A sidechain copy in the main file is not the main conversation's.
    skillCall('toolu_side', 8, 'pdf', undefined, side),
  ]);
  const sub = path.join(sdir, 'subagents');
  // An agent outside workflows.
  jsonl(path.join(sub, 'agent-aloose000001.jsonl'), [
    { type: 'user', timestamp: at(10), message: { content: 'Look around' } },
    skillCall('toolu_a1', 11, 'review', 'src'),
    skillResult('toolu_a1', 12, 'review'),
    skillBody('toolu_a1', 13, 800),
  ]);
  write(path.join(sub, 'agent-aloose000001.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'Look around', spawnDepth: 1 }));
  // A workflow run: its agent loads a skill, and a nested agent it spawned loads another.
  const runDir = path.join(sub, 'workflows', 'wf_test-run1');
  jsonl(path.join(runDir, 'journal.jsonl'), [{ type: 'launched' }, { type: 'started', key: 'k1', agentId: 'awf00000001', label: 'one' }, { type: 'result', key: 'k1', agentId: 'awf00000001', result: 'ok' }]);
  jsonl(path.join(runDir, 'agent-awf00000001.jsonl'), [
    { type: 'user', timestamp: at(20), message: { content: 'Task' } },
    skillCall('toolu_w1', 21, 'pdf'),
    skillResult('toolu_w1', 22, 'pdf'),
    skillBody('toolu_w1', 23, 4000),
  ]);
  jsonl(path.join(sub, 'agent-anested00001.jsonl'), [{ type: 'user', timestamp: at(30), message: { content: 'Sub task' } }, skillCall('toolu_n1', 31, 'review'), skillResult('toolu_n1', 32, 'review')]);
  write(path.join(sub, 'agent-anested00001.meta.json'), JSON.stringify({ agentType: 'general-purpose', parentAgentId: 'awf00000001', inWorkflowRun: true, spawnDepth: 2 }));

  const store = new WorkflowStore({ projectsDir: projects, projects: ['proj'], historyDays: 3650, now: () => T + 3600_000 });
  store.refresh();
  const snap = store.getSnapshot();
  const session = snap.sessions.find((s) => s.sessionId === SID)!;
  assert.deepEqual(
    session.skills?.map((u) => [u.name, u.by, u.tokens]),
    [
      ['pdf', 'claude', 100],
      ['review', 'user', 10],
      ['model', 'user', undefined],
    ],
  );
  assert.ok(session.skills![1].usd! > 0, 'a user command is priced at the session model');
  const loose = snap.agents.find((a) => a.agentId === 'aloose000001')!;
  assert.deepEqual(loose.skills?.map((u) => [u.name, u.by, u.tokens]), [['review', 'claude', 200]]);
  const run = snap.runs.find((r) => r.runId === 'wf_test-run1')!;
  const wa = run.agents.find((a) => a.key === 'k1')!;
  assert.deepEqual(wa.skills?.map((u) => [u.name, u.tokens]), [['pdf', 1000]]);
  assert.deepEqual(wa.children?.[0].skills?.map((u) => u.name), ['review']);
  assert.deepEqual(usedSkillNames(wa.skills), ['pdf']);

  // The Skill call in the agent's activity feed: its own item, with the args and the loaded size.
  const detail = store.getAgentDetail({ scope: 'session', sessionId: SID, agentId: 'aloose000001' })!;
  const item = detail.activity.find((a) => a.tool === 'Skill')!;
  assert.equal(item.title, 'Skill loaded: review');
  assert.deepEqual(item.skill, { name: 'review', args: 'src', tokens: 200 });

  // The listing of the latest session (the sidechain one is ignored).
  const l = store.skillListing('proj')!;
  assert.equal(l.sessionId, SID);
  assert.deepEqual([...l.listing.skills.keys()], ['pdf', 'review', 'unused-one']);
  assert.equal(store.skillListing(projectSlug('/nowhere')), undefined);

  // Usage per skill: built-in commands only count when the name is a known skill.
  const skills = mergeSkills([], l.listing);
  const usage = skillUsage(snap.runs, snap.agents, snap.sessions, knownSkillNames(skills));
  assert.deepEqual([...usage.keys()].sort(), ['pdf', 'review']);
  const pdf = usage.get('pdf')!;
  assert.deepEqual([pdf.claude, pdf.user, pdf.failed, pdf.tokens], [2, 0, 0, 1100]);
  assert.deepEqual(pdf.users.map((u) => [u.kind, u.runId ?? '', u.agentKey ?? u.agentId ?? '']).sort(), [
    ['run', 'wf_test-run1', 'k1'],
    ['session', '', ''],
  ]);
  const review = usage.get('review')!;
  assert.deepEqual([review.claude, review.user], [2, 1]);
  assert.deepEqual(review.users.map((u) => [u.kind, u.agentKey ?? u.agentId]).sort(), [
    ['agent', 'aloose000001'],
    ['run', '@anested00001'],
    ['session', undefined],
  ]);
  assert.equal(usageSummary(review), '2× by Claude · 1× by you');
  assert.equal(usageSummary(undefined), 'unused');
  const withU = withSkillUsage(skills, usage);
  assert.equal(withU.find((s) => s.name === 'unused-one')!.usage, undefined, 'an offered skill nobody used stays unused');
  assert.equal(withU.find((s) => s.name === 'pdf')!.usage?.claude, 2);
  assert.equal(skillUsageKey(usage), skillUsageKey(skillUsage(snap.runs, snap.agents, snap.sessions, knownSkillNames(skills))));
  // Without a known-name check every command counts (the extension always passes one).
  assert.ok(skillUsage(snap.runs, snap.agents, snap.sessions).has('model'));
  store.dispose();
});

test('withSkillUsage credits only the effective skill of a name', () => {
  const user = skillFromText(skillMd('x'), '/u/skills/x', 'user');
  const project = skillFromText(skillMd('x'), '/w/.claude/skills/x', 'project');
  const merged = mergeSkills([user, project]);
  const uses: SkillUse[] = [{ name: 'x', by: 'claude', at: 1 }];
  const usage = skillUsage([], [], [{ sessionId: SID, project: 'p', live: false, mainCost: { usd: 0, unpricedTokens: 0, byModel: [] }, totalCost: { usd: 0, unpricedTokens: 0, byModel: [] }, runIds: [], agentCount: 0, taskCount: 0, skills: uses }] as never);
  const out = withSkillUsage(merged, usage);
  assert.equal(out.find((s) => s.source === 'project')!.usage?.claude, 1);
  assert.equal(out.find((s) => s.source === 'user')!.usage, undefined);
});

// ------------------------------------------------------------------ create

test('validateSkillName and skillFolderFor: one safe folder name inside the skills folder', () => {
  for (const ok of ['pdf', 'pdf-tools', 'a1', 'x'.repeat(64)]) assert.equal(validateSkillName(ok), undefined, ok);
  for (const bad of ['', 'PDF', 'pdf_tools', '-pdf', 'pdf-', '../pdf', 'a/b', 'a\\b', '.', '..', '/abs', 'x'.repeat(65), 'pdf tools', 'café', 42, null]) {
    assert.ok(validateSkillName(bad), String(bad));
    assert.ok('error' in skillFolderFor('/skills', bad));
  }
  assert.deepEqual(skillFolderFor('/skills', 'pdf'), { folder: path.join('/skills', 'pdf') });
  assert.ok(validateSkillDescription(''));
  assert.ok(validateSkillDescription('two\nlines'));
  assert.equal(validateSkillDescription('Fine.'), undefined);
});

test('createSkill: a folder with SKILL.md from the template; never overwrites', () => {
  const root = tmp();
  const dir = path.join(root, 'skills'); // created on demand
  const r = createSkill(dir, 'pdf-tools', 'Extracts PDF text: use for PDFs.');
  assert.ok('file' in r);
  assert.equal(r.file, path.join(dir, 'pdf-tools', 'SKILL.md'));
  const s = skillFromText(fs.readFileSync(r.file, 'utf8'), path.dirname(r.file), 'user');
  assert.deepEqual([s.name, s.description, s.parseError], ['pdf-tools', 'Extracts PDF text: use for PDFs.', undefined]);

  // An existing folder (even without SKILL.md), or a file by that name: refused, unchanged.
  fs.writeFileSync(r.file, 'mine');
  const again = createSkill(dir, 'pdf-tools', 'Other.');
  assert.ok('error' in again && again.exists);
  assert.equal(fs.readFileSync(r.file, 'utf8'), 'mine');
  fs.mkdirSync(path.join(dir, 'empty'));
  assert.ok('error' in createSkill(dir, 'empty', 'x'));
  assert.deepEqual(fs.readdirSync(path.join(dir, 'empty')), []);
  fs.writeFileSync(path.join(dir, 'afile'), 'x');
  assert.ok('error' in createSkill(dir, 'afile', 'x'));
  // Invalid names and descriptions create nothing.
  assert.ok('error' in createSkill(dir, '../escape', 'x'));
  assert.ok('error' in createSkill(dir, 'ok-name', ''));
  assert.equal(fs.existsSync(path.join(root, 'escape')), false);
  assert.equal(fs.existsSync(path.join(dir, 'ok-name')), false);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['afile', 'empty', 'pdf-tools']);
});

// ------------------------------------------------------------------ delete guard

test('checkSkillDeletable: a real skill folder directly inside the real skills folder only', () => {
  const root = tmp();
  const dir = path.join(root, 'skills');
  write(path.join(dir, 'ok', 'SKILL.md'), skillMd('ok'));
  write(path.join(dir, 'ok', 'scripts', 'a.py'), 'x');
  write(path.join(root, 'target', 'secret.txt'), 'x');
  fs.symlinkSync(path.join(root, 'target'), path.join(dir, 'ok', 'link-to-target'));
  const ok = checkSkillDeletable(path.join(dir, 'ok'), dir);
  assert.ok(!('error' in ok));
  assert.equal(ok.path, path.join(dir, 'ok'));
  assert.equal(ok.files, 3, 'SKILL.md, scripts/a.py and the link (not followed)');
  assert.equal(ok.links, 1);

  // A symlinked skill folder.
  write(path.join(root, 'elsewhere', 'linked', 'SKILL.md'), skillMd('linked'));
  fs.symlinkSync(path.join(root, 'elsewhere', 'linked'), path.join(dir, 'linked'));
  assert.match((checkSkillDeletable(path.join(dir, 'linked'), dir) as { error: string }).error, /symbolic link/);
  // A symlinked SKILL.md.
  fs.mkdirSync(path.join(dir, 'mdlink'));
  fs.symlinkSync(path.join(root, 'elsewhere', 'linked', 'SKILL.md'), path.join(dir, 'mdlink', 'SKILL.md'));
  assert.match((checkSkillDeletable(path.join(dir, 'mdlink'), dir) as { error: string }).error, /symbolic link/);
  // Outside the skills folder, nested deeper, the skills folder itself, missing, not a skill, relative.
  write(path.join(root, 'outside', 'SKILL.md'), skillMd('outside'));
  assert.ok('error' in checkSkillDeletable(path.join(root, 'outside'), dir));
  assert.ok('error' in checkSkillDeletable(path.join(dir, '..', 'outside'), dir));
  write(path.join(dir, 'ok', 'inner', 'SKILL.md'), skillMd('inner'));
  assert.ok('error' in checkSkillDeletable(path.join(dir, 'ok', 'inner'), dir));
  write(path.join(dir, 'SKILL.md'), 'x');
  assert.ok('error' in checkSkillDeletable(dir, dir));
  assert.match((checkSkillDeletable(path.join(dir, 'missing'), dir) as { error: string }).error, /no longer exists/);
  fs.mkdirSync(path.join(dir, 'plain'));
  assert.match((checkSkillDeletable(path.join(dir, 'plain'), dir) as { error: string }).error, /no SKILL\.md/);
  assert.ok('error' in checkSkillDeletable('skills/ok', dir));
  // A skills folder that is itself a link: checked at its real location.
  fs.symlinkSync(dir, path.join(root, 'skills-link'));
  const viaLink = checkSkillDeletable(path.join(root, 'skills-link', 'ok'), path.join(root, 'skills-link'));
  assert.ok(!('error' in viaLink));
  assert.equal(viaLink.path, path.join(dir, 'ok'));
});

// ------------------------------------------------------------------ webview messages

test('parseSkillAction and parseSkillRef: known actions, ids authoritative, bounded names', () => {
  const id = 's0123456789abcdef';
  assert.deepEqual(parseSkillAction({ type: 'skillAction', action: 'new' }), { action: 'new' });
  assert.deepEqual(parseSkillAction({ type: 'skillAction', action: 'refresh', id: 'ignored' }), { action: 'refresh' });
  assert.deepEqual(parseSkillAction({ type: 'skillAction', action: 'delete', id, source: 'user', name: 'x' }), { action: 'delete', ref: { id } });
  assert.deepEqual(parseSkillAction({ action: 'reveal', source: 'project', name: 'pdf' }), { action: 'reveal', ref: { source: 'project', name: 'pdf' } });
  assert.equal(parseSkillAction({ action: 'delete', id: '../../etc', source: 'user', name: 'x' }), undefined, 'a malformed id is not ignored in favour of the name');
  assert.equal(parseSkillAction({ action: 'delete', id: 'd0123456789abcdef', source: 'user', name: 'x' }), undefined, 'a subagent id is not a skill id');
  assert.equal(parseSkillAction({ action: 'open', source: 'nope', name: 'x' }), undefined);
  assert.equal(parseSkillAction({ action: 'open', source: 'user', name: 'a\u0000b' }), undefined);
  assert.equal(parseSkillAction({ action: 'open', source: 'user', name: 'x'.repeat(301) }), undefined);
  assert.equal(parseSkillAction({ action: 'rm -rf', id }), undefined);
  assert.equal(parseSkillAction(null), undefined);
  assert.equal(parseSkillRef('s0123456789abcdef'), undefined, 'not an object');
  assert.deepEqual(Object.keys(SKILL_ACTION_COMMAND).sort(), ['delete', 'new', 'open', 'refresh', 'reveal']);
});
