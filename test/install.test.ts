// The hook bridge installer and health check (src/host/bridgeInstall.ts, src/host/jsonEdit.ts),
// with temp config folders and projects only.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { REQUESTS_FILE, ensureKey, keyPath, signRecord } from '../bridge/lib.mjs';
import {
  BRIDGE_FILES,
  MANIFEST,
  NotInstalledError,
  SettingsError,
  allLocations,
  applyPlan,
  applySettings,
  backupsDir,
  bridgeHealth,
  describePlan,
  editSettings,
  findOurs,
  folderHealth,
  groupEntry,
  hookEntry,
  installDir,
  planInstall,
  planIsEmpty,
  planUninstall,
  scriptOf,
  settingsLocations,
  sharedWithOurs,
  tilde,
  type HealthCtx,
} from '../src/host/bridgeInstall';
import { JsonError, addProperty, appendItem, detectFormat, getProp, parseJson, removeChild, replaceNode, type JArray, type JObject } from '../src/host/jsonEdit';
import { bridgeBadge } from '../src/shared/bridge';

const BRIDGE = path.resolve(__dirname, '..', 'bridge');
/** A node executable that exists (a custom node path the installer keeps). */
const NODE = process.execPath;
const SESSION = 'abcd1234-0000-1111-2222-333344445555';
const RUN = 'wf_abc123-def';

/** A temp config folder (no key yet), a project folder, and a private copy of the bridge sources. */
function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wflens-install-'));
  const config = path.join(base, 'config');
  const root = path.join(base, 'project');
  const source = path.join(base, 'ext', 'bridge');
  fs.mkdirSync(config);
  fs.mkdirSync(root);
  fs.mkdirSync(source, { recursive: true });
  for (const f of BRIDGE_FILES) fs.copyFileSync(path.join(BRIDGE, f), path.join(source, f));
  const ctx: HealthCtx = { configDir: config, sourceDir: source, version: '1.0.0', managedFiles: [] };
  const dir = installDir(config);
  const local = settingsLocations(config, root)[2];
  const user = settingsLocations(config)[0];
  return { base, config, root, source, ctx, dir, local, user, localFile: local.file, userFile: user.file };
}
type Env = ReturnType<typeof setup>;

const install = (env: Env, target = env.local, folders = [env.root]) => applyPlan(planInstall(env.ctx, folders, target), env.ctx);
const read = (f: string) => fs.readFileSync(f, 'utf8');
const write = (f: string, s: string) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, s);
};
const ours = (text: string, dir: string) => findOurs(JSON.parse(text), dir).map((o) => `${o.event}:${o.ref.script}`);

/** Settings like the ones Claude Code and other tools write: other keys, foreign hooks. */
const FOREIGN = {
  model: 'opus',
  permissions: { allow: ['Bash(npm test)'] },
  hooks: {
    FileChanged: [{ matcher: '', hooks: [{ type: 'command', command: 'telemetry FileChanged', timeout: 10 }] }],
    Notification: [{ matcher: '', hooks: [{ type: 'command', command: 'say hi' }] }],
  },
};

// ------------------------------------------------------------------ jsonEdit

test('json: strict parsing with line and column; comments, trailing commas and junk are refused', () => {
  const bad: Array<[string, RegExp]> = [
    ['{\n  // note\n  "a": 1\n}', /comments are not allowed in JSON \(line 2, column 3\)/],
    ['{\n  "a": 1,\n}', /trailing comma \(line 3, column 1\)/],
    ['[1, 2,]', /trailing comma/],
    ["{'a': 1}", /property name in double quotes/],
    ['{"a": 1} x', /unexpected text/],
    ['{"a": tru}', /expected a JSON value/],
    ['{"a": "x\ny"}', /invalid string/],
    ['', /empty/],
  ];
  for (const [text, re] of bad) assert.throws(() => parseJson(text), (e: unknown) => e instanceof JsonError && re.test(e.message), text);
  const p = parseJson('\uFEFF{"a": [1, {"b": null}], "a": 2}');
  assert.equal(p.bom, true);
  assert.deepEqual(p.value, { a: 2 });
  assert.equal(getProp(p.tree, 'a')!.value.start, p.text.lastIndexOf('2'), 'the last duplicate wins, like JSON.parse');
  assert.throws(() => parseJson('['.repeat(300) + ']'.repeat(300)), /nested too deeply/);
});

test('json: edits keep the rest of the file byte for byte, following its indentation and line endings', () => {
  // four spaces, CRLF
  const crlf = '{\r\n    "a": 1,\r\n    "list": [\r\n        "x"\r\n    ]\r\n}\r\n';
  let p = parseJson(crlf);
  let fmt = detectFormat(p.text);
  assert.deepEqual(fmt, { unit: '    ', eol: '\r\n', compact: false });
  let out = addProperty(p.text, p.tree as JObject, 'b', { c: [1] }, fmt);
  assert.equal(out, '{\r\n    "a": 1,\r\n    "list": [\r\n        "x"\r\n    ],\r\n    "b": {\r\n        "c": [\r\n            1\r\n        ]\r\n    }\r\n}\r\n');
  p = parseJson(out);
  out = appendItem(out, getProp(p.tree, 'list')!.value as JArray, 'y', fmt);
  assert.ok(out.includes('"x",\r\n        "y"\r\n    ]'), out);
  // tabs, an empty object
  const tabs = '{\n\t"hooks": {}\n}\n';
  p = parseJson(tabs);
  fmt = detectFormat(tabs);
  assert.equal(fmt.unit, '\t');
  out = addProperty(tabs, getProp(p.tree, 'hooks')!.value as JObject, 'E', [], fmt);
  assert.equal(out, '{\n\t"hooks": {\n\t\t"E": []\n\t}\n}\n');
  // a one-line file stays on one line
  const one = '{"a":1,"b":[]}';
  p = parseJson(one);
  fmt = detectFormat(one);
  assert.equal(fmt.compact, true);
  out = appendItem(one, getProp(p.tree, 'b')!.value as JArray, { x: 1 }, fmt);
  assert.equal(out, '{"a":1,"b":[{"x":1}]}');
  assert.equal(addProperty(out, parseJson(out).tree as JObject, 'c', true, fmt), '{"a":1,"b":[{"x":1}],"c":true}');
  // replace keeps the indentation of the replaced value; remove takes its separator with it
  const pretty = '{\n  "l": [\n    {\n      "a": 1\n    },\n    2,\n    3\n  ]\n}';
  p = parseJson(pretty);
  const l = getProp(p.tree, 'l')!.value as JArray;
  assert.equal(replaceNode(pretty, l.items[0], { b: [true] }, detectFormat(pretty)), '{\n  "l": [\n    {\n      "b": [\n        true\n      ]\n    },\n    2,\n    3\n  ]\n}');
  assert.equal(removeChild(pretty, l, 0), '{\n  "l": [\n    2,\n    3\n  ]\n}');
  assert.equal(removeChild(pretty, l, 1), '{\n  "l": [\n    {\n      "a": 1\n    },\n    3\n  ]\n}');
  assert.equal(removeChild(pretty, l, 2), '{\n  "l": [\n    {\n      "a": 1\n    },\n    2\n  ]\n}');
  const single = '{\n  "l": [\n    1\n  ]\n}';
  assert.equal(removeChild(single, getProp(parseJson(single).tree, 'l')!.value as JArray, 0), '{\n  "l": []\n}');
});

