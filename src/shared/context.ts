// The Context section (block 3): the instruction and memory files Claude Code applies to a
// workspace folder, and the settings it would use there. View types and small pure helpers shared
// by the host, the data layer and the webview (no Node or VS Code dependency).

// ---------------------------------------------------------------- instruction and memory files

/** Who a file belongs to: Claude Code's memory types (managed policy, user, project, local) plus auto memory. */
export type ContextScope = 'managed' | 'user' | 'project' | 'local' | 'memory';

/**
 * What a file is: a CLAUDE.md-type instruction file, an AGENTS.md, a rule (`.claude/rules/**.md`),
 * a file pulled in by an `@path` import, the auto-memory index (MEMORY.md), one memory, or the
 * `claudeMd` text of the managed settings.
 */
export type ContextKind = 'claude-md' | 'agents-md' | 'rule' | 'import' | 'memory-index' | 'memory' | 'managed-setting';

/** startup: in the context of every new session; demand: loaded when Claude works with matching files (or recalls a memory); off: not loaded. */
export type ContextLoad = 'startup' | 'demand' | 'off';

/** Where a project or local file sits relative to the workspace folder. */
export type ContextWhere = 'root' | 'parent' | 'nested' | 'elsewhere';

export const MEMORY_TYPES = ['user', 'feedback', 'project', 'reference'] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];
export const isMemoryType = (x: unknown): x is MemoryType => typeof x === 'string' && (MEMORY_TYPES as readonly string[]).includes(x);

export const MEMORY_TYPE_HELP: Record<MemoryType, string> = {
  user: 'Who the user is: role, expertise, preferences.',
  feedback: 'Guidance the user gave on how Claude should work (corrections and confirmed approaches), with the why.',
  project: 'Ongoing work, goals or constraints that the code and git history do not record.',
  reference: 'Pointers to external resources: URLs, dashboards, tickets.',
};

/** One memory file's frontmatter (`name`, `description`, `metadata.type`). */
export interface MemoryMeta {
  name?: string;
  description?: string;
  /** `metadata.type` (or a top-level `type`, as older memories have it). */
  type?: string;
  /** The type is one of user, feedback, project, reference. */
  typeValid: boolean;
  /** MEMORY.md has a line pointing to this file. */
  inIndex: boolean;
  /** The title of that line. */
  indexTitle?: string;
  /** Why the frontmatter could not be read, or what is missing. */
  problem?: string;
  /** Other frontmatter fields (metadata.* included), as display strings. */
  other?: Array<[string, string]>;
}

/** A line of MEMORY.md that points to a file: `- [Title](file.md) — hook`. */
export interface MemoryIndexEntry {
  /** 1-based line number. */
  line: number;
  title: string;
  target: string;
  hook?: string;
  /** The id of the file it points to, when it exists. */
  id?: string;
  /** It points to a file that does not exist (or outside the memory folder). */
  missing: boolean;
}

export interface MemoryIndexView {
  lines: number;
  chars: number;
  entries: MemoryIndexEntry[];
  /** Memory files no line of the index points to (ids). */
  unindexed: string[];
  /** Longer than Claude Code loads (it documents the first 200 lines). */
  tooLong?: boolean;
}

/** An `@path` import found in an instruction file. */
export interface ContextImport {
  /** As written after the @, clipped. */
  raw: string;
  /** The imported file, when it was found. */
  id?: string;
  /** No such file (Claude Code ignores it: it may just be an @mention). */
  missing?: boolean;
  /** Beyond the import depth Claude Code follows (5 hops). */
  tooDeep?: boolean;
  /** Already on the import chain (a cycle). */
  cycle?: boolean;
}

