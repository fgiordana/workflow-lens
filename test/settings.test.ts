import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import {
  SCHEMA_FILE,
  claudeCodeExtensionDirs,
  contextFlags,
  countHooks,
  displayValue,
  dropinId,
  envValueOf,
  findSchemaFile,
  flattenSettings,
  isSensitiveKey,
  lineOf,
  loadSchema,
  looksSecret,
  mergeSettings,
  readSettingsFile,
  readSettingsSources,
  redactText,
  schemaAt,
  scopeRestriction,
  settingLine,
  settingsEntries,
  settingsView,
  validateSettings,
} from '../src/data/settings';
import type { SettingEntry } from '../src/shared/context';

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wflens-settings-')));
const write = (p: string, text: string) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
};
const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;
const entry = (entries: SettingEntry[], key: string) => {
  const e = entries.find((x) => x.path.join('.') === key);
  assert.ok(e, `expected ${key} in ${entries.map((x) => x.path.join('.')).join(', ')}`);
  return e!;
};

/** A schema in the shape of the one the Claude Code extension ships (a small subset). */
const SCHEMA = {
  type: 'object',
  additionalProperties: {},
  properties: {
    model: { type: 'string', description: 'Override the default model.' },
    cleanupPeriodDays: { type: 'integer', minimum: 0, description: 'Days to keep transcripts.' },
    permissions: {
      type: 'object',
      description: 'Tool permissions.',
      properties: {
        allow: { type: 'array', items: { type: 'string' }, description: 'Allowed tools.' },
        deny: { type: 'array', items: { type: 'string' } },
        defaultMode: { type: 'string', enum: ['default', 'acceptEdits', 'plan'] },
        additionalDirectories: { type: 'array', items: { type: 'string' } },
      },
      additionalProperties: false,
    },
    env: { type: 'object', additionalProperties: { type: 'string' }, description: 'Environment variables.' },
    hooks: { type: 'object', description: 'Hooks.' },
    enabledPlugins: { type: 'object', additionalProperties: { anyOf: [{ type: 'boolean' }, { type: 'array', items: { type: 'string' } }] } },
    statusLine: { type: 'object', properties: { type: { const: 'command' }, command: { type: 'string' } }, required: ['type', 'command'] },
    forceLoginMethod: { type: 'string', description: 'Only honored from managed settings.' },
    autoMemoryDirectory: { type: 'string', description: 'Custom memory folder. Ignored in project settings.' },
  },
};

function folders() {
  const t = tmp();
  const configDir = path.join(t, 'cfg');
  const folder = path.join(t, 'repo');
  const managedDir = path.join(t, 'managed');
  fs.mkdirSync(folder, { recursive: true });
  return { t, configDir, folder, managedDir };
}

// ---------------------------------------------------------------- files

test('readSettingsFile reports syntax errors with their line, and requires an object', () => {
  const t = tmp();
  write(path.join(t, 'bad.json'), '{\n  "model": "x",\n  "oops"\n}\n');
  const bad = readSettingsFile(path.join(t, 'bad.json'), 'user', 'user', 'User');
  assert.equal(bad.exists, true);
  assert.equal(bad.value, undefined);
  assert.match(bad.error!, /Invalid JSON/);
  assert.equal(bad.errorLine, 4, 'where the parser stopped: the } after "oops"');
  write(path.join(t, 'bom.json'), '﻿{\n\n  "a": 1,\n}');
  assert.equal(readSettingsFile(path.join(t, 'bom.json'), 'user', 'user', 'User').errorLine, 4);
  write(path.join(t, 'arr.json'), '[1]');
  assert.match(readSettingsFile(path.join(t, 'arr.json'), 'user', 'user', 'User').error!, /object/);
  write(path.join(t, 'empty.json'), '  \n');
  assert.deepEqual(readSettingsFile(path.join(t, 'empty.json'), 'user', 'user', 'User').value, {});
  const none = readSettingsFile(path.join(t, 'none.json'), 'user', 'user', 'User');
  assert.deepEqual([none.exists, none.value, none.error], [false, undefined, undefined]);
  fs.mkdirSync(path.join(t, 'dir.json'));
  assert.match(readSettingsFile(path.join(t, 'dir.json'), 'user', 'user', 'User').error!, /regular file/);
});