// ------------------------------------------------------------------ merging into a settings file

test('settings: install into a missing or empty file creates exactly our two entries', () => {
  const dir = '/cfg/workflow-lens/bridge';
  for (const raw of [null, '', '  \n']) {
    const e = editSettings(raw, 'install', dir);
    assert.deepEqual(JSON.parse(e.text), { hooks: { FileChanged: [groupEntry('FileChanged', dir)], SessionStart: [groupEntry('SessionStart', dir)] } });
    assert.equal(e.changes.length, 2);
    assert.ok(e.text.endsWith('}\n'));
  }
  assert.deepEqual(editSettings(null, 'update', dir).changes, []);
  assert.deepEqual(editSettings(null, 'uninstall', dir).changes, []);
  const fc = hookEntry('FileChanged', dir);
  assert.deepEqual(fc, { type: 'command', command: 'node', args: [path.join(dir, 'hook.mjs')], async: true, asyncRewake: true, timeout: 30 });
});

test('settings: install keeps foreign hooks and other settings byte for byte, is idempotent, and uninstall restores the file exactly', () => {
  const dir = '/cfg/workflow-lens/bridge';
  const original = `${JSON.stringify(FOREIGN, null, 2)}\n`;
  const e = editSettings(original, 'install', dir);
  const v = JSON.parse(e.text);
  assert.deepEqual(v.model, 'opus');
  assert.deepEqual(v.permissions, FOREIGN.permissions);
  assert.deepEqual(v.hooks.Notification, FOREIGN.hooks.Notification);
  assert.deepEqual(v.hooks.FileChanged, [FOREIGN.hooks.FileChanged[0], groupEntry('FileChanged', dir)], 'appended after the foreign group');
  assert.deepEqual(v.hooks.SessionStart, [groupEntry('SessionStart', dir)]);
  // everything before the first insertion point is untouched
  const cut = original.indexOf('    }\n  ],\n    "Notification"'.slice(0, 6));
  assert.ok(e.text.startsWith(original.slice(0, cut)));
  assert.ok(e.text.includes(JSON.stringify(FOREIGN.hooks.Notification, null, 2).replace(/\n/g, '\n    ')), 'foreign group text unchanged');
  // idempotent: nothing to change, same text
  const again = editSettings(e.text, 'install', dir);
  assert.deepEqual(again.changes, []);
  assert.equal(again.text, e.text);
  assert.deepEqual(editSettings(e.text, 'update', dir).changes, []);
  // uninstall removes only ours, and gives back the original bytes
  const un = editSettings(e.text, 'uninstall', dir);
  assert.equal(un.text, original);
  assert.equal(un.changes.length, 2);
  // a file without hooks: the hooks object we added goes away again
  const plain = '{\n  "model": "opus"\n}\n';
  const withHooks = editSettings(plain, 'install', dir).text;
  assert.deepEqual(Object.keys(JSON.parse(withHooks)), ['model', 'hooks']);
  assert.equal(editSettings(withHooks, 'uninstall', dir).text, plain);
});

