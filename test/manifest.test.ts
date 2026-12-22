// Static consistency of the extension: package.json commands, menus and views against what the
// host registers; the host <-> webview message names; and what the .vsix ships (the bridge
// scripts the installer copies). Reads the sources only.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { BRIDGE_FILES } from '../src/host/bridgeInstall';

const ROOT = path.resolve(__dirname, '..');
const read = (f: string) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const sources = (dir: string): string[] =>
  fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sources(path.join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [path.join(dir, e.name)] : []));
const all = (re: RegExp, text: string) => [...text.matchAll(re)].map((m) => m[1]);
const sorted = (xs: Iterable<string>) => [...new Set(xs)].sort();
const pkg = JSON.parse(read('package.json'));

test('package.json: every declared command is registered, and every command used is declared', () => {
  const host = sources('src/host').map(read).join('\n');
  const declared = sorted(pkg.contributes.commands.map((c: { command: string }) => c.command));
  const registered = sorted(all(/registerCommand\(\s*'(workflowLens\.[A-Za-z]+)'/g, host));
  assert.deepEqual(registered, declared);
  const menus = Object.values(pkg.contributes.menus as Record<string, Array<{ command: string }>>).flat();
  for (const m of menus) assert.ok(declared.includes(m.command), `menu entry ${m.command}`);
  // commands run from the code, tree items, links in the welcome views and in markdown
  const code = [...sources('src/host'), ...sources('src/webview')].map(read).join('\n');
  const used = [...all(/executeCommand\(\s*'(workflowLens\.[A-Za-z]+)'/g, code), ...all(/command: '(workflowLens\.[A-Za-z]+)'/g, code), ...all(/command:(workflowLens\.[A-Za-z]+)/g, code + JSON.stringify(pkg.contributes.viewsWelcome))];
  for (const c of used) assert.ok(declared.includes(c), `${c} is used but not declared`);
  // views: menus and createTreeView name declared views
  const views = sorted(Object.values(pkg.contributes.views as Record<string, Array<{ id: string }>>).flat().map((v) => v.id));
  for (const v of all(/view == (workflowLens\.[A-Za-z]+)/g, JSON.stringify(pkg.contributes.menus))) assert.ok(views.includes(v), `menu view ${v}`);
  assert.deepEqual(sorted(all(/createTreeView\(\s*'(workflowLens\.[A-Za-z]+)'/g, host)), views);
  // settings the code reads are declared
  const settings = Object.keys(pkg.contributes.configuration.properties).map((k) => k.replace(/^workflowLens\./, ''));
  const data = [...sources('src/data'), ...sources('src/host')].map(read).join('\n');
  for (const k of all(/get<[^>]+>\('([A-Za-z.]+)'/g, data)) assert.ok(settings.includes(k), `setting ${k}`);
  // and the README's settings table lists exactly them
  const readme = read('README.md');
  const table = readme.slice(readme.indexOf('## Settings'));
  assert.deepEqual(sorted(all(/^\| `workflowLens\.([A-Za-z.]+)` \|/gm, table)), sorted(settings));
});

test('protocol: the host and the webview use the same message names, in both directions', () => {
  const protocol = read('src/shared/protocol.ts');
  const block = (name: string) => protocol.slice(protocol.indexOf(`export type ${name} =`)).split(/\n\n|;\n\n/)[0];
  const types = (name: string) => sorted(all(/type: '([A-Za-z]+)'/g, block(name)));
  const panel = read('src/host/panel.ts');
  const webview = sources('src/webview').map(read).join('\n');
  // webview -> host: each one is sent by the webview, and the host handles exactly these
  const toHost = types('WebviewToHost');
  assert.ok(toHost.length > 5);
  assert.deepEqual(sorted(all(/case '([A-Za-z]+)':/g, panel)), toHost, 'panel.ts handles every declared message, and only those');
  for (const t of toHost) assert.ok(new RegExp(`type: '${t}'`).test(webview), `the webview sends '${t}'`);
  // host -> webview: each one is posted by the host and handled by the webview (the sessions hub
  // posts its views through the panel, and a section may post and listen in its own modules: the
  // Context section's controller and component)
  const toWebview = types('HostToWebview');
  const host = sources('src/host').map(read).join('\n');
  for (const t of toWebview) {
    assert.ok(new RegExp(`type: '${t}'`).test(host), `the host posts '${t}'`);
    assert.ok(new RegExp(`\\.type === '${t}'`).test(webview), `the webview handles '${t}'`);
  }
});

/** A .vscodeignore pattern as a regular expression over repository-relative paths. */
function ignoreRe(pattern: string): RegExp {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*' && pattern[i + 1] === '*') {
      re += pattern[i + 2] === '/' ? '(?:.*/)?' : '.*';
      i += pattern[i + 2] === '/' ? 2 : 1;
    } else if (ch === '*') re += '[^/]*';
    else if (ch === '?') re += '[^/]';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}(?:/.*)?$`);
}

test('package: the .vsix ships every bridge script the installer copies (and the bridge README)', () => {
  const rules = read('.vscodeignore')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  const shipped = (f: string) => {
    let out = true;
    for (const r of rules) {
      const neg = r.startsWith('!');
      if (ignoreRe(neg ? r.slice(1) : r).test(f)) out = neg;
    }
    return out;
  };
  assert.ok(!shipped('src/data/store.ts') && !shipped('dist/extension.js.map') && shipped('dist/extension.js'), 'the rules are read as vsce reads them');
  for (const f of [...BRIDGE_FILES, 'README.md', 'settings.snippet.json', 'CLAUDE-SECTION.md']) assert.ok(shipped(`bridge/${f}`), `bridge/${f} is in the .vsix`);
  for (const f of fs.readdirSync(path.join(ROOT, 'bridge')).filter((n) => n.endsWith('.mjs'))) assert.ok((BRIDGE_FILES as readonly string[]).includes(f), `bridge/${f} is installed with the others`);
  assert.ok(!shipped('bridge/claude-layout.d.mts') && !shipped('bridge/lib.d.mts'), 'type declarations stay out');
  // the bundles the extension needs at runtime
  assert.equal(pkg.main, './dist/extension.js');
  assert.ok(shipped('dist/webview.js') && shipped('media/activity.svg'));
});

/** Evaluates the `when` clauses package.json uses on tree items: `&&` of `view ==`, `viewItem ==`, `viewItem =~ /re/`, `false`. */
function whenMatches(when: string, ctx: { view: string; viewItem: string }): boolean {
  return when.split('&&').every((raw) => {
    const term = raw.trim();
    let m: RegExpMatchArray | null;
    if (term === 'false') return false;
    if ((m = term.match(/^(view|viewItem) == ([\w.:-]+)$/))) return ctx[m[1] as 'view' | 'viewItem'] === m[2];
    if ((m = term.match(/^viewItem =~ \/(.+)\/([a-z]*)$/))) return new RegExp(m[1], m[2]).test(ctx.viewItem);
    throw new Error(`unsupported when clause term: ${term}`);
  });
}

test('package: tree item menus show for the context values the trees set (and every entry shows somewhere)', () => {
  const entries = pkg.contributes.menus['view/item/context'] as Array<{ command: string; when: string; group: string }>;
  const shown = (view: string, viewItem: string) =>
    entries
      .filter((e) => whenMatches(e.when, { view: `workflowLens.${view}`, viewItem }))
      .map((e) => `${e.command.replace('workflowLens.', '')}@${e.group}`)
      .sort();
  const used = new Set<string>();
  const expect = (view: string, viewItem: string, want: string[]) => {
    const got = shown(view, viewItem);
    assert.deepEqual(got, [...want].sort(), `${view} / ${viewItem}`);
    for (const g of got) used.add(`${view}:${g}`);
  };
  // Workflows
  // run:active | run:inactive | run:inactive:paused (saved progress) | run:inactive:interrupted (agents to save)
  const runOpen = ['showRun@inline@2', 'showRun@1_open@1', 'openScript@1_open@2', 'openJournal@1_open@3', 'revealRun@1_open@4', 'compareRuns@1_open@5', 'restartRun@2_manage@3'];
  const inactive = [...runOpen, 'resumeRun@inline@1', 'resumeRun@2_manage@2'];
  expect('runs', 'run:active', [...runOpen, 'pauseRun@inline@1', 'pauseRun@2_manage@0', 'stopRun@2_manage@1']);
  expect('runs', 'run:inactive', inactive);
  expect('runs', 'run:inactive:paused', [...inactive, 'deleteRunProgress@2_manage@5', 'openRunProgressSummary@1_open@6']);
  expect('runs', 'run:inactive:interrupted', [...inactive, 'saveRunProgress@2_manage@4']);
  expect('runs', 'agent', ['openTranscript@inline@1', 'openTranscript@1_open@1']);
  expect('runs', 'phase', []);
  // Background tasks: task:<running|done>:<kind>; Kill process… only for shell commands
  const taskOpen = ['openTaskOutput@inline@1', 'showTask@inline@2', 'showTask@1_open@1', 'openTaskOutput@1_open@2', 'followTaskOutput@1_open@3'];
  expect('tasks', 'task:running:bash', [...taskOpen, 'stopTask@2_manage@1', 'killTask@2_manage@2']);
  expect('tasks', 'task:running:monitor', [...taskOpen, 'stopTask@2_manage@1']);
  expect('tasks', 'task:running:other', [...taskOpen, 'stopTask@2_manage@1']);
  expect('tasks', 'task:done:bash', [...taskOpen, 'killTask@2_manage@2']);
  expect('tasks', 'task:done:monitor', taskOpen);
  expect('tasks', 'session', []);
  // Agents: agent:standalone[:running]; Stop only for a running background agent
  const agentOpen = ['openTranscript@inline@1', 'showAgent@inline@2', 'showAgent@1_open@1', 'openTranscript@1_open@2'];
  expect('agents', 'agent:standalone', agentOpen);
  expect('agents', 'agent:standalone:running', [...agentOpen, 'stopAgent@2_manage@1']);
  expect('agents', 'session', []);
  // Subagents and skills
  expect('definitions', 'def:editable', ['openAgentDefinition@inline@1', 'deleteAgentDefinition@inline@2', 'showDefinition@1_open@1', 'openAgentDefinition@1_open@2', 'deleteAgentDefinition@2_manage@1']);
  expect('definitions', 'def:readonly', ['openAgentDefinition@inline@1', 'showDefinition@1_open@1', 'openAgentDefinition@1_open@2']);
  expect('definitions', 'def:builtin', ['showDefinition@inline@1', 'showDefinition@1_open@1']);
  expect('definitions', 'defs-group:project', ['newAgentDefinition@inline@1']);
  expect('definitions', 'defs-group:user', ['newAgentDefinition@inline@1']);
  expect('skills', 'skill:editable', ['openSkill@inline@1', 'deleteSkill@inline@2', 'showSkill@1_open@1', 'openSkill@1_open@2', 'revealSkill@1_open@3', 'deleteSkill@2_manage@1']);
  expect('skills', 'skill:readonly', ['openSkill@inline@1', 'showSkill@1_open@1', 'openSkill@1_open@2', 'revealSkill@1_open@3']);
  expect('skills', 'skill:listed', ['showSkill@inline@1', 'showSkill@1_open@1']);
  expect('skills', 'skills-group:project', ['newSkill@inline@1']);
  expect('skills', 'skills-group:user', ['newSkill@inline@1']);
  // Worktree changes: wtcFile:<group>:<exists|gone>:<explorer|noexplorer>; Reveal only for an existing file in the Explorer, else Show Worktree in Explorer
  const fileOpen = ['openWorktreeFile@inline@1', 'openWorktreeFile@1_open@1', 'openWorktreeChange@1_open@2', 'copyWorktreeFilePath@3_copy@1'];
  expect('worktreeChanges', 'wtcFile:uncommitted:exists:explorer', [...fileOpen, 'revealWorktreeFile@2_reveal@1']);
  expect('worktreeChanges', 'wtcFile:branch:exists:explorer', [...fileOpen, 'revealWorktreeFile@2_reveal@1']);
  expect('worktreeChanges', 'wtcFile:uncommitted:gone:explorer', fileOpen);
  expect('worktreeChanges', 'wtcFile:branch:exists:noexplorer', [...fileOpen, 'showChangesWorktreeInExplorer@2_reveal@1']);
  expect('worktreeChanges', 'wtcGroup:uncommitted', []);
  expect('worktreeChanges', 'wtcFolder', []);
  expect('worktreeChanges', 'wtcNote', []);
  // every entry shows for at least one of these
  for (const e of entries) {
    const view = e.when.match(/view == workflowLens\.(\w+)/)?.[1];
    assert.ok(view && used.has(`${view}:${e.command.replace('workflowLens.', '')}@${e.group}`), `menu entry ${e.command} (${e.when}) shows for none of the context values`);
  }
  // the trees set these context values
  const tasks = read('src/host/tasks.ts');
  assert.ok(tasks.includes("item.contextValue = `task:${t.status === 'running' ? 'running' : 'done'}:${t.kind}`;"));
  assert.ok(tasks.includes("item.contextValue = stopAgentProblem(a) ? 'agent:standalone' : 'agent:standalone:running';"));
  assert.ok(read('src/host/worktreeChangesView.ts').includes("item.contextValue = `wtcFile:${node.group}:${exists ? 'exists' : 'gone'}:${inExplorer ? 'explorer' : 'noexplorer'}`;"));
});
