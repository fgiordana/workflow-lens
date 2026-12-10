// The Health section (Problems / Hooks / MCP): view types, the messages' validation and small
// pure helpers shared by the host, the data layer, the webview and the tests.
//
// Everything in these views comes from transcripts and settings files: it is untrusted text. The
// webview renders it as text (never as HTML) and only ever sends back the opaque ids it was given,
// which the host resolves in its own state.

export type HealthTab = 'problems' | 'hooks' | 'mcp';
export const HEALTH_TABS: HealthTab[] = ['problems', 'hooks', 'mcp'];

/** What went wrong, in the order the dashboard lists them. */
export type ProblemKind = 'denied' | 'sandbox' | 'hook' | 'mcp' | 'tool' | 'api';
export const PROBLEM_KINDS: ProblemKind[] = ['denied', 'sandbox', 'hook', 'mcp', 'tool', 'api'];
export const PROBLEM_KIND_LABEL: Record<ProblemKind, string> = {
  denied: 'Permission denied',
  sandbox: 'Sandbox',
  hook: 'Hooks',
  mcp: 'MCP',
  tool: 'Tool errors',
  api: 'API errors',
};

/** Ranges the Problems tab offers, in days. */
export const HEALTH_RANGES = [1, 7, 30] as const;
export const DEFAULT_HEALTH_DAYS = 7;
export const MAX_HEALTH_DAYS = 90;

/** One occurrence of a problem, as shown under its group. */
export interface ProblemExample {
  /** Opaque: the host resolves it to the transcript file and line it found. */
  id: string;
  at?: number;
  sessionId?: string;
  /** The project folder name (`-Users-me-repo`). */
  project: string;
  /** The agent whose transcript it is in (absent: the main conversation). */
  agentId?: string;
  /** What the tool was asked to do (command, file, URL, …), redacted and clipped. */
  input?: string;
  /** The error text, redacted and clipped. */
  message: string;
  /** 1-based line of the record in its transcript. */
  line: number;
}

/** What to do about a group. Never applied by itself: the user starts it and confirms it. */
export type FixSuggestion =
  /** Allow rules for a denied tool call that the extension adds with one click (on its read-only allowlist). */
  | { kind: 'allowRule'; rules: string[]; tool: string }
  /** Allow rules shown to copy only (not on the allowlist), with a warning saying what they would allow. */
  | { kind: 'copyRule'; rules: string[]; tool: string; warning: string }
  /** The sandbox blocked a network host: its settings and documentation. */
  | { kind: 'sandboxNetwork'; host: string }
  /** The sandbox (or the OS) refused a file or process operation. */
  | { kind: 'sandboxFs'; path?: string }
  /** A hook failed or blocked: open its configuration (hookId when it could be matched). */
  | { kind: 'hook'; event?: string; hookId?: string }
  /** An MCP server: see the MCP tab. */
  | { kind: 'mcp'; server: string }
  /** Advice only. */
  | { kind: 'hint'; text: string };

export interface ProblemGroup {
  /** Stable for the same signature. */
  id: string;
  kind: ProblemKind;
  /** The error class: `exit 1`, `rejected`, `classifier`, `network`, `retry 503`, … */
  cls: string;
  tool?: string;
  /** MCP server (as configured, when it could be matched). */
  server?: string;
  /** The normalized message (paths, numbers, ids and quoted values replaced). */
  title: string;
  count: number;
  firstAt?: number;
  lastAt?: number;
  /** Sessions it happened in. */
  sessions: number;
  projects: string[];
  /** The most recent occurrences, newest first. */
  examples: ProblemExample[];
  fix?: FixSuggestion;
  /** Why no allow rule is offered for a denial (a destructive command, a compound one, …). */
  noFix?: string;
}

export interface ScanProgress {
  /** Transcripts in scope (modified within the range). */
  files: number;
  bytesTotal: number;
  bytesDone: number;
  /** Still reading (large transcripts are read a slice at a time). */
  loading: boolean;
  /** Some occurrences were dropped to stay within the memory bound (the oldest ones). */
  capped?: boolean;
}

export type HookSource = 'managed' | 'user' | 'project' | 'local' | 'plugin';
export const HOOK_SOURCE_LABEL: Record<HookSource, string> = { managed: 'Managed', user: 'User', project: 'Project', local: 'Project (local)', plugin: 'Plugin' };

export type HookRunStatus = 'ok' | 'failed' | 'blocked' | 'cancelled' | 'timeout';

export interface HookRun {
  at?: number;
  status: HookRunStatus;
  exitCode?: number;
  durationMs?: number;
  /** Output or error text (stdout, stderr, the message it added), clipped. */
  output?: string;
  /** `PreToolUse:Bash`, `SessionStart:startup`, … */
  hookName?: string;
  sessionId?: string;
  project: string;
  /** Opens the transcript record (see ProblemExample.id). */
  exampleId: string;
}

export interface HookRunStats {
  count: number;
  failures: number;
  lastAt?: number;
  /** Over the runs that recorded a duration. */
  avgMs?: number;
  maxMs?: number;
  /** Newest first, bounded. */
  recent: HookRun[];
}