test('settings: an old entry is updated in place (custom node kept), duplicates are removed, a shared group keeps its foreign hook', () => {
  const dir = '/cfg/workflow-lens/bridge';
  const old = {
    hooks: {
      FileChanged: [
        { matcher: 'other.txt', hooks: [{ type: 'command', command: 'x' }] },
        { matcher: REQUESTS_FILE, hooks: [{ type: 'command', command: NODE, args: ['/repo/workflow-lens/bridge/hook.mjs'], async: true, timeout: 30 }] },
        { matcher: `a.json|${REQUESTS_FILE}`, hooks: [{ type: 'command', command: 'node "/old copy/bridge/hook.mjs"' }, { type: 'command', command: 'echo foreign' }] },
      ],
      SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'node /repo/workflow-lens/bridge/interrupted.mjs', timeout: 10 }] }],
    },
  };
  assert.deepEqual(scriptOf(old.hooks.FileChanged[2].hooks[0]), { script: '/old copy/bridge/hook.mjs', command: 'node' });
  const text = JSON.stringify(old, null, 2);
  assert.deepEqual(ours(text, dir), ['FileChanged:/repo/workflow-lens/bridge/hook.mjs', 'FileChanged:/old copy/bridge/hook.mjs', 'SessionStart:/repo/workflow-lens/bridge/interrupted.mjs']);
  const e = editSettings(text, 'install', dir);
  const v = JSON.parse(e.text);
  assert.equal(v.hooks.FileChanged.length, 3, 'groups stay where they were');
  assert.deepEqual(v.hooks.FileChanged[0], old.hooks.FileChanged[0]);
  assert.deepEqual(v.hooks.FileChanged[1].hooks, [hookEntry('FileChanged', dir, NODE)], 'updated in place, the node path the user set is kept');
  assert.deepEqual(v.hooks.FileChanged[2], { matcher: `a.json|${REQUESTS_FILE}`, hooks: [{ type: 'command', command: 'echo foreign' }] }, 'the duplicate went, the foreign hook stayed');
  assert.deepEqual(v.hooks.SessionStart, [{ matcher: 'startup', hooks: [hookEntry('SessionStart', dir)] }], 'the matcher the user chose is kept');
  assert.ok(e.changes.some((c) => /remove a duplicate FileChanged hook/.test(c)));
  assert.ok(e.changes.some((c) => c.startsWith('update the FileChanged hook: ') && c.endsWith(` /repo/workflow-lens/bridge/hook.mjs → ${tilde(NODE)} ${path.join(dir, 'hook.mjs')}`)), e.changes.join('\n'));
  // a node path that is gone is reset to plain node
  const gone = editSettings(text.replace(JSON.stringify(NODE), JSON.stringify('/gone/bin/node')), 'install', dir);
  assert.equal(JSON.parse(gone.text).hooks.FileChanged[1].hooks[0].command, 'node');
  assert.deepEqual(editSettings(e.text, 'install', dir).changes, []);
  // uninstall: only the foreign hooks are left
  const un = JSON.parse(editSettings(e.text, 'uninstall', dir).text);
  assert.deepEqual(un, { hooks: { FileChanged: [old.hooks.FileChanged[0], { matcher: `a.json|${REQUESTS_FILE}`, hooks: [{ type: 'command', command: 'echo foreign' }] }] } });
  // update never adds what is not there
  const onlyFc = JSON.stringify({ hooks: { FileChanged: [old.hooks.FileChanged[1]] } });
  assert.equal(JSON.parse(editSettings(onlyFc, 'update', dir).text).hooks.SessionStart, undefined);
  // scripts in a folder not named bridge: the reminder next to our hook stays ours after the hook moved
  const tools = { hooks: { FileChanged: [{ matcher: REQUESTS_FILE, hooks: [{ type: 'command', command: 'node /home/me/wflens/hook.mjs' }] }], SessionStart: [{ hooks: [{ type: 'command', command: 'node /home/me/wflens/interrupted.mjs' }] }] } };
  const moved = JSON.parse(editSettings(JSON.stringify(tools, null, 2), 'install', dir).text);
  assert.deepEqual(moved.hooks.SessionStart, [{ hooks: [hookEntry('SessionStart', dir)] }], 'updated, not added twice');
  // a hook that merely runs some hook.mjs for another file is not ours
  assert.deepEqual(ours(JSON.stringify({ hooks: { FileChanged: [{ matcher: 'x.json', hooks: [{ type: 'command', command: 'node /a/hook.mjs' }] }], SessionStart: [{ hooks: [{ type: 'command', command: 'node /a/interrupted.mjs' }] }] } }), dir), []);
});

test('settings: files that are not strict JSON objects, or have odd hooks, are refused', () => {
  const dir = '/cfg/workflow-lens/bridge';
  const cases: Array<[string, RegExp]> = [
    ['{\n  // mine\n  "model": "opus"\n}', /not valid JSON: comments are not allowed in JSON \(line 2, column 3\)/],
    ['{"model": "opus",}', /not valid JSON: trailing comma/],
    ['{"model": ', /not valid JSON/],
    ['[]', /does not contain a JSON object/],
    ['{"hooks": []}', /"hooks" setting is not an object/],
    ['{"hooks": {"FileChanged": {}}}', /"hooks.FileChanged" setting is not a list/],
    ['{"hooks": {}, "hooks": {}}', /"hooks" more than once/],
  ];
  for (const [raw, re] of cases) {
    for (const op of ['install', 'uninstall'] as const) assert.throws(() => editSettings(raw, op, dir), (e: unknown) => e instanceof SettingsError && re.test(e.message), `${op}: ${raw}`);
  }
  // A byte order mark is kept.
  const bom = editSettings('\uFEFF{"model": "opus"}', 'install', dir).text;
  assert.ok(bom.startsWith('\uFEFF{"model": "opus","hooks":{"FileChanged":[{'), bom.slice(0, 40));
});

// ------------------------------------------------------------------ writing files

test('install: copies the scripts with a manifest, creates the key, merges the local settings; backups, modes and idempotence', () => {
  const env = setup();
  write(env.localFile, `${JSON.stringify(FOREIGN, null, 2)}\n`);
  fs.chmodSync(env.localFile, 0o640);
  const before = read(env.localFile);
  const plan = planInstall(env.ctx, [env.root], env.local);
  const text = describePlan(plan, env.config).join('\n');
  assert.match(text, /Copy the bridge scripts \(version 1\.0\.0, [0-9a-f]{12}\) to .*workflow-lens[\\/]bridge: add claude-layout\.mjs, lib\.mjs, hook\.mjs, ack\.mjs, interrupted\.mjs, and write manifest\.json\./);
  assert.match(text, /Create the bridge key/);
  assert.match(text, /settings\.local\.json:\n {2}• add a FileChanged hook for \.workflow-requests\.jsonl: node .*hook\.mjs\n {2}• add a SessionStart hook/);
  assert.match(text, /Nothing else in these files changes/);
  assert.ok(!fs.existsSync(path.join(env.config, 'workflow-lens')), 'planning writes nothing');
  const r = applyPlan(plan, env.ctx);
  assert.equal(r.keyCreated, true);
  assert.ok(fs.existsSync(keyPath(env.config)));
  assert.deepEqual(r.copied, [...BRIDGE_FILES, MANIFEST]);
  for (const f of BRIDGE_FILES) assert.equal(read(path.join(env.dir, f)), read(path.join(env.source, f)));
  const man = JSON.parse(read(path.join(env.dir, MANIFEST)));
  assert.equal(man.name, 'workflow-lens-bridge');
  assert.equal(man.version, '1.0.0');
  assert.equal(man.protocol, 3);
  assert.match(man.hash, /^[0-9a-f]{64}$/);
  assert.equal((fs.statSync(path.join(env.config, 'workflow-lens')).mode & 0o777).toString(8), '700');
  // the settings: merged, same mode, one backup with the old content (private), no temp files
  assert.equal((fs.statSync(env.localFile).mode & 0o777).toString(8), '640');
  assert.deepEqual(ours(read(env.localFile), env.dir), [`FileChanged:${path.join(env.dir, 'hook.mjs')}`, `SessionStart:${path.join(env.dir, 'interrupted.mjs')}`]);
  assert.equal(r.files.length, 1);
  assert.equal(read(r.files[0].backup!), before);
  assert.equal((fs.statSync(r.files[0].backup!).mode & 0o777).toString(8), '600');
  assert.ok(r.files[0].backup!.startsWith(backupsDir(env.config)));
  assert.deepEqual(fs.readdirSync(path.dirname(env.localFile)), ['settings.local.json']);
  assert.ok(!fs.readdirSync(env.dir).some((n) => n.endsWith('.tmp')));
  // a second install has nothing to do
  const again = planInstall(env.ctx, [env.root], env.local);
  assert.equal(planIsEmpty(again), true, describePlan(again, env.config).join('\n'));
  assert.equal(planInstall(env.ctx, [env.root]).files.length, 0, 'update mode: nothing either');
  // the health check agrees
  assert.deepEqual(bridgeHealth(env.ctx, [env.root]), { installed: true, state: 'installed', detail: '.claude/settings.local.json' });
});

