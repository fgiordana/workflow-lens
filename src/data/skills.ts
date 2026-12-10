// Skills: folders with a SKILL.md (markdown with YAML frontmatter) that Claude Code loads on
// demand, what the latest session listed, and the activations recorded in transcripts. No VS
// Code dependency.
//
// Sources, in Claude Code's precedence order (the first skill of a name wins):
//   project  <workspace>/.claude/skills/<name>/SKILL.md
//   user     <configDir>/skills/<name>/SKILL.md                 (configDir = ~/.claude)
//   plugin   <plugin root>/skills/<name>/SKILL.md and the manifest's "skills" paths, named
//            <plugin>:<name>, for the plugins enabled in enabledPlugins (see pluginRoots)
//   listed   skills the latest session offered that have no folder and no plugin prefix
//            (bundled with Claude Code, managed settings, a folder removed since)
// A skill's name is its folder name; a frontmatter `name` that differs is kept as `title`, and
// either one matches the listing and the transcripts.
//
// Transcript records (internal to Claude Code, parsed defensively):
//   attachment {type:"skill_listing", content:"- name: description\n…", names, skillCount, isInitial}
//   assistant tool_use {name:"Skill", input:{skill, args?}}               Claude activating a skill
//   user tool_result + toolUseResult {success, commandName}               "Launching skill: <name>"
//   user {isMeta:true, sourceToolUseID:<tool_use id>} text                 the loaded skill body
//   user "<command-name>/name</command-name>…"                             a /name the user typed
//   user {isMeta:true} "<command-message>name…<command-name>name…"         a skill Claude Code attached to the prompt
//   user {isMeta:true} text, right after either                           the body it loaded
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SkillDefinition, SkillSource, SkillUse } from '../shared/protocol';
import { approxTokens, skillLoadUsd } from '../shared/skills';
import type { PriceTable } from '../shared/pricing';
import { SKILL_FILE, pluginSkillsDir, projectSkillsDir, skillFileOf, userSkillsDir } from '../../bridge/claude-layout.mjs';
import {
  displayPathOf,
  fieldReader,
  frontmatterSettings,
  frontmatterText,
  inside,
  manifestPaths,
  opaqueId,
  parseFrontmatter,
  pluginRoots,
  uniqueIds,
  validateAgentName,
  validateDescription,
  type DefinitionScope,
} from './definitions';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const MAX_SKILL_BYTES = 512 * 1024;
const MAX_SKILLS_PER_ROOT = 500;
const MAX_BODY = 20_000;
const MAX_DESCRIPTION = 4000;
const MAX_LISTED = 2000;
const MAX_LISTING_CONTENT = 2 * 1024 * 1024;
/** The folder listing shown in the detail panel: names only, bounded. */
const MAX_FILE_NAMES = 200;
const MAX_FILE_COUNT = 5000;
const FILE_DEPTH = 4;
/** Skill names as Claude Code writes them in listings and calls (`<plugin>:<name>` included). */
export const SKILL_USE_NAME_RE = /^[\w.:@-]{1,200}$/;
const MAX_ARGS = 2000;
const MAX_INVOCATIONS = 2000;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
type FileSource = 'project' | 'user' | 'plugin';

/** A skill's id: a hash of its source and folder, or of its name when it has none. */
export const skillId = (source: SkillSource, dir: string | undefined, name: string) => opaqueId('s', source, dir, name);

// ---------------------------------------------------------------- SKILL.md

const KNOWN_KEYS = new Set(['name', 'description']);

/** Reads a SKILL.md's content into a skill (the folder gives the name; plugins prefix it). */
export function skillFromText(content: string, dir: string, source: FileSource, plugin?: string): SkillDefinition {
  const fm = parseFrontmatter(content);
  const problems: string[] = fm.error ? [fm.error] : [];
  const field = fieldReader(problems);
  const d = fm.data;
  const folder = path.basename(dir);
  const rawName = field('name', frontmatterText(d.name));
  const description = field('description', frontmatterText(d.description));
  if (fm.hasFrontmatter && !fm.error && !description) problems.push('Missing required field "description": Claude reads it to decide when to use the skill.');
  return {
    id: skillId(source, dir, folder),
    name: plugin ? `${plugin}:${folder}` : folder,
    title: rawName && rawName !== folder ? clip(rawName, 200) : undefined,
    description: description ? clip(description, MAX_DESCRIPTION) : undefined,
    source,
    plugin,
    dir,
    path: skillFileOf(dir),
    editable: source === 'project' || source === 'user',
    parseError: problems.length ? clip(problems.join(' '), 600) : undefined,
    settings: frontmatterSettings(d, KNOWN_KEYS),
    body: fm.body ? clip(fm.body, MAX_BODY) : undefined,
    bodyLength: fm.body.length || undefined,
  };
}