export interface ContextFile {
  /** Opaque: a hash of the kind and the real path. Actions address files by id. */
  id: string;
  path: string;
  /** Relative to the workspace folder, or with ~ for the home folder. */
  display: string;
  scope: ContextScope;
  kind: ContextKind;
  where?: ContextWhere;
  load: ContextLoad;
  /** Why it loads on demand or not at all, or another short note. */
  loadNote?: string;
  chars: number;
  /** chars / 4: an estimate. */
  tokens: number;
  bytes: number;
  mtime?: number;
  /** Ids of the files that import it. */
  importedBy?: string[];
  imports?: ContextImport[];
  /** An import outside the workspace folder: Claude Code asks once per project before loading those. */
  external?: boolean;
  /** Import depth (1 = imported by a file Claude Code loads directly). */
  depth?: number;
  /** A rule's `paths` globs (it loads when Claude works with matching files). */
  rulePaths?: string[];
  /** The extension may move it to the trash (project, local, user or memory file inside its folder). */
  deletable: boolean;
  /** Read-only for this extension (managed policy). */
  readOnly?: boolean;
  /** The latest session of this folder: 'loaded' (its instructions list it), 'absent' (it does not), undefined (no session, or the file changed since). */
  session?: 'loaded' | 'absent';
  /** Could not be read (too large, unreadable). */
  error?: string;
  memory?: MemoryMeta;
}

/** What the latest session of the folder recorded about its instruction files. */
export interface ContextSessionInfo {
  sessionId: string;
  at?: number;
  /** Files of its `instructions` record, with Claude Code's type (Project, Local, User, Managed, AutoMem, …). */
  files: Array<{ path: string; type: string }>;
  /** Nested files it loaded on demand (as far as the part of the transcript read shows). */
  nested: string[];
  /** Files it loaded that this scan did not find (remote policy, another folder). */
  unknown: Array<{ path: string; type: string }>;
}

export interface ContextMemoryView {
  /** The workspace folder (null: no folder open: user and managed files only). */
  folder: string | null;
  files: ContextFile[];
  /** The auto-memory folder (where it would be, when it does not exist yet). */
  memoryDir?: string;
  memoryDirExists: boolean;
  /** Auto memory is on (settings and the settings' env). */
  memoryEnabled: boolean;
  memoryNote?: string;
  memoryIndex?: MemoryIndexView;
  /** Sum over the files loaded at startup (estimate). */
  startupChars: number;
  startupTokens: number;
  session?: ContextSessionInfo;
  /** Settings and environment that change what loads (instructionFiles, claudeMdExcludes, …). */
  notes: string[];
  /** A scan cap was reached: some files may be missing. */
  truncated?: boolean;
  /** Which caps were reached. */
  limits?: string[];
  /** Why memories cannot be created or deleted here (the folder is shown read-only). */
  memoryReadOnly?: string;
  /** Where a new project / local / user CLAUDE.md would go (the ones that do not exist yet). */
  canCreate: { project: boolean; local: boolean; user: boolean; memory: boolean };
}

/** A file's content for the detail panel (the reply to the selection). */
export interface ContextFileContent {
  id: string;
  /** The markdown without its frontmatter (memory and rule files) or the whole file. */
  text: string;
  truncated: boolean;
  /** Frontmatter fields as display strings. */
  frontmatter?: Array<[string, string]>;
  error?: string;
}

// ---------------------------------------------------------------- settings

/** Settings scopes in Claude Code's precedence order, lowest first: user < project < local < managed. */
export type SettingsScope = 'user' | 'project' | 'local' | 'managed';
export const SETTINGS_SCOPES: readonly SettingsScope[] = ['user', 'project', 'local', 'managed'];
export const SETTINGS_SCOPE_LABEL: Record<SettingsScope, string> = { user: 'User', project: 'Project', local: 'Local', managed: 'Managed' };

export type SettingsGroup = 'permissions' | 'model' | 'hooks' | 'plugins' | 'env' | 'sandbox' | 'statusLine' | 'other';
export const SETTINGS_GROUPS: readonly SettingsGroup[] = ['permissions', 'model', 'hooks', 'plugins', 'env', 'sandbox', 'statusLine', 'other'];
export const SETTINGS_GROUP_LABEL: Record<SettingsGroup, string> = {
  permissions: 'Permissions',
  model: 'Model & output',
  hooks: 'Hooks',
  plugins: 'Plugins',
  env: 'Environment',
  sandbox: 'Sandbox',
  statusLine: 'Status line',
  other: 'Other',
};
export const SETTINGS_GROUP_ICON: Record<SettingsGroup, string> = {
  permissions: 'shield',
  model: 'sparkle',
  hooks: 'zap',
  plugins: 'extensions',
  env: 'symbol-variable',
  sandbox: 'lock',
  statusLine: 'info',
  other: 'settings-gear',
};