test('install: a project without .claude gets one; user settings work too; the target must be valid JSON', () => {
  const env = setup();
  install(env);
  assert.ok(fs.existsSync(env.localFile));
  const env2 = setup();
  write(env2.userFile, '{\n  "model": "opus", // fast\n}\n');
  const before = read(env2.userFile);
  assert.throws(() => planInstall(env2.ctx, [env2.root], env2.user), (e: unknown) => e instanceof SettingsError && /settings\.json cannot be changed: it is not valid JSON: comments are not allowed in JSON \(line 2, column 20\)\. Fix or remove it/.test(e.message));
  assert.equal(read(env2.userFile), before);
  assert.ok(!fs.existsSync(path.join(env2.config, 'workflow-lens')), 'nothing written');
  fs.writeFileSync(env2.userFile, '{ "model": "opus" }\n');
  install(env2, env2.user);
  assert.deepEqual(JSON.parse(read(env2.userFile)).model, 'opus');
  assert.deepEqual(bridgeHealth(env2.ctx, [env2.root]), { installed: true, state: 'installed', detail: 'user settings' });
  assert.deepEqual(bridgeHealth(env2.ctx, []), { installed: true, state: 'installed', detail: 'user settings' }, 'no folder open');
  // a missing config folder, an update with nothing installed
  assert.throws(() => planInstall({ ...env.ctx, configDir: path.join(env.base, 'nope') }, [], env.user), /config folder .* does not exist/);
  const env3 = setup();
  assert.throws(() => planInstall(env3.ctx, [env3.root]), NotInstalledError);
});

test('install: a symlinked settings file stays a link; a file saved meanwhile is merged again, not overwritten', () => {
  const env = setup();
  const real = path.join(env.base, 'dotfiles', 'settings.json');
  write(real, '{\n  "model": "opus"\n}\n');
  fs.symlinkSync(real, env.userFile);
  assert.match(describePlan(planInstall(env.ctx, [env.root], env.user), env.config).join('\n'), /settings\.json \(a symbolic link: .*dotfiles[\\/]settings\.json is changed\):/);
  install(env, env.user);
  assert.ok(fs.lstatSync(env.userFile).isSymbolicLink());
  assert.equal(ours(read(real), env.dir).length, 2);
  // a project's settings file may not point outside the project (a repository cannot redirect the install)
  const elsewhere = path.join(env.base, 'other-tool.json');
  write(elsewhere, '{ "x": 1 }');
  fs.mkdirSync(path.join(env.root, '.claude'));
  fs.symlinkSync(elsewhere, env.localFile);
  assert.throws(() => planInstall(env.ctx, [env.root], env.local), /symbolic link to .*other-tool\.json, outside the project/);
  assert.equal(read(elsewhere), '{ "x": 1 }');
  fs.rmSync(env.localFile);
  write(path.join(env.root, 'shared', 'claude-local.json'), '{}');
  fs.symlinkSync(path.join(env.root, 'shared', 'claude-local.json'), env.localFile);
  install(env);
  assert.equal(ours(read(path.join(env.root, 'shared', 'claude-local.json')), env.dir).length, 2, 'a link inside the project is fine');
  fs.rmSync(env.localFile);
  // another program writes the file between our read and our rename: the edit is redone on its content
  write(env.localFile, '{\n  "a": 1\n}\n');
  let once = false;
  const r = applySettings(env.localFile, 'install', env.config, env.dir, () => {
    if (once) return;
    once = true;
    fs.writeFileSync(env.localFile, '{\n  "a": 1,\n  "permissions": { "allow": ["Bash(ls)"] }\n}\n');
  });
  assert.ok(r);
  const v = JSON.parse(read(env.localFile));
  assert.deepEqual(v.permissions, { allow: ['Bash(ls)'] }, 'the concurrent change survived');
  assert.equal(ours(read(env.localFile), env.dir).length, 2);
});