test('readSettingsSources orders user, project, local, managed file, drop-ins by name, MDM', () => {
  const x = folders();
  write(path.join(x.configDir, 'settings.json'), json({ model: 'user' }));
  write(path.join(x.folder, '.claude', 'settings.json'), json({ model: 'project' }));
  write(path.join(x.folder, '.claude', 'settings.local.json'), json({ model: 'local' }));
  write(path.join(x.managedDir, 'managed-settings.json'), json({ model: 'managed' }));
  write(path.join(x.managedDir, 'managed-settings.d', '20-b.json'), json({ model: 'b' }));
  write(path.join(x.managedDir, 'managed-settings.d', '10-a.json'), json({ model: 'a' }));
  write(path.join(x.managedDir, 'managed-settings.d', 'notes.txt'), 'x');
  const s = readSettingsSources(x);
  assert.deepEqual(
    s.map((v) => [v.id, v.scope, v.active]),
    [
      ['user', 'user', true],
      ['project', 'project', true],
      ['local', 'local', true],
      ['managed', 'managed', true],
      [dropinId('10-a.json'), 'managed', true],
      [dropinId('20-b.json'), 'managed', true],
    ],
  );
  assert.equal(path.basename(s[4].path), '10-a.json');
  assert.match(s[4].id, /^dropin-[0-9a-f]{12}$/);
  // Ids come from the file name, so adding a drop-in does not shift the others.
  write(path.join(x.managedDir, 'managed-settings.d', '05-first.json'), json({ model: 'first' }));
  const more = readSettingsSources(x);
  assert.equal(more.find((v) => path.basename(v.path) === '10-a.json')?.id, dropinId('10-a.json'));
  assert.equal(more.find((v) => path.basename(v.path) === '05-first.json')?.id, dropinId('05-first.json'));
  fs.rmSync(path.join(x.managedDir, 'managed-settings.d', '05-first.json'));
  assert.equal(mergeSettings(s.filter((v) => v.active).map((v) => v.value)).model, 'b', 'the last drop-in wins');
  // MDM first-wins (default): the file tier is not used.
  const mdm = readSettingsSources({ ...x, mdm: [{ path: '/Library/Managed Preferences/com.anthropic.claudecode.plist', value: { model: 'mdm' } }] });
  assert.deepEqual(
    mdm.filter((v) => v.scope === 'managed').map((v) => [v.id, v.active]),
    [
      ['managed', false],
      [dropinId('10-a.json'), false],
      [dropinId('20-b.json'), false],
      ['mdm', true],
    ],
  );
  const merge = readSettingsSources({ ...x, mdm: [{ path: '/p', value: { model: 'mdm', managedSourcesBehavior: 'merge' } }] });
  assert.ok(merge.filter((v) => v.scope === 'managed').every((v) => v.active));
  // An unreadable profile is listed with its error and changes nothing.
  const broken = readSettingsSources({ ...x, mdm: [{ path: '/p', error: 'plutil failed' }] });
  assert.equal(broken.find((v) => v.id === 'mdm')?.error, 'plutil failed');
  assert.ok(broken.find((v) => v.id === 'managed')?.active);
  // No folder: user and managed only; the managed file is listed even when absent.
  const noFolder = readSettingsSources({ configDir: x.configDir, managedDir: path.join(x.t, 'none') });
  assert.deepEqual(
    noFolder.map((v) => [v.id, v.exists]),
    [
      ['user', true],
      ['managed', false],
    ],
  );
});

// ---------------------------------------------------------------- merge

test('mergeSettings: objects merge, arrays combine without duplicates, scalars are replaced, prototype keys are skipped', () => {
  const m = mergeSettings([
    { model: 'a', permissions: { allow: ['Bash(ls)', 'Read'], defaultMode: 'plan' }, env: { A: '1' } },
    { model: 'b', permissions: { allow: ['Read', 'Edit'] }, env: { B: '2' } },
    JSON.parse('{"__proto__": {"polluted": true}, "permissions": {"constructor": 1}}'),
    'not an object',
  ]);
  assert.deepEqual(m, { model: 'b', permissions: { allow: ['Bash(ls)', 'Read', 'Edit'], defaultMode: 'plan' }, env: { A: '1', B: '2' } });
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  // A scalar over an object (and the reverse) replaces it.
  assert.deepEqual(mergeSettings([{ a: { b: 1 } }, { a: 2 }]), { a: 2 });
  assert.deepEqual(mergeSettings([{ a: 2 }, { a: { b: 1 } }]), { a: { b: 1 } });
  // Objects in arrays are compared by value.
  assert.deepEqual(mergeSettings([{ x: [{ k: 1 }] }, { x: [{ k: 1 }, { k: 2 }] }]), { x: [{ k: 1 }, { k: 2 }] });
});

