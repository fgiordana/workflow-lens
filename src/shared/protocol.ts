// View model + host <-> webview message protocol. Pure types: imported by the host,
// the data layer, the webview and the tests.
import type { LibraryAction, LibraryView } from './library';
import type { CodeRequest, CodeUpdate } from './code';

export type RunStatus = 'running' | 'stalled' | 'completed' | 'stopped' | 'failed' | 'unknown';
export type AgentStatus = 'queued' | 'running' | 'done' | 'cached' | 'failed' | 'stopped';
/** stop / resume / restart: a workflow run. stop-task: a background task or agent (TaskStop). run: a saved workflow. */
export type ControlAction = 'stop' | 'resume' | 'restart' | 'stop-task' | 'run';

export interface TokenUsage {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  thinking: number;
}

/** Estimated USD, per category, at API list prices (see src/shared/pricing.ts). */
export interface CostParts {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  webSearch: number;
}

export interface ModelCost {
  /** Normalized model id (raw id when it cannot be normalized). */
  model: string;
  /** undefined = the model has no known price. */
  usd?: number;
  tokens: TokenUsage;
}

export interface CostEstimate {
  usd: number;
  parts: CostParts;
  /** Tokens from models without a known price (not included in usd). */
  unpricedTokens: number;
  byModel: ModelCost[];
}

/**
 * Addresses an agent: a workflow agent by run + journal key, or any agent whose transcript lives
 * in a session's `subagents/` folder (Agent-tool agents, and agents nested under them or under
 * workflow agents) by session + agent id.
 */
export type AgentRef = { scope: 'run'; runId: string; agentKey: string } | { scope: 'session'; sessionId: string; agentId: string };

export const sameRef = (a?: AgentRef | null, b?: AgentRef | null): boolean =>
  !!a &&
  !!b &&
  (a.scope === 'run' ? b.scope === 'run' && a.runId === b.runId && a.agentKey === b.agentKey : b.scope === 'session' && a.sessionId === b.sessionId && a.agentId === b.agentId);

export interface PhaseView {
  index: number;
  title: string;
  detail?: string;
}

/**
 * One run of a workflow agent call. A call runs more than once when an attempt dies or fails and
 * a later launch (a resume) runs it again; every attempt's tokens were spent.
 */
export interface AgentAttempt {
  agentId: string;
  /** The launch of the run it ran in, 1-based. */
  launch: number;
  /** done | failed | stopped (died, or was interrupted) | running. */
  status: AgentStatus;
  startedAt?: number;
  lastActivity?: number;
  toolCalls: number;
  tokens: TokenUsage;
  cost: CostEstimate;
}

export interface AgentSummary {
  /** Stable id within a run (journal key; falls back to agentId). */
  key: string;
  /** The latest attempt's agent id (see `attempts`). */
  agentId: string;
  label: string;
  phase: string;
  status: AgentStatus;
  model?: string;
  startedAt?: number;
  endedAt?: number;
  lastActivity?: number;
  toolCalls: number;
  tokens: TokenUsage;
  cost: CostEstimate;
  /** Human-readable latest action, e.g. "Bash: Wait for watcher render". */
  lastAction?: string;
  /** True when the result was replayed from an earlier launch (resume cache). */
  cached: boolean;
  /**
   * Workflow agents that ran more than once (an attempt died or failed and a later launch ran the
   * call again): every attempt, oldest first. `toolCalls`, `tokens` and `cost` then add up all
   * attempts; the other fields (status, times, model, last action) describe the latest one.
   */
  attempts?: AgentAttempt[];
  /** Agents this agent spawned with the Agent tool (session-scoped; see AgentRef). */
  children?: AgentSummary[];
  /** The skills it loaded (every attempt), oldest first. */
  skills?: SkillUse[];
  /** Pull request URLs its `gh pr create` calls printed (every attempt), most recent first. */
  prs?: string[];
}

export type TaskKind = 'bash' | 'monitor' | 'other';
export type TaskStatus = 'running' | 'completed' | 'failed' | 'killed' | 'stopped' | 'expired' | 'unknown';

/** One event Claude was told about by a Monitor (its text and when), or the line that ended the stream. */
export interface TaskEvent {
  at?: number;
  text: string;
  /** The notification that ended the task (exit line), not a watched event. */
  end?: boolean;
}