/**
 * The files of a folder (relative paths with '/', names only), sorted, without following
 * symbolic links (a link is listed as a file). `count` covers every file up to `maxCount`.
 */
export function folderFiles(dir: string, opts: { maxNames?: number; maxCount?: number; maxDepth?: number; skip?: string } = {}): { files: string[]; count: number; links: number; truncated: boolean } {
  const maxNames = opts.maxNames ?? MAX_FILE_NAMES;
  const maxCount = opts.maxCount ?? MAX_FILE_COUNT;
  const maxDepth = opts.maxDepth ?? FILE_DEPTH;
  const files: string[] = [];
  let count = 0;
  let links = 0;
  let truncated = false;
  const walk = (d: string, rel: string, depth: number) => {
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    ents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of ents) {
      if (count >= maxCount) {
        truncated = true;
        return;
      }
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (depth < maxDepth) walk(path.join(d, e.name), r, depth + 1);
        else truncated = true;
        continue;
      }
      if (!rel && e.name === opts.skip) continue;
      count++;
      if (e.isSymbolicLink()) links++;
      if (files.length < maxNames) files.push(r);
      else truncated = true;
    }
  };
  walk(dir, '', 1);
  return { files, count, links, truncated };
}

/** One skill folder (its SKILL.md is read; symbolic links are followed for reading). */
export function readSkillFolder(dir: string, source: FileSource, plugin?: string): SkillDefinition | undefined {
  const file = skillFileOf(dir);
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return undefined;
  }
  if (!st.isFile()) return undefined;
  let s: SkillDefinition;
  if (st.size > MAX_SKILL_BYTES) {
    const folder = path.basename(dir);
    s = { id: skillId(source, dir, folder), name: plugin ? `${plugin}:${folder}` : folder, source, plugin, dir, path: file, editable: source !== 'plugin', parseError: `SKILL.md is larger than ${MAX_SKILL_BYTES / 1024} KB and was not read.` };
  } else {
    try {
      s = skillFromText(fs.readFileSync(file, 'utf8'), dir, source, plugin);
    } catch {
      return undefined;
    }
  }
  const f = folderFiles(dir, { skip: SKILL_FILE });
  return { ...s, files: f.files.length ? f.files : undefined, fileCount: f.count, filesTruncated: f.truncated || undefined };
}

/** Folders under `root` that hold a SKILL.md (sorted; hidden folders skipped; symbolic links followed). */
function skillFolders(root: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(root).sort();
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const n of names) {
    if (out.length >= MAX_SKILLS_PER_ROOT) break;
    if (n.startsWith('.')) continue;
    const p = path.join(root, n);
    try {
      if (fs.statSync(p).isDirectory() && fs.existsSync(skillFileOf(p))) out.push(p);
    } catch {
      /* unreadable */
    }
  }
  return out;
}

/** Skill folders of a plugin: skills/ plus the manifest's "skills" paths (a skills folder, or one skill), inside the plugin only. */
function pluginSkillFolders(root: string): string[] {
  const dirs = new Set(skillFolders(pluginSkillsDir(root)));
  for (const p of manifestPaths(root, 'skills')) {
    if (fs.existsSync(skillFileOf(p))) dirs.add(p);
    else for (const d of skillFolders(p)) dirs.add(d);
  }
  return [...dirs];
}

/** Where skills of an editable source live. */
export function skillsDir(source: 'project' | 'user', scope: DefinitionScope): string | undefined {
  if (source === 'user') return userSkillsDir(scope.configDir);
  return scope.workspaceRoot ? projectSkillsDir(scope.workspaceRoot) : undefined;
}