test('flattenSettings keeps scalars, arrays and empty objects as leaves', () => {
  assert.deepEqual(flattenSettings({ a: 1, b: { c: [1], d: {} }, e: null }), [
    { path: ['a'], value: 1 },
    { path: ['b', 'c'], value: [1] },
    { path: ['b', 'd'], value: {} },
    { path: ['e'], value: null },
  ]);
  const deep = flattenSettings({ a: { b: { c: { d: { e: { f: 1 } } } } } });
  assert.deepEqual(deep, [{ path: ['a', 'b', 'c', 'd', 'e'], value: { f: 1 } }]);
});

// ---------------------------------------------------------------- secrets

test('redactText hides secret-looking parts of commands and keeps the rest', () => {
  const r = (s: string) => redactText(s).text;
  assert.equal(r('npm run test'), 'npm run test');
  assert.equal(r('~/bin/get-key.sh --profile work'), '~/bin/get-key.sh --profile work');
  assert.equal(r('helper --token abc123def'), 'helper --token ••••••');
  assert.equal(r('helper --api-key=xyz'), 'helper --api-key=••••••');
  assert.equal(r('MY_TOKEN=s3cr3t cmd'), 'MY_TOKEN=•••••• cmd');
  assert.equal(r('curl -H "Authorization: Bearer abcdefghijkl"'), 'curl -H "Authorization: ••••••"');
  assert.equal(r('echo Bearer abcdefghijklmnop'), 'echo Bearer ••••••');
  assert.equal(r('https://user:pass@example.com/x'), 'https://••••••@example.com/x');
  assert.equal(r('key sk-ant-api03-abcdefghijklmnop'), 'key ••••••');
  assert.equal(r('ghp_abcdefghijklmnopqrstuvwxyz0123'), '••••••');
  assert.equal(r('x 9f8e7d6c5b4a39281706f5e4d3c2b1a0ffeeddcc y'), 'x •••••• y');
  assert.equal(r('/usr/local/share/very-long-path-name-without-digits-at-all'), '/usr/local/share/very-long-path-name-without-digits-at-all');
  assert.equal(redactText('plain').redacted, false);
  assert.ok(looksSecret('AKIAABCDEFGHIJKLMNOP'));
  assert.ok(looksSecret('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig'));
  assert.ok(!looksSecret('Bash(npm run test:*)'));
  assert.ok(isSensitiveKey('ANTHROPIC_AUTH_TOKEN'));
  assert.ok(isSensitiveKey('headers'));
  assert.ok(!isSensitiveKey('apiKeyHelper'), 'commands are shown, redacted');
  assert.ok(!isSensitiveKey('model'));
});

test('displayValue hides env values and sensitive keys, redacts commands, clips', () => {
  assert.deepEqual(displayValue(['env', 'ANTHROPIC_BASE_URL'], 'https://x'), { text: '••••••', secret: 'env' });
  assert.deepEqual(displayValue(['otelHeaders', 'Authorization'], 'Bearer x'), { text: '••••••', secret: 'hidden' });
  assert.deepEqual(displayValue(['apiKeyHelper'], '/bin/key --token abc'), { text: '/bin/key --token ••••••', secret: 'redacted' });
  assert.deepEqual(displayValue(['model'], 'opus'), { text: 'opus', secret: undefined });
  assert.deepEqual(displayValue(['cleanupPeriodDays'], 30), { text: '30' });
  assert.deepEqual(displayValue(['x'], { token: 'abc', a: 1 }), { text: '{"token":"••••••","a":1}', secret: 'redacted' });
  assert.ok(displayValue(['model'], 'x'.repeat(1000)).text.length < 700);
  assert.equal(countHooks([{ matcher: 'Bash', hooks: [{}, {}] }, { hooks: [{}] }]), 3);
  assert.equal(countHooks('x'), 0);
});

// ---------------------------------------------------------------- schema

