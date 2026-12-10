// Subagent definitions: the markdown files with YAML frontmatter that Claude Code loads as
// agent types, plus the built-in types and what the latest session listed. No VS Code dependency.
//
// Sources, in Claude Code's precedence order (the first definition of a name wins):
//   project  <workspace>/.claude/agents/**/*.md
//   user     <configDir>/agents/*.md                      (configDir = ~/.claude)
//   plugin   <plugin root>/agents/*.md, named <plugin>:<name>, for plugins enabled in
//            enabledPlugins (user settings, then project settings, then settings.local.json;
//            the last one wins). Roots come from plugins/installed_plugins.json, falling back to
//            plugins/cache/<marketplace>/<plugin>/<version>/ and the marketplace checkout.
//   builtin  general-purpose, Explore, Plan, … (not on disk)
//   listed   types the latest session offered that have no file and no plugin prefix
// and the session's `agent_listing_delta` attachments ({addedTypes, removedTypes, addedLines,
// builtInTypes, builtInPluginTypes, isInitial}), which are what Claude Code actually offered.
// These formats are internal to Claude Code and parsed defensively.
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AgentDefinition, DefSource } from '../shared/protocol';
import { localSettingsPath, projectAgentsDir, projectSettingsPath, userAgentsDir, userSettingsPath } from '../../bridge/claude-layout.mjs';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const MAX_FILE_BYTES = 256 * 1024;
const MAX_FILES_PER_ROOT = 500;
const MAX_PROMPT = 20_000;
const MAX_DESCRIPTION = 4000;
const MAX_LIST = 200;
const MAX_LISTED_TYPES = 1000;
const PROJECT_DEPTH = 3;
const NAME_PART_RE = /^[\w.-]{1,100}$/;
const LISTED_TYPE_RE = /^[\w.:@-]{1,200}$/;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** File-backed sources (definitionFromText / readDefinitionFile). */
type FileSource = 'project' | 'user' | 'plugin';

/**
 * An opaque id: `prefix` + 16 hex digits of a hash of the source and the file (or folder), or of
 * the name when there is none. A file keeps its id when its frontmatter name changes.
 */
export function opaqueId(prefix: string, source: string, file: string | undefined, name: string): string {
  return `${prefix}${crypto.createHash('sha256').update(`${source}\0${file ? `f:${file}` : `n:${name}`}`).digest('hex').slice(0, 16)}`;
}

/**
 * A definition's id: a hash of its source and file, or of its name when it has no file. A file
 * keeps its id when its frontmatter name changes; two files with the same name differ.
 */
export function definitionId(source: DefSource, file: string | undefined, name: string): string {
  return opaqueId('d', source, file, name);
}

/** Ids unique within a list: a repeated base id gets a `-<n>` suffix. */
export function uniqueIds<T extends { id: string }>(items: T[], idOf: (x: T) => string): void {
  const ids = new Set<string>();
  for (const d of items) {
    const base = idOf(d);
    let id = base;
    for (let n = 2; ids.has(id); n++) id = `${base}-${n}`;
    ids.add(id);
    d.id = id;
  }
}

// ---------------------------------------------------------------- frontmatter (YAML subset)

export interface Frontmatter {
  data: Record<string, unknown>;
  /** The markdown after the frontmatter (the system prompt). */
  body: string;
  hasFrontmatter: boolean;
  /** Set when the frontmatter is missing or cannot be read. */
  error?: string;
}

/** Value of a key whose content this parser does not read (nested mappings, anchors, tags). */
export const COMPLEX = Object.freeze({ complex: true });
const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Splits `---` frontmatter from the body and reads the subset of YAML that agent definitions
 * use: plain, single- and double-quoted scalars (also over several lines), `|` and `>` block
 * scalars, `[a, b]` and `- a` lists, comments, CRLF. Nested mappings are kept as COMPLEX.
 */
export function parseFrontmatter(raw: string): Frontmatter {
  const text = raw.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  if (!/^---[ \t]*$/.test(lines[0] ?? '')) {
    return { data: {}, body: text, hasFrontmatter: false, error: 'No frontmatter: the file must start with a line containing only ---.' };
  }
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (/^(---|\.\.\.)[ \t]*$/.test(lines[i])) {
      end = i;
      break;
    }
  }
  if (end < 0) return { data: {}, body: '', hasFrontmatter: true, error: 'The frontmatter is not closed (no second --- line).' };
  const { data, error } = parseYamlBlock(lines.slice(1, end), 2);
  return { data, body: lines.slice(end + 1).join('\n').replace(/^\n+/, ''), hasFrontmatter: true, error };
}

