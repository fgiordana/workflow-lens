// The settings Claude Code would use in a workspace folder: its settings files merged in Claude
// Code's precedence order, each effective value with the file (and line) it comes from, the values
// it overrides, and what the JSON schema shipped with the Claude Code extension says about it.
// No VS Code dependency; read-only.
//
// Sources, lowest precedence first (Claude Code's schema: "user < project < local < flag < policy"):
//   user      <configDir>/settings.json
//   project   <folder>/.claude/settings.json
//   local     <folder>/.claude/settings.local.json
//   managed   <managed dir>/managed-settings.json, then <managed dir>/managed-settings.d/*.json by
//             name (later files win), or, when present, the MDM profile
//             (/Library/Managed Preferences/[<user>/]com.anthropic.claudecode.plist), which Claude Code
//             uses instead of the file unless it sets managedSourcesBehavior "merge"
// Not visible here: server-managed settings, --settings / SDK flag settings, environment variables.
//
// Merge (as Claude Code documents it for permission rules, and its "merged across settings
// sources" descriptions): objects merge key by key, arrays are combined (duplicates removed), any
// other value is replaced by the higher scope's. A few keys have stricter rules of their own
// (managed-only keys, keys ignored in project settings); those are flagged from the schema's
// descriptions, not modelled.
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SettingEntry, SettingItem, SettingOverride, SettingsScope, SettingsSourceView, SettingsView, SettingValue } from '../shared/context';
import { SETTINGS_GROUPS, settingsGroup } from '../shared/context';
import { localSettingsPath, projectSettingsPath, userSettingsPath } from '../../bridge/claude-layout.mjs';
import { JsonError, getProp, parseJson, type JNode } from '../host/jsonEdit';
import { displayPathOf } from './definitions';
import type { ContextFlags } from './context';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Claude Code refuses settings files from 2 MiB. */
const MAX_SETTINGS_BYTES = 2 * 1024 * 1024;
const MAX_SCHEMA_BYTES = 8 * 1024 * 1024;
const MAX_DROPINS = 50;
/** Objects deeper than this are shown whole. */
const FLAT_DEPTH = 5;
const MAX_ENTRIES = 2000;
const MAX_ITEMS = 500;
const MAX_ISSUES = 300;
const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const HIDDEN = '••••••';

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

// ---------------------------------------------------------------- sources

export interface SettingsSourceFile {
  id: string;
  scope: SettingsScope;
  label: string;
  path: string;
  exists: boolean;
  /** Claude Code uses it (see the managed tier). */
  active: boolean;
  text?: string;
  value?: Record<string, unknown>;
  tree?: JNode;
  mtime?: number;
  error?: string;
  errorLine?: number;
  note?: string;
}

/** An MDM profile read by the host (plutil): its path, and the value or why it could not be read. */
export interface MdmProfile {
  path: string;
  value?: unknown;
  error?: string;
}

/** The MDM profiles Claude Code reads on macOS (device-level first, then the user's). */
export const mdmProfilePaths = (user: string = os.userInfo().username) => [
  '/Library/Managed Preferences/com.anthropic.claudecode.plist',
  path.join('/Library/Managed Preferences', user, 'com.anthropic.claudecode.plist'),
];

/** A managed drop-in's source id: 'dropin-' and 12 hex digits of a hash of its file name. */
export const dropinId = (name: string) => `dropin-${crypto.createHash('sha256').update(name).digest('hex').slice(0, 12)}`;

/** Reads one settings file (strict JSON, an object at the top level). Never throws. */
export function readSettingsFile(file: string, id: string, scope: SettingsScope, label: string): SettingsSourceFile {
  const src: SettingsSourceFile = { id, scope, label, path: file, exists: false, active: true };
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return src;
  }
  src.exists = true;
  src.mtime = st.mtimeMs;
  if (!st.isFile()) return { ...src, error: 'Not a regular file.' };
  if (st.size > MAX_SETTINGS_BYTES) return { ...src, error: 'Larger than 2 MiB: Claude Code does not read it.' };
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return { ...src, error: `Could not be read: ${(e as Error).message}` };
  }
  src.text = raw;
  if (!raw.trim()) return { ...src, value: {}, note: 'Empty file.' };
  try {
    const p = parseJson(raw);
    src.text = p.text;
    if (!isObj(p.value)) return { ...src, error: 'The top level must be a JSON object.', errorLine: 1 };
    src.value = p.value;
    src.tree = p.tree;
  } catch (e) {
    const offset = e instanceof JsonError ? e.offset : -1;
    const text = raw.replace(/^﻿/, '');
    src.error = `Invalid JSON: ${(e as Error).message}`;
    if (offset >= 0) src.errorLine = text.slice(0, offset).split('\n').length;
  }
  return src;
}

