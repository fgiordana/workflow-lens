// Types for lib.mjs (the bridge library shared by the hook scripts and the extension).
// RUN_RE, SESSION_RE, TASK_RE, SLUG_RE, SCRIPT_NAME_RE, projectSlug and configDirFrom are
// claude-layout.mjs's (RUN_ID_RE, SESSION_ID_RE, WORKFLOW_TASK_ID_RE, PROJECT_SLUG_RE, …).

export const PROTOCOL: number;
export const REQUESTS_FILE: string;
export const ANY_SESSION: string;
export const ACTIONS: readonly string[];
export const UUID_RE: RegExp;
export const RUN_RE: RegExp;
export const SESSION_RE: RegExp;
export const TASK_RE: RegExp;
export const SLUG_RE: RegExp;
export const SCRIPT_NAME_RE: RegExp;
export const TTL_MARGIN_MS: number;
export const MAX_TTL_MS: number;
export const DONE_CODES: readonly string[];
export const FAILED_CODES: readonly string[];
export const REJECT_CODES: readonly string[];
export const BG_TASK_RE: RegExp;
export const BG_AGENT_RE: RegExp;
export const MAX_ARGS_BYTES: number;
export const MAX_ARGS_LINE: number;

export function projectSlug(p: string): string;
export function safeName(s: unknown): string;

export function configDirFrom(env?: NodeJS.ProcessEnv): string;
export function lensDir(configDir: string): string;
export function keyPath(configDir: string): string;
export function claimsDir(configDir: string): string;
export function acksPath(root: string): string;
export function argsPath(configDir: string, id: string): string;
export function safePath(p: unknown): boolean;

export function openSafe(file: string, flags: number, mode?: number, opts?: { allowLinks?: boolean }): number;
export function safeDir(base: string, parts: string[], create?: boolean): string;
export function isInside(parent: string, child: string): boolean;
export function controlDir(root: string, create?: boolean): string;
export function appendLine(file: string, line: string): void;
export function readTailLines(file: string, maxBytes?: number): string[];

export function checkPrivateDir(dir: string): void;
export function readKey(configDir: string): Buffer | null;
export function ensureKey(configDir: string): Buffer;

export interface RequestFields {
  id: string;
  action: string;
  runId: string;
  /** Claude project slug (the folder name under <configDir>/projects). */
  project: string;
  /** The session that launched the run. */
  sessionId: string;
  /** The session that should act on it, or ANY_SESSION. */
  target: string;
  workflowName: string;
  scriptPath: string;
  taskId: string;
  /** The id of the args file (restart / run with args), or ''. */
  argsFile: string;
  /** The SHA-256 (hex) of the args file's bytes, or ''. */
  argsSha: string;
  requestedAt: string;
  expiresAt: string;
}
export interface CancelFields {
  id: string;
  at: string;
}
export interface AckFields {
  id: string;
  /** delivered | rejected (hook), done | failed (ack.mjs) */
  status: string;
  code: string;
  /** The session that claimed the request. */
  session: string;
  at: string;
}
type Signed<K extends string, F> = F & { v: number; kind: K; sig: string };
export type RequestRecord = Signed<'request', RequestFields>;
export type CancelRecord = Signed<'cancel', CancelFields>;
export type AckRecord = Signed<'ack', AckFields>;
export type BridgeRecord = RequestRecord | CancelRecord | AckRecord;

export function canonical(kind: string, rec: Record<string, unknown>): string;
export function signRecord(key: Buffer, kind: 'request', fields: RequestFields): RequestRecord;
export function signRecord(key: Buffer, kind: 'cancel', fields: CancelFields): CancelRecord;
export function signRecord(key: Buffer, kind: 'ack', fields: AckFields): AckRecord;
export function openRecord(key: Buffer | null, line: string): BridgeRecord | null;

export function claim(configDir: string, id: string, info: Record<string, string>): boolean;
export function readClaim(configDir: string, id: string): Record<string, unknown> | null;
export function releaseClaim(configDir: string, id: string): void;
export function claimAckKey(c: Record<string, unknown> | null | undefined): Buffer | null;
export function pruneClaims(configDir: string, now?: number): void;

export function validScriptPath(p: unknown, o: { projectsDir: string; project: string; sessionId: string; runId: string }): boolean;
export function savedWorkflowKind(p: unknown, o: { root?: string; configDir?: string }): 'project' | 'user' | undefined;
export function formatArgs(text: string): string;
export function writeArgs(configDir: string, text: string, now?: number): { id: string; sha: string; file: string };
export function removeArgs(configDir: string, id: string): boolean;
export function checkArgs(configDir: string, id: string, sha: string): string | undefined;
export function scriptExists(p: string): boolean;
export function samePath(a: string, b: string): boolean;
export function inWindow(r: { requestedAt: string; expiresAt: string }, now: number): boolean;

export interface DeliveredRequest {
  id: string;
  action: string;
  runId: string;
  name: string;
  scriptPath: string;
  taskId: string;
  /** The verified args file, or ''. */
  argsPath?: string;
  /** run: where the saved workflow is ('project' | 'user'), else ''. */
  saved?: string;
}
export function checkRequest(
  r: RequestFields,
  ctx: { projectsDir: string; root?: string; configDir?: string; exists?: (p: string) => boolean },
): { ok: true; req: DeliveredRequest } | { ok: false; code: string };
export function shellQuote(s: string): string;
export const ARGS_NOTE: (file: string) => string;
export function instruction(reqs: DeliveredRequest[], ackScript: string): string;

export interface HookEnv {
  configDir: string;
  /** CLAUDE_PROJECT_DIR ('' = the folder of the requests file). */
  projectDir: string;
  ackScript: string;
  now?: number;
}
export function runHook(input: unknown, env: HookEnv): { code: number; stderr?: string };
export function appendAck(root: string, key: Buffer, fields: AckFields): void;

export interface InterruptedRun {
  runId: string;
  name: string;
  unfinished: number;
  idleMin: number;
  scriptPath: string;
}
export function findInterrupted(projectsDir: string, projectDir: string, now?: number, idleMs?: number): InterruptedRun[];
export function interruptedMessage(runs: InterruptedRun[]): string;