export interface ConfiguredHook {
  /** Stable: a hash of the file, event, group and position. */
  id: string;
  event: string;
  matcher?: string;
  /** command | http | prompt | agent | mcp_tool (or what the file says). */
  type: string;
  /** The command (shell form), or the executable (exec form, with `args`). Redacted. */
  command?: string;
  args?: string[];
  /** http hooks: the URL without credentials or query values. Header values are never shown. */
  url?: string;
  headerNames?: string[];
  /** prompt and agent hooks, clipped. */
  prompt?: string;
  /** mcp_tool hooks. */
  server?: string;
  tool?: string;
  timeout?: number;
  async?: boolean;
  asyncRewake?: boolean;
  once?: boolean;
  /** The `if` permission-rule filter. */
  if?: string;
  source: HookSource;
  plugin?: string;
  file: string;
  /** The file as shown (relative to the workspace, or with ~). */
  display: string;
  /** 1-based line of the hook entry, when the file is strict JSON. */
  line?: number;
  runs?: HookRunStats;
  /** The script it runs, when that is a file found on disk (shown as a path; opened by the host). */
  script?: string;
}

/** Runs recorded in transcripts that no configured hook could be matched to. */
export interface UnmatchedHookRuns {
  key: string;
  event: string;
  command: string;
  stats: HookRunStats;
}

export interface HookSourceFile {
  source: HookSource;
  label: string;
  file: string;
  display: string;
  exists: boolean;
  /** Why it could not be read (invalid JSON, …). */
  error?: string;
  hooks: number;
}

export interface HooksView {
  hooks: ConfiguredHook[];
  unmatched: UnmatchedHookRuns[];
  sources: HookSourceFile[];
  /** The display path of a settings file that sets disableAllHooks. */
  disabledBy?: string;
  /** Managed settings set allowManagedHooksOnly. */
  managedOnly?: boolean;
}

export type McpScope = 'managed' | 'user' | 'local' | 'project' | 'plugin';
export const MCP_SCOPE_LABEL: Record<McpScope, string> = { managed: 'Managed', user: 'User', local: 'Local', project: 'Project (.mcp.json)', plugin: 'Plugin' };

export interface McpScopeRef {
  scope: McpScope;
  file: string;
  display: string;
  line?: number;
  /** local scope: the project folder it is configured for. */
  project?: string;
  plugin?: string;
}

export type McpStatus = 'connected' | 'failed' | 'needs-auth' | 'pending' | 'unknown';

export interface McpServerView {
  /** Stable: a hash of the name. */
  id: string;
  name: string;
  /** stdio | http | sse | ws | … */
  type: string;
  /** The command line or URL, redacted (no env values, header values, tokens or query values). */
  target?: string;
  envNames?: string[];
  headerNames?: string[];
  scopes: McpScopeRef[];
  /** Configured somewhere (false: only seen in transcripts, e.g. a server another tool provided). */
  configured: boolean;
  status: McpStatus;
  /** The last time its tools were offered to a session (or it sent instructions). */
  lastConnectedAt?: number;
  lastConnectedSession?: string;
  /** Tools it offered in the most recent session that listed them. */
  tools?: number;
  /** Calls of its tools in the range, and how many returned an error. */
  calls: number;
  callErrors: number;
  lastError?: { at?: number; code?: string; message: string; sessionId?: string };
  needsAuth?: { at?: number; from: 'session' | 'cache' };
  /** Working folders of the sessions that offered its tools (most recent first, bounded). */
  projects: string[];
}

export interface McpSourceFile {
  label: string;
  file: string;
  display: string;
  exists: boolean;
  error?: string;
  servers: number;
}

export interface McpView {
  servers: McpServerView[];
  sources: McpSourceFile[];
}

export interface HealthView {
  days: number;
  allProjects: boolean;
  /** Project folder names in scope (empty with allProjects). */
  projects: string[];
  progress: ScanProgress;
  /** Most recent first; bounded (see totals.groups). */
  problems: ProblemGroup[];
  totals: { occurrences: number; groups: number; sessions: number; last24h: number };
  hooks: HooksView;
  mcp: McpView;
  /** A workspace folder is open (project settings exist as a choice). */
  workspace: boolean;
  /** When the host built it. */
  at: number;
}

/** The Health section's part of the dashboard's persisted UI state. */
export interface HealthUi {
  tab: HealthTab;
  days: number;
  /** Every project instead of this workspace's. */
  all: boolean;
  /** Selected problem group, hook (or unmatched runs key) and MCP server ids. */
  problem?: string | null;
  hook?: string | null;
  server?: string | null;
}

export const defaultHealthUi = (): HealthUi => ({ tab: 'problems', days: DEFAULT_HEALTH_DAYS, all: false });