/** Every settings source of a folder, lowest precedence first, with the managed tier resolved. */
export function readSettingsSources(o: { folder?: string; configDir: string; managedDir: string; mdm?: MdmProfile[] }): SettingsSourceFile[] {
  const out: SettingsSourceFile[] = [readSettingsFile(userSettingsPath(o.configDir), 'user', 'user', 'User settings')];
  if (o.folder) {
    out.push(readSettingsFile(projectSettingsPath(o.folder), 'project', 'project', 'Project settings'));
    out.push(readSettingsFile(localSettingsPath(o.folder), 'local', 'local', 'Local settings'));
  }
  const file = readSettingsFile(path.join(o.managedDir, 'managed-settings.json'), 'managed', 'managed', 'Managed settings');
  const dropins: SettingsSourceFile[] = [];
  const dropDir = path.join(o.managedDir, 'managed-settings.d');
  let names: string[] = [];
  try {
    names = fs
      .readdirSync(dropDir)
      .filter((n) => n.endsWith('.json') && !n.startsWith('.'))
      .sort()
      .slice(0, MAX_DROPINS);
  } catch {
    /* no drop-ins */
  }
  // Ids from the file name, so that an id the webview holds never points to another file after a drop-in is added or removed.
  for (const n of names) dropins.push(readSettingsFile(path.join(dropDir, n), dropinId(n), 'managed', `Managed drop-in ${n}`));
  const mdm = (o.mdm ?? []).find((m) => m.value !== undefined || m.error);
  let mdmSource: SettingsSourceFile | undefined;
  if (mdm) {
    mdmSource = { id: 'mdm', scope: 'managed', label: 'Managed profile (MDM)', path: mdm.path, exists: true, active: true };
    if (mdm.error) mdmSource.error = mdm.error;
    else if (!isObj(mdm.value)) mdmSource.error = 'The profile is not a dictionary of settings.';
    else mdmSource.value = mdm.value;
  }
  const fileTier = [file, ...dropins];
  if (mdmSource?.value) {
    const merge = mdmSource.value.managedSourcesBehavior === 'merge';
    for (const s of fileTier) {
      if (!s.exists) continue;
      s.active = merge;
      s.note = merge ? 'Merged under the MDM profile (managedSourcesBehavior "merge").' : 'Not used: the MDM profile takes precedence (managedSourcesBehavior "first-wins").';
    }
  }
  out.push(...fileTier.filter((s) => s.exists || s.id === 'managed'));
  if (mdmSource) out.push(mdmSource);
  return out;
}

/** The sources whose values take part in the merge, lowest precedence first. */
export const activeSources = (sources: SettingsSourceFile[]) => sources.filter((s) => s.active && s.value);

// ---------------------------------------------------------------- merge

/** Merges settings objects, lowest precedence first: objects key by key, arrays combined without duplicates, other values replaced. */
export function mergeSettings(values: unknown[]): Record<string, unknown> {
  let out: Record<string, unknown> = {};
  for (const v of values) if (isObj(v)) out = mergeInto(out, v, 0) as Record<string, unknown>;
  return out;
}

function mergeInto(base: unknown, over: unknown, depth: number): unknown {
  if (depth > 64) return over;
  if (Array.isArray(base) && Array.isArray(over)) {
    const out = [...base];
    for (const x of over) if (!out.some((y) => same(x, y))) out.push(x);
    return out;
  }
  if (isObj(base) && isObj(over)) {
    const out: Record<string, unknown> = { ...base };
    for (const [k, v] of Object.entries(over)) {
      if (BAD_KEYS.has(k)) continue;
      out[k] = k in out ? mergeInto(out[k], v, depth + 1) : clone(v);
    }
    return out;
  }
  return clone(over);
}

const clone = (v: unknown): unknown => (v && typeof v === 'object' ? JSON.parse(JSON.stringify(v)) : v);

// ---------------------------------------------------------------- flatten, lines

interface Leaf {
  path: string[];
  value: unknown;
}

/** Leaves of a settings object: scalars, arrays, empty objects, and objects below FLAT_DEPTH kept whole. */
export function flattenSettings(v: unknown, prefix: string[] = [], out: Leaf[] = []): Leaf[] {
  if (out.length >= MAX_ENTRIES) return out;
  if (isObj(v) && Object.keys(v).length && prefix.length < FLAT_DEPTH) {
    for (const [k, x] of Object.entries(v)) if (!BAD_KEYS.has(k)) flattenSettings(x, [...prefix, k], out);
  } else if (prefix.length) out.push({ path: prefix, value: v });
  return out;
}