/** Reads the skills of every source on disk (no listing). */
export function scanSkillFiles(scope: DefinitionScope): SkillDefinition[] {
  const out: SkillDefinition[] = [];
  const display = displayPathOf(scope);
  const add = (s: SkillDefinition | undefined) => {
    if (s) out.push({ ...s, display: s.dir ? display(s.dir) : undefined });
  };
  const project = skillsDir('project', scope);
  if (project) for (const d of skillFolders(project)) add(readSkillFolder(d, 'project'));
  for (const d of skillFolders(skillsDir('user', scope)!)) add(readSkillFolder(d, 'user'));
  const seen = new Set<string>();
  for (const { plugin, root } of pluginRoots(scope)) {
    if (seen.has(root)) continue;
    seen.add(root);
    for (const d of pluginSkillFolders(root)) add(readSkillFolder(d, 'plugin', plugin));
  }
  return out;
}

// ---------------------------------------------------------------- the session's listing

/** What Claude Code offered in a session: cumulative `skill_listing` state (name -> description). */
export interface SkillListing {
  skills: Map<string, string | undefined>;
  /** Incremented on every change. */
  version: number;
  at?: number;
}

export const newSkillListing = (): SkillListing => ({ skills: new Map(), version: 0 });

/** "- name: description" lines; names never contain ": " (a colon then a space), descriptions may. */
function listingLines(content: string): Map<string, string | undefined> {
  const out = new Map<string, string | undefined>();
  for (const line of content.slice(0, MAX_LISTING_CONTENT).split('\n')) {
    if (!line.startsWith('- ')) continue;
    const i = line.indexOf(': ', 2);
    const name = (i > 0 ? line.slice(2, i) : line.slice(2)).trim();
    if (!SKILL_USE_NAME_RE.test(name) || out.size >= MAX_LISTED) continue;
    out.set(name, i > 0 ? clip(line.slice(i + 2).trim(), MAX_DESCRIPTION) || undefined : undefined);
  }
  return out;
}

/**
 * Applies one `skill_listing` attachment: `isInitial` starts over, later ones add skills (the
 * format has no removals). Names come from `names`, else from the content lines. Returns true
 * when the listing changed.
 */
export function applySkillListing(l: SkillListing, att: Json, at?: number): boolean {
  if (!att || typeof att !== 'object' || att.type !== 'skill_listing') return false;
  const lines = typeof att.content === 'string' ? listingLines(att.content) : new Map<string, string | undefined>();
  const listed = Array.isArray(att.names) ? att.names.filter((n: unknown): n is string => typeof n === 'string' && SKILL_USE_NAME_RE.test(n)).slice(0, MAX_LISTED) : [...lines.keys()];
  const before = JSON.stringify([...l.skills]);
  if (att.isInitial === true) l.skills.clear();
  for (const n of listed) {
    if (l.skills.size >= MAX_LISTED && !l.skills.has(n)) break;
    l.skills.set(n, lines.get(n) ?? l.skills.get(n));
  }
  if (JSON.stringify([...l.skills]) === before) return false;
  l.version++;
  if (at !== undefined) l.at = at;
  return true;
}

// ---------------------------------------------------------------- merge

const RANK: Record<SkillSource, number> = { project: 0, user: 1, plugin: 2, listed: 3 };

export interface SkillMergeOptions {
  /** Listing-only names to leave out: skills deleted from here that the stale listing still names. */
  hideListed?: ReadonlySet<string>;
}

/**
 * Adds the skills only the listing knows, then applies precedence: project > user > plugin, and
 * within a source the first folder (by path). The losers get `shadowedBy`. A skill Claude Code
 * cannot load (parseError) shadows nothing. A listed skill without a folder is a plugin skill when
 * it has a plugin prefix (`<plugin>:<name>`), else `listed`. Every skill gets a unique id; with
 * a listing, the folders it does not name are marked `notListed`. Sorted by source, then name.
 */