const MODEL_KEYS = new Set([
  'model',
  'fallbackModel',
  'availableModels',
  'enforceAvailableModels',
  'availableModelsMatch',
  'deniedModels',
  'modelOverrides',
  'modelPicker',
  'modelPricing',
  'modelSettings',
  'effortLevel',
  'lockedEffortLevel',
  'maxEffortLevel',
  'alwaysThinkingEnabled',
  'showThinkingSummaries',
  'outputStyle',
  'language',
  'fastMode',
  'fastModePerSessionOptIn',
  'advisorModel',
  'promptCacheTtl',
  'subagentPromptCacheTtl',
  'ultracode',
  'autoCompactWindow',
  'switchModelsOnFlag',
  'verbose',
  'viewMode',
]);
const PERMISSION_KEYS = new Set(['allowManagedPermissionRulesOnly', 'disableAutoMode', 'autoMode', 'useAutoModeDuringPlan', 'skipAutoPermissionPrompt', 'skipDangerousModePermissionPrompt']);
const HOOK_KEYS = new Set(['hooks', 'disableAllHooks', 'allowManagedHooksOnly', 'allowedHttpHookUrls', 'httpHookAllowedEnvVars']);

/** The group of a settings path in the grouped view. */
export function settingsGroup(path: readonly string[]): SettingsGroup {
  const k = path[0] ?? '';
  if (k === 'permissions' || PERMISSION_KEYS.has(k)) return 'permissions';
  if (HOOK_KEYS.has(k)) return 'hooks';
  if (k === 'env') return 'env';
  if (k === 'sandbox') return 'sandbox';
  if (k === 'statusLine' || k === 'subagentStatusLine') return 'statusLine';
  if (/plugin|marketplace/i.test(k)) return 'plugins';
  if (MODEL_KEYS.has(k)) return 'model';
  return 'other';
}

export interface SettingsSourceView {
  id: string;
  scope: SettingsScope;
  /** "User settings", "Managed (drop-in) 10-org.json", … */
  label: string;
  path: string;
  display: string;
  exists: boolean;
  /** Claude Code uses it (managed-settings.json is not used when an MDM profile wins, …). */
  active: boolean;
  /** Top-level keys. */
  keys: number;
  mtime?: number;
  /** A JSON syntax error, with the line and column. */
  error?: string;
  errorLine?: number;
  /** Problems found against the schema (unknown keys, wrong types), counted. */
  issues: number;
  note?: string;
}

/** A value as shown: clipped, with secrets hidden. */
export interface SettingValue {
  text: string;
  /** env: hidden, can be revealed one at a time; hidden: hidden (open the file to see it); redacted: parts that look secret were replaced. */
  secret?: 'env' | 'hidden' | 'redacted';
}

export interface SettingOverride {
  source: string;
  value: SettingValue;
  line?: number;
  /** The path of the overridden value when it differs from the entry's (a nested value replaced as a whole). */
  path?: string[];
}

export interface SettingItem {
  value: SettingValue;
  /** Every source that lists the item (lowest first). */
  sources: string[];
  line?: number;
}

/** One effective setting (a leaf: a scalar, an array, or a value kept whole). */
export interface SettingEntry {
  path: string[];
  group: SettingsGroup;
  kind: 'scalar' | 'array' | 'object';
  value: SettingValue;
  /** The source the effective value comes from (for arrays: the highest one that adds items). */
  source: string;
  line?: number;
  /** Values of lower-precedence sources that this one replaces. */
  overridden: SettingOverride[];
  /** Arrays: the combined items and where each comes from. */
  items?: SettingItem[];
  /** Hooks: hook commands per source (counts only). */
  hookCounts?: Array<{ source: string; count: number }>;
  /** From the schema. */
  description?: string;
  type?: string;
  /** Unknown key, wrong type, set in a scope Claude Code ignores for it. */
  issues?: Array<{ severity: 'error' | 'warning'; message: string; source?: string }>;
}

export interface SettingsView {
  folder: string | null;
  sources: SettingsSourceView[];
  entries: SettingEntry[];
  /** The JSON schema read from the installed Claude Code extension. */
  schema?: { path: string; version?: string };
  schemaError?: string;
  /** Sources this view cannot see. */
  invisible: string[];
  notes: string[];
}

// ---------------------------------------------------------------- the section

export type ContextTab = 'memory' | 'settings';

export interface ContextFolderRef {
  path: string;
  name: string;
}