/** A background shell command or Monitor started by the main session or an Agent-tool agent. */
export interface BackgroundTaskView {
  id: string;
  kind: TaskKind;
  sessionId: string;
  project: string;
  /** Set when an Agent-tool agent (not the main thread) launched the task. */
  ownerAgentId?: string;
  ownerLabel?: string;
  toolUseId?: string;
  description?: string;
  /** The shell command (clipped to 4000 characters). */
  command?: string;
  status: TaskStatus;
  exitCode?: number;
  /** Claude Code's completion summary, e.g. `Background command "x" completed (exit code 0)`. */
  summary?: string;
  startedAt?: number;
  endedAt?: number;
  lastActivity?: number;
  /** Monitor events delivered so far. */
  events: number;
  lastEvent?: string;
  /** Size of the output file, when it exists. */
  outputSize?: number;
  /** When the output file was last written (as last looked at). */
  outputMtime?: number;
  /** A non-persistent Monitor's expiry time. */
  expiresAt?: number;
  /** The tool call that launched it. */
  launchTool?: 'Bash' | 'Monitor';
  /** The working directory recorded with the launching tool call. */
  cwd?: string;
  /** Monitor events, newest last (bounded). Left out of the `state` message: see `taskEvents`. */
  eventLog?: TaskEvent[];
  /** Events dropped from the front of `eventLog` because of its cap. */
  eventsDropped?: number;
}

/** An agent started with the Agent tool (foreground or background), outside any workflow. */
export interface StandaloneAgentView extends AgentSummary {
  sessionId: string;
  project: string;
  agentType: string;
  /** Built-in agent type (general-purpose, Explore, …) rather than a custom definition. */
  builtInType: boolean;
  /** A fork of the main conversation. */
  fork: boolean;
  background: boolean;
  /** Status from the background task notification, when there was one. */
  taskStatus?: TaskStatus;
  parentAgentId?: string;
  spawnDepth: number;
  children?: StandaloneAgentView[];
}

/** A Claude Code session (one main transcript) and what it spent. */
export interface SessionView {
  sessionId: string;
  project: string;
  /** Claude Code's generated title for the conversation. */
  title?: string;
  /** A Claude Code process currently has the session open. */
  live: boolean;
  lastActivity?: number;
  /** The main conversation (excluding workflows and agents). */
  mainCost: CostEstimate;
  /** Main conversation + workflow runs + agents. */
  totalCost: CostEstimate;
  runIds: string[];
  agentCount: number;
  taskCount: number;
  /** The transcript is still being read (large files load progressively); totals are partial. */
  loading?: boolean;
  /** Skills the main conversation loaded (Claude's Skill calls and the user's /<name> commands). */
  skills?: SkillUse[];
  /** Pull request URLs linked to the session (pr-link records) or created by its runs and agents. */
  prs?: string[];
}

export interface RunView {
  runId: string;
  name: string;
  description?: string;
  project: string;
  sessionId: string;
  /** The background task id (`w…`) of the launch, from the session transcript. */
  taskId?: string;
  scriptPath?: string;
  runDir: string;
  status: RunStatus;
  /** Raw status string from Claude Code's final state file, if any. */
  finalStatus?: string;
  startedAt?: number;
  endedAt?: number;
  lastActivity?: number;
  /** How many times the run was launched (the first launch and each resume). */
  launches: number;
  phases: PhaseView[];
  /** The calls of the current launch, including results replayed from earlier launches (cached). */
  agents: AgentSummary[];
  /**
   * Calls of earlier launches that the current launch did not run again (their prompt changed, or
   * it has not reached them yet): they died, failed or were stopped there. Not counted in
   * agentsDone / agentsTotal, but their tokens and cost are in `totals`.
   */
  superseded?: AgentSummary[];
  /**
   * The script's log() messages (final state file). The dashboard's `state` message leaves logs
   * and result out (they are most of its size): it sends `logCount` and `hasResult` instead, and
   * the selected run's logs and result come in a `runOutput` message.
   */
  logs: string[];
  /** Workflow return value (final state file), if finished; long values are clipped with markers. */
  result?: unknown;
  /** In the `state` message: how many log messages the run has. */
  logCount?: number;
  /** In the `state` message: the run has a result. */
  hasResult?: boolean;
  error?: string;
  /** Its files are still being read (large transcripts load progressively): totals are partial. */
  loading?: boolean;
  /**
   * tokens, cost and toolCalls: everything the run spent, in every launch (all attempts,
   * superseded calls, nested agents). agentsDone / agentsTotal: the current launch's calls.
   */
  totals: { tokens: TokenUsage; cost: CostEstimate; toolCalls: number; agentsDone: number; agentsTotal: number };
  /** Pull request URLs its agents created (all attempts and nested agents). */
  prs?: string[];
  /**
   * Calls whose latest attempt started and never ended (journal semantics), while the run is not
   * active: the agents Claude Code continues on Resume.
   */
  interrupted?: number;
  /** Stalled because the session that runs it is known to be closed: it cannot be running (Stop is refused; Resume and Save Progress apply). */
  ownerClosed?: boolean;
  /** Saved progress from a Pause (set by the host from the run's pause record; see src/host/pause.ts). */
  pause?: PauseView;
  /** A Pause in progress (the host's in-memory state). */
  pausing?: PauseProgress;
}