test('findSchemaFile prefers the running extension, else the newest installed version', () => {
  const t = tmp();
  const ext = path.join(t, 'extensions');
  for (const n of ['anthropic.claude-code-2.1.9-darwin-arm64', 'anthropic.claude-code-2.1.10-darwin-arm64', 'anthropic.claude-code-2.2.0', 'other.ext-9.9.9']) write(path.join(ext, n, SCHEMA_FILE), '{}');
  fs.mkdirSync(path.join(ext, 'anthropic.claude-code-3.0.0')); // no schema in it
  assert.deepEqual(
    claudeCodeExtensionDirs([ext, path.join(t, 'missing')]).map((d) => d.version),
    ['3.0.0', '2.2.0', '2.1.10', '2.1.9'],
  );
  assert.deepEqual(findSchemaFile({ extensionsDirs: [ext] }), { path: path.join(ext, 'anthropic.claude-code-2.2.0', SCHEMA_FILE), version: '2.2.0' });
  const running = path.join(ext, 'anthropic.claude-code-2.1.9-darwin-arm64');
  assert.deepEqual(findSchemaFile({ extensionPath: running, extensionsDirs: [ext] }), { path: path.join(running, SCHEMA_FILE), version: '2.1.9' });
  assert.equal(findSchemaFile({ extensionsDirs: [path.join(t, 'missing')] }), undefined);
});

test('loadSchema caches by size and mtime and rejects non-schemas; schemaAt walks properties and maps', () => {
  const t = tmp();
  const f = path.join(t, SCHEMA_FILE);
  write(f, JSON.stringify(SCHEMA));
  const a = loadSchema(f);
  assert.ok(a.schema);
  assert.equal(loadSchema(f).schema, a.schema, 'cached');
  write(path.join(t, 'bad.json'), '[]');
  assert.match(loadSchema(path.join(t, 'bad.json')).error!, /no properties/);
  assert.match(loadSchema(path.join(t, 'none.json')).error!, /Could not read/);
  assert.equal(schemaAt(SCHEMA, ['permissions', 'allow']).description, 'Allowed tools.');
  assert.equal(schemaAt(SCHEMA, ['env', 'ANY']).type, 'string');
  assert.equal(schemaAt(SCHEMA, ['permissions', 'nope']), undefined);
});

test('validateSettings flags unknown keys, wrong types, enums, consts, required keys and anyOf mismatches', () => {
  const issues = validateSettings(
    {
      model: 3,
      cleanupPeriodDays: -1,
      modle: 'typo',
      permissions: { allow: ['ok', 5], defaultMode: 'yolo', extra: true },
      env: { A: 1 },
      enabledPlugins: { 'a@b': true, 'c@d': 'yes' },
      statusLine: { type: 'script' },
    },
    SCHEMA,
  );
  const msgs = issues.map((i) => `${i.severity} ${i.path.join('.')}`);
  assert.deepEqual(msgs.sort(), [
    'error cleanupPeriodDays',
    'error enabledPlugins.c@d',
    'error env.A',
    'error model',
    'error permissions.allow.1',
    'error permissions.defaultMode',
    'error permissions.extra',
    'error statusLine',
    'error statusLine.type',
    'warning modle',
  ]);
  assert.match(issues.find((i) => i.path[0] === 'modle')!.message, /not in Claude Code’s settings schema/);
  assert.deepEqual(validateSettings({ model: 'x' }, SCHEMA), []);
  assert.deepEqual(validateSettings({ a: 1 }, 'not a schema'), []);
});

test('scopeRestriction reads managed-only and project-ignored keys from descriptions', () => {
  assert.match(scopeRestriction('Only honored from managed settings.', 'user')!, /only from managed/);
  assert.equal(scopeRestriction('Only honored from managed settings.', 'managed'), undefined);
  assert.match(scopeRestriction('Custom memory folder. Ignored in project settings.', 'project')!, /project settings/);
  assert.equal(scopeRestriction('Custom memory folder. Ignored in project settings.', 'local'), undefined);
  assert.equal(scopeRestriction('Override the default model.', 'project'), undefined);
  assert.equal(scopeRestriction(undefined, 'project'), undefined);
});

// ---------------------------------------------------------------- entries

