// Types for claude-layout.mjs (Claude Code's on-disk layout, shared by the bridge scripts, the
// extension and the terminal viewer).

export const SESSION_ID_RE: RegExp;
export const RUN_ID_RE: RegExp;
export const PROJECT_SLUG_RE: RegExp;
export const AGENT_ID_RE: RegExp;
export const RUN_AGENT_ID_RE: RegExp;
export const JOURNAL_KEY_RE: RegExp;
export const TASK_ID_RE: RegExp;
export const WORKFLOW_TASK_ID_RE: RegExp;
export const SCRIPT_NAME_RE: RegExp;
export const LIVE_SESSION_FILE_RE: RegExp;

export function projectSlug(projectPath: string): string;
export function configDirFrom(env?: NodeJS.ProcessEnv): string;
export function projectsDirOf(configDir: string): string;
export function defaultProjectsDir(env?: NodeJS.ProcessEnv): string;
export function projectDirOf(projectsDir: string, projectPath: string): string;
export function liveSessionsDir(configDir: string): string;
export function userSettingsPath(configDir: string): string;
export function projectSettingsPath(root: string): string;
export function localSettingsPath(root: string): string;
export function userAgentsDir(configDir: string): string;
export function projectAgentsDir(root: string): string;
export function userSkillsDir(configDir: string): string;
export function projectSkillsDir(root: string): string;
export function pluginSkillsDir(pluginRoot: string): string;
export const SKILL_FILE: 'SKILL.md';
export function skillFileOf(skillDir: string): string;
export function userWorkflowsDir(configDir: string): string;
export function projectWorkflowsDir(root: string): string;
export const SAVED_WORKFLOW_FILE_RE: RegExp;

export function sessionTranscript(projectDir: string, sessionId: string): string;
export function sessionDirOf(projectDir: string, sessionId: string): string;
export function sessionIdOfTranscript(name: string): string | undefined;
export function sessionAgentsDir(sessionDir: string): string;
export function agentTranscript(dir: string, agentId: string): string;
export function agentMetaPath(dir: string, agentId: string): string;
export function agentIdOfFile(name: string): string | undefined;

export function runsDirOf(sessionDir: string): string;
export function runDirOf(sessionDir: string, runId: string): string;
export function journalPath(runDir: string): string;
export function finalsDirOf(sessionDir: string): string;
export function finalStatePath(sessionDir: string, runId: string): string;
export function scriptsDirOf(sessionDir: string): string;
export function isRunScript(name: string, runId: string): boolean;
export function scriptBaseName(name: string, runId: string): string;
export function parseRunScriptName(name: string): { name: string; runId: string } | undefined;
export function listSessionDirs(projectDir: string): string[];
export function listRunIds(sessionDir: string): string[];
export function findRunScript(sessionDir: string, runId: string): string | undefined;

export function isTaskOutputPath(p: unknown, sessionId: string, taskId: string): p is string;

/** One run of a call: a journal "started" line (and its agent transcript). */
export interface JournalAttempt {
  agentId: string;
  /** Journal position of its "started" line. */
  seq: number;
  /** Journal position of its result / failure line (undefined while it has none). */
  endSeq?: number;
  /** "launched" journal lines before its "started" line. */
  launchedLines: number;
  /** 'started' | 'result' | another journal type ('failed', …), at most 40 characters. */
  status: string;
  /** The result, through clipResult. */
  result?: unknown;
  hasResult: boolean;
  /** The error or message of a failure line, through clipError. */
  error?: string;
}

export interface JournalCall {
  key: string;
  label: string;
  phase: string;
  /** In journal order; the last one is the call's current attempt. */
  attempts: JournalAttempt[];
}

export interface JournalOptions {
  clipResult?: (v: unknown) => unknown;
  clipError?: (s: string) => string;
}

export class JournalState {
  constructor(opts?: JournalOptions);
  seq: number;
  launchedLines: number;
  readonly calls: Map<string, JournalCall>;
  apply(entry: unknown): void;
  unfinished(): number;
}
export function parseJournal(text: string, opts?: JournalOptions): JournalState;

export const FINAL_SLACK_MS: number;
export function finalTime(final: { timestamp?: unknown } | null | undefined, mtimeMs?: number): number | undefined;
export function finalCovers(finalAt: number | undefined, lastActivityAt: number | undefined): boolean;
export function finalRunStatus(final: { status?: unknown; error?: unknown } | null | undefined): 'completed' | 'failed' | 'stopped' | 'unknown';