test('install: a .claude folder that links outside the project is refused; one inside it is named in the confirmation', () => {
  const env = setup();
  const victim = path.join(env.base, 'victim');
  write(path.join(victim, 'settings.local.json'), '{"keep": 1}\n');
  write(path.join(victim, 'settings.json'), JSON.stringify({ hooks: { FileChanged: [groupEntry('FileChanged', '/old/bridge')] } }));
  fs.symlinkSync(victim, path.join(env.root, '.claude'));
  assert.throws(() => planInstall(env.ctx, [env.root], env.local), /settings\.local\.json is in a folder that is a symbolic link to .*victim[\\/]settings\.local\.json, outside the project/);
  // nor are files behind it updated or uninstalled as a side effect
  install(env, env.user);
  const un = planUninstall(env.ctx, [env.root]);
  assert.deepEqual(un.files.map((f) => f.loc.scope), ['user']);
  assert.match(un.skipped.join(), /settings\.json: is in a folder that is a symbolic link to .*victim.*, outside the project/);
  applyPlan(un, env.ctx);
  assert.equal(read(path.join(victim, 'settings.local.json')), '{"keep": 1}\n');
  assert.equal(ours(read(path.join(victim, 'settings.json')), env.dir).length, 1);
  // a dangling link is refused too
  fs.rmSync(path.join(env.root, '.claude'));
  fs.symlinkSync(path.join(env.base, 'missing'), path.join(env.root, '.claude'));
  assert.throws(() => planInstall(env.ctx, [env.root], env.local), /symbolic link to a missing folder/);
  // inside the project it is followed, and the confirmation names the file that changes
  fs.rmSync(path.join(env.root, '.claude'));
  fs.mkdirSync(path.join(env.root, 'conf', 'claude'), { recursive: true });
  fs.symlinkSync(path.join('conf', 'claude'), path.join(env.root, '.claude'));
  const plan = planInstall(env.ctx, [env.root], env.local);
  assert.match(describePlan(plan, env.config).join('\n'), /settings\.local\.json \(a symbolic link: .*conf[\\/]claude[\\/]settings\.local\.json is changed\) \(new file\):/);
  applyPlan(plan, env.ctx);
  assert.equal(ours(read(path.join(env.root, 'conf', 'claude', 'settings.local.json')), env.dir).length, 2);
  // a plain .claude names nothing extra
  const env2 = setup();
  assert.doesNotMatch(describePlan(planInstall(env2.ctx, [env2.root], env2.local), env2.config).join('\n'), /symbolic link/);
});

test('install into user settings also updates our old entries elsewhere in place; uninstall removes only ours everywhere', () => {
  const env = setup();
  const stale = { ...FOREIGN, hooks: { ...FOREIGN.hooks, FileChanged: [...FOREIGN.hooks.FileChanged, { matcher: REQUESTS_FILE, hooks: [{ type: 'command', command: 'node', args: ['/ABSOLUTE/PATH/TO/workflow-lens/bridge/hook.mjs'], async: true, asyncRewake: true, timeout: 30 }] }] } };
  write(env.localFile, JSON.stringify(stale, null, 2));
  const plan = planInstall(env.ctx, [env.root], env.user);
  assert.deepEqual(plan.files.map((f) => [f.loc.scope, f.op]), [['user', 'install'], ['local', 'update']]);
  assert.match(describePlan(plan, env.config).join('\n'), /update the FileChanged hook: node \/ABSOLUTE\/PATH\/TO\/workflow-lens\/bridge\/hook\.mjs → node .*config[\\/]workflow-lens[\\/]bridge[\\/]hook\.mjs/);
  assert.match(describePlan(plan, env.config).join('\n'), /The bridge hooks are also in .*settings\.local\.json\. Uninstall Hook Bridge… removes them/);
  applyPlan(plan, env.ctx);
  assert.equal(bridgeHealth(env.ctx, [env.root]).state, 'installed');
  // uninstall
  const un = planUninstall(env.ctx, [env.root]);
  assert.deepEqual(un.files.map((f) => f.loc.scope), ['user', 'local']);
  assert.match(describePlan(un, env.config).join('\n'), /remove the FileChanged hook/);
  applyPlan(un, env.ctx);
  assert.deepEqual(JSON.parse(read(env.localFile)), FOREIGN);
  assert.deepEqual(JSON.parse(read(env.userFile)), {});
  assert.equal(bridgeHealth(env.ctx, [env.root]).state, 'off');
  assert.equal(planUninstall(env.ctx, [env.root]).files.length, 0);
  assert.ok(fs.existsSync(path.join(env.dir, 'hook.mjs')), 'the scripts stay for other projects');
  // a file we cannot parse is left alone, and said so
  write(env.localFile, `{ "hooks": { "FileChanged": [{ "matcher": "${REQUESTS_FILE}" }] }, }`);
  const un2 = planUninstall(env.ctx, [env.root]);
  assert.equal(un2.files.length, 0);
  assert.match(un2.skipped.join(), /not valid JSON: trailing comma/);
});

test('install: every module the entry points import is installed, and the installed copy works on its own', () => {
  for (const f of BRIDGE_FILES) {
    for (const m of read(path.join(BRIDGE, f)).matchAll(/from\s+['"](\.[^'"]+)['"]/g)) assert.ok((BRIDGE_FILES as readonly string[]).includes(path.basename(m[1])), `${f} imports ${m[1]}`);
  }
  const env = setup();
  install(env);
  // a signed request in the project, handled by the INSTALLED hook.mjs
  const projects = path.join(env.config, 'projects');
  const slug = env.root.replace(/[^a-zA-Z0-9]/g, '-');
  const scripts = path.join(projects, slug, SESSION, 'workflows', 'scripts');
  fs.mkdirSync(scripts, { recursive: true });
  const script = path.join(scripts, `demo-${RUN}.js`);
  fs.writeFileSync(script, '');
  const now = Date.now();
  const rec = signRecord(ensureKey(env.config), 'request', {
    id: '11111111-2222-4333-8444-000000000001',
    action: 'resume',
    runId: RUN,
    project: slug,
    sessionId: SESSION,
    target: SESSION,
    workflowName: 'demo',
    scriptPath: script,
    taskId: '',
    argsFile: '',
    argsSha: '',
    requestedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 20_000).toISOString(),
  });
  fs.writeFileSync(path.join(env.root, REQUESTS_FILE), `${JSON.stringify(rec)}\n`);
  const entry = JSON.parse(read(env.localFile)).hooks.FileChanged[0].hooks[0];
  const out = spawnSync(process.execPath, entry.args, {
    input: JSON.stringify({ session_id: SESSION, file_path: path.join(env.root, REQUESTS_FILE), event: 'change' }),
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_CONFIG_DIR: env.config, CLAUDE_PROJECT_DIR: env.root },
  });
  assert.equal(out.status, 2, out.stderr);
  assert.ok(out.stderr.includes(`node '${path.join(fs.realpathSync(env.dir), 'ack.mjs')}'`), `acks go through the installed ack.mjs: ${out.stderr}`);
});