/** 1-based line of an offset. */
const lineAt = (text: string, offset: number) => {
  let n = 1;
  for (let i = text.indexOf('\n'); i >= 0 && i < offset; i = text.indexOf('\n', i + 1)) n++;
  return n;
};

/** The JSON node of a key path in a parsed settings file, and the offset of its key. */
function nodeAt(tree: JNode | undefined, keys: readonly string[]): { node: JNode; keyStart: number } | undefined {
  let n = tree;
  let keyStart = n?.start ?? 0;
  for (const k of keys) {
    const p = getProp(n, k);
    if (!p) return undefined;
    keyStart = p.start;
    n = p.value;
  }
  return n ? { node: n, keyStart } : undefined;
}

/** 1-based line of a key path in a source (the deepest key that exists), or undefined. */
export function lineOf(src: Pick<SettingsSourceFile, 'tree' | 'text'>, keys: readonly string[]): number | undefined {
  if (!src.tree || src.text === undefined) return undefined;
  for (let n = keys.length; n > 0; n--) {
    const at = nodeAt(src.tree, keys.slice(0, n));
    if (at) return lineAt(src.text, at.keyStart);
  }
  return undefined;
}

/** 1-based line of each item of the array at `keys`. */
function itemLines(src: SettingsSourceFile, keys: readonly string[]): number[] {
  const at = nodeAt(src.tree, keys);
  if (!at || at.node.kind !== 'array' || src.text === undefined) return [];
  return at.node.items.map((i) => lineAt(src.text!, i.start));
}

// ---------------------------------------------------------------- display and secrets

/** Settings whose values are commands: shown with secret-looking parts replaced. */
const COMMAND_KEYS = new Set(['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'gcpAuthRefresh', 'otelHeadersHelper', 'customHeadersHelper', 'proxyAuthHelper', 'processWrapper', 'headersHelper', 'command']);
/** Keys whose values are hidden whole (headers, tokens, passwords, …). */
const SENSITIVE_KEY_RE = /(token|secret|passw(or)?d|passphrase|api[-_]?key|apikey|credential|cookie|private[-_]?key|bearer|authorization|^auth$|^headers$|^x-api-key$)/i;

export const isSensitiveKey = (k: string) => !COMMAND_KEYS.has(k) && SENSITIVE_KEY_RE.test(k);

const TOKEN_PATTERNS: RegExp[] = [
  /\bsk-ant-[A-Za-z0-9_-]{8,}/g,
  /\bsk-[A-Za-z0-9]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)?/g,
];

/** A long opaque run (letters and digits mixed, no separators a path or a sentence would have). */
const OPAQUE_RE = /(?<![A-Za-z0-9+_=-])[A-Za-z0-9+_=-]{32,}(?![A-Za-z0-9+_=-])/g;
const isOpaque = (s: string) => /[A-Za-z]/.test(s) && /\d/.test(s) && !/^[a-z]+(?:[-_][a-z]+)+$/i.test(s);

/** True when a string looks like a token or key. */
export function looksSecret(s: string): boolean {
  if (TOKEN_PATTERNS.some((re) => new RegExp(re.source).test(s))) return true;
  return [...s.matchAll(OPAQUE_RE)].some((m) => isOpaque(m[0]));
}

/**
 * A command or rule with the parts that look secret replaced: values of --token/--key/--password
 * style flags, NAME_TOKEN=… assignments, Bearer / Basic credentials, Authorization headers,
 * credentials in URLs, known token formats and long opaque strings.
 */
export function redactText(s: string): { text: string; redacted: boolean } {
  let t = s;
  t = t.replace(/(--?(?:[a-z-]*(?:token|secret|passw(?:or)?d|pass|api-?key|key|auth|bearer|credentials?)))(=|\s+)("[^"]*"|'[^']*'|\S+)/gi, `$1$2${HIDDEN}`);
  t = t.replace(/\b([A-Za-z_][A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|PASS|API_KEY|APIKEY|KEY|AUTH|CREDENTIALS?)[A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S+)/g, `$1=${HIDDEN}`);
  t = t.replace(/\b(Authorization|Proxy-Authorization|X-Api-Key|api-key|Cookie)(\s*[:=]\s*)("[^"]*"|'[^']*'|[^'"\n]+)/gi, `$1$2${HIDDEN}`);
  t = t.replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/g, `$1 ${HIDDEN}`);
  t = t.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, `$1${HIDDEN}@`);
  for (const re of TOKEN_PATTERNS) t = t.replace(new RegExp(re.source, 'g'), HIDDEN);
  t = t.replace(OPAQUE_RE, (m) => (isOpaque(m) ? HIDDEN : m));
  return { text: t, redacted: t !== s };
}