/** What the host sends while the Context section is open. */
export interface ContextView {
  folders: ContextFolderRef[];
  folder: string | null;
  tab: ContextTab;
  memory?: ContextMemoryView;
  settings?: SettingsView;
  /** Why the view could not be computed. */
  error?: string;
}

/** Context file ids: 'c' + 16 hex digits (a hash), with a counter suffix on a collision. */
export const CONTEXT_ID_RE = /^c[0-9a-f]{16}(?:-\d{1,4})?$/;
/** Settings source ids. */
export const SETTINGS_SOURCE_ID_RE = /^(?:user|project|local|managed|mdm|dropin-[0-9a-f]{12})$/;
/** A settings path segment from the webview (keys of real settings files are short). */
const PATH_SEGMENT_MAX = 200;
export const ENV_KEY_RE = /^[^\u0000-\u001f]{1,200}$/;

/** About 4 characters per token. An estimate, not a tokenizer. */
export const estimateTokens = (chars: number) => Math.max(0, Math.ceil(chars / 4));

/** Validates an untrusted settings path (a list of keys) from the webview. */
export function parseSettingsPath(x: unknown): string[] | undefined {
  if (!Array.isArray(x) || x.length === 0 || x.length > 12) return undefined;
  if (!x.every((s) => typeof s === 'string' && s.length > 0 && s.length <= PATH_SEGMENT_MAX && !/[\u0000-\u001f]/.test(s))) return undefined;
  return x as string[];
}

export type ContextActionMsg =
  | { action: 'refresh' | 'newClaudeMd' | 'newMemory' }
  | { action: 'open' | 'delete'; id: string }
  | { action: 'openSetting'; source: string; path: string[] }
  | { action: 'revealEnv'; source: string; key: string };

/** Validates an untrusted `contextAction` message (the host still resolves every id itself). */
export function parseContextAction(m: unknown): (ContextActionMsg & { folder: string | null }) | undefined {
  if (!m || typeof m !== 'object') return undefined;
  const o = m as Record<string, unknown>;
  const folder = typeof o.folder === 'string' && o.folder.length <= 4096 ? o.folder : o.folder === null || o.folder === undefined ? null : undefined;
  if (folder === undefined) return undefined;
  switch (o.action) {
    case 'refresh':
    case 'newClaudeMd':
    case 'newMemory':
      return { action: o.action, folder };
    case 'open':
    case 'delete':
      return typeof o.id === 'string' && CONTEXT_ID_RE.test(o.id) ? { action: o.action, id: o.id, folder } : undefined;
    case 'openSetting': {
      // An empty path opens the file itself (at its syntax error, if it has one).
      const path = Array.isArray(o.path) && o.path.length === 0 ? [] : parseSettingsPath(o.path);
      return typeof o.source === 'string' && SETTINGS_SOURCE_ID_RE.test(o.source) && path ? { action: 'openSetting', source: o.source, path, folder } : undefined;
    }
    case 'revealEnv':
      return typeof o.source === 'string' && SETTINGS_SOURCE_ID_RE.test(o.source) && typeof o.key === 'string' && ENV_KEY_RE.test(o.key) ? { action: 'revealEnv', source: o.source, key: o.key, folder } : undefined;
    default:
      return undefined;
  }
}

/** Validates an untrusted `contextView` message. */
export function parseContextView(m: unknown): { visible: boolean; folder: string | null; tab: ContextTab; selected: string | null } | undefined {
  if (!m || typeof m !== 'object') return undefined;
  const o = m as Record<string, unknown>;
  if (typeof o.visible !== 'boolean') return undefined;
  const folder = typeof o.folder === 'string' && o.folder.length <= 4096 ? o.folder : null;
  const tab: ContextTab = o.tab === 'settings' ? 'settings' : 'memory';
  const selected = typeof o.selected === 'string' && CONTEXT_ID_RE.test(o.selected) ? o.selected : null;
  return { visible: o.visible, folder, tab, selected };
}

/**
 * A value for a non-modal notification (which renders [text](link) syntax): control characters
 * and square brackets removed, clipped.
 */
export function noticeText(v: unknown, max = 300): string {
  const t = String(v ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/[[\]]/g, '');
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/** "1.2k" style character counts. */
export function fmtChars(n: number): string {
  if (n < 1000) return String(n);
  if (n < 100_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return `${Math.round(n / 1000)}k`;
}