export function mergeSkills(files: SkillDefinition[], listing?: SkillListing, opts: SkillMergeOptions = {}): SkillDefinition[] {
  const all: SkillDefinition[] = files.map((s) => ({ ...s, shadowedBy: undefined, notListed: undefined }));
  const known = new Set<string>();
  for (const s of all) {
    known.add(s.name);
    if (s.title) known.add(s.plugin ? `${s.plugin}:${s.title}` : s.title);
  }
  if (listing) {
    for (const s of all) {
      const alias = s.title ? (s.plugin ? `${s.plugin}:${s.title}` : s.title) : undefined;
      if (!listing.skills.has(s.name) && !(alias && listing.skills.has(alias))) s.notListed = true;
    }
    for (const [name, description] of listing.skills) {
      if (known.has(name) || opts.hideListed?.has(name)) continue;
      const colon = name.indexOf(':');
      all.push({
        id: '',
        name,
        description,
        source: colon > 0 ? 'plugin' : 'listed',
        plugin: colon > 0 ? name.slice(0, colon) : undefined,
        editable: false,
        fromListingOnly: true,
      });
      known.add(name);
    }
  }
  uniqueIds(all, (s) => skillId(s.source, s.dir, s.name));
  all.sort((a, b) => RANK[a.source] - RANK[b.source] || (a.dir ?? '').localeCompare(b.dir ?? ''));
  const winners = new Map<string, SkillDefinition>();
  for (const s of all) {
    if (s.parseError) continue;
    const w = winners.get(s.name);
    if (w) s.shadowedBy = w.source;
    else winners.set(s.name, s);
  }
  return all.sort((a, b) => RANK[a.source] - RANK[b.source] || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || (a.dir ?? '').localeCompare(b.dir ?? ''));
}

/** Every skill visible from the scope: folders and listing-only skills, with precedence applied. */
export function discoverSkills(scope: DefinitionScope & { listing?: SkillListing }): SkillDefinition[] {
  return mergeSkills(scanSkillFiles(scope), scope.listing);
}

// ---------------------------------------------------------------- create

/** Why a name cannot be used for a new skill, or undefined (also keeps it one safe path segment). */
export const validateSkillName = (name: unknown) => validateAgentName(name, 'pdf-tools');

export const validateSkillDescription = (d: unknown) =>
  validateDescription(d, 'Describe what the skill does and when Claude should use it: Claude reads the description to decide when to load the skill.');

/** The folder a new skill `name` gets in `dir`, or why it cannot: a valid name, exactly one segment inside `dir`. */
export function skillFolderFor(dir: string, name: unknown): { folder: string } | { error: string } {
  const bad = validateSkillName(name);
  if (bad) return { error: bad };
  const folder = path.join(dir, name as string);
  if (path.dirname(folder) !== path.resolve(dir) || path.basename(folder) !== name) return { error: 'The name must be a single folder name inside the skills folder.' };
  return { folder };
}

/** A new SKILL.md. Values are JSON-quoted, which YAML reads as double-quoted scalars. */
export function skillTemplate(o: { name: string; description: string }): string {
  const title = o.name.replace(/-+/g, ' ').replace(/^./, (c) => c.toUpperCase());
  return [
    '---',
    `name: ${JSON.stringify(o.name)}`,
    `description: ${JSON.stringify(o.description.trim())}`,
    '# allowed-tools: Read, Grep, Glob   # uncomment to let Claude use these tools without asking while the skill is active',
    '# argument-hint: "[path]"           # shown after the command name when you type it',
    `# disable-model-invocation: true    # uncomment so that only you can start it, with /${o.name}`,
    '---',
    '',
    `# ${title}`,
    '',
    'What this skill does, in one or two sentences.',
    '',
    '## Instructions',
    '',
    '1. …',
    '',
    '## Resources',
    '',
    'Scripts, references and templates can live next to this file (for example scripts/ or references/): say here when to use each one.',
    '',
  ].join('\n');
}

/** Line (0-based) of the first instruction in skillTemplate(), where the editor cursor goes. */
export const SKILL_TEMPLATE_BODY_LINE = 10;

/**
 * Creates <dir>/<name>/SKILL.md from the template. Refuses an invalid name or description and an
 * existing folder (the folder is created exclusively, the file with an exclusive write), and
 * never overwrites anything. Returns the new SKILL.md, or why nothing was created.
 */
export function createSkill(dir: string, name: string, description: string): { file: string } | { error: string; exists?: boolean } {
  const where = skillFolderFor(dir, name);
  if ('error' in where) return where;
  const bad = validateSkillDescription(description);
  if (bad) return { error: bad };
  const folder = where.folder;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(folder); // not recursive: fails when the folder (or anything by that name) exists
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'EEXIST' ? { error: `${folder} already exists; nothing was changed.`, exists: true } : { error: `could not create ${folder}: ${(e as Error).message}` };
  }
  const file = skillFileOf(folder);
  try {
    fs.writeFileSync(file, skillTemplate({ name, description }), { encoding: 'utf8', flag: 'wx' });
  } catch (e) {
    try {
      fs.rmdirSync(folder); // the empty folder created above
    } catch {
      /* keep it */
    }
    return { error: `could not create ${file}: ${(e as Error).message}` };
  }
  return { file };
}

