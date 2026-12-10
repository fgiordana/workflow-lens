// View model + host <-> webview message protocol. Pure types: imported by the host,
// the data layer, the webview and the tests.

export type RunStatus = 'running' | 'stalled' | 'completed' | 'stopped' | 'failed' | 'unknown';
export type AgentStatus = 'queued' | 'running' | 'done' | 'cached' | 'failed' | 'stopped';
export type ControlAction = 'stop' | 'resume' | 'restart';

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

/** Addresses an agent: a workflow agent by run + journal key. */
export type AgentRef = { scope: 'run'; runId: string; agentKey: string };

export interface PhaseView {
  index: number;
  title: string;
  detail?: string;
}

export interface AgentSummary {
  /** Stable id within a run (journal key; falls back to agentId). */
  key: string;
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
}

export interface RunView {
  runId: string;
  name: string;
  description?: string;
  project: string;
  sessionId: string;
  scriptPath?: string;
  runDir: string;
  status: RunStatus;
  /** Raw status string from Claude Code's final state file, if any. */
  finalStatus?: string;
  startedAt?: number;
  endedAt?: number;
  lastActivity?: number;
  launches: number;
  phases: PhaseView[];
  agents: AgentSummary[];
  logs: string[];
  /** Workflow return value (final state file), if finished. */
  result?: unknown;
  error?: string;
  totals: { tokens: TokenUsage; cost: CostEstimate; toolCalls: number; agentsDone: number; agentsTotal: number };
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
  transcriptPath?: string;
  prompt: PromptPart[];
  activity: ActivityItem[];
  /** Total activity items (activity may be truncated to the most recent ones). */
  activityTotal: number;
  files: FileTouch[];
  images: ImageRef[];
  result?: unknown;
}

export interface ControlRequestState {
  id: string;
  runId: string;
  action: ControlAction;
  workflowName: string;
  state: 'queued' | 'delivered' | 'done' | 'failed' | 'timeout' | 'fallback';
  note?: string;
  requestedAt: number;
  updatedAt: number;
}

export interface BridgeInfo {
  installed: boolean;
  /** Human readable reason when not installed. */
  detail?: string;
}

// ---------------------------------------------------------------- messages

export type HostToWebview =
  | { type: 'state'; runs: RunView[]; requests: ControlRequestState[]; bridge: BridgeInfo; showCost: boolean; now: number }
  | { type: 'agentDetail'; ref: AgentRef; detail: AgentDetail | null }
  | { type: 'select'; runId: string; agentKey?: string };

export type WebviewToHost =
  | { type: 'ready' }
  | { type: 'selectAgent'; ref: AgentRef | null }
  | { type: 'action'; runId: string; action: ControlAction }
  | { type: 'openFile'; path: string }
  | { type: 'openScript'; runId: string }
  | { type: 'openJournal'; runId: string }
  | { type: 'openTranscript'; ref: AgentRef }
  | { type: 'revealRun'; runId: string }
  | { type: 'openBridgeDocs' }
  | { type: 'copy'; text: string };

export const emptyTokens = (): TokenUsage => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0, thinking: 0 });

export const addTokens = (a: TokenUsage, b: TokenUsage): TokenUsage => ({
  input: a.input + b.input,
  cacheRead: a.cacheRead + b.cacheRead,
  cacheWrite: a.cacheWrite + b.cacheWrite,
  output: a.output + b.output,
  thinking: a.thinking + b.thinking,
});

export const totalTokens = (t: TokenUsage) => t.input + t.cacheRead + t.cacheWrite + t.output;