// ---------------------------------------------------------------- pause (saved progress)

/** A Pause the host is carrying out: stopping the run, waiting for the chat fallback to be sent, or saving. */
export interface PauseProgress {
  state: 'stopping' | 'waiting-chat' | 'saving';
  since: number;
  note?: string;
}

/** One paused call of a pause record, as the dashboard shows it. */
export interface PauseCallView {
  key: string;
  label: string;
  phase: string;
  /** Files it changed (relative to its tree), with a net change in the snapshot. */
  files: string[];
  /** Files it edited that show no net change. */
  tried: string[];
  /** Files it changed outside the repository (not saved). */
  outside: string[];
  toolCalls: number;
  cost?: number;
  /** "Bash: npm test" */
  interrupted?: string;
  lastSteps: string[];
  todos: Array<{ status: string; text: string }>;
  lastText?: string;
  /** The paused attempt's agent id. */
  attempt: string;
  tree: string;
  /** waiting: the run was not relaunched since the pause; continued: it was (running or stopped again); finished: the call returned a result since; new-run: a new run of the script started instead. */
  outcome: 'waiting' | 'continued' | 'finished' | 'new-run';
}

export interface PauseTreeView {
  id: string;
  /** "main" checkout, or the worktree's folder name. */
  label: string;
  kind: 'checkout' | 'worktree';
  root: string;
  branch?: string;
  base?: string;
  snapshot?: string;
  files: number;
  added: number;
  removed: number;
  skipped: Array<{ path: string; reason: string }>;
  /** Why there is no snapshot (fixed text). */
  error?: string;
  /** What to do about it, when Save Again can help (fixed text). */
  fix?: string;
}

/** A run's saved progress (its pause record), for the dashboard, the tree and the status bar. */
export interface PauseView {
  seq: number;
  savedAt: number;
  stoppedAt?: number;
  settled: boolean;
  lateMs: number;
  /** Whether the session that started the run is open (null: unknown). */
  ownerOpen: boolean | null;
  trees: PauseTreeView[];
  calls: PauseCallView[];
  unattributed: string[];
  /** Files set aside (back to their committed version) at the pause and not restored yet: their content is only in the snapshot. */
  setAside: number;
  /** The first of them. */
  setAsideList?: string[];
  /** The run completed after the pause: the snapshots were deleted, the summary is kept until summaryUntil. */
  completed?: { at: number; summaryUntil: number };
  /** The record exists but cannot be used (unreadable, or changed outside Workflow Lens): why. */
  unreadable?: string;
}

export interface ActivityItem {
  id: string;
  at?: number;
  kind: 'tool' | 'text' | 'thinking';
  tool?: string;
  title: string;
  input?: string;
  output?: string;
  isError?: boolean;
  /** Tool duration (tool_use -> tool_result). */
  durationMs?: number;
  pending?: boolean;
  /** A Skill call: the skill, its arguments and the approximate tokens of the body it loaded. */
  skill?: { name: string; args?: string; tokens?: number };
}

export interface FileTouch {
  path: string;
  /** Path relative to the workspace when inside it. */
  display: string;
  ops: string[];
  count: number;
  lastAt?: number;
}

export interface ImageRef {
  path: string;
  display: string;
  /** URI the webview can load (set by the host / fixture). */
  uri?: string;
  lastAt?: number;
  op: 'read' | 'write';
}

export interface PromptPart {
  label: string;
  text: string;
}

export interface AgentDetail extends AgentSummary {
  ref: AgentRef;
  /** Session agents only: what kind of agent it is. */
  agentType?: string;
  background?: boolean;
  sessionId?: string;
  transcriptPath?: string;
  prompt: PromptPart[];
  activity: ActivityItem[];
  /** Total activity items (activity may be truncated to the most recent ones). */
  activityTotal: number;
  files: FileTouch[];
  images: ImageRef[];
  result?: unknown;
  /** Session agents only: the agent that started it (unset: the session's main thread did). */
  parentAgentId?: string;
}