/** A copy of a value with sensitive keys hidden and secret-looking strings redacted (for compact JSON previews). */
function redactDeep(v: unknown, depth = 0): unknown {
  if (depth > 20) return '…';
  if (typeof v === 'string') return redactText(v).text;
  if (Array.isArray(v)) return v.slice(0, 200).map((x) => redactDeep(x, depth + 1));
  if (isObj(v)) {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) if (!BAD_KEYS.has(k)) out[k] = isSensitiveKey(k) ? HIDDEN : redactDeep(x, depth + 1);
    return out;
  }
  return v;
}

/** How a settings value is shown: env values hidden, sensitive keys hidden, secret-looking text redacted, clipped. */
export function displayValue(keys: readonly string[], v: unknown): SettingValue {
  if (keys[0] === 'env' && keys.length >= 2) return { text: HIDDEN, secret: 'env' };
  if (keys.some((k) => isSensitiveKey(k))) return { text: HIDDEN, secret: 'hidden' };
  if (typeof v === 'string') {
    const r = redactText(v);
    return { text: clip(r.text, 600), secret: r.redacted ? 'redacted' : undefined };
  }
  if (v === null || typeof v !== 'object') return { text: String(v) };
  const r = JSON.stringify(redactDeep(v));
  const redacted = r !== JSON.stringify(v);
  return { text: clip(r, 600), secret: redacted ? 'redacted' : undefined };
}

/** Hook commands in a hooks event's value ([{matcher, hooks: [...]}, …]), counted. */
export function countHooks(v: unknown): number {
  if (!Array.isArray(v)) return 0;
  let n = 0;
  for (const g of v.slice(0, 500)) n += isObj(g) && Array.isArray(g.hooks) ? g.hooks.length : 1;
  return n;
}

// ---------------------------------------------------------------- the schema

export interface SchemaInfo {
  path: string;
  version?: string;
  schema: Json;
}

const schemaCache = new Map<string, { key: string; schema: Json }>();

/** The Claude Code extension folders under `dirs` (`anthropic.claude-code-<version>[-<platform>]`), newest version first. */
export function claudeCodeExtensionDirs(dirs: string[]): Array<{ dir: string; version: string }> {
  const out: Array<{ dir: string; version: string; parts: number[] }> = [];
  for (const base of dirs) {
    let names: string[];
    try {
      names = fs.readdirSync(base);
    } catch {
      continue;
    }
    for (const n of names) {
      const m = /^anthropic\.claude-code-(\d+(?:\.\d+){0,3})(?:-|$)/.exec(n);
      if (m) out.push({ dir: path.join(base, n), version: m[1], parts: m[1].split('.').map(Number) });
    }
  }
  out.sort((a, b) => {
    for (let i = 0; i < Math.max(a.parts.length, b.parts.length); i++) {
      const d = (b.parts[i] ?? 0) - (a.parts[i] ?? 0);
      if (d) return d;
    }
    return a.dir.localeCompare(b.dir);
  });
  return out.map(({ dir, version }) => ({ dir, version }));
}

export const SCHEMA_FILE = 'claude-code-settings.schema.json';

/** The settings schema of the given extension folder, else of the newest one found under `dirs`. */
export function findSchemaFile(o: { extensionPath?: string; extensionsDirs: string[] }): { path: string; version?: string } | undefined {
  const candidates: Array<{ dir: string; version?: string }> = [];
  if (o.extensionPath) candidates.push({ dir: o.extensionPath, version: /claude-code-(\d+(?:\.\d+){0,3})/.exec(path.basename(o.extensionPath))?.[1] });
  candidates.push(...claudeCodeExtensionDirs(o.extensionsDirs));
  for (const c of candidates) {
    const p = path.join(c.dir, SCHEMA_FILE);
    try {
      if (fs.statSync(p).isFile()) return { path: p, version: c.version };
    } catch {
      /* next */
    }
  }
  return undefined;
}

/** Reads and parses a schema file (cached by size and modification time). */
export function loadSchema(file: string): { schema?: Json; error?: string } {
  try {
    const st = fs.statSync(file);
    if (st.size > MAX_SCHEMA_BYTES) return { error: 'The schema file is unexpectedly large; not read.' };
    const key = `${st.size}:${st.mtimeMs}`;
    const hit = schemaCache.get(file);
    if (hit?.key === key) return { schema: hit.schema };
    const schema = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isObj(schema) || !isObj(schema.properties)) return { error: 'The schema has no properties.' };
    schemaCache.set(file, { key, schema });
    return { schema };
  } catch (e) {
    return { error: `Could not read the schema: ${(e as Error).message}` };
  }
}

