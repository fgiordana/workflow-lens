// Adds allow rules to a Claude Code settings file (vscode-free; unit-tested in test/health.test.ts).
//
// The rules come from src/data/problems.ts (suggestRules) and are checked again here against the
// one-click allowlist on its own (isAllowlistedRule): only allowlisted read-only Bash prefixes,
// read-only MCP tools, a WebFetch domain or WebSearch are ever written. The file is edited in place like the hook bridge installer does it (see jsonEdit.ts and
// bridgeInstall.ts): strict JSON only, only the bytes of the `permissions.allow` list change, a
// backup goes to <configDir>/workflow-lens/backups/, the write goes through a temp file and a
// rename, and a project's settings file must resolve to a file inside that project.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isAllowlistedRule } from '../data/problems';
import { SettingsError, readSettingsFile, settingsTarget, tilde, writeAtomic, writeBackup, type SettingsLocation } from './bridgeInstall';
import { JsonError, addProperty, appendItem, detectFormat, getProp, parseJson, type JArray, type JObject } from './jsonEdit';

const BOM = '\uFEFF';

export interface RuleEdit {
  /** The new file content (the input when nothing changes). */
  text: string;
  /** Rules this edit adds, in order. */
  added: string[];
  /** Rules already in permissions.allow. */
  present: string[];
  /** Rules that are also in permissions.deny or permissions.ask of this file (deny wins over allow). */
  conflicts: string[];
  /** The permissions.allow list after the edit. */
  allowAfter: string[];
}

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Computes the edit that appends `rules` to permissions.allow. `raw` null (or empty): the file does
 * not exist yet. Throws SettingsError when the file cannot be edited safely (not strict JSON, not an
 * object, `permissions` or `allow` of an unexpected type or given twice) or a rule is not narrow.
 */
export function addAllowRules(raw: string | null, rules: readonly string[]): RuleEdit {
  if (!rules.length) throw new SettingsError('there is no rule to add');
  for (const r of rules) if (!isAllowlistedRule(r)) throw new SettingsError(`the rule ${JSON.stringify(r)} is not on the list of read-only rules the extension writes`);
  const wanted = [...new Set(rules)];
  if (raw === null || raw.replace(BOM, '').trim() === '') {
    return { text: `${JSON.stringify({ permissions: { allow: wanted } }, null, 2)}\n`, added: wanted, present: [], conflicts: [], allowAfter: wanted };
  }
  let p: ReturnType<typeof parseJson>;
  try {
    p = parseJson(raw);
  } catch (e) {
    throw new SettingsError(`it is not valid JSON: ${e instanceof JsonError ? e.message : errMsg(e)}`);
  }
  if (p.tree.kind !== 'object' || !isObj(p.value)) throw new SettingsError('it does not contain a JSON object');
  const tree = p.tree;
  const once = (o: JObject, key: string, where: string) => {
    if (o.props.filter((x) => x.key === key).length > 1) throw new SettingsError(`it has "${where}" more than once`);
  };
  once(tree, 'permissions', 'permissions');
  const permsNode = getProp(tree, 'permissions')?.value;
  if (permsNode && permsNode.kind !== 'object') throw new SettingsError('its "permissions" setting is not an object');
  const perms = isObj(p.value.permissions) ? p.value.permissions : {};
  const lists: Record<'allow' | 'deny' | 'ask', string[]> = { allow: [], deny: [], ask: [] };
  for (const key of ['allow', 'deny', 'ask'] as const) {
    if (permsNode?.kind === 'object') once(permsNode, key, `permissions.${key}`);
    const v = perms[key];
    if (v === undefined) continue;
    if (!Array.isArray(v)) throw new SettingsError(`its "permissions.${key}" setting is not a list`);
    lists[key] = v.filter((x): x is string => typeof x === 'string');
  }
  const present = wanted.filter((r) => lists.allow.includes(r));
  const conflicts = wanted.filter((r) => lists.deny.includes(r) || lists.ask.includes(r));
  const added = wanted.filter((r) => !lists.allow.includes(r));
  if (!added.length) return { text: raw, added, present, conflicts, allowAfter: lists.allow };
  const fmt = detectFormat(p.text);
  let text = p.text;
  if (!permsNode) text = addProperty(text, tree, 'permissions', { allow: added }, fmt);
  else {
    const allowNode = getProp(permsNode, 'allow')?.value;
    if (!allowNode) text = addProperty(text, permsNode as JObject, 'allow', added, fmt);
    else {
      for (const r of added) {
        const cur = parseJson(text);
        const node = getProp(getProp(cur.tree, 'permissions')!.value, 'allow')!.value as JArray;
        text = appendItem(text, node, r, fmt);
      }
    }
  }
  // Bug guard: the only difference is the rules appended to permissions.allow.
  const before = JSON.parse(p.text) as Record<string, unknown>;
  const after = JSON.parse(text) as Record<string, unknown>;
  const oldAllow = isObj(before.permissions) && Array.isArray(before.permissions.allow) ? before.permissions.allow : [];
  const expect = { ...before, permissions: { ...(isObj(before.permissions) ? before.permissions : {}), allow: [...oldAllow, ...added] } };
  if (JSON.stringify(sortKeys(after)) !== JSON.stringify(sortKeys(expect))) throw new Error('internal error: the edit would change other settings');
  return { text: (p.bom ? BOM : '') + text, added, present, conflicts, allowAfter: [...lists.allow, ...added] };
}