export interface ControlRequestState {
  id: string;
  /** The run (stop / resume / restart), else ''. */
  runId: string;
  action: ControlAction;
  /** The run's or saved workflow's name, or the task's label (display only). */
  workflowName: string;
  state: 'queued' | 'delivered' | 'done' | 'failed' | 'timeout' | 'fallback';
  note?: string;
  requestedAt: number;
  updatedAt: number;
  /** stop-task: the session that started the task or agent, and its id. */
  sessionId?: string;
  taskId?: string;
  /** run: the saved workflow's script. */
  scriptPath?: string;
  /** A stop sent by Pause (host and webview only: never signed or written). Its acks raise no toast of their own. */
  purpose?: 'pause';
}

/**
 * Health of the hook bridge (see src/host/bridgeInstall.ts): `installed` and current; `outdated`
 * (older or modified scripts, an old entry; requests still go through); `broken` (a script or the
 * key is missing, hooks are disabled, …); `off` (no Workflow Lens hook in user or project settings).
 */
export type BridgeState = 'installed' | 'outdated' | 'broken' | 'off';

export interface BridgeInfo {
  /** Requests are sent through the hook bridge (otherwise actions open the prefilled chat). */
  installed: boolean;
  /** Absent from older hosts: derive it from `installed`. */
  state?: BridgeState;
  /** Where it is installed, or why it is off. */
  detail?: string;
  /** Why it is outdated or broken. */
  reason?: string;
  /** Something worth fixing that does not stop it working: an entry of ours that cannot run next to one that does. */
  warning?: string;
}

// ---------------------------------------------------------------- subagent definitions

/**
 * Where a subagent definition comes from, in Claude Code's precedence order (project wins).
 * `listed`: a type the latest session offered that has no file and no plugin prefix (a file
 * removed or renamed since, managed settings, the --agents flag, the SDK).
 */
export type DefSource = 'project' | 'user' | 'plugin' | 'builtin' | 'listed';

/** How much the agents of one type ran in the tracked sessions. */
export interface DefUsage {
  count: number;
  running: number;
  lastAt?: number;
  cost: CostEstimate;
}

/** A subagent Claude Code can delegate to: a markdown file with YAML frontmatter, or a built-in type. */
export interface AgentDefinition {
  /**
   * Stable, opaque identity: a hash of the source and the file (or the name, without a file).
   * Unique in a list; two files may share a name, so actions always address definitions by id.
   */
  id: string;
  /** The name Claude Code uses (`<plugin>:<name>` for plugin agents). */
  name: string;
  description?: string;
  /** sonnet | opus | haiku | inherit | a model id. */
  model?: string;
  /** undefined = every tool of the main conversation. */
  tools?: string[];
  disallowedTools?: string[];
  color?: string;
  source: DefSource;
  plugin?: string;
  path?: string;
  /** The path shown to the user (relative to the workspace, or with ~ for the home folder). */
  display?: string;
  /** A project or user file the extension may edit or delete. */
  editable: boolean;
  /** A definition with the same name from a higher-precedence source (or an earlier file) wins. */
  shadowedBy?: DefSource;
  /** Listed by Claude Code in the latest session, but no definition file was found. */
  fromListingOnly?: boolean;
  /** Why Claude Code may not load the file (invalid frontmatter, missing name or description). */
  parseError?: string;
  /** Other frontmatter fields (effort, maxTurns, …) as display strings. */
  settings?: Array<[string, string]>;
  /** The system prompt (markdown body), clipped. */
  prompt?: string;
  promptLength?: number;
  usage?: DefUsage;
}

/** A reference to one definition: the host resolves `id` strictly; source and name are for display. */
export interface DefRef {
  id: string;
  source: DefSource;
  name: string;
}

// ---------------------------------------------------------------- skills

/**
 * Where a skill comes from, in Claude Code's precedence order (project wins). `listed`: a skill
 * the latest session offered that has no folder and no plugin prefix (bundled with Claude Code,
 * from managed settings, or a folder removed or renamed since that session loaded it).
 */
export type SkillSource = 'project' | 'user' | 'plugin' | 'listed';

/**
 * One time a skill was loaded: Claude called the Skill tool (`claude`), the user typed /<name>
 * (`user`), or Claude Code attached it to the user's prompt by itself (`auto`).
 */
export interface SkillUse {
  name: string;
  by: 'claude' | 'user' | 'auto';
  at?: number;
  /** Approximate tokens of the skill body that was loaded (characters / 4). */
  tokens?: number;
  /** Their estimated cost at the input price of the model that loaded it; undefined when unknown or unpriced. */
  usd?: number;
  /** The Skill call failed (for example an unknown skill). */
  failed?: boolean;
}