/** The schema node of a key path (properties, then additionalProperties for maps), or undefined. */
export function schemaAt(schema: Json, keys: readonly string[]): Json {
  let s = schema;
  for (const k of keys) {
    if (!isObj(s)) return undefined;
    const props = isObj(s.properties) ? s.properties : undefined;
    if (props && Object.prototype.hasOwnProperty.call(props, k)) s = props[k];
    else if (isObj(s.additionalProperties) && Object.keys(s.additionalProperties).length) s = s.additionalProperties;
    else if (Array.isArray(s.anyOf)) s = s.anyOf.map((b: Json) => schemaAt(b, [k])).find(Boolean);
    else return undefined;
  }
  return s;
}

/** The nearest description along a key path (a map entry gets its map's). */
function describe(schema: Json, keys: readonly string[]): { description?: string; type?: string } {
  let description: string | undefined;
  let type: string | undefined;
  for (let n = keys.length; n > 0 && !description; n--) {
    const s = schemaAt(schema, keys.slice(0, n));
    if (isObj(s) && typeof s.description === 'string') description = s.description;
    if (n === keys.length && isObj(s)) type = typeSummary(s);
  }
  return { description: description ? clip(description, 2500) : undefined, type };
}

function typeSummary(s: Json): string | undefined {
  if (!isObj(s)) return undefined;
  if (Array.isArray(s.enum)) return clip(s.enum.map((x: unknown) => JSON.stringify(x)).join(' | '), 200);
  if ('const' in s) return JSON.stringify(s.const);
  const t = Array.isArray(s.type) ? s.type.join(' | ') : typeof s.type === 'string' ? s.type : undefined;
  if (t === 'array' && isObj(s.items)) {
    const it = typeSummary(s.items);
    return it ? `array of ${it}` : 'array';
  }
  if (t) return t;
  if (Array.isArray(s.anyOf)) return clip(s.anyOf.map(typeSummary).filter(Boolean).join(' | '), 200) || undefined;
  return undefined;
}

export interface SchemaIssue {
  path: string[];
  severity: 'error' | 'warning';
  message: string;
}

const typeOf = (v: unknown): string => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'number' ? (Number.isInteger(v) ? 'integer' : 'number') : typeof v);
const typeOk = (t: string, actual: string) => t === actual || (t === 'number' && actual === 'integer');

/**
 * Checks a settings object against the schema subset Claude Code's schema uses: type, enum,
 * const, properties (unknown keys), additionalProperties, required, items, anyOf, not, minimum /
 * maximum. Bounded; never throws.
 */
export function validateSettings(value: unknown, schema: Json): SchemaIssue[] {
  const out: SchemaIssue[] = [];
  try {
    check(value, schema, [], out, 0, true);
  } catch {
    /* a schema shape this checker does not know */
  }
  return out.slice(0, MAX_ISSUES);
}