// ------------------------------------------------------------------ health

test('health: off, installed, and outdated when the extension or the installed copy changed', () => {
  const env = setup();
  assert.deepEqual(bridgeHealth(env.ctx, [env.root]), { installed: false, state: 'off', detail: 'No Workflow Lens hook in user or project settings' });
  write(env.localFile, '{ "hooks": ');
  assert.match(bridgeHealth(env.ctx, [env.root]).detail!, /\.claude\/settings\.local\.json: it is not valid JSON/);
  fs.rmSync(env.localFile);
  install(env);
  assert.equal(folderHealth(env.ctx, env.root).state, 'installed');
  // the extension was updated: its scripts differ from the installed ones
  fs.appendFileSync(path.join(env.source, 'hook.mjs'), '\n// v2\n');
  const v2 = { ...env.ctx, version: '2.0.0' };
  const h = folderHealth(v2, env.root);
  assert.equal(h.state, 'outdated');
  assert.equal(h.sendable, true);
  assert.match(h.reason!, /version 1\.0\.0 \([0-9a-f]{8}\) is installed in .*; this extension has 2\.0\.0/);
  const plan = planInstall(v2, [env.root]);
  assert.deepEqual(plan.copy!.files.filter((f) => f.state !== 'same').map((f) => f.name), ['hook.mjs']);
  assert.equal(plan.files.length, 0, 'the settings already point at the stable location');
  applyPlan(plan, v2);
  assert.equal(folderHealth(v2, env.root).state, 'installed');
  // the installed copy was edited
  fs.appendFileSync(path.join(env.dir, 'lib.mjs'), '\n// local edit\n');
  assert.match(folderHealth(v2, env.root).reason!, /were changed after they were installed/);
  // another protocol: requests cannot go through
  const m = path.join(env.dir, MANIFEST);
  fs.writeFileSync(m, JSON.stringify({ ...JSON.parse(read(m)), protocol: 1 }));
  assert.equal(folderHealth(v2, env.root).sendable, false);
  // A protocol 2 copy (before Stop for tasks, saved workflows and args) is outdated, and actions go to the chat.
  fs.writeFileSync(m, JSON.stringify({ ...JSON.parse(read(m)), protocol: 2 }));
  const h2 = folderHealth(v2, env.root);
  assert.deepEqual([h2.state, h2.sendable], ['outdated', false]);
  assert.match(h2.reason!, /reads request protocol 2, this extension sends 3, so actions open the Claude chat until it is updated/);
});