/** Who used a skill: a session's main conversation, a workflow agent (or one nested under it), or an agent outside workflows. */
export interface SkillUser {
  kind: 'session' | 'run' | 'agent';
  sessionId: string;
  runId?: string;
  /** In a run: the journal key, or '@<agentId>' for an agent nested under a workflow agent. */
  agentKey?: string;
  /** Agents outside workflows (and nested ones). */
  agentId?: string;
  label: string;
  /** The run's name or the session's title. */
  context?: string;
  count: number;
  lastAt?: number;
}

/** How a skill was used in the tracked sessions. */
export interface SkillUsage {
  /** Activations by Claude (Skill tool calls that did not fail). */
  claude: number;
  /** Activations by the user (/<name>). */
  user: number;
  /** Loaded by Claude Code with the user's prompt, without a Skill call or a command. */
  auto: number;
  /** Skill calls that failed. */
  failed: number;
  lastAt?: number;
  /** Approximate tokens loaded, over every use. */
  tokens: number;
  /** Their estimated cost (input price of the model that loaded them). */
  usd: number;
  /** Some loads came from a model without a known price (not in usd). */
  unpriced: boolean;
  /** Who used it, most recent first (bounded). */
  users: SkillUser[];
}

/** A skill: a folder with a SKILL.md (markdown with YAML frontmatter), or one the latest session listed. */
export interface SkillDefinition {
  /** Stable, opaque identity: a hash of the source and the folder (or the name, without one). */
  id: string;
  /** The name Claude Code uses: the folder name (`<plugin>:<folder>` for plugin skills). */
  name: string;
  /** The frontmatter `name`, when it differs from the folder name. */
  title?: string;
  description?: string;
  source: SkillSource;
  plugin?: string;
  /** The skill folder. */
  dir?: string;
  /** Its SKILL.md. */
  path?: string;
  /** The folder as shown to the user (relative to the workspace, or with ~ for the home folder). */
  display?: string;
  /** A project or user skill the extension may open for editing or delete. */
  editable: boolean;
  /** A skill with the same name from a higher-precedence source (or an earlier folder) wins. */
  shadowedBy?: SkillSource;
  /** Listed by Claude Code in the latest session, but no folder was found. */
  fromListingOnly?: boolean;
  /** A latest session listing exists and does not name this skill (set only when there is a listing). */
  notListed?: boolean;
  /** Why Claude Code may not load it (invalid frontmatter, missing description). */
  parseError?: string;
  /** Other frontmatter fields (allowed-tools, argument-hint, …) as display strings. */
  settings?: Array<[string, string]>;
  /** The SKILL.md body (markdown), clipped. */
  body?: string;
  bodyLength?: number;
  /** Files in the folder besides SKILL.md (relative paths, names only, bounded). */
  files?: string[];
  /** How many files the folder has besides SKILL.md (counted up to a bound). */
  fileCount?: number;
  filesTruncated?: boolean;
  usage?: SkillUsage;
}

/** A reference to one skill: the host resolves `id` strictly; source and name are for display. */
export interface SkillRef {
  id: string;
  source: SkillSource;
  name: string;
}

// ---------------------------------------------------------------- API requests (Requests tab)

/** A piece of a message of an API request or response, clipped for display (the text is untrusted). */
export interface RequestBlock {
  kind: 'text' | 'thinking' | 'tool_use' | 'tool_result' | 'image' | 'other';
  /** Text, thinking, a tool call's input (JSON) or a tool result's text. */
  text?: string;
  /** The tool's name (tool_use). */
  name?: string;
  /** tool_use id, or the tool_use id a tool_result answers. */
  toolId?: string;
  isError?: boolean;
  /** `text` was cut (it ends with a marker). */
  truncated?: boolean;
}

/**
 * A message added by a request. `blob`: its body was stored in the transcript under its hash;
 * `transcript`: matched with the assistant or tool-result records of the transcript;
 * `unresolved`: the request lists it but no body could be found.
 */
export interface RequestMessage {
  role: string;
  source: 'blob' | 'transcript' | 'unresolved';
  blocks: RequestBlock[];
  /** More blocks than are shown. */
  moreBlocks?: number;
}

export interface RequestSettings {
  model?: string;
  betas: string[];
  maxTokens?: number;
  thinking?: string;
  effort?: string;
  /** Context management edits, as compact JSON. */
  contextEdits: string[];
  /** Where cache breakpoints were placed, e.g. `system[0] (ephemeral)`. */
  cacheBreakpoints: string[];
  threadType?: string;
  /** Requests with the same shape hash used the same system prompt and tool definitions. */
  shapeHash?: string;
  /** Messages kept from the previous request's list, and added by this one. */
  keep?: number;
  added: number;
  /** keep + added: how many messages the request carried. */
  messages: number;
  /** The history was rewritten: fewer messages are kept than the previous request carried. */
  rewritten?: boolean;
}