const isBlank = (l: string) => /^[ \t]*(#.*)?$/.test(l);
const indentOf = (l: string) => /^[ \t]*/.exec(l)![0].length;

function parseYamlBlock(lines: string[], firstLine: number): { data: Record<string, unknown>; error?: string } {
  const data: Record<string, unknown> = {};
  const errors: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) {
      i++;
      continue;
    }
    const at = firstLine + i;
    const m = /^([A-Za-z_$][\w.$-]*)[ \t]*:(?:[ \t]+(.*?))?[ \t]*$/.exec(line);
    if (!m || /^[ \t]/.test(line)) {
      errors.push(`line ${at}: expected "key: value"`);
      i++;
      continue;
    }
    const key = m[1];
    const v = m[2] ?? '';
    // Continuation: indented or blank lines, and for an empty value also "- item" lines at column 0.
    let j = i + 1;
    while (j < lines.length && (lines[j].trim() === '' || /^[ \t]/.test(lines[j]) || (v === '' && /^-( |$)/.test(lines[j])) || (v === '' && /^#/.test(lines[j])))) j++;
    const cont = lines.slice(i + 1, j);
    i = j;
    if (BAD_KEYS.has(key)) continue;
    if (Object.prototype.hasOwnProperty.call(data, key)) {
      errors.push(`line ${at}: duplicate key "${key}"`);
      continue;
    }
    try {
      data[key] = parseValue(v, cont);
    } catch (e) {
      errors.push(`line ${at} (${key}): ${(e as Error).message}`);
    }
  }
  return { data, error: errors.length ? `Invalid frontmatter: ${errors.slice(0, 3).join('; ')}` : undefined };
}

function parseValue(v: string, cont: string[]): unknown {
  const content = cont.filter((l) => !isBlank(l));
  if (v === '' || v.startsWith('#')) {
    if (!content.length) return null;
    if (content.every((l) => /^[ \t]*-( |$)/.test(l))) return content.map((l) => scalar(l.replace(/^[ \t]*-[ \t]*/, ''), true));
    return COMPLEX; // nested mapping (hooks, mcpServers, …) or a list of mappings
  }
  const block = /^([|>])([+-]?)(\d?)([+-]?)[ \t]*(#.*)?$/.exec(v);
  if (block) return blockScalar(block[1] === '>', block[2] || block[4], block[3] ? Number(block[3]) : 0, cont);
  if (v[0] === '"' || v[0] === "'") {
    const { value, rest } = quoted([v, ...cont].join('\n'));
    if (rest.split('\n').some((l) => !isBlank(l))) throw new Error('unexpected text after the closing quote');
    return value;
  }
  if (v[0] === '[') {
    const src = [v, ...content.map((l) => l.trim())].join(' ');
    const close = src.lastIndexOf(']');
    if (close < 0) throw new Error('unterminated [ list');
    const after = src.slice(close + 1).trim();
    if (after && !after.startsWith('#')) throw new Error('unexpected text after ]');
    return flowList(src.slice(1, close));
  }
  if (v[0] === '{' || v[0] === '&' || v[0] === '*' || v[0] === '!') return COMPLEX;
  // Plain scalar, possibly folded over indented continuation lines.
  const parts = [v.replace(/[ \t]+#.*$/, ''), ...content.map((l) => l.trim().replace(/[ \t]+#.*$/, ''))];
  return scalar(parts.join(' '), false);
}

/** A plain or quoted scalar inside a list; plain scalars get YAML's core types. */
function scalar(s: string, allowQuotes: boolean): unknown {
  const raw = s.trim();
  if (allowQuotes && (raw[0] === '"' || raw[0] === "'")) {
    const { value, rest } = quoted(raw);
    if (rest.trim() && !rest.trim().startsWith('#')) throw new Error('unexpected text after the closing quote');
    return value;
  }
  const t = raw.replace(/[ \t]+#.*$/, '').trim();
  if (t === '' || t === '~' || t === 'null' || t === 'Null' || t === 'NULL') return null;
  if (/^(true|True|TRUE)$/.test(t)) return true;
  if (/^(false|False|FALSE)$/.test(t)) return false;
  if (/^[-+]?\d+(\.\d+)?$/.test(t)) return Number(t);
  return t;
}

const DQ_ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '0': '\0', a: '\x07', e: '\x1b', v: '\v', '"': '"', '\\': '\\', '/': '/', ' ': ' ', N: '\u0085', _: '\u00a0' };

/** A single- or double-quoted scalar at the start of `s` (line breaks fold to spaces); returns the rest. */
function quoted(s: string): { value: string; rest: string } {
  const q = s[0];
  let out = '';
  let i = 1;
  const fold = () => {
    // s[i] is '\n': drop trailing spaces, skip the next lines' indentation; empty lines are newlines.
    out = out.replace(/[ \t]+$/, '');
    let breaks = 0;
    while (i < s.length && (s[i] === '\n' || s[i] === ' ' || s[i] === '\t')) {
      if (s[i] === '\n') breaks++;
      i++;
    }
    out += breaks > 1 ? '\n'.repeat(breaks - 1) : ' ';
  };
  while (i < s.length) {
    const c = s[i];
    if (c === q) {
      if (q === "'" && s[i + 1] === "'") {
        out += "'";
        i += 2;
        continue;
      }
      return { value: out, rest: s.slice(i + 1) };
    }
    if (c === '\n') {
      fold();
      continue;
    }
    if (q === '"' && c === '\\') {
      const e = s[i + 1];
      if (e === '\n') {
        i += 2;
        while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
        continue;
      }
      if (e === 'x' || e === 'u' || e === 'U') {
        const n = e === 'x' ? 2 : e === 'u' ? 4 : 8;
        const hex = s.slice(i + 2, i + 2 + n);
        if (!new RegExp(`^[0-9a-fA-F]{${n}}$`).test(hex)) throw new Error('invalid escape');
        out += String.fromCodePoint(parseInt(hex, 16));
        i += 2 + n;
        continue;
      }
      if (e === undefined || !(e in DQ_ESCAPES)) throw new Error('invalid escape');
      out += DQ_ESCAPES[e];
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  throw new Error('unterminated quoted string');
}

function flowList(inner: string): unknown[] {
  const items: unknown[] = [];
  let cur = '';
  let q: string | null = null;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (q) {
      cur += c;
      if (c === '\\' && q === '"') cur += inner[++i] ?? '';
      else if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'") q = c;
    else if (c === '[' || c === ']' || c === '{' || c === '}') throw new Error('nested lists or mappings are not supported');
    else if (c === ',') {
      items.push(cur);
      cur = '';
      continue;
    }
    cur += c;
  }
  if (q) throw new Error('unterminated quoted string');
  items.push(cur);
  return items.filter((x) => String(x).trim() !== '').map((x) => scalar(String(x), true));
}

function blockScalar(folded: boolean, chomp: string, explicitIndent: number, cont: string[]): string {
  const first = cont.find((l) => l.trim() !== '');
  if (first === undefined) return '';
  const ind = explicitIndent || indentOf(first);
  const lines = cont.map((l) => (l.trim() === '' ? '' : l.slice(Math.min(ind, indentOf(l)))));
  let text: string;
  if (!folded) text = lines.join('\n');
  else {
    text = '';
    let prev: 'none' | 'text' | 'more' | 'empty' = 'none';
    for (const l of lines) {
      const more = /^[ \t]/.test(l);
      if (l === '') {
        text += '\n';
        prev = 'empty';
      } else if (prev === 'text' && !more) {
        text += ` ${l}`;
        prev = 'text';
      } else {
        text += (prev === 'none' || prev === 'empty' ? '' : '\n') + l;
        prev = more ? 'more' : 'text';
      }
    }
  }
  const body = text.replace(/\n+$/, '');
  const trailing = text.length - body.length;
  if (chomp === '-') return body;
  if (chomp === '+') return body + '\n'.repeat(Math.max(1, trailing + 1));
  return body ? `${body}\n` : '';
}

// ---------------------------------------------------------------- names, template

/** Names for new definitions: lowercase letters, digits and hyphens (Claude Code's convention). */
export const AGENT_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
export const MODEL_CHOICES = ['inherit', 'sonnet', 'opus', 'haiku'] as const;
export type ModelChoice = (typeof MODEL_CHOICES)[number];

/**
 * Why a name cannot be used for a new definition (or skill), or undefined when it can. The rule
 * (lowercase letters, digits and hyphens) also keeps the name a single, safe path segment.
 */
export function validateAgentName(name: unknown, example = 'code-reviewer'): string | undefined {
  if (typeof name !== 'string' || !name) return 'Enter a name.';
  if (name.length > 64) return 'Use at most 64 characters.';
  if (!AGENT_NAME_RE.test(name)) return `Use lowercase letters, digits and hyphens, starting and ending with a letter or digit (for example ${example}).`;
  return undefined;
}

const DESCRIBE_SUBAGENT = 'Describe when Claude should use this subagent: Claude reads the description to decide when to delegate.';

/** Why a one-line description cannot be used (`empty` is the message for a blank one), or undefined. */
export function validateDescription(d: unknown, empty = DESCRIBE_SUBAGENT): string | undefined {
  if (typeof d !== 'string' || !d.trim()) return empty;
  if (/[\u0000-\u001f\u007f]/.test(d)) return 'Use a single line (no line breaks or control characters).';
  if (d.length > 1024) return `Use at most 1024 characters (${d.length} now).`;
  return undefined;
}

/** A new definition file. Values are JSON-quoted, which YAML reads as double-quoted scalars. */
export function agentTemplate(o: { name: string; description: string; model?: ModelChoice }): string {
  return [
    '---',
    `name: ${JSON.stringify(o.name)}`,
    `description: ${JSON.stringify(o.description.trim())}`,
    `model: ${o.model ?? 'inherit'}`,
    '# tools: Read, Grep, Glob, Bash   # uncomment to limit the tools (default: all tools of the main conversation)',
    '# color: blue',
    '---',
    '',
    'You are a … (one sentence: the role and the expertise this subagent brings).',
    '',
    '## How to work',
    '',
    '- …',
    '',
    '## What to return',
    '',
    'The main conversation only sees your final message: end with a short report of what you found or changed.',
    '',
  ].join('\n');
}

/** Line (0-based) of the system prompt in agentTemplate(), where the editor cursor goes. */
export const TEMPLATE_BODY_LINE = 8;

// ---------------------------------------------------------------- listing deltas

/** What Claude Code offered in a session: cumulative `agent_listing_delta` state. */
export interface AgentListing {
  /** Agent type -> its listing line ("- name: description (Tools: …)"). */
  types: Map<string, string | undefined>;
  builtIn: string[];
  builtInPlugin: string[];
  /** Incremented on every change. */
  version: number;
  at?: number;
}

export const newListing = (): AgentListing => ({ types: new Map(), builtIn: [], builtInPlugin: [], version: 0 });

const strList = (v: unknown, n = MAX_LISTED_TYPES): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, n) : []);

/** Applies one `agent_listing_delta` attachment (`isInitial` resets). Returns true when the listing changed. */
export function applyListingDelta(l: AgentListing, att: Json, at?: number): boolean {
  if (!att || typeof att !== 'object' || att.type !== 'agent_listing_delta') return false;
  const before = listingSignature(l);
  const added = strList(att.addedTypes).filter((t) => LISTED_TYPE_RE.test(t));
  const lines = strList(att.addedLines, MAX_LISTED_TYPES * 2);
  if (att.isInitial === true) {
    l.types.clear();
    l.builtIn = [];
    l.builtInPlugin = [];
  }
  for (const t of strList(att.removedTypes)) l.types.delete(t);
  for (const t of added) {
    if (l.types.size >= MAX_LISTED_TYPES && !l.types.has(t)) break;
    const line = lines.find((x) => x.startsWith(`- ${t}: `) || x === `- ${t}`);
    l.types.set(t, line !== undefined ? clip(line, MAX_DESCRIPTION) : l.types.get(t));
  }
  const bi = strList(att.builtInTypes).filter((t) => LISTED_TYPE_RE.test(t));
  if (bi.length || att.isInitial === true) l.builtIn = bi;
  const bpi = strList(att.builtInPluginTypes).filter((t) => LISTED_TYPE_RE.test(t));
  if (bpi.length || att.isInitial === true) l.builtInPlugin = bpi;
  if (listingSignature(l) === before) return false;
  l.version++;
  if (at !== undefined) l.at = at;
  return true;
}

const listingSignature = (l: AgentListing) => JSON.stringify([[...l.types], l.builtIn, l.builtInPlugin]);

/** Description and tools from a listing line "- name: description (Tools: Read, Edit)". */
export function parseListingLine(type: string, line: string | undefined): { description?: string; tools?: string[]; disallowedTools?: string[] } {
  if (!line) return {};
  const prefix = `- ${type}: `;
  let rest = line.startsWith(prefix) ? line.slice(prefix.length) : line.replace(/^-\s*/, '');
  let tools: string[] | undefined;
  let disallowedTools: string[] | undefined;
  // The last " (Tools: …)" group; tool names can carry parentheses themselves, e.g. Agent(plugin:x).
  const open = rest.lastIndexOf(' (Tools: ');
  if (open >= 0 && rest.trimEnd().endsWith(')')) {
    const t = rest.trimEnd().slice(open + ' (Tools: '.length, -1).trim();
    rest = rest.slice(0, open);
    const except = /^All tools except (.*)$/i.exec(t);
    if (except) disallowedTools = splitList(except[1]);
    else if (t !== '*' && t) tools = splitList(t);
  }
  return { description: rest.trim() || undefined, tools, disallowedTools };
}

// ---------------------------------------------------------------- definition files

/** Splits "Read, Bash(git log:*, git diff:*), Grep" on the commas outside parentheses. */
function splitList(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const c of s) {
    if (c === '(') depth++;
    else if (c === ')') depth = Math.max(0, depth - 1);
    if (c === ',' && depth === 0) {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out
    .map((x) => x.trim())
    .filter(Boolean)
    .slice(0, MAX_LIST)
    .map((x) => clip(x, 200));
}

function toolList(v: unknown): string[] | undefined | Error {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'string') return splitList(v);
  if (Array.isArray(v)) return v.filter((x) => x !== null && typeof x !== 'object').map((x) => clip(String(x), 200)).slice(0, MAX_LIST);
  return new Error('must be a list or a comma-separated string');
}

/** A frontmatter value as text (numbers and booleans too), or an Error for lists and mappings. */
export const frontmatterText = (v: unknown): string | undefined | Error => {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'string') return v.trim() || undefined;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return new Error('must be text');
};
const text = frontmatterText;

/** Collects field problems: `field(key, value)` returns the value, or records why it is invalid. */
export function fieldReader(problems: string[]) {
  return <T>(key: string, v: T | Error | undefined): T | undefined => {
    if (v instanceof Error) {
      problems.push(`"${key}" ${v.message}`);
      return undefined;
    }
    return v;
  };
}

/** The frontmatter keys not in `known`, as display strings (nested values as "(nested settings)"), bounded. */
export function frontmatterSettings(data: Record<string, unknown>, known: ReadonlySet<string>): Array<[string, string]> | undefined {
  const settings: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(data)) {
    if (known.has(k) || settings.length >= 30) continue;
    settings.push([clip(k, 60), v === COMPLEX ? '(nested settings)' : Array.isArray(v) ? clip(v.map(String).join(', '), 300) : clip(String(v), 300)]);
  }
  return settings.length ? settings : undefined;
}

const KNOWN_KEYS = new Set(['name', 'description', 'model', 'tools', 'disallowedTools', 'color']);

/** Reads one definition file's content into a definition (the effective name gets the plugin prefix). */
export function definitionFromText(content: string, file: string, source: FileSource, plugin?: string): AgentDefinition {
  const fm = parseFrontmatter(content);
  const problems: string[] = fm.error ? [fm.error] : [];
  const field = fieldReader(problems);
  const d = fm.data;
  const base = path.basename(file).replace(/\.md$/i, '');
  const rawName = field('name', text(d.name));
  const description = field('description', text(d.description));
  if (fm.hasFrontmatter && !fm.error) {
    if (!rawName) problems.push('Missing required field "name".');
    if (!description) problems.push('Missing required field "description".');
  }
  const short = rawName ?? base;
  const settings = frontmatterSettings(d, KNOWN_KEYS);
  const color = field('color', text(d.color));
  const name = plugin ? `${plugin}:${short}` : short;
  return {
    id: definitionId(source, file, name),
    name,
    description: description ? clip(description, MAX_DESCRIPTION) : undefined,
    model: field('model', text(d.model)),
    tools: field('tools', toolList(d.tools)),
    disallowedTools: field('disallowedTools', toolList(d.disallowedTools)),
    color: color ? clip(color.toLowerCase(), 30) : undefined,
    source,
    plugin,
    path: file,
    editable: source === 'project' || source === 'user',
    parseError: problems.length ? clip(problems.join(' '), 600) : undefined,
    settings,
    prompt: fm.body ? clip(fm.body, MAX_PROMPT) : undefined,
    promptLength: fm.body.length || undefined,
  };
}

function readDefinitionFile(file: string, source: FileSource, plugin?: string): AgentDefinition | undefined {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return undefined;
  }
  if (!st.isFile()) return undefined;
  if (st.size > MAX_FILE_BYTES) {
    const base = path.basename(file).replace(/\.md$/i, '');
    const name = plugin ? `${plugin}:${base}` : base;
    return { id: definitionId(source, file, name), name, source, plugin, path: file, editable: source !== 'plugin', parseError: `The file is larger than ${MAX_FILE_BYTES / 1024} KB and was not read.` };
  }
  try {
    return definitionFromText(fs.readFileSync(file, 'utf8'), file, source, plugin);
  } catch {
    return undefined;
  }
}

/** `*.md` files under dir (sorted, depth-limited; symbolic links are followed, loops are cut by the depth). */
function markdownFiles(dir: string, depth: number): string[] {
  const out: string[] = [];
  const walk = (d: string, level: number) => {
    let names: string[];
    try {
      names = fs.readdirSync(d).sort();
    } catch {
      return;
    }
    for (const n of names) {
      if (out.length >= MAX_FILES_PER_ROOT) return;
      if (n.startsWith('.')) continue;
      const p = path.join(d, n);
      let st: fs.Stats;
      try {
        st = fs.statSync(p);
      } catch {
        continue;
      }
      if (st.isFile() && n.endsWith('.md')) out.push(p);
      else if (st.isDirectory() && level < depth) walk(p, level + 1);
    }
  };
  walk(dir, 1);
  return out;
}

export interface DefinitionScope {
  /** The open workspace (project definitions); undefined without a workspace. */
  workspaceRoot?: string;
  /** Claude Code's config dir (~/.claude). */
  configDir: string;
  /** For display paths (default: os.homedir()). */
  home?: string;
}

/** Where definitions of an editable source live. */
export function agentsDir(source: 'project' | 'user', scope: DefinitionScope): string | undefined {
  if (source === 'user') return userAgentsDir(scope.configDir);
  return scope.workspaceRoot ? projectAgentsDir(scope.workspaceRoot) : undefined;
}

/** A small JSON file, or undefined when missing, too big or not JSON. */
export function readJsonFile(p: string, maxBytes = 4 * 1024 * 1024): Json {
  try {
    const st = fs.statSync(p);
    if (!st.isFile() || st.size > maxBytes) return undefined;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return undefined;
  }
}

/** Plugin keys ("<plugin>@<marketplace>") enabled in Claude Code's settings; later files win. */
export function enabledPlugins(scope: DefinitionScope): string[] {
  const files = [userSettingsPath(scope.configDir)];
  if (scope.workspaceRoot) files.push(projectSettingsPath(scope.workspaceRoot), localSettingsPath(scope.workspaceRoot));
  const state = new Map<string, boolean>();
  for (const f of files) {
    const ep = readJsonFile(f, 1024 * 1024)?.enabledPlugins;
    if (Array.isArray(ep)) {
      for (const k of ep) if (typeof k === 'string') state.set(k, true);
    } else if (ep && typeof ep === 'object') {
      for (const [k, v] of Object.entries(ep)) if (typeof v === 'boolean') state.set(k, v);
    }
  }
  return [...state].filter(([k, on]) => on && splitPluginKey(k)).map(([k]) => k);
}

/** "<plugin>@<marketplace>" with safe parts (they become path segments), else undefined. */
export function splitPluginKey(key: string): { plugin: string; marketplace?: string } | undefined {
  const at = key.lastIndexOf('@');
  const plugin = at > 0 ? key.slice(0, at) : key;
  const marketplace = at > 0 ? key.slice(at + 1) : undefined;
  if (!NAME_PART_RE.test(plugin) || plugin === '.' || plugin === '..') return undefined;
  if (marketplace !== undefined && (!NAME_PART_RE.test(marketplace) || marketplace === '.' || marketplace === '..')) return undefined;
  return { plugin, marketplace };
}

export const isDir = (p: string) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};
/** True when `p` is `root` or inside it (lexically: resolve symbolic links first where that matters). */
export const inside = (root: string, p: string) => {
  const rel = path.relative(root, p);
  return rel === '' || (!!rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

/** The path shown to the user: relative to the workspace, or with ~ for the home folder. */
export function displayPathOf(scope: DefinitionScope): (p: string) => string {
  const home = scope.home ?? os.homedir();
  return (p) => {
    if (scope.workspaceRoot && inside(scope.workspaceRoot, p)) return path.relative(scope.workspaceRoot, p);
    return home && inside(home, p) ? `~${path.sep}${path.relative(home, p)}` : p;
  };
}

/** Paths a plugin manifest lists under `key` ("agents", "skills": a string or a list), resolved inside the plugin. */
export function manifestPaths(root: string, key: string): string[] {
  const manifest = readJsonFile(path.join(root, '.claude-plugin', 'plugin.json'), 1024 * 1024);
  const v = manifest?.[key];
  const list: unknown[] = typeof v === 'string' ? [v] : Array.isArray(v) ? v : [];
  return list
    .slice(0, 50)
    .filter((rel): rel is string => typeof rel === 'string')
    .map((rel) => path.resolve(root, rel))
    .filter((p) => inside(root, p));
}

/** Install folder of each enabled plugin that can be found. */
export function pluginRoots(scope: DefinitionScope): Array<{ key: string; plugin: string; root: string }> {
  const pluginsDir = path.join(scope.configDir, 'plugins');
  const installed = readJsonFile(path.join(pluginsDir, 'installed_plugins.json'));
  const table = installed && typeof installed === 'object' ? (installed.plugins && typeof installed.plugins === 'object' ? installed.plugins : installed) : {};
  const out: Array<{ key: string; plugin: string; root: string }> = [];
  for (const key of enabledPlugins(scope)) {
    const parts = splitPluginKey(key)!;
    const candidates: string[] = [];
    const entry = Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
    for (const e of Array.isArray(entry) ? entry : entry ? [entry] : []) {
      if (!e || typeof e !== 'object' || typeof e.installPath !== 'string' || !path.isAbsolute(e.installPath)) continue;
      // Project- or local-scoped installs only apply to their own project.
      if (typeof e.projectPath === 'string' && (!scope.workspaceRoot || path.resolve(e.projectPath) !== path.resolve(scope.workspaceRoot))) continue;
      candidates.push(e.installPath);
    }
    if (parts.marketplace) {
      const cache = path.join(pluginsDir, 'cache', parts.marketplace, parts.plugin);
      const versions = (() => {
        try {
          return fs
            .readdirSync(cache)
            .map((n) => path.join(cache, n))
            .filter(isDir)
            .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
        } catch {
          return [];
        }
      })();
      candidates.push(...versions, cache);
      const mkt = path.join(pluginsDir, 'marketplaces', parts.marketplace);
      const manifest = readJsonFile(path.join(mkt, '.claude-plugin', 'marketplace.json'));
      const listed = Array.isArray(manifest?.plugins) ? manifest.plugins.find((p: Json) => p && p.name === parts.plugin) : undefined;
      if (typeof listed?.source === 'string') {
        const p = path.resolve(mkt, listed.source);
        if (inside(mkt, p)) candidates.push(p);
      }
      candidates.push(path.join(mkt, 'plugins', parts.plugin));
    }
    // A plugin root has a manifest folder, or (older layouts) the agents or skills it provides.
    const root = candidates.find((c) => isDir(path.join(c, 'agents')) || isDir(path.join(c, 'skills')) || isDir(path.join(c, '.claude-plugin')));
    if (root) out.push({ key, plugin: parts.plugin, root });
  }
  return out;
}

/** Agent folders and files of a plugin: agents/ plus the manifest's "agents" paths (inside the plugin only). */
function pluginAgentFiles(root: string): string[] {
  const files = new Set(markdownFiles(path.join(root, 'agents'), 2));
  for (const p of manifestPaths(root, 'agents')) {
    if (p.endsWith('.md')) files.add(p);
    else for (const f of markdownFiles(p, 2)) files.add(f);
  }
  return [...files];
}

/** Reads the definition files of every source (no built-ins, no listing). */
export function scanDefinitionFiles(scope: DefinitionScope): AgentDefinition[] {
  const out: AgentDefinition[] = [];
  const display = displayPathOf(scope);
  const add = (d: AgentDefinition | undefined) => {
    if (d) out.push({ ...d, display: d.path ? display(d.path) : undefined });
  };
  const project = agentsDir('project', scope);
  if (project) for (const f of markdownFiles(project, PROJECT_DEPTH)) add(readDefinitionFile(f, 'project'));
  for (const f of markdownFiles(agentsDir('user', scope)!, 1)) add(readDefinitionFile(f, 'user'));
  const seenRoots = new Set<string>();
  for (const { plugin, root } of pluginRoots(scope)) {
    if (seenRoots.has(root)) continue;
    seenRoots.add(root);
    for (const f of pluginAgentFiles(root)) add(readDefinitionFile(f, 'plugin', plugin));
  }
  return out;
}

// ---------------------------------------------------------------- merge

/** Claude Code's built-in agent types, used when no session listing is available. */
export const FALLBACK_BUILTINS: Array<[string, string]> = [
  ['general-purpose', 'General-purpose agent for researching complex questions, searching for code and running multi-step tasks.'],
  ['Explore', 'Fast, read-only agent for searching and exploring a codebase.'],
  ['Plan', 'Software architect agent for designing implementation plans.'],
  ['statusline-setup', "Configures the user's Claude Code status line."],
  ['claude-code-guide', 'Answers questions about Claude Code, the Claude Agent SDK and the Claude API.'],
];

const RANK: Record<DefSource, number> = { project: 0, user: 1, plugin: 2, builtin: 3, listed: 4 };

export interface MergeOptions {
  /**
   * Listing-only types to leave out: names whose file the user just deleted, which the
   * listing of a session that loaded them before still names.
   */
  hideListed?: ReadonlySet<string>;
}

/**
 * Adds the built-in types and the types only the listing knows, then applies precedence:
 * project > user > plugin > built-in, and within a source the first file (by path). The losers
 * get `shadowedBy`. A file Claude Code cannot load (parseError) shadows nothing. A listed type
 * without a file is a plugin agent when it has a plugin prefix (`<plugin>:<name>`) or the
 * listing calls it a built-in plugin type; otherwise it is `listed` (a file removed or renamed
 * since the session loaded it, managed settings, --agents, the SDK). Every definition gets a
 * unique id. Sorted by source, then name.
 */
export function mergeDefinitions(files: AgentDefinition[], listing?: AgentListing, opts: MergeOptions = {}): AgentDefinition[] {
  const all: AgentDefinition[] = files.map((d) => ({ ...d, shadowedBy: undefined }));
  const known = new Set(all.map((d) => d.name));
  const builtIns = listing && listing.builtIn.length ? listing.builtIn.map((n) => [n, undefined] as [string, string | undefined]) : FALLBACK_BUILTINS;
  for (const [name, fallback] of builtIns) {
    const l = parseListingLine(name, listing?.types.get(name));
    all.push({ id: '', name, description: l.description ?? fallback, tools: l.tools, disallowedTools: l.disallowedTools, source: 'builtin', editable: false });
    known.add(name);
  }
  if (listing) {
    const pluginTypes = new Set(listing.builtInPlugin);
    for (const [type, line] of listing.types) {
      if (known.has(type) || opts.hideListed?.has(type)) continue;
      const l = parseListingLine(type, line);
      const colon = type.indexOf(':');
      const plugin = colon > 0 || pluginTypes.has(type);
      all.push({
        id: '',
        name: type,
        description: l.description,
        tools: l.tools,
        disallowedTools: l.disallowedTools,
        source: plugin ? 'plugin' : 'listed',
        plugin: colon > 0 ? type.slice(0, colon) : undefined,
        editable: false,
        fromListingOnly: true,
      });
      known.add(type);
    }
  }
  // Ids: recomputed for every entry (files may come from elsewhere), unique within the list.
  uniqueIds(all, (d) => definitionId(d.source, d.path, d.name));
  all.sort((a, b) => RANK[a.source] - RANK[b.source] || (a.path ?? '').localeCompare(b.path ?? ''));
  const winners = new Map<string, AgentDefinition>();
  for (const d of all) {
    if (d.parseError) continue;
    const w = winners.get(d.name);
    if (w) d.shadowedBy = w.source;
    else winners.set(d.name, d);
  }
  return all.sort((a, b) => RANK[a.source] - RANK[b.source] || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || (a.path ?? '').localeCompare(b.path ?? ''));
}

/** Every definition visible from the scope: files, built-ins and listing-only types, with precedence applied. */
export function discoverDefinitions(scope: DefinitionScope & { listing?: AgentListing }): AgentDefinition[] {
  return mergeDefinitions(scanDefinitionFiles(scope), scope.listing);
}

// ---------------------------------------------------------------- delete guard

/**
 * Checks that `file` may be deleted as a definition of `agentsDir`: an absolute `.md` path that
 * is a regular file (not a symbolic link) whose real path is inside the real agents folder.
 * Returns the real path to delete, or why not.
 */
export function checkDeletable(file: string, dir: string): { path: string } | { error: string } {
  if (typeof file !== 'string' || !path.isAbsolute(file) || file.includes('\0')) return { error: 'The path is not absolute.' };
  if (!file.endsWith('.md')) return { error: 'Only .md definition files can be deleted.' };
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch {
    return { error: 'The file no longer exists.' };
  }
  if (st.isSymbolicLink()) return { error: 'The file is a symbolic link; delete it (or its target) yourself.' };
  if (!st.isFile()) return { error: 'The path is not a regular file.' };
  let real: string;
  let realDir: string;
  try {
    real = fs.realpathSync(file);
    realDir = fs.realpathSync(dir);
  } catch {
    return { error: 'The file or its agents folder cannot be resolved.' };
  }
  if (!inside(realDir, real) || real === realDir) return { error: 'The file is not inside the agents folder.' };
  return { path: real };
}
