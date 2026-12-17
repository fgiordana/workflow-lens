// Live Claude Code sessions across every project (the Sessions section and the "waiting for you"
// alerts share this model). Pure types and helpers: used by the data layer, the host, the webview
// and the tests.
import { normalizeModelId } from './pricing';

/**
 * What a session is doing. `busy`: a turn (or background work it started) is running; `shell`: it
 * runs a shell command the user typed; `waiting`: it is blocked on the user; `idle`: its turn ended;
 * `unknown`: Claude Code wrote no status (or one this version does not know); `closed`: no process
 * has it open.
 */
export type SessionState = 'busy' | 'shell' | 'idle' | 'waiting' | 'unknown' | 'closed';

/** What a waiting session needs: a permission decision, an answer (AskUserQuestion), a plan approval (ExitPlanMode), or unknown input. */
export type WaitKind = 'permission' | 'question' | 'plan' | 'input';

export interface WaitInfo {
  kind: WaitKind;
  /** The pending tool call's tool, when known. */
  tool?: string;
  /** Short, safe description of the call (never a raw command): a Bash description, a file name, a host, the question. */
  detail?: string;
  /** When the wait started (epoch ms). */
  since: number;
  /** Stable per wait episode: the pending tool call's id and the status time (or the status time alone). */
  episode: string;
  /** Inferred from the transcript (the status file said idle), not reported by Claude Code. */
  inferred?: boolean;
}

/** A session of any project: open (a Claude Code process has it) or recently closed. */
export interface LiveSessionView {
  sessionId: string;
  live: boolean;
  pid?: number;
  /** Display name: Claude Code's title for the conversation, else the session's name. */
  title: string;
  /** The project folder name under the projects folder. */
  project: string;
  /** Short project label (the working folder's name). */
  projectLabel: string;
  cwd?: string;
  /** interactive | bg | daemon | daemon-worker (open sessions). */
  kind?: string;
  /** cli | claude-vscode | claude-desktop | sdk-… */
  entrypoint?: string;
  version?: string;
  state: SessionState;
  /** The raw status string from the session file (clipped). */
  rawStatus?: string;
  /** When the state began (status time for open sessions, last activity for closed ones). */
  stateSince?: number;
  waiting?: WaitInfo;
  startedAt?: number;
  lastActivity?: number;
  /** The main conversation's latest model, and the model as requested (with a [1m] suffix for 1M context). */
  model?: string;
  requestedModel?: string;
  /** Prompt size of the latest main-conversation response: input + cache read + cache write. */
  contextTokens?: number;
  /** The model's context window (an estimate: see contextWindowOf). */
  contextWindow?: number;
  permissionMode?: string;
  effort?: string;
  /** The latest compaction seen; `compactKnown` is true when the whole transcript was read (so none means never). */
  lastCompactAt?: number;
  compactKnown?: boolean;
  /** Estimated cost of everything the session ran (main conversation, workflows, agents); undefined until read. */
  cost?: { usd: number; unpricedTokens: number };
  /** Set by the host: the working folder is inside one of this window's workspace folders. */
  inWorkspace?: boolean;
  /** Set by the host: the Claude Code extension can open this session's chat here. */
  canOpenInClaude?: boolean;
  /** An open session working in a linked worktree (not the repository's main checkout): its folder, name, branch and Worktrees tab id. */
  worktree?: { path: string; name: string; branch?: string; head?: string; id?: string };
}

export interface SessionsView {
  live: LiveSessionView[];
  /** Sessions closed in the last 7 days (newest first); null while not computed (the section is not shown). */
  closed: LiveSessionView[] | null;
  /** Open sessions waiting for the user, within the alert scope. */
  waitingCount: number;
  scope: 'all' | 'workspace';
  /** Spend figures are still being read (costs are partial). */
  costLoading: boolean;
  now: number;
}

export type SessionAction = 'openTranscript' | 'copyResume' | 'resume' | 'openInClaude';
export const SESSION_ACTIONS: readonly SessionAction[] = ['openTranscript', 'copyResume', 'resume', 'openInClaude'];

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Validates an untrusted sessionAction message (the host still resolves the session itself). */
export function parseSessionAction(m: unknown): { action: SessionAction; sessionId: string } | undefined {
  if (!m || typeof m !== 'object') return undefined;
  const o = m as Record<string, unknown>;
  if (typeof o.action !== 'string' || !(SESSION_ACTIONS as readonly string[]).includes(o.action)) return undefined;
  if (typeof o.sessionId !== 'string' || !SESSION_ID.test(o.sessionId)) return undefined;
  return { action: o.action as SessionAction, sessionId: o.sessionId };
}

export const WAIT_LABEL: Record<WaitKind, string> = {
  permission: 'permission',
  question: 'an answer',
  plan: 'plan approval',
  input: 'input',
};