// ---------------------------------------------------------------- delete guard

/**
 * Checks that `folder` may be deleted as a skill of `dir` (the skills folder of its scope): an
 * absolute path to a real folder (not a symbolic link) holding a regular SKILL.md (not a link),
 * whose real path is directly inside the real skills folder. Returns the real path to delete and
 * how many files it holds (symbolic links inside are counted, never followed), or why not.
 */
export function checkSkillDeletable(folder: string, dir: string): { path: string; files: number; links: number; truncated: boolean } | { error: string } {
  if (typeof folder !== 'string' || !path.isAbsolute(folder) || folder.includes('\0')) return { error: 'The path is not absolute.' };
  let st: fs.Stats;
  try {
    st = fs.lstatSync(folder);
  } catch {
    return { error: 'The skill folder no longer exists.' };
  }
  if (st.isSymbolicLink()) return { error: 'The skill folder is a symbolic link; delete it (or its target) yourself.' };
  if (!st.isDirectory()) return { error: 'The path is not a folder.' };
  let md: fs.Stats;
  try {
    md = fs.lstatSync(skillFileOf(folder));
  } catch {
    return { error: 'The folder has no SKILL.md, so it is not a skill.' };
  }
  if (md.isSymbolicLink()) return { error: 'Its SKILL.md is a symbolic link; delete the folder yourself.' };
  if (!md.isFile()) return { error: 'Its SKILL.md is not a regular file.' };
  let real: string;
  let realDir: string;
  try {
    real = fs.realpathSync(folder);
    realDir = fs.realpathSync(dir);
  } catch {
    return { error: 'The folder or its skills folder cannot be resolved.' };
  }
  if (real === realDir || path.dirname(real) !== realDir || !inside(realDir, real)) return { error: 'The folder is not a skill folder inside the skills folder.' };
  const f = folderFiles(real, { maxNames: 0, maxCount: 100_000, maxDepth: 64 });
  return { path: real, files: f.count, links: f.links, truncated: f.truncated };
}

// ---------------------------------------------------------------- activations in transcripts

/** One time a skill was loaded, as read from a transcript. */
export interface SkillInvocation {
  name: string;
  by: SkillUse['by'];
  at?: number;
  toolUseId?: string;
  args?: string;
  /** Characters of the loaded body (its user record). */
  chars?: number;
  /** The model of the assistant message that called the Skill tool. */
  model?: string;
  failed?: boolean;
}

const textLength = (content: Json): number => {
  if (typeof content === 'string') return content.length;
  if (!Array.isArray(content)) return 0;
  let n = 0;
  for (const b of content) if (b?.type === 'text' && typeof b.text === 'string') n += b.text.length;
  return n;
};

const skillNameOf = (v: unknown): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const n = v.trim().replace(/^\//, '');
  return SKILL_USE_NAME_RE.test(n) ? n : undefined;
};

/**
 * The slash command a user record starts with: Claude Code writes `<command-message>` and
 * `<command-name>/name</command-name>` (and `<command-args>`) at the start of the text. Text that
 * only quotes the tags further on is not a command.
 */
export function commandOf(text: string): { name: string; args?: string } | undefined {
  const t = text.trimStart();
  if (!t.startsWith('<command-name>') && !t.startsWith('<command-message>')) return undefined;
  const head = t.slice(0, 20_000);
  const m = /<command-name>\s*([^<\s]{1,201})\s*<\/command-name>/.exec(head);
  const name = m ? skillNameOf(m[1]) : undefined;
  if (!name) return undefined;
  const a = /<command-args>([\s\S]*?)<\/command-args>/.exec(head);
  const args = a?.[1].trim();
  return { name, args: args ? clip(args, MAX_ARGS) : undefined };
}

/** The command in a user record's content: the string, or the first text blocks (after a local-command caveat). */
function commandIn(content: Json): { name: string; args?: string } | undefined {
  if (typeof content === 'string') return commandOf(content);
  if (!Array.isArray(content)) return undefined;
  for (const b of content.slice(0, 3)) {
    if (b?.type !== 'text' || typeof b.text !== 'string') return undefined;
    const c = commandOf(b.text);
    if (c) return c;
  }
  return undefined;
}

/**
 * Folds the skill activations of one transcript (a main session, an agent outside workflows, a
 * workflow agent). Each record is read once; a re-read record (the same tool_use id) is not
 * counted again.
 */