function check(v: unknown, s: Json, at: string[], out: SchemaIssue[], depth: number, top = false): void {
  if (!isObj(s) || depth > 30 || out.length >= MAX_ISSUES) return;
  const where = at.length ? at.join('.') : 'The file';
  if (isObj(s.not) && !Object.keys(s.not).length) {
    out.push({ path: at, severity: 'error', message: `${where}: not allowed here.` });
    return;
  }
  if (Array.isArray(s.anyOf)) {
    const branches = s.anyOf.map((b: Json) => {
      const issues: SchemaIssue[] = [];
      check(v, b, at, issues, depth + 1);
      return issues;
    });
    if (!branches.some((b: SchemaIssue[]) => !b.some((i) => i.severity === 'error'))) {
      const expected = typeSummary(s);
      out.push({ path: at, severity: 'error', message: `${where}: expected ${expected ?? 'another form'}, found ${typeOf(v)}.` });
    }
    return;
  }
  const actual = typeOf(v);
  const types: string[] = Array.isArray(s.type) ? s.type : typeof s.type === 'string' ? [s.type] : [];
  if (types.length && !types.some((t) => typeOk(t, actual))) {
    out.push({ path: at, severity: 'error', message: `${where}: expected ${types.join(' or ')}, found ${actual}.` });
    return;
  }
  if ('const' in s && !same(s.const, v)) {
    out.push({ path: at, severity: 'error', message: `${where}: expected ${JSON.stringify(s.const)}.` });
    return;
  }
  if (Array.isArray(s.enum) && !s.enum.some((x: unknown) => same(x, v))) {
    out.push({ path: at, severity: 'error', message: `${where}: expected one of ${clip(s.enum.map((x: unknown) => JSON.stringify(x)).join(', '), 240)}.` });
    return;
  }
  if (typeof v === 'number') {
    if (typeof s.minimum === 'number' && v < s.minimum) out.push({ path: at, severity: 'error', message: `${where}: must be at least ${s.minimum}.` });
    if (typeof s.maximum === 'number' && v > s.maximum) out.push({ path: at, severity: 'error', message: `${where}: must be at most ${s.maximum}.` });
    if (typeof s.exclusiveMinimum === 'number' && v <= s.exclusiveMinimum) out.push({ path: at, severity: 'error', message: `${where}: must be greater than ${s.exclusiveMinimum}.` });
  }
  if (Array.isArray(v) && isObj(s.items)) {
    v.slice(0, MAX_ITEMS).forEach((x, i) => check(x, s.items, [...at, String(i)], out, depth + 1));
    return;
  }
  if (!isObj(v)) return;
  const props = isObj(s.properties) ? s.properties : undefined;
  const extra = s.additionalProperties;
  for (const [k, x] of Object.entries(v)) {
    if (props && Object.prototype.hasOwnProperty.call(props, k)) check(x, props[k], [...at, k], out, depth + 1);
    else if (isObj(extra) && Object.keys(extra).length) check(x, extra, [...at, k], out, depth + 1);
    else if (extra === false) out.push({ path: [...at, k], severity: 'error', message: `${[...at, k].join('.')}: not a key Claude Code accepts here.` });
    else if (props) {
      out.push({
        path: [...at, k],
        severity: 'warning',
        message: top
          ? `${k}: not in Claude Code’s settings schema (misspelled, removed, internal, or newer than the installed extension).`
          : `${[...at, k].join('.')}: not in the schema for ${at.join('.')}.`,
      });
    }
  }
  if (Array.isArray(s.required)) {
    for (const k of s.required) if (typeof k === 'string' && !(k in v)) out.push({ path: at, severity: 'error', message: `${where}: missing the required key "${k}".` });
  }
}

/**
 * What a key's schema description says about the scopes Claude Code reads it from: a warning
 * for a value in a scope it ignores (managed-only keys; keys ignored in project or local settings).
 * A heuristic over the description text.
 */