/** The resolved folder of a file path ('' when it cannot be resolved). */
function realDir(file: string): string {
  try {
    return fs.realpathSync(path.dirname(file));
  } catch {
    return '';
  }
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (!isObj(v)) return v;
  return Object.fromEntries(
    Object.keys(v)
      .sort()
      .map((k) => [k, sortKeys(v[k])]),
  );
}

/** What the confirmation shows: the file, and the exact JSON that changes. */
export function describeRuleEdit(loc: SettingsLocation, edit: RuleEdit, exists: boolean, real?: string): string {
  const lines: string[] = [];
  lines.push(`${exists ? 'File' : 'New file'}: ${tilde(loc.file)}${real ? ` (a link to ${tilde(real)})` : ''}`);
  lines.push('');
  lines.push(`Added to "permissions" → "allow":`);
  for (const r of edit.added) lines.push(`  + ${JSON.stringify(r)}`);
  lines.push('');
  const after = edit.allowAfter;
  const tail = after.length > 12 ? after.slice(-10) : after;
  lines.push('The list afterwards:');
  lines.push('"allow": [');
  if (tail.length < after.length) lines.push(`  … ${after.length - tail.length} earlier entries,`);
  tail.forEach((r, i) => lines.push(`  ${JSON.stringify(r)}${i < tail.length - 1 ? ',' : ''}`));
  lines.push(']');
  if (edit.present.length) lines.push('', `Already allowed: ${edit.present.join(', ')}.`);
  if (edit.conflicts.length) lines.push('', `Warning: ${edit.conflicts.join(', ')} is also in this file's "deny" or "ask" list, which takes precedence.`);
  return lines.join('\n');
}

export interface PlannedRuleEdit {
  loc: SettingsLocation;
  edit: RuleEdit;
  /** The content the edit was computed from (null: no file); the write is refused if it changed. */
  raw: string | null;
  exists: boolean;
  /** The file written when the path goes through a symlink. */
  real?: string;
}

/** Reads the file and computes the edit (nothing is written). Throws SettingsError with a reason. */
export function planRuleEdit(loc: SettingsLocation, rules: readonly string[]): PlannedRuleEdit {
  const f = readSettingsFile(loc.file);
  if (f.error) throw new SettingsError(`${tilde(loc.file)} ${f.error}`);
  const target = settingsTarget(loc, f);
  if (target.problem) throw new SettingsError(`${tilde(loc.file)} ${target.problem}`);
  let edit: RuleEdit;
  try {
    edit = addAllowRules(f.raw, rules);
  } catch (e) {
    if (e instanceof SettingsError) throw new SettingsError(`${tilde(loc.file)} cannot be changed: ${e.message}`);
    throw e;
  }
  return { loc, edit, raw: f.raw, exists: f.exists, real: target.real };
}

/**
 * Writes a planned edit: the file must still be what the plan was computed from (else
 * SettingsError: plan again). Backs the old content up first. Returns the backup path, if any.
 */
export function applyRuleEdit(plan: PlannedRuleEdit, configDir: string): { backup?: string } {
  const f = readSettingsFile(plan.loc.file);
  if (f.error) throw new SettingsError(`${tilde(plan.loc.file)} ${f.error}`);
  if (f.exists !== plan.exists || f.raw !== plan.raw) throw new SettingsError(`${tilde(plan.loc.file)} changed while the dialog was open; nothing was written`);
  const target = settingsTarget(plan.loc, f);
  if (target.problem) throw new SettingsError(`${tilde(plan.loc.file)} ${target.problem}`);
  if (!plan.edit.added.length) return {};
  let backup: string | undefined;
  let mode: number | undefined;
  if (f.exists) {
    backup = writeBackup(configDir, plan.loc.file, f.raw!);
    mode = fs.statSync(f.real).mode & 0o777;
  } else {
    try {
      fs.mkdirSync(path.dirname(plan.loc.file));
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== 'EEXIST') throw e;
    }
    // The folder may have been created just now: check where it resolves again.
    const again = settingsTarget(plan.loc, readSettingsFile(plan.loc.file));
    if (again.problem) throw new SettingsError(`${tilde(plan.loc.file)} ${again.problem}`);
  }
  // Where the file is written: resolved now that its folder exists.
  const dir = realDir(f.real);
  if (!dir) throw new SettingsError(`${tilde(plan.loc.file)} is in a folder that cannot be resolved`);
  writeAtomic(f.real, plan.edit.text, mode, () => {
    // Right before the rename: the content, and where the path resolves (a folder swapped for a
    // link since the checks above would point the rename elsewhere).
    const now = readSettingsFile(plan.loc.file);
    if (now.exists !== f.exists || now.raw !== f.raw) throw new SettingsError(`${tilde(plan.loc.file)} changed while it was being written; nothing was written`);
    const last = settingsTarget(plan.loc, now);
    if (last.problem) throw new SettingsError(`${tilde(plan.loc.file)} ${last.problem}; nothing was written`);
    if (realDir(now.real) !== dir) throw new SettingsError(`${tilde(plan.loc.file)} now resolves elsewhere; nothing was written`);
  });
  return { backup };
}