test('settingsEntries: the effective value, its file and line, overridden values, combined items, hooks counts, hidden env', () => {
  const x = folders();
  write(
    path.join(x.configDir, 'settings.json'),
    json({
      model: 'user-model',
      apiKeyHelper: '/bin/key --token abc',
      permissions: { allow: ['Read', 'Bash(ls)'], defaultMode: 'plan' },
      env: { ANTHROPIC_BASE_URL: 'https://proxy', SHARED: 'u' },
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'x' }] }] },
      forceLoginMethod: 'claudeai',
    }),
  );
  write(path.join(x.folder, '.claude', 'settings.json'), json({ model: 'project-model', permissions: { allow: ['Edit'] }, autoMemoryDirectory: '~/m' }));
  write(
    path.join(x.folder, '.claude', 'settings.local.json'),
    json({ permissions: { allow: ['Read'], defaultMode: 'acceptEdits' }, env: { SHARED: 'l' }, hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'y' }, { type: 'command', command: 'z' }] }] } }),
  );
  const sources = readSettingsSources(x);
  const { entries } = settingsEntries(sources, SCHEMA);
  const model = entry(entries, 'model');
  assert.deepEqual([model.source, model.value.text, model.group, model.line], ['project', 'project-model', 'model', 2]);
  assert.deepEqual(
    model.overridden.map((o) => [o.source, o.value.text, o.line]),
    [['user', 'user-model', 2]],
  );
  assert.equal(model.description, 'Override the default model.');
  assert.equal(model.type, 'string');
  const allow = entry(entries, 'permissions.allow');
  assert.equal(allow.kind, 'array');
  assert.equal(allow.overridden.length, 0, 'arrays combine; nothing is overridden');
  assert.deepEqual(
    allow.items?.map((i) => [i.value.text, i.sources, i.line]),
    [
      ['Read', ['user', 'local'], 6],
      ['Bash(ls)', ['user'], 7],
      ['Edit', ['project'], 5],
    ],
  );
  assert.equal(allow.source, 'local', 'the highest file that adds items');
  assert.equal(allow.value.text, '3 items');
  const mode = entry(entries, 'permissions.defaultMode');
  assert.deepEqual([mode.source, mode.value.text, mode.overridden.map((o) => o.source)], ['local', 'acceptEdits', ['user']]);
  const shared = entry(entries, 'env.SHARED');
  assert.deepEqual([shared.source, shared.value, shared.group], ['local', { text: '••••••', secret: 'env' }, 'env']);
  assert.deepEqual(shared.overridden.map((o) => [o.source, o.value.secret]), [['user', 'env']]);
  assert.ok(!JSON.stringify(entries).includes('https://proxy'), 'env values never leave the host in the view');
  assert.ok(!JSON.stringify(entries).includes('abc'), 'secret-looking parts of commands are redacted');
  assert.equal(entry(entries, 'apiKeyHelper').value.text, '/bin/key --token ••••••');
  const hooks = entry(entries, 'hooks.PreToolUse');
  assert.deepEqual(hooks.hookCounts, [
    { source: 'user', count: 1 },
    { source: 'local', count: 2 },
  ]);
  assert.equal(hooks.items, undefined, 'hooks are counted, not listed');
  assert.equal(hooks.value.text, '3 hooks');
  assert.ok(!JSON.stringify(hooks).includes('command'), 'no hook commands in the view');
  // Scope restrictions from the descriptions.
  assert.ok(entry(entries, 'forceLoginMethod').issues?.some((i) => /only from managed/.test(i.message) && i.source === 'user'));
  assert.ok(entry(entries, 'autoMemoryDirectory').issues?.some((i) => /project settings/.test(i.message)));
  // Sorted by group, then key.
  const groups = entries.map((e) => e.group);
  assert.deepEqual(groups, [...groups].sort((a, b) => ['permissions', 'model', 'hooks', 'plugins', 'env', 'sandbox', 'statusLine', 'other'].indexOf(a) - ['permissions', 'model', 'hooks', 'plugins', 'env', 'sandbox', 'statusLine', 'other'].indexOf(b)));
});

test('settingsEntries: a nested value replaced by a scalar is listed as overridden; schema issues attach to their entries', () => {
  const x = folders();
  write(path.join(x.configDir, 'settings.json'), json({ statusLine: { type: 'command', command: 'echo hi' }, modle: 'x' }));
  write(path.join(x.folder, '.claude', 'settings.json'), json({ statusLine: 'off' }));
  const { entries, issuesBySource } = settingsEntries(readSettingsSources(x), SCHEMA);
  const sl = entry(entries, 'statusLine');
  assert.equal(sl.source, 'project');
  assert.deepEqual(
    sl.overridden.map((o) => [o.source, o.path?.join('.')]),
    [
      ['user', 'statusLine.type'],
      ['user', 'statusLine.command'],
    ],
  );
  assert.ok(sl.issues?.some((i) => i.severity === 'error' && i.source === 'project'));
  assert.ok(entry(entries, 'modle').issues?.some((i) => i.severity === 'warning'));
  assert.equal(issuesBySource.get('user')?.length, 1);
  // Without a schema: no descriptions, no issues.
  const plain = settingsEntries(readSettingsSources(x));
  assert.equal(entry(plain.entries, 'statusLine').description, undefined);
  assert.equal(entry(plain.entries, 'statusLine').issues, undefined);
});