export function scopeRestriction(description: string | undefined, scope: SettingsScope): string | undefined {
  if (!description) return undefined;
  const d = description;
  if (scope !== 'managed' && /\b(?:only (?:honou?red|read|respected) from (?:the )?(?:organization'?s )?(?:managed|policy|admin)|honou?red only from (?:admin-controlled )?managed|only honou?red from managed\/policy|only read from policy settings)/i.test(d)) {
    return 'Claude Code reads this key only from managed settings (per its description): this value is ignored.';
  }
  if ((scope === 'project' || scope === 'local') && /\b(?:project and local settings are ignored|ignored in (?:user, )?project,? (?:and )?local|ignored in project \.claude\/settings\.json and (?:local )?\.claude\/settings\.local\.json)/i.test(d)) {
    return `Claude Code ignores this key in ${scope} settings (per its description).`;
  }
  if (scope === 'project' && /\b(?:ignored if set in project ?settings|ignored in project settings|a value in project settings[^.]{0,80} is ignored)/i.test(d)) {
    return 'Claude Code ignores this key in project settings (per its description).';
  }
  return undefined;
}

// ---------------------------------------------------------------- entries

const keyOf = (p: readonly string[]) => JSON.stringify(p);
const startsWith = (p: readonly string[], prefix: readonly string[]) => prefix.length <= p.length && prefix.every((k, i) => p[i] === k);

/** The effective settings as entries (one per leaf), with sources, overridden values, items, schema notes and issues. */
export function settingsEntries(sources: SettingsSourceFile[], schema?: Json): { entries: SettingEntry[]; issuesBySource: Map<string, SchemaIssue[]> } {
  const active = activeSources(sources);
  const leaves = new Map<string, Map<string, Leaf>>();
  for (const s of active) leaves.set(s.id, new Map(flattenSettings(s.value).map((l) => [keyOf(l.path), l])));
  const issuesBySource = new Map<string, SchemaIssue[]>();
  if (schema) for (const s of active) issuesBySource.set(s.id, validateSettings(s.value, schema));
  const merged = flattenSettings(mergeSettings(active.map((s) => s.value)));
  const entries: SettingEntry[] = [];
  for (const leaf of merged) {
    const k = keyOf(leaf.path);
    const holders = active.filter((s) => leaves.get(s.id)!.has(k));
    if (!holders.length) continue;
    const top = holders[holders.length - 1];
    const kind: SettingEntry['kind'] = Array.isArray(leaf.value) ? 'array' : isObj(leaf.value) ? 'object' : 'scalar';
    const entry: SettingEntry = {
      path: leaf.path,
      group: settingsGroup(leaf.path),
      kind,
      value: displayValue(leaf.path, leaf.value),
      source: top.id,
      line: lineOf(top, leaf.path),
      overridden: [],
    };
    // Lower sources that set the same key (scalars, objects; a non-array under an array), or a
    // value this one replaces as a whole (a nested value under a scalar, or the reverse). Nearest first.
    const lowerIdx = active.indexOf(top);
    const over: Array<SettingOverride & { rank: number }> = [];
    active.slice(0, lowerIdx).forEach((s, rank) => {
      for (const l of leaves.get(s.id)!.values()) {
        const exact = keyOf(l.path) === k;
        if (exact && kind === 'array' && Array.isArray(l.value)) continue; // combined, not overridden
        if (!exact && isObj(l.value) && !Object.keys(l.value).length) continue; // an empty object replaces nothing
        if (exact || startsWith(l.path, leaf.path) || startsWith(leaf.path, l.path)) {
          over.push({ rank, source: s.id, value: displayValue(l.path, l.value), line: lineOf(s, l.path), path: exact ? undefined : l.path });
        }
      }
    });
    entry.overridden = over.sort((a, b) => b.rank - a.rank).map(({ rank: _r, ...o }) => o);
    if (kind === 'array') {
      const arr = leaf.value as unknown[];
      const arrayOf = (s: SettingsSourceFile): unknown[] => {
        const v = leaves.get(s.id)!.get(k)!.value;
        return Array.isArray(v) ? v : [];
      };
      if (leaf.path[0] === 'hooks' && leaf.path.length === 2) {
        entry.hookCounts = holders.map((s) => ({ source: s.id, count: countHooks(arrayOf(s)) })).filter((h) => h.count > 0);
        const total = entry.hookCounts.reduce((n, h) => n + h.count, 0);
        entry.value = { text: `${total} hook${total === 1 ? '' : 's'}` };
      } else {
        const lines = new Map(holders.map((s) => [s.id, itemLines(s, leaf.path)]));
        entry.items = arr.slice(0, MAX_ITEMS).map((x): SettingItem => {
          const having = holders.filter((s) => arrayOf(s).some((y) => same(x, y)));
          const first = having[0];
          const idx = first ? arrayOf(first).findIndex((y) => same(x, y)) : -1;
          return { value: displayValue(leaf.path, x), sources: having.map((s) => s.id), line: first && idx >= 0 ? lines.get(first.id)?.[idx] : undefined };
        });
        const adders = holders.filter((s) => arrayOf(s).length);
        if (adders.length) entry.source = adders[adders.length - 1].id;
        entry.value = { text: `${arr.length} item${arr.length === 1 ? '' : 's'}` };
      }
    }
    if (schema) {
      const d = describe(schema, leaf.path);
      entry.description = d.description;
      entry.type = d.type;
      const issues: NonNullable<SettingEntry['issues']> = [];
      for (const s of holders) {
        for (const i of issuesBySource.get(s.id) ?? []) {
          if (startsWith(i.path, leaf.path) || (startsWith(leaf.path, i.path) && i.path.length)) issues.push({ severity: i.severity, message: i.message, source: s.id });
        }
        const r = scopeRestriction(d.description, s.scope);
        if (r) issues.push({ severity: 'warning', message: r, source: s.id });
      }
      if (issues.length) entry.issues = issues.slice(0, 20);
    }
    entries.push(entry);
  }
  const order = new Map(SETTINGS_GROUPS.map((g, i) => [g, i]));
  entries.sort((a, b) => order.get(a.group)! - order.get(b.group)! || a.path.join('\u0000').localeCompare(b.path.join('\u0000')));
  return { entries, issuesBySource };
}

// ---------------------------------------------------------------- the view

export interface SettingsViewOptions {
  folder?: string;
  configDir: string;
  managedDir: string;
  home?: string;
  mdm?: MdmProfile[];
  schemaFile?: { path: string; version?: string };
}

/** The settings view of a folder (null folder: user and managed settings only). Never throws. */
export function settingsView(o: SettingsViewOptions): { view: SettingsView; sources: SettingsSourceFile[] } {
  const sources = readSettingsSources(o);
  const display = displayPathOf({ workspaceRoot: o.folder, configDir: o.configDir, home: o.home });
  let schema: Json;
  let schemaError: string | undefined;
  if (o.schemaFile) {
    const r = loadSchema(o.schemaFile.path);
    schema = r.schema;
    schemaError = r.error;
  } else schemaError = 'The Claude Code extension’s settings schema was not found: descriptions and checks are not available.';
  const { entries, issuesBySource } = settingsEntries(sources, schema);
  const views: SettingsSourceView[] = sources.map((s) => ({
    id: s.id,
    scope: s.scope,
    label: s.label,
    path: s.path,
    display: display(s.path),
    exists: s.exists,
    active: s.active,
    keys: s.value ? Object.keys(s.value).length : 0,
    mtime: s.mtime,
    error: s.error,
    errorLine: s.errorLine,
    issues: issuesBySource.get(s.id)?.length ?? 0,
    note: s.note,
  }));
  const invisible = [
    'Server-managed settings (set by an organization admin) take precedence over every file here and are not visible.',
    'Settings given with --settings or by an SDK host (between local and managed), and environment variables (for example ANTHROPIC_MODEL), can override these values.',
  ];
  if (o.mdm?.some((m) => m.error)) invisible.push('An MDM profile is present but could not be read.');
  return {
    view: {
      folder: o.folder ?? null,
      sources: views,
      entries,
      schema: o.schemaFile && schema ? { path: o.schemaFile.path, version: o.schemaFile.version } : undefined,
      schemaError,
      invisible,
      notes: [
        'Precedence: managed > local > project > user. Objects merge key by key; arrays (permission rules, additionalDirectories, …) are combined across scopes without duplicates; other values come from the highest scope that sets them.',
      ],
    },
    sources,
  };
}

/** The env value of one source, for the reveal toggle (never logged). */
export function envValueOf(sources: SettingsSourceFile[], sourceId: string, key: string): string | undefined {
  const s = sources.find((x) => x.id === sourceId);
  const env = s?.value?.env;
  if (!isObj(env) || !Object.prototype.hasOwnProperty.call(env, key)) return undefined;
  const v = env[key];
  return typeof v === 'string' ? v : JSON.stringify(v);
}

// ---------------------------------------------------------------- what the settings say about instruction files

const truthy = (v: unknown) => (typeof v === 'string' ? /^(1|true|yes|on)$/i.test(v.trim()) : v === true || v === 1);

/** The settings (and env) that change which instruction and memory files load. */
export function contextFlags(sources: SettingsSourceFile[], env: NodeJS.ProcessEnv = {}): ContextFlags {
  const active = activeSources(sources);
  const m = mergeSettings(active.map((s) => s.value));
  const flags: ContextFlags = {};
  if (Array.isArray(m.claudeMdExcludes)) flags.claudeMdExcludes = m.claudeMdExcludes.filter((x): x is string => typeof x === 'string').slice(0, 200);
  if (typeof m.autoMemoryEnabled === 'boolean') flags.autoMemoryEnabled = m.autoMemoryEnabled;
  if (typeof m.instructionFiles === 'string') flags.instructionFiles = m.instructionFiles.slice(0, 60);
  // autoMemoryDirectory: ignored in project settings.
  for (const s of active) {
    if (s.scope !== 'project' && typeof s.value!.autoMemoryDirectory === 'string' && s.value!.autoMemoryDirectory.trim()) {
      flags.autoMemoryDirectory = s.value!.autoMemoryDirectory.trim();
      flags.autoMemoryDirectoryFrom = { scope: s.scope, file: s.path };
    }
  }
  const menv = isObj(m.env) ? m.env : {};
  flags.disableClaudeMds = truthy(menv.CLAUDE_CODE_DISABLE_CLAUDE_MDS) || truthy(env.CLAUDE_CODE_DISABLE_CLAUDE_MDS) || undefined;
  flags.disableAutoMemory = truthy(menv.CLAUDE_CODE_DISABLE_AUTO_MEMORY) || truthy(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY) || undefined;
  for (const s of active) if (s.scope === 'managed' && typeof s.value!.claudeMd === 'string' && s.value!.claudeMd.trim()) flags.managedClaudeMd = { text: s.value!.claudeMd.slice(0, 200_000), file: s.path };
  return flags;
}

/** The line of a key path in one source, for "open at the key" (undefined: the file's start). */
export function settingLine(sources: SettingsSourceFile[], sourceId: string, keys: readonly string[]): { path: string; line?: number } | undefined {
  const s = sources.find((x) => x.id === sourceId);
  // An MDM profile is a binary property list: nothing to open in the editor.
  if (!s || !s.exists || s.id === 'mdm') return undefined;
  return { path: s.path, line: keys.length ? lineOf(s, keys) : s.errorLine };
}