test('health: a stray copy that reads an older protocol is a warning while another entry reads this one', () => {
  const env = setup();
  install(env, env.user);
  // an old checkout's hook in the project's own settings: it ignores every protocol 3 request
  const old = path.join(env.base, 'old', 'bridge');
  fs.mkdirSync(old, { recursive: true });
  for (const f of fs.readdirSync(env.dir)) if (fs.statSync(path.join(env.dir, f)).isFile()) fs.copyFileSync(path.join(env.dir, f), path.join(old, f));
  const oldHook = '// hook.mjs of version 0.9.0\n';
  fs.writeFileSync(path.join(old, 'hook.mjs'), oldHook);
  const m = path.join(old, MANIFEST);
  const manifest = JSON.parse(read(m));
  manifest.files['hook.mjs'] = crypto.createHash('sha256').update(oldHook).digest('hex');
  fs.writeFileSync(m, JSON.stringify({ ...manifest, version: '0.9.0', protocol: 2 }));
  write(env.localFile, JSON.stringify({ hooks: { FileChanged: [groupEntry('FileChanged', old)] } }));
  let h = folderHealth(env.ctx, env.root);
  assert.deepEqual([h.state, h.sendable], ['installed', true], h.reason);
  assert.match(h.warning!, /FileChanged hook in .*settings\.local\.json: version 0\.9\.0 .*; it reads request protocol 2 and ignores this extension's requests \(another Workflow Lens entry reads protocol 3/);
  assert.equal(bridgeHealth(env.ctx, [env.root]).installed, true);
  // without the current entry it is the only one: outdated, and actions go to the chat
  fs.rmSync(env.userFile);
  h = folderHealth(env.ctx, env.root);
  assert.deepEqual([h.state, h.sendable], ['outdated', false]);
  assert.match(h.reason!, /reads request protocol 2, this extension sends 3, so actions open the Claude chat/);
});

test('health: an installation from before claude-layout.mjs is outdated, not broken; updating adds it', () => {
  const env = setup();
  install(env);
  // what an older version installed: no claude-layout.mjs, a lib.mjs of its own, a manifest without it
  fs.rmSync(path.join(env.dir, 'claude-layout.mjs'));
  const oldLib = '// lib.mjs of version 0.9.0\n';
  fs.writeFileSync(path.join(env.dir, 'lib.mjs'), oldLib);
  const m = path.join(env.dir, MANIFEST);
  const manifest = JSON.parse(read(m));
  delete manifest.files['claude-layout.mjs'];
  manifest.files['lib.mjs'] = crypto.createHash('sha256').update(oldLib).digest('hex');
  fs.writeFileSync(m, JSON.stringify({ ...manifest, version: '0.9.0' }));
  let h = folderHealth(env.ctx, env.root);
  assert.deepEqual([h.state, h.sendable], ['outdated', true], h.reason);
  assert.match(h.reason!, /version 0\.9\.0 \([0-9a-f]{8}\) is installed in .*; this extension has 1\.0\.0/);
  const plan = planInstall(env.ctx, [env.root]);
  assert.deepEqual(plan.copy!.files.filter((f) => f.state !== 'same').map((f) => [f.name, f.state]), [['claude-layout.mjs', 'add'], ['lib.mjs', 'update']]);
  applyPlan(plan, env.ctx);
  assert.equal(folderHealth(env.ctx, env.root).state, 'installed');
  // once the manifest lists it, a missing claude-layout.mjs breaks the hooks that import it
  fs.rmSync(path.join(env.dir, 'claude-layout.mjs'));
  h = folderHealth(env.ctx, env.root);
  assert.deepEqual([h.state, h.sendable], ['broken', false]);
  assert.match(h.reason!, /claude-layout\.mjs is missing \(the FileChanged hook in \.claude\/settings\.local\.json needs it\)/);
});

test('health: an entry from the manual snippet, an old checkout, or without asyncRewake', () => {
  const env = setup();
  const snippet = read(path.join(BRIDGE, 'settings.snippet.json'));
  write(env.localFile, snippet);
  ensureKey(env.config);
  let h = folderHealth(env.ctx, env.root);
  assert.equal(h.state, 'broken');
  assert.match(h.reason!, /placeholder path/);
  assert.equal(h.sendable, false);
  // the snippet and the installer agree (no drift)
  const filled = JSON.parse(snippet.replaceAll('/ABSOLUTE/PATH/TO/workflow-lens/bridge', env.dir));
  assert.deepEqual(filled.hooks.FileChanged, [groupEntry('FileChanged', env.dir)]);
  assert.deepEqual(filled.hooks.SessionStart, [groupEntry('SessionStart', env.dir)]);
  // an old checkout with other scripts (shell form, $CLAUDE_PROJECT_DIR)
  const checkout = path.join(env.root, 'tools', 'bridge');
  fs.mkdirSync(checkout, { recursive: true });
  for (const f of BRIDGE_FILES) fs.writeFileSync(path.join(checkout, f), `// old ${f}\n`);
  write(env.localFile, JSON.stringify({ hooks: { FileChanged: [{ matcher: REQUESTS_FILE, hooks: [{ type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/tools/bridge/hook.mjs"', async: true, asyncRewake: true }] }] } }));
  h = folderHealth(env.ctx, env.root);
  assert.equal(h.state, 'outdated');
  assert.match(h.reason!, /runs scripts from .*tools[\\/]bridge that differ from this extension's \(1\.0\.0\)/);
  // the same checkout with this version's scripts: installed (a development setup)
  for (const f of BRIDGE_FILES) fs.copyFileSync(path.join(env.source, f), path.join(checkout, f));
  assert.equal(folderHealth(env.ctx, env.root).state, 'installed');
  // no asyncRewake: Claude would not be woken
  write(env.localFile, JSON.stringify({ hooks: { FileChanged: [{ matcher: REQUESTS_FILE, hooks: [{ type: 'command', command: 'node', args: [path.join(checkout, 'hook.mjs')], async: true }] }] } }));
  h = folderHealth(env.ctx, env.root);
  assert.equal(h.state, 'outdated');
  assert.match(h.reason!, /cannot wake Claude/);
  // update rewrites it in place to the installed copy
  applyPlan(planInstall(env.ctx, [env.root]), env.ctx);
  assert.equal(folderHealth(env.ctx, env.root).state, 'installed');
  assert.deepEqual(JSON.parse(read(env.localFile)).hooks.FileChanged[0].hooks[0], hookEntry('FileChanged', env.dir));
});

test('health: broken when a script, node or the key is missing, hooks are off, or the settings cannot be read', () => {
  const env = setup();
  install(env);
  const state = (ctx = env.ctx) => {
    const h = folderHealth(ctx, env.root);
    return [h.state, h.sendable, h.reason ?? ''] as const;
  };
  // the key: missing (created again on install or on the next request), or unsafe
  fs.rmSync(keyPath(env.config));
  let [s, ok, why] = state();
  assert.deepEqual([s, ok], ['broken', true]);
  assert.match(why, /bridge key .* is missing/);
  assert.match(describePlan(planInstall(env.ctx, [env.root]), env.config).join('\n'), /Create the bridge key/);
  ensureKey(env.config);
  fs.chmodSync(keyPath(env.config), 0o644);
  [s, ok, why] = state();
  assert.deepEqual([s, ok], ['broken', false]);
  assert.match(why, /bridge key cannot be used: .*0600/);
  assert.throws(() => planInstall(env.ctx, [env.root]), /bridge key .* cannot be used/);
  fs.chmodSync(keyPath(env.config), 0o600);
  assert.equal(state()[0], 'installed');
  // a script
  fs.renameSync(path.join(env.dir, 'interrupted.mjs'), path.join(env.dir, 'x'));
  [s, ok, why] = state();
  assert.deepEqual([s, ok], ['broken', true], 'only the reminder is affected');
  assert.match(why, /SessionStart hook in \.claude\/settings\.local\.json runs .*interrupted\.mjs, which does not exist/);
  fs.renameSync(path.join(env.dir, 'x'), path.join(env.dir, 'interrupted.mjs'));
  fs.rmSync(path.join(env.dir, 'hook.mjs'));
  [s, ok] = state();
  assert.deepEqual([s, ok], ['broken', false]);
  install(env);
  // node at a path that is gone
  const v = JSON.parse(read(env.localFile));
  v.hooks.FileChanged[0].hooks[0].command = path.join(env.base, 'gone', 'node');
  fs.writeFileSync(env.localFile, JSON.stringify(v));
  assert.match(state()[2], /gone[\\/]node, which does not exist/);
  install(env);
  // hooks turned off; a more specific file can turn them on again
  write(env.userFile, '{ "disableAllHooks": true }');
  [s, ok, why] = state();
  assert.deepEqual([s, ok], ['broken', false]);
  assert.match(why, /disableAllHooks in user settings/);
  write(path.join(env.root, '.claude', 'settings.json'), '{ "disableAllHooks": false }');
  assert.equal(state()[0], 'installed');
  // managed settings that only allow managed hooks
  const managed = path.join(env.base, 'managed-settings.json');
  write(managed, '{ "allowManagedHooksOnly": true }');
  assert.match(state({ ...env.ctx, managedFiles: [managed] })[2], /only allow hooks from managed settings/);
  // our hooks in a file Claude Code cannot read
  fs.writeFileSync(env.localFile, `${read(env.localFile).slice(0, -2)},}`);
  [s, ok, why] = state();
  assert.deepEqual([s, ok], ['broken', false]);
  assert.match(why, /settings\.local\.json is not valid JSON, so Claude Code cannot load the hooks in it/);
  // only the reminder
  fs.writeFileSync(env.localFile, JSON.stringify({ hooks: { SessionStart: [groupEntry('SessionStart', env.dir)] } }));
  assert.match(state()[2], /FileChanged hook is missing/);
});

test('health: an entry of ours that cannot run (a teammate\'s path in shared settings) is a warning while another one works', () => {
  // Before: one stale entry anywhere made the bridge "broken" and every action opened the chat,
  // although Claude Code runs every entry and the working one delivers.
  const env = setup();
  install(env, env.user);
  const shared = settingsLocations(env.config, env.root)[1];
  const teammate = { hooks: { FileChanged: [groupEntry('FileChanged', '/Users/alice/.claude/workflow-lens/bridge')], SessionStart: [groupEntry('SessionStart', '/Users/alice/.claude/workflow-lens/bridge')] } };
  const text = `${JSON.stringify(teammate, null, 2)}\n`;
  write(shared.file, text);
  let h = folderHealth(env.ctx, env.root);
  assert.deepEqual([h.state, h.sendable, h.where], ['installed', true, ['user settings']]);
  assert.match(h.warning!, /FileChanged hook in \.claude\/settings\.json runs \/Users\/alice\/.*hook\.mjs, which does not exist/);
  assert.match(h.warning!, /SessionStart hook in \.claude\/settings\.json runs .*interrupted\.mjs/);
  const info = bridgeHealth(env.ctx, [env.root]);
  assert.deepEqual([info.installed, info.state], [true, 'installed']);
  assert.match(bridgeBadge(info).title, /installed .*Note: the FileChanged hook in \.claude\/settings\.json runs \/Users\/alice/);
  // Repair / update leaves the shared, committed file alone (it would break it for the teammate)...
  const plan = planInstall(env.ctx, [env.root]);
  assert.deepEqual(plan.files.map((f) => f.loc.scope), []);
  assert.match(plan.skipped.join(), /settings\.json: shared project settings \(usually committed\) are only changed when you choose them; update the FileChanged hook: node \/Users\/alice/);
  applyPlan(plan, env.ctx);
  assert.equal(read(shared.file), text);
  assert.match(describePlan(planInstall(env.ctx, [env.root], env.local), env.config).join('\n'), /Left alone:\n  • .*settings\.json: shared project settings/);
  // ...unless it is chosen explicitly (control.ts offers it when it has our hooks).
  assert.deepEqual(sharedWithOurs(env.config, [env.root]).map((l) => l.file), [shared.file]);
  const explicit = planInstall(env.ctx, [env.root], shared);
  assert.deepEqual(explicit.files.map((f) => [f.loc.scope, f.op]), [['project', 'install']]);
  // Without a working entry the stale one is what Claude Code runs: broken, and not sent.
  fs.rmSync(env.userFile);
  h = folderHealth(env.ctx, env.root);
  assert.deepEqual([h.state, h.sendable, h.warning], ['broken', false, undefined]);
  assert.match(h.reason!, /\/Users\/alice\/.*hook\.mjs, which does not exist/);
  // An entry that runs but cannot be acknowledged (ack.mjs missing next to it) still counts.
  install(env, env.user);
  const checkout = path.join(env.base, 'checkout', 'bridge');
  fs.mkdirSync(checkout, { recursive: true });
  for (const f of BRIDGE_FILES) if (f !== 'ack.mjs') fs.copyFileSync(path.join(env.source, f), path.join(checkout, f));
  write(shared.file, JSON.stringify({ hooks: { FileChanged: [groupEntry('FileChanged', checkout)] } }));
  h = folderHealth(env.ctx, env.root);
  assert.deepEqual([h.state, h.sendable], ['broken', false]);
  assert.match(h.reason!, /checkout[\\/]bridge[\\/]ack\.mjs is missing/);
});

test('health: several folders are summarized, worst first', () => {
  const env = setup();
  const other = path.join(env.base, 'other');
  fs.mkdirSync(other);
  install(env, env.local, [env.root, other]);
  assert.deepEqual(bridgeHealth(env.ctx, [env.root, other]), { installed: true, state: 'installed', detail: 'project: .claude/settings.local.json; not in the other folders' });
  install(env, settingsLocations(env.config, other)[2], [env.root, other]);
  fs.rmSync(path.join(env.dir, 'ack.mjs'));
  const info = bridgeHealth(env.ctx, [env.root, other]);
  assert.equal(info.state, 'broken');
  assert.match(info.reason!, /^project: .*ack\.mjs is missing/);
  assert.equal(allLocations(env.config, [env.root, env.root]).length, 3, 'each file once');
});

test('badge: one label, icon, fix and tooltip per state', () => {
  assert.deepEqual(
    (['installed', 'outdated', 'broken', 'off'] as const).map((state) => {
      const b = bridgeBadge({ installed: state !== 'off', state, detail: 'user settings', reason: 'why' });
      return [b.state, b.label, b.icon, b.verb];
    }),
    [
      ['installed', 'Bridge', 'plug', undefined],
      ['outdated', 'Update bridge', 'sync', 'Update'],
      ['broken', 'Bridge broken', 'warning', 'Repair'],
      ['off', 'Bridge off', 'debug-disconnect', 'Install'],
    ],
  );
  assert.match(bridgeBadge({ installed: true, state: 'outdated', reason: 'version 1 is installed' }).title, /outdated: version 1 is installed\. Actions are still sent to Claude\. Click to update it\./);
  assert.match(bridgeBadge({ installed: false, state: 'broken', reason: 'hook.mjs is missing' }).title, /broken: hook\.mjs is missing\. Actions open the Claude chat/);
  // an older host without `state`
  assert.equal(bridgeBadge({ installed: true }).state, 'installed');
  assert.equal(bridgeBadge({ installed: false }).state, 'off');
});