export interface RequestResponse {
  messageId?: string;
  stopReason?: string;
  model?: string;
  tokens: TokenUsage;
  /** Estimated cost of this call; undefined when the model has no known price. */
  usd?: number;
  /** Request to the last record of the response. */
  durationMs?: number;
  blocks: RequestBlock[];
  moreBlocks?: number;
}

export interface RequestRow {
  /** The request's id in the transcript. */
  id: string;
  /** 1-based position among the agent's requests (in the part of the transcript that was read). */
  n: number;
  at?: number;
  model?: string;
  effort?: string;
  thinking?: string;
  querySource?: string;
  settings: RequestSettings;
  /** Absent while the response is not written yet, or when it never was (an aborted call). */
  response?: RequestResponse;
  /** Short flags such as `cache miss`, `max_tokens`. */
  flags: string[];
  /** Messages this request added to the previous one's list. */
  added: RequestMessage[];
  /** Why `added` is incomplete, when it is. */
  addedNote?: string;
  /** Messages beyond those listed in `added`. */
  moreAdded?: number;
}

/** What the transcript records of a request's system prompt and tool definitions. */
export interface RequestShape {
  hash: string;
  system: Array<{ text: string; chars: number; truncated?: boolean }>;
  tools: Array<{ name: string; chars: number }>;
  moreTools?: number;
}

export interface RequestsSummary {
  calls: number;
  /** Calls with no response record. */
  noResponse: number;
  tokens: TokenUsage;
  usd: number;
  /** Tokens from calls of models without a known price (not in usd). */
  unpricedTokens: number;
  /** cache read / (input + cache read + cache write), over the calls; undefined without input. */
  cacheHitRate?: number;
  models: Array<{ model: string; calls: number }>;
  firstAt?: number;
  lastAt?: number;
}

export interface RequestsView {
  /** Newest first. */
  rows: RequestRow[];
  summary: RequestsSummary;
  /** Requests found (in the part of the transcript read). */
  total: number;
  /** Requests older than the rows kept in memory (not listed). */
  olderUnlisted: number;
  /** The most rows the list may show (`rows` is paged up to it). */
  maxRows: number;
  /** Bytes of the transcript skipped at its start (only the last part is read), and its size. */
  skippedBytes: number;
  fileBytes: number;
  /** The file is still being read. */
  loading: boolean;
  /** The system prompt and tool definitions of the shown calls, by `settings.shapeHash` (a shape whose record was not read is absent). */
  shapes: RequestShape[];
  /** Why the transcript could not be read (gone, unreadable). */
  error?: string;
}

// ---------------------------------------------------------------- messages

/** What the Saved progress card can ask for. */
export type PauseOp = 'save' | 'delete' | 'copySummary' | 'openSummary' | 'showChanges' | 'setAside' | 'restoreSetAside' | 'retry' | 'reopenSession' | 'copyResumeCommand' | 'cancelPause' | 'openAttemptTranscript';
export const PAUSE_OPS: readonly PauseOp[] = ['save', 'delete', 'copySummary', 'openSummary', 'showChanges', 'setAside', 'restoreSetAside', 'retry', 'reopenSession', 'copyResumeCommand', 'cancelPause', 'openAttemptTranscript'];

export type Section = 'runs' | 'tasks' | 'agents' | 'defs' | 'skills' | 'sessions' | 'spend' | 'health' | 'context' | 'code';

export interface TaskRef {
  sessionId: string;
  taskId: string;
}

/** A run's logs and result (see RunView.logs). `truncated`: something was clipped (markers show where). */
export interface RunOutput {
  runId: string;
  logs: string[];
  result?: unknown;
  truncated?: boolean;
}