/** A persisted (untrusted, possibly older) Health UI state made valid. */
export function healthUiOf(x: unknown): HealthUi {
  const d = defaultHealthUi();
  if (!x || typeof x !== 'object') return d;
  const o = x as Record<string, unknown>;
  const id = (v: unknown) => (typeof v === 'string' && HEALTH_ID_RE.test(v) ? v : null);
  return {
    tab: HEALTH_TABS.includes(o.tab as HealthTab) ? (o.tab as HealthTab) : d.tab,
    days: clampDays(o.days),
    all: o.all === true,
    problem: id(o.problem),
    hook: id(o.hook),
    server: id(o.server),
  };
}

// ---------------------------------------------------------------- webview -> host

export type HealthDoc = 'sandbox' | 'permissions' | 'hooks' | 'mcp' | 'settings';
export const HEALTH_DOCS: Record<HealthDoc, string> = {
  sandbox: 'https://code.claude.com/docs/en/sandboxing',
  permissions: 'https://code.claude.com/docs/en/iam',
  hooks: 'https://code.claude.com/docs/en/hooks',
  mcp: 'https://code.claude.com/docs/en/mcp',
  settings: 'https://code.claude.com/docs/en/settings',
};

export type SettingsScopeName = 'user' | 'project' | 'local';

export type HealthAction =
  | { action: 'openExample'; id: string }
  | { action: 'allowRule'; group: string }
  | { action: 'openHook'; id: string }
  | { action: 'openHookScript'; id: string }
  | { action: 'openMcpSource'; id: string; index: number }
  | { action: 'openSettings'; scope: SettingsScopeName }
  | { action: 'openDocs'; doc: HealthDoc }
  | { action: 'refresh' };

/** Ids the host hands out: short lowercase hex (with a one-letter prefix). */
export const HEALTH_ID_RE = /^[a-z][0-9a-f]{6,40}$/;

/** What the Health section shows: sent when it opens, on scope changes, and with visible:false when it closes. */
export interface HealthViewRequest {
  visible: boolean;
  days: number;
  allProjects: boolean;
}

export function clampDays(x: unknown): number {
  const n = typeof x === 'number' && Number.isFinite(x) ? Math.round(x) : DEFAULT_HEALTH_DAYS;
  return Math.min(MAX_HEALTH_DAYS, Math.max(1, n));
}

/** Validates an untrusted `healthView` message. */
export function parseHealthViewRequest(m: unknown): HealthViewRequest | undefined {
  if (!m || typeof m !== 'object') return undefined;
  const o = m as Record<string, unknown>;
  if (typeof o.visible !== 'boolean') return undefined;
  return { visible: o.visible, days: clampDays(o.days), allProjects: o.allProjects === true };
}

const isId = (x: unknown): x is string => typeof x === 'string' && HEALTH_ID_RE.test(x);

/** Validates an untrusted `healthAction` message (the host still resolves every id itself). */
export function parseHealthAction(m: unknown): HealthAction | undefined {
  if (!m || typeof m !== 'object') return undefined;
  const o = m as Record<string, unknown>;
  switch (o.action) {
    case 'openExample':
    case 'openHook':
    case 'openHookScript':
      return isId(o.id) ? { action: o.action, id: o.id } : undefined;
    case 'allowRule':
      return isId(o.group) ? { action: 'allowRule', group: o.group } : undefined;
    case 'openMcpSource':
      return isId(o.id) && typeof o.index === 'number' && Number.isInteger(o.index) && o.index >= 0 && o.index < 100 ? { action: 'openMcpSource', id: o.id, index: o.index } : undefined;
    case 'openSettings':
      return o.scope === 'user' || o.scope === 'project' || o.scope === 'local' ? { action: 'openSettings', scope: o.scope } : undefined;
    case 'openDocs':
      return typeof o.doc === 'string' && Object.prototype.hasOwnProperty.call(HEALTH_DOCS, o.doc) ? { action: 'openDocs', doc: o.doc as HealthDoc } : undefined;
    case 'refresh':
      return { action: 'refresh' };
    default:
      return undefined;
  }
}

/** Problems of the last 24 hours in the view (the badge on the Health tab). */
export const healthBadgeCount = (v: HealthView | null | undefined): number => (v ? v.totals.last24h : 0);

/** A short label for a problem group: "Bash · exit 1". */
export function problemLabel(g: Pick<ProblemGroup, 'kind' | 'cls' | 'tool' | 'server'>): string {
  const what = g.kind === 'mcp' && g.server ? g.server : g.tool;
  return what ? `${what} · ${g.cls}` : g.cls;
}

/** A tool name as Claude Code writes MCP tools (`mcp__<server>__<tool>`) split into its parts. */
export function splitMcpTool(name: string | undefined): { server: string; tool: string } | undefined {
  if (!name || !name.startsWith('mcp__')) return undefined;
  const rest = name.slice(5);
  const i = rest.indexOf('__');
  if (i <= 0 || i + 2 >= rest.length) return undefined;
  return { server: rest.slice(0, i), tool: rest.slice(i + 2) };
}

/** How Claude Code turns a server name into the `<server>` part of its tool names. */
export const mcpToolPrefixName = (server: string) => server.replace(/[^a-zA-Z0-9_-]/g, '_');