test('settingsView, settingLine, envValueOf and lineOf', () => {
  const x = folders();
  write(path.join(x.configDir, 'settings.json'), json({ env: { API_URL: 'https://x' }, permissions: { allow: ['Read'] } }));
  write(path.join(x.folder, '.claude', 'settings.local.json'), '{\n  "model": \n}');
  write(path.join(x.t, 'schema.json'), JSON.stringify(SCHEMA));
  const { view, sources } = settingsView({ ...x, home: x.t, schemaFile: { path: path.join(x.t, 'schema.json'), version: '9.9.9' } });
  assert.equal(view.folder, x.folder);
  assert.deepEqual(view.schema, { path: path.join(x.t, 'schema.json'), version: '9.9.9' });
  const local = view.sources.find((s) => s.id === 'local')!;
  assert.equal(local.errorLine, 3);
  assert.match(local.error!, /Invalid JSON/);
  assert.equal(view.sources.find((s) => s.id === 'user')?.display, path.join('~', 'cfg', 'settings.json'));
  assert.ok(view.invisible.length >= 2);
  assert.ok(!JSON.stringify(view).includes('https://x'));
  assert.equal(envValueOf(sources, 'user', 'API_URL'), 'https://x');
  assert.equal(envValueOf(sources, 'user', 'NOPE'), undefined);
  assert.equal(envValueOf(sources, 'user', '__proto__'), undefined);
  assert.equal(envValueOf(sources, 'project', 'API_URL'), undefined);
  assert.deepEqual(settingLine(sources, 'user', ['permissions', 'allow']), { path: path.join(x.configDir, 'settings.json'), line: 6 });
  assert.deepEqual(settingLine(sources, 'user', ['permissions', 'nope']), { path: path.join(x.configDir, 'settings.json'), line: 5 }, 'the deepest key that exists');
  assert.deepEqual(settingLine(sources, 'local', []), { path: path.join(x.folder, '.claude', 'settings.local.json'), line: 3 }, 'an empty path opens at the syntax error');
  assert.equal(settingLine(sources, 'project', ['a']), undefined, 'no such file');
  assert.equal(settingLine(sources, 'zzz', ['a']), undefined);
  assert.equal(lineOf({}, ['a']), undefined);
  const noSchema = settingsView({ ...x });
  assert.match(noSchema.view.schemaError!, /not found/);
});

test('contextFlags reads what changes the instruction files; autoMemoryDirectory is ignored in project settings', () => {
  const x = folders();
  write(path.join(x.configDir, 'settings.json'), json({ claudeMdExcludes: ['**/a/**', 3], autoMemoryEnabled: false, env: { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1' } }));
  write(path.join(x.folder, '.claude', 'settings.json'), json({ autoMemoryDirectory: '~/project-mem', instructionFiles: 'claude-md-and-agents-md' }));
  write(path.join(x.managedDir, 'managed-settings.json'), json({ claudeMd: 'Org rules.' }));
  const f = contextFlags(readSettingsSources(x), { CLAUDE_CODE_DISABLE_AUTO_MEMORY: 'true' });
  assert.deepEqual(f.claudeMdExcludes, ['**/a/**']);
  assert.equal(f.autoMemoryEnabled, false);
  assert.equal(f.autoMemoryDirectory, undefined);
  assert.equal(f.instructionFiles, 'claude-md-and-agents-md');
  assert.equal(f.disableClaudeMds, true);
  assert.equal(f.disableAutoMemory, true);
  assert.deepEqual(f.managedClaudeMd, { text: 'Org rules.', file: path.join(x.managedDir, 'managed-settings.json') });
  write(path.join(x.folder, '.claude', 'settings.local.json'), json({ autoMemoryDirectory: '~/local-mem' }));
  const local = contextFlags(readSettingsSources(x));
  assert.equal(local.autoMemoryDirectory, '~/local-mem');
  assert.deepEqual(local.autoMemoryDirectoryFrom, { scope: 'local', file: path.join(x.folder, '.claude', 'settings.local.json') }, 'where it came from decides whether the folder is writable');
  assert.equal(contextFlags(readSettingsSources(x), {}).disableAutoMemory, undefined);
});