export type HostToWebview =
  | {
      type: 'state';
      runs: RunView[];
      tasks: BackgroundTaskView[];
      agents: StandaloneAgentView[];
      sessions: SessionView[];
      requests: ControlRequestState[];
      bridge: BridgeInfo;
      showCost: boolean;
      now: number;
      /** This window's folders that are linked git worktrees (not the main checkout). */
      windowWorktrees?: import('./windowWorktree').WindowWorktreeView[];
      /** The worktrees of the workspace's repositories (Changes, Show / Hide in Explorer links; see src/shared/worktreeLens.ts). */
      worktreeLinks?: import('./worktreeLens').WorktreeLink[];
    }
  | { type: 'agentDetail'; ref: AgentRef; detail: AgentDetail | null }
  /** The logs and result of the run the webview selected (selectRun), sent again when they change. */
  | ({ type: 'runOutput' } & RunOutput)
  /** The tail of a background task's output file (ANSI and control characters removed). */
  | { type: 'taskOutput'; sessionId: string; taskId: string; text: string; size: number; truncated: boolean; error?: string; mtime?: number; rate?: number }
  /** The raw end of a task's output file (ANSI kept), `bytes` or more of it, up to the cap; the reply to loadTaskOutput. */
  | { type: 'taskOutputFull'; sessionId: string; taskId: string; text: string; size: number; from: number; capped: boolean; maxBytes: number; error?: string }
  /** A Monitor's events (the selected task's), sent when they change. */
  | { type: 'taskEvents'; sessionId: string; taskId: string; events: TaskEvent[]; dropped: number }
  /** The API requests of the agent whose Requests tab is open (selectRequests). */
  | { type: 'agentRequests'; ref: AgentRef; view: RequestsView | null }
  /**
   * Subagent definitions, sent when they change (usage is computed by the webview from `state`).
   * `projectScope`: a workspace is open, so project subagents can be created.
   */
  | { type: 'definitions'; defs: AgentDefinition[]; projectScope: boolean }
  /** Skills, sent when they change (usage is computed by the webview from `state`, like the definitions'). */
  | { type: 'skills'; skills: SkillDefinition[]; projectScope: boolean }
  /** Reveal something chosen in the tree: a run (and agent), an agent, a task, a definition or a skill. */
  | { type: 'select'; section?: Section; runId?: string; agentKey?: string; ref?: AgentRef; task?: TaskRef; def?: DefRef; skill?: SkillRef }
  /** Open Claude Code sessions of every project (and, while the Sessions section is shown, recently closed ones). */
  | { type: 'liveSessions'; view: import('./sessions').SessionsView }
  /** The all-projects spend dashboard (while the Spend section is shown). */
  | { type: 'spend'; view: import('./spend').SpendView }
  /** Show a session in the Sessions section (from the status bar item, a notification or the quick pick). */
  | { type: 'selectSession'; sessionId: string }
  /** The Health section (Problems / Hooks / MCP), sent while it is shown and when it changes. */
  | { type: 'health'; view: import('./health').HealthView }
  /** Context section: instruction / memory files or effective settings of the chosen folder, while the section is open. */
  | { type: 'context'; view: import('./context').ContextView }
  /** The selected context file's content (the reply to contextView's `selected`, sent again when it changes). */
  | { type: 'contextFile'; id: string; content: import('./context').ContextFileContent | null }
  /** One env value, after the user asked to reveal it (contextAction revealEnv); null when it no longer exists. */
  | { type: 'contextEnvValue'; source: string; key: string; value: string | null }
  /** The Workflows section's Library (sent while it is shown, when it changes). */
  | { type: 'library'; view: LibraryView }
  /** Show the comparison of two runs (chosen with Compare with…). */
  | { type: 'compare'; runIds: [string, string] }
  /** The Code section: pull requests and commits, worktrees, storage (see src/shared/code.ts). */
  | ({ type: 'code' } & CodeUpdate);