/** "permission for Bash", "an answer", "plan approval", "input". */
export function waitText(w: Pick<WaitInfo, 'kind' | 'tool'>): string {
  if (w.kind !== 'permission' || !w.tool) return WAIT_LABEL[w.kind];
  if (w.tool === 'Agent' || w.tool === 'Task') return 'permission (in an agent)';
  return `permission for ${w.tool}`;
}

/** The wait kind of a pending tool call. */
export const waitKindOf = (tool: string | undefined): WaitKind =>
  tool === 'AskUserQuestion' ? 'question' : tool === 'ExitPlanMode' ? 'plan' : tool ? 'permission' : 'input';

/** Tools that always wait for the user (their call is never "running" on its own). */
export const USER_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);

// Context windows (input tokens) from the Claude API model table (cached 2026-11-03): every current
// model has 1M; earlier ones 200K. Claude Code marks a 1M-context choice with a `[1m]` suffix on the
// requested model (e.g. claude-sonnet-5-5[1m]), which always means 1M.
const MILLION = new Set([
  'claude-fable-5-2',
  'claude-mythos-5-2',
  'claude-fable-5-1',
  'claude-mythos-5-1',
  'claude-fable-5',
  'claude-mythos-5',
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-opus-4-8',
  'claude-opus-4-7',
  'claude-opus-4-6',
  'claude-sonnet-5-5',
  'claude-sonnet-5',
  'claude-sonnet-4-6',
  'claude-haiku-5-5',
]);

/** Model families Claude Code accepts as bare aliases (`opus`, `sonnet[1m]`, …). */
const FAMILIES = new Set(['opus', 'sonnet', 'haiku', 'fable', 'mythos']);

/** The newest model of an alias's family (MILLION lists newest first); undefined if `id` is not an alias. */
function aliasModel(id: string): string | undefined {
  const family = id === 'opusplan' ? 'opus' : id;
  if (!FAMILIES.has(family)) return undefined;
  for (const m of MILLION) if (m.startsWith(`claude-${family}-`)) return m;
  return undefined;
}

/** A concrete Claude model id for `id` (an alias resolved), or undefined. */
const claudeModel = (id: string | undefined) => (id ? (aliasModel(id) ?? (id.startsWith('claude-') ? id : undefined)) : undefined);

/** 1M for MILLION and for releases newer than the table (family version 5 and up); 200K otherwise. */
function windowOfId(id: string): number {
  if (MILLION.has(id)) return 1_000_000;
  const m = /^claude-([a-z]+)-(\d+)(?:-\d+)?$/.exec(id);
  return m && FAMILIES.has(m[1]) && Number(m[2]) >= 5 ? 1_000_000 : 200_000;
}

/**
 * The context window of a session's model (an estimate; undefined without a model). A `[1m]` suffix
 * always means 1M. Otherwise the concrete model the API answered with (`message.model`) wins over the
 * requested one, which may be a bare alias (`opus`, `sonnet[1m]`) mapped to the newest model of its
 * family. Other ids (a gateway's own model names) get 200K; an unknown bare word such as `default`
 * gives no estimate.
 */
export function contextWindowOf(model?: string, requestedModel?: string): number | undefined {
  if ([model, requestedModel].some((m) => typeof m === 'string' && /\[1m\]$/i.test(m.trim()))) return 1_000_000;
  const used = normalizeModelId(model);
  const asked = normalizeModelId(requestedModel);
  const other = [used, asked].find((m) => m?.includes('-'));
  const id = claudeModel(used) ?? claudeModel(asked) ?? other;
  return id ? windowOfId(id) : undefined;
}

export const STATE_LABEL: Record<SessionState, string> = {
  busy: 'Busy',
  shell: 'Running a shell command',
  idle: 'Idle',
  waiting: 'Waiting for you',
  unknown: 'Open',
  closed: 'Closed',
};

/** Sort order for open sessions: waiting first, then busy, then the rest; most recent first within. */
export function compareSessions(a: LiveSessionView, b: LiveSessionView): number {
  const rank = (s: LiveSessionView) => (s.state === 'waiting' ? 0 : s.state === 'busy' || s.state === 'shell' ? 1 : 2);
  return rank(a) - rank(b) || (b.lastActivity ?? b.startedAt ?? 0) - (a.lastActivity ?? a.startedAt ?? 0);
}

/** The shell command that resumes a session (ids are UUIDs: nothing to quote). */
export const resumeCommand = (sessionId: string) => `claude --resume ${sessionId}`;

/**
 * Text from transcripts for a VS Code notification: notifications turn `[label](target)` into links
 * (command: links included), so brackets are dropped, and control and bidirectional formatting
 * characters too.
 */
export const noLinks = (s: string | undefined): string => (s ?? '').replace(/[[\]\u0000-\u001f\u007f-\u009f\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