export class SkillTracker {
  readonly uses: SkillInvocation[] = [];
  private byToolUse = new Map<string, SkillInvocation>();
  /** A user command whose body (the next meta record) has not been read yet. */
  private awaitingBody?: SkillInvocation;

  /** Reads one transcript record. Returns true when the uses changed. */
  ingest(e: Json): boolean {
    if (!e || typeof e !== 'object' || !e.message || typeof e.message !== 'object') return false;
    const msg = e.message;
    const t = typeof e.timestamp === 'string' ? Date.parse(e.timestamp) : NaN;
    const at = isFinite(t) ? t : undefined;
    if (e.type === 'assistant') {
      this.awaitingBody = undefined;
      if (!Array.isArray(msg.content)) return false;
      const model = typeof msg.model === 'string' && msg.model && !msg.model.startsWith('<') ? msg.model : undefined;
      let changed = false;
      for (const b of msg.content) {
        if (!b || typeof b !== 'object' || b.type !== 'tool_use' || b.name !== 'Skill') continue;
        const id = typeof b.id === 'string' && b.id ? b.id : undefined;
        if (id && this.byToolUse.has(id)) continue;
        const input = b.input && typeof b.input === 'object' ? b.input : {};
        const name = skillNameOf(input.skill);
        if (!name) continue;
        const args = typeof input.args === 'string' && input.args.trim() ? clip(input.args.trim(), MAX_ARGS) : undefined;
        const inv: SkillInvocation = { name, by: 'claude', at, toolUseId: id, args, model };
        if (!this.push(inv)) break;
        if (id) this.byToolUse.set(id, inv);
        changed = true;
      }
      return changed;
    }
    if (e.type !== 'user') return false;
    const content = msg.content;
    // The body a Skill call loaded.
    if (e.isMeta === true && typeof e.sourceToolUseID === 'string') {
      const inv = this.byToolUse.get(e.sourceToolUseID);
      if (!inv || inv.chars !== undefined) return false;
      inv.chars = textLength(content);
      return true;
    }
    // A slash command the user typed (a skill, or a built-in such as /model: told apart later),
    // or, in a meta record, a skill Claude Code attached to the user's prompt.
    const cmd = commandIn(content);
    if (cmd) {
      const inv: SkillInvocation = { name: cmd.name, by: e.isMeta === true ? 'auto' : 'user', at, args: cmd.args };
      this.awaitingBody = this.push(inv) ? inv : undefined;
      return !!this.awaitingBody;
    }
    const results = Array.isArray(content) ? content.filter((b: Json) => b?.type === 'tool_result') : [];
    if (e.isMeta === true && this.awaitingBody && !results.length) {
      const inv = this.awaitingBody;
      this.awaitingBody = undefined;
      const n = textLength(content);
      if (n <= 0) return false;
      inv.chars = n;
      return true;
    }
    if (e.isMeta !== true) this.awaitingBody = undefined;
    // A Skill call's result: whether the skill loaded.
    let changed = false;
    for (const b of results) {
      const inv = this.byToolUse.get(String(b.tool_use_id));
      if (!inv || inv.failed) continue;
      const r = e.toolUseResult;
      if (b.is_error === true || (r && typeof r === 'object' && r.success === false)) {
        inv.failed = true;
        changed = true;
      }
    }
    return changed;
  }

  private push(inv: SkillInvocation): boolean {
    if (this.uses.length >= MAX_INVOCATIONS) return false;
    this.uses.push(inv);
    return true;
  }
}

/**
 * The views of a transcript's activations: approximate tokens of each loaded body and their
 * estimated cost at the input price of the model that loaded it (the calling message's model,
 * else the transcript's). Undefined when there are none.
 */
export function skillUseViews(t: SkillTracker | undefined, model: string | undefined, prices: PriceTable): SkillUse[] | undefined {
  if (!t?.uses.length) return undefined;
  return t.uses.map((u) => {
    const tokens = u.chars !== undefined && u.chars > 0 ? approxTokens(u.chars) : undefined;
    const v: SkillUse = { name: u.name, by: u.by };
    if (u.at !== undefined) v.at = u.at;
    if (tokens !== undefined) {
      v.tokens = tokens;
      const usd = skillLoadUsd(tokens, u.model ?? model, prices);
      if (usd !== undefined) v.usd = usd;
    }
    if (u.failed) v.failed = true;
    return v;
  });
}