export type WebviewToHost =
  | { type: 'ready' }
  | { type: 'selectAgent'; ref: AgentRef | null }
  /** The run the dashboard shows, whose logs and result it needs (null: none). */
  | { type: 'selectRun'; runId: string | null }
  | { type: 'selectTask'; sessionId: string; taskId: string }
  | { type: 'selectTask'; sessionId: null }
  | { type: 'openTaskOutput'; sessionId: string; taskId: string }
  /** Open a read-only terminal that streams the task's output file. */
  | { type: 'followTaskOutput'; sessionId: string; taskId: string; fromStart: boolean }
  /** Full output mode: the last `bytes` of the output file (null: leave the mode). */
  | { type: 'loadTaskOutput'; sessionId: string; taskId: string; bytes: number | null }
  /** The agent whose API requests the Requests tab shows (null: none), and how many rows. */
  | { type: 'selectRequests'; ref: AgentRef | null; limit?: number }
  | { type: 'action'; runId: string; action: ControlAction | 'pause' }
  /** Saved progress of a paused run (the host validates the op and re-resolves the run and its record). */
  | { type: 'pauseOp'; runId: string; op: PauseOp; path?: string; key?: string }
  | { type: 'openFile'; path: string }
  | { type: 'openScript'; runId: string }
  | { type: 'openJournal'; runId: string }
  | { type: 'openTranscript'; ref: AgentRef }
  | { type: 'revealRun'; runId: string }
  /** Install, update or repair the hook bridge (the host asks where and confirms). */
  | { type: 'installBridge' }
  | { type: 'copy'; text: string }
  /** Subagent management; the host re-resolves the definition and asks for confirmation itself. */
  | { type: 'defAction'; action: 'new' | 'refresh' }
  | { type: 'defAction'; action: 'open' | 'delete'; id: string; source: DefSource; name: string }
  /** Skill management; the host re-resolves the skill (by id), validates its folder and confirms deletes itself. */
  | { type: 'skillAction'; action: 'new' | 'refresh' }
  | { type: 'skillAction'; action: 'open' | 'reveal' | 'delete'; id: string; source: SkillSource; name: string }
  /** The Sessions section is shown (closed sessions and costs are computed only then). */
  | { type: 'watchSessions'; on: boolean }
  /** The Spend section is shown with this range (null: hidden). */
  | { type: 'watchSpend'; range: 7 | 30 | 90 | null }
  /** A session action; the host re-resolves the session by id (and confirms resuming). */
  | { type: 'sessionAction'; action: import('./sessions').SessionAction; sessionId: string }
  /** The Health section opened (with its scope), changed scope, or closed (visible: false); the host scans only while it is shown. */
  | { type: 'healthView'; visible: boolean; days?: number; allProjects?: boolean }
  /** A Health action; ids are the host's own (it resolves them, asks where and confirms settings edits). */
  | ({ type: 'healthAction' } & import('./health').HealthAction)
  /** The Context section is shown (or hidden): which folder, tab and file it needs. The host computes only that. */
  | { type: 'contextView'; visible: boolean; folder: string | null; tab: import('./context').ContextTab; selected: string | null }
  /** Context actions; the host re-resolves every id and path from its own scan and confirms deletes itself. */
  | ({ type: 'contextAction'; folder: string | null } & import('./context').ContextActionMsg)
  /** Stop a running background command or Monitor, or a background agent (the host re-resolves it and confirms). */
  | { type: 'stopTask'; sessionId: string; taskId: string }
  | { type: 'stopAgent'; sessionId: string; agentId: string }
  /** Kill the processes of a background shell command (the host resolves its output file, lists them and confirms). */
  | { type: 'killTask'; sessionId: string; taskId: string }
  /** The Library is shown (the host scans and keeps it current) or hidden. */
  | { type: 'libraryVisible'; visible: boolean }
  /** A Library action on a script (by id; the host resolves it again in its own scan and confirms runs). */
  | { type: 'libraryAction'; action: LibraryAction; scriptId: string; otherId?: string }
  /** Pick a run to compare this one with (quick pick). */
  | { type: 'compareRuns'; runId: string }
  /** Open the diff editor on two runs' results or logs. */
  | { type: 'diffRuns'; runIds: [string, string]; what: 'result' | 'logs' }
  /** Code section requests; the host validates them (parseCodeRequest) and re-resolves every target. */
  | ({ type: 'code' } & CodeRequest)
  /** A worktree's changes in the Worktree changes view, or Show / Hide in Explorer (the host re-resolves the id from a fresh git listing). */
  | { type: 'worktreeLens'; action: import('./worktreeLens').WorktreeLensAction; id: string };

/**
 * In the Workflows section, agents nested under a workflow agent are selected with this key
 * prefix (journal keys never start with '@').
 */
export const NESTED_KEY_PREFIX = '@';

/** The reference of an agent shown in a run: a journal key, or a nested agent's '@<agentId>'. */
export function runAgentRef(run: Pick<RunView, 'runId' | 'sessionId'>, key: string): AgentRef {
  return key.startsWith(NESTED_KEY_PREFIX)
    ? { scope: 'session', sessionId: run.sessionId, agentId: key.slice(NESTED_KEY_PREFIX.length) }
    : { scope: 'run', runId: run.runId, agentKey: key };
}

export const isTaskActive = (s: TaskStatus) => s === 'running';

export const emptyTokens = (): TokenUsage => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0, thinking: 0 });

export const addTokens = (a: TokenUsage, b: TokenUsage): TokenUsage => ({
  input: a.input + b.input,
  cacheRead: a.cacheRead + b.cacheRead,
  cacheWrite: a.cacheWrite + b.cacheWrite,
  output: a.output + b.output,
  thinking: a.thinking + b.thinking,
});

export const totalTokens = (t: TokenUsage) => t.input + t.cacheRead + t.cacheWrite + t.output;
