// Pause records (the saved progress of a paused run): the file (one per run, private, written
// atomically, strictly validated when read), building one from the store's data and the git
// snapshots, the dashboard's view of it, and its Markdown summary. No VS Code, no git. Used by the
// host (src/host/pause.ts, src/data/pauseFlow.ts) and the terminal viewer (scripts/wf.ts).
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PauseCallView, PauseTreeView, PauseView } from '../shared/protocol';
import { safeRelPath } from '../shared/worktreeLens';
import { RUN_RE, SESSION_RE, SLUG_RE, checkPrivateDir, lensDir, openSafe, safeDir } from '../../bridge/lib.mjs';
import { JOURNAL_KEY_RE, RUN_AGENT_ID_RE } from '../../bridge/claude-layout.mjs';
import type { AgentStep } from './agent';
import type { WorkflowStore } from './store';
import { FULL_SHA_RE, PAUSE_REF_PREFIX, TREE_ID_RE, type SnapshotChange, type TreeSnapshot } from './snapshot';

/** The record format (`v`): a record of another version is not used (the dashboard offers to delete it). */
export const PAUSE_VERSION = 1;
/** Bounds of a record. */
export const RECORD_LIMITS = { calls: 50, trees: 50, files: 200, steps: 8, todos: 20, todoChars: 120, lastText: 1500, goal: 400, changes: 2000, skipped: 100, outside: 50 };
/**
 * A record file is at most this large. The changed-file lists of the trees are what grows with the
 * repository: buildPauseRecord shortens the longest ones (moreChanges) until the record fits.
 */
export const MAX_PAUSE_BYTES = 4 * 1024 * 1024;
/** Why a tree has no snapshot: the record's codes and their text. */
export const SNAPSHOT_ERRORS: Record<string, string> = {
  'not-a-repo': 'the folder is not in a git repository',
  'no-commit': 'the repository has no commit yet',
  conflicts: 'the repository had unresolved merge conflicts',
  'old-git': 'git 2.26 or later is needed',
  'git-missing': 'git was not found',
  'worktree-removed': 'its worktree had already been removed',
  'git-failed': 'a git command failed',
  'ref-failed': 'its git ref could not be written',
  'not-saved': 'it could not be saved',
};
/** What the user can do about a tree with no snapshot (by SNAPSHOT_ERRORS code); none: Save Again cannot help. */
export const SNAPSHOT_FIXES: Record<string, string> = {
  conflicts: 'Resolve them, then Save Again.',
  'old-git': 'Install git 2.26 or later, then Save Again.',
  'git-missing': 'Install git 2.26 or later, then Save Again.',
  'no-commit': 'Make a first commit, then Save Again.',
  'git-failed': 'Save Again to try once more.',
  'ref-failed': 'Check that the repository is writable (no leftover .lock file under .git/refs), then Save Again.',
};

/** The summary of a run that completed after its pause is kept this long; any record this long. */
export const COMPLETED_KEEP_MS = 7 * 86400_000;
export const RECORD_KEEP_MS = 30 * 86400_000;

export interface PauseStep {
  tool: string;
  target?: string;
}

export interface PauseTree {
  id: string;
  kind: 'checkout' | 'worktree';
  root: string;
  commonDir?: string;
  branch?: string;
  base?: string;
  snapshot?: string;
  untracked?: string;
  ref?: string;
  changes: SnapshotChange[];
  /** Changed files of the snapshot left out of `changes` to keep the record small (they are in the snapshot). */
  moreChanges?: number;
  skipped: Array<{ path: string; reason: string }>;
  /** A SNAPSHOT_ERRORS code, or null. */
  error: string | null;
}

export interface PauseCall {
  key: string;
  label: string;
  phase: string;
  /** The tree it worked in (an id of `trees`). */
  tree: string;
  /** The paused attempt (on Resume, Claude Code continues it under the same agent id). */
  attempt: string;
  toolCalls: number;
  cost?: number;
  goal?: string;
  /** Relative to its tree: attributed edits with a net change in the snapshot. */
  files: string[];
  /** Attributed edits with no net change. */
  tried: string[];
  /** Attributed edits outside the repository (absolute; not saved). */
  outside: string[];
  /** Other calls of the run that edited the same file. */
  sharedWith: Record<string, string[]>;
  interrupted?: PauseStep;
  lastSteps: PauseStep[];
  todos: Array<{ status: string; text: string }>;
  lastText?: string;
}

export interface PauseBody {
  /** PAUSE_VERSION. */
  v: number;
  runId: string;
  project: string;
  sessionId: string;
  workflowName: string;
  seq: number;
  /** The files were quiet when the snapshot was taken. */
  settled: boolean;
  stoppedAt?: string;
  savedAt: string;
  /** How long after the run stopped the snapshot was taken. */
  lateMs: number;
  /** How many journal entries the run had when it was saved: a "launched" or "started" entry after them means it was launched again (WorkflowStore.launchedSince). */
  journalSeq: number;
  trees: PauseTree[];
  calls: PauseCall[];
  /** Changed files of checkout trees no paused call edited. */
  unattributed: string[];
  /**
   * Files Set Aside put back to the base and that were not restored yet, by tree, each group with
   * the snapshot that holds their content (a later pause carries them over: its own snapshot has
   * them at the base). Their refs are kept until the files are restored or the record is deleted.
   */
  setAside: SetAsideGroup[];
  /** The run completed after the pause: its refs were deleted (the summary stays for a while). */
  snapshotsDeleted: boolean;
  completedAt?: string;
}

/** Files set aside from one snapshot (see PauseBody.setAside). */
export interface SetAsideGroup {
  tree: string;
  paths: string[];
  /** The snapshot their content is in, its base and untracked commit, and its ref (absent: the tree's). */
  snapshot?: string;
  base?: string;
  untracked?: string;
  ref?: string;
  commonDir?: string;
  /** The working tree's folder. */
  root?: string;
}

// ---------------------------------------------------------------- the file

/** <config>/workflow-lens/pauses: plain folders (no symlinks), yours and not writable by others; created (0700) when `create`. */
function pausesFolder(configDir: string, create: boolean): string {
  const dir = safeDir(configDir, ['workflow-lens', 'pauses'], create);
  checkPrivateDir(lensDir(configDir));
  checkPrivateDir(dir);
  return dir;
}

export const pausePath = (configDir: string, runId: string) => path.join(lensDir(configDir), 'pauses', `${runId}.json`);

/**
 * Writes a run's record (plain JSON, at most MAX_PAUSE_BYTES): a temp file opened O_EXCL (mode
 * 0600) in the private folder, then a rename, so readers never see a partial record.
 */
export function writePause(configDir: string, body: PauseBody): string {
  if (!RUN_RE.test(String(body?.runId))) throw new Error('bad pause record: no valid run id');
  const text = `${JSON.stringify(body)}\n`;
  if (Buffer.byteLength(text, 'utf8') > MAX_PAUSE_BYTES) throw new Error('the pause record is too large');
  const dir = pausesFolder(configDir, true);
  const file = path.join(dir, `${body.runId}.json`);
  const tmp = path.join(dir, `.${body.runId}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    try {
      fs.writeSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* already gone */
    }
    throw e;
  }
  return file;
}

export type PauseRead = { body: PauseBody; mtimeMs: number } | { error: string; mtimeMs?: number };

/**
 * Run `runId`'s record: {body, mtimeMs} when it is a valid record of that run (validRecord), {error}
 * when it exists but cannot be used, undefined when there is none. Never follows a symlink; never
 * reads more than MAX_PAUSE_BYTES.
 */
export function readPause(configDir: string, runId: string): PauseRead | undefined {
  if (!RUN_RE.test(runId)) return undefined;
  let fd: number;
  try {
    fd = openSafe(path.join(pausesFolder(configDir, false), `${runId}.json`), fs.constants.O_RDONLY);
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? undefined : { error: 'cannot be read safely' };
  }
  try {
    const st = fs.fstatSync(fd);
    if (st.size > MAX_PAUSE_BYTES) return { error: 'is too large', mtimeMs: st.mtimeMs };
    const buf = Buffer.alloc(st.size);
    const text = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0));
    let v: unknown;
    try {
      v = JSON.parse(text);
    } catch {
      return { error: 'is not valid JSON', mtimeMs: st.mtimeMs };
    }
    if (isObj(v) && v.v !== PAUSE_VERSION) return { error: 'is from another version of Workflow Lens', mtimeMs: st.mtimeMs };
    return validRecord(v, runId) ? { body: v, mtimeMs: st.mtimeMs } : { error: 'has an unexpected shape (it may have been changed outside Workflow Lens)', mtimeMs: st.mtimeMs };
  } catch {
    return { error: 'cannot be read' };
  } finally {
    fs.closeSync(fd);
  }
}

/** Every record of the config folder by run id (see readPause), newest first. */
export function readPauseRecords(configDir: string): Map<string, PauseRead> {
  const out = new Map<string, PauseRead>();
  let names: string[];
  try {
    names = fs.readdirSync(pausesFolder(configDir, false));
  } catch {
    return out;
  }
  const found: Array<{ runId: string; r: PauseRead }> = [];
  for (const n of names) {
    const runId = n.endsWith('.json') ? n.slice(0, -5) : '';
    if (!RUN_RE.test(runId)) continue;
    const r = readPause(configDir, runId);
    if (r) found.push({ runId, r });
  }
  for (const f of found.sort((a, b) => (b.r.mtimeMs ?? 0) - (a.r.mtimeMs ?? 0))) out.set(f.runId, f.r);
  return out;
}

/** Removes a run's record (only a plain file with the expected name). */
export function deletePause(configDir: string, runId: string): boolean {
  if (!RUN_RE.test(runId)) return false;
  try {
    const file = path.join(pausesFolder(configDir, false), `${runId}.json`);
    if (!fs.lstatSync(file).isFile()) return false;
    fs.unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- validation (the record is displayed, and names git refs and paths)

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => !!x && typeof x === 'object' && !Array.isArray(x);
const str = (x: unknown, max: number) => typeof x === 'string' && x.length <= max;
const opt = (x: unknown, ok: (v: unknown) => boolean) => x === undefined || ok(x);
const int = (x: unknown, min = 0, max = Number.MAX_SAFE_INTEGER) => Number.isInteger(x) && (x as number) >= min && (x as number) <= max;
const num = (x: unknown) => typeof x === 'number' && isFinite(x) && x >= 0;
const list = (x: unknown, max: number, each: (v: unknown) => boolean) => Array.isArray(x) && x.length <= max && x.every(each);
const iso = (x: unknown) => str(x, 40) && isFinite(Date.parse(x as string));
const sha = (x: unknown) => typeof x === 'string' && FULL_SHA_RE.test(x);
const abs = (x: unknown) => str(x, 4096) && path.isAbsolute(x as string) && !(x as string).includes('\0');
const rel = (x: unknown) => str(x, 1024) && safeRelPath(x) === x && !(x as string).endsWith('/');
const treeId = (x: unknown) => typeof x === 'string' && TREE_ID_RE.test(x);
const refOf = (runId: string) => (x: unknown) => typeof x === 'string' && x.startsWith(`${PAUSE_REF_PREFIX}${runId}/`) && /^\d{1,3}\/(checkout|wt-\d{1,6})$/.test(x.slice(PAUSE_REF_PREFIX.length + runId.length + 1));
const step = (x: unknown) => isObj(x) && str(x.tool, 64) && opt(x.target, (v) => str(v, 256));

function validTree(t: unknown, ref: (x: unknown) => boolean): boolean {
  return (
    isObj(t) &&
    treeId(t.id) &&
    (t.kind === 'checkout' || t.kind === 'worktree') &&
    abs(t.root) &&
    opt(t.commonDir, abs) &&
    opt(t.branch, (v) => str(v, 256)) &&
    opt(t.base, sha) &&
    opt(t.snapshot, sha) &&
    opt(t.untracked, sha) &&
    opt(t.ref, ref) &&
    list(t.changes, RECORD_LIMITS.changes, (c) => isObj(c) && rel(c.path) && str(c.status, 8) && opt(c.add, (v) => int(v)) && opt(c.del, (v) => int(v))) &&
    opt(t.moreChanges, (v) => int(v)) &&
    list(t.skipped, RECORD_LIMITS.skipped, (s) => isObj(s) && str(s.path, 4096) && str(s.reason, 300)) &&
    (t.error === null || (typeof t.error === 'string' && Object.hasOwn(SNAPSHOT_ERRORS, t.error)))
  );
}

function validCall(c: unknown): boolean {
  return (
    isObj(c) &&
    typeof c.key === 'string' &&
    JOURNAL_KEY_RE.test(c.key) &&
    str(c.label, 300) &&
    str(c.phase, 300) &&
    treeId(c.tree) &&
    typeof c.attempt === 'string' &&
    RUN_AGENT_ID_RE.test(c.attempt) &&
    int(c.toolCalls) &&
    opt(c.cost, num) &&
    opt(c.goal, (v) => str(v, RECORD_LIMITS.goal)) &&
    list(c.files, RECORD_LIMITS.files, rel) &&
    list(c.tried, RECORD_LIMITS.files, rel) &&
    list(c.outside, RECORD_LIMITS.outside, abs) &&
    isObj(c.sharedWith) &&
    Object.keys(c.sharedWith).length <= RECORD_LIMITS.files &&
    Object.entries(c.sharedWith).every(([p, ls]) => rel(p) && list(ls, 10, (l) => str(l, 300))) &&
    opt(c.interrupted, step) &&
    list(c.lastSteps, RECORD_LIMITS.steps, step) &&
    list(c.todos, RECORD_LIMITS.todos, (t) => isObj(t) && str(t.status, 20) && str(t.text, RECORD_LIMITS.todoChars)) &&
    opt(c.lastText, (v) => str(v, RECORD_LIMITS.lastText))
  );
}

/**
 * Whether `v` is a record of run `runId` that the host may show and act on: every field of the
 * expected type and within its bounds; ids, SHAs, refs (this run's, under PAUSE_REF_PREFIX), folders
 * (absolute) and paths (relative, inside their tree) checked before git or the file system sees them.
 */
export function validRecord(v: unknown, runId: string): v is PauseBody {
  if (!isObj(v) || v.v !== PAUSE_VERSION || v.runId !== runId || !RUN_RE.test(runId)) return false;
  const ref = refOf(runId);
  return (
    typeof v.project === 'string' &&
    SLUG_RE.test(v.project) &&
    typeof v.sessionId === 'string' &&
    SESSION_RE.test(v.sessionId) &&
    str(v.workflowName, 300) &&
    int(v.seq, 1, 999) &&
    typeof v.settled === 'boolean' &&
    opt(v.stoppedAt, iso) &&
    iso(v.savedAt) &&
    num(v.lateMs) &&
    int(v.journalSeq) &&
    list(v.trees, RECORD_LIMITS.trees, (t) => validTree(t, ref)) &&
    list(v.calls, RECORD_LIMITS.calls, validCall) &&
    list(v.unattributed, RECORD_LIMITS.files, rel) &&
    list(v.setAside, RECORD_LIMITS.trees, (g) => isObj(g) && treeId(g.tree) && list(g.paths, RECORD_LIMITS.files, rel) && opt(g.snapshot, sha) && opt(g.base, sha) && opt(g.untracked, sha) && opt(g.ref, ref) && opt(g.commonDir, abs) && opt(g.root, abs)) &&
    typeof v.snapshotsDeleted === 'boolean' &&
    opt(v.completedAt, iso)
  );
}

// ---------------------------------------------------------------- building a record

/** One paused call's input (see WorkflowStore.interruptedCalls and attemptDetail). */
export interface BuildCall {
  key: string;
  label: string;
  phase: string;
  attempt: string;
  tree: string;
  detail?: {
    files: string[];
    steps: AgentStep[];
    interrupted?: AgentStep;
    todos?: Array<{ status: string; text: string }>;
    lastText?: string;
    toolCalls: number;
    cost: number;
    task?: string;
  };
}

export interface BuildInput {
  run: { runId: string; project: string; sessionId: string; name: string };
  seq: number;
  settled: boolean;
  stoppedAt?: number;
  savedAt: number;
  /** WorkflowStore.journalPosition when it was saved. */
  journalSeq: number;
  trees: TreeSnapshot[];
  calls: BuildCall[];
  /** Every file the run's agents edited (absolute) and the labels of the calls that edited it. */
  editors: Map<string, string[]>;
  /** The run's previous record (an earlier pause). */
  prior?: PauseBody;
}

/** A path relative to `root` with forward slashes, or undefined when it is outside. */
export function relTo(root: string, abs: string): string | undefined {
  if (!path.isAbsolute(abs)) return undefined;
  const r = path.relative(root, abs);
  if (!r || r.startsWith('..') || path.isAbsolute(r)) return undefined;
  return r.split(path.sep).join('/');
}

const toStep = (s: AgentStep | undefined, root: string): PauseStep | undefined => {
  if (!s) return undefined;
  const target = s.target ? (s.file ? (relTo(root, s.target) ?? s.target) : s.target) : undefined;
  return { tool: s.tool.slice(0, 64), ...(target ? { target: target.slice(0, 256) } : {}) };
};

/** Builds a run's pause record from its paused calls and the snapshots of their trees. */
export function buildPauseRecord(i: BuildInput): PauseBody {
  const trees: PauseTree[] = i.trees.slice(0, RECORD_LIMITS.trees).map((t) => ({
    id: t.id,
    kind: t.kind,
    root: t.root,
    ...(t.commonDir ? { commonDir: t.commonDir } : {}),
    ...(t.branch ? { branch: t.branch.slice(0, 256) } : {}),
    ...(t.base ? { base: t.base } : {}),
    ...(t.snapshot ? { snapshot: t.snapshot } : {}),
    ...(t.untracked ? { untracked: t.untracked } : {}),
    ...(t.ref ? { ref: t.ref } : {}),
    changes: t.changes.filter((c) => rel(c.path)).slice(0, RECORD_LIMITS.changes),
    skipped: t.skipped.slice(0, RECORD_LIMITS.skipped).map((s) => ({ path: s.path.slice(0, 4096), reason: s.reason.slice(0, 300) })),
    error: t.error ?? null,
  }));
  const calls: PauseCall[] = [];
  const touched = new Map<string, Set<string>>();
  for (const c of i.calls.slice(0, RECORD_LIMITS.calls)) {
    const tree = trees.find((t) => t.id === c.tree);
    const root = tree?.root ?? '';
    // Edits of an earlier pause of the same call (another attempt) still count as its own.
    const before = i.prior?.calls.find((p) => p.key === c.key);
    const rels = new Set<string>(before ? [...before.files, ...before.tried] : []);
    const outside = new Set<string>(before?.outside ?? []);
    for (const a of c.detail?.files ?? []) {
      const r = root ? relTo(root, a) : undefined;
      if (r && rel(r)) rels.add(r);
      else if (!r && abs(a)) outside.add(a);
    }
    const changed = new Set((tree?.changes ?? []).map((x) => x.path));
    const known = !!tree?.snapshot;
    const files = [...rels].filter((p) => !known || changed.has(p)).slice(0, RECORD_LIMITS.files);
    const tried = known ? [...rels].filter((p) => !changed.has(p)).slice(0, RECORD_LIMITS.files) : [];
    const sharedWith: Record<string, string[]> = {};
    for (const f of files) {
      const others = (i.editors.get(path.join(root, ...f.split('/'))) ?? []).filter((l) => l !== c.label);
      if (others.length) sharedWith[f] = others.slice(0, 10).map((l) => l.slice(0, 300));
    }
    const t = touched.get(c.tree) ?? new Set<string>();
    for (const p of rels) t.add(p);
    touched.set(c.tree, t);
    const d = c.detail;
    const goal = d?.task?.trim().slice(0, RECORD_LIMITS.goal) || before?.goal;
    calls.push({
      key: c.key,
      label: c.label.slice(0, 300),
      phase: c.phase.slice(0, 300),
      tree: c.tree,
      attempt: c.attempt,
      toolCalls: d?.toolCalls ?? 0,
      ...(d && d.cost ? { cost: Math.round(d.cost * 10000) / 10000 } : {}),
      ...(goal ? { goal } : {}),
      files,
      tried,
      outside: [...outside].slice(0, RECORD_LIMITS.outside),
      sharedWith,
      ...(d?.interrupted ? { interrupted: toStep(d.interrupted, root) } : {}),
      lastSteps: (d?.steps ?? []).slice(-RECORD_LIMITS.steps).map((s) => toStep(s, root)!),
      todos: (d?.todos ?? []).slice(0, RECORD_LIMITS.todos).map((x) => ({ status: x.status.slice(0, 20), text: x.text.slice(0, RECORD_LIMITS.todoChars) })),
      ...(d?.lastText ? { lastText: d.lastText.slice(0, RECORD_LIMITS.lastText) } : {}),
    });
  }
  const unattributed = trees
    .filter((t) => t.kind === 'checkout')
    .flatMap((t) => t.changes.map((x) => x.path).filter((p) => !touched.get(t.id)?.has(p)))
    .slice(0, RECORD_LIMITS.files);
  const stoppedAt = i.stoppedAt && isFinite(i.stoppedAt) ? new Date(i.stoppedAt).toISOString() : undefined;
  // Files still set aside from an earlier pause: their content is only in that pause's snapshot.
  const setAside = i.prior ? pendingSetAside(i.prior) : [];
  return fitRecord({
    v: PAUSE_VERSION,
    runId: i.run.runId,
    project: i.run.project,
    sessionId: i.run.sessionId,
    workflowName: i.run.name.slice(0, 300),
    seq: i.seq,
    settled: i.settled,
    ...(stoppedAt ? { stoppedAt } : {}),
    savedAt: new Date(i.savedAt).toISOString(),
    lateMs: i.stoppedAt ? Math.max(0, i.savedAt - i.stoppedAt) : 0,
    journalSeq: Math.max(0, Math.floor(i.journalSeq)),
    trees,
    calls,
    unattributed,
    setAside,
    snapshotsDeleted: false,
  });
}

/**
 * Halves the longest changed-file list (counted in moreChanges) until the record is at most
 * `max` bytes. Only the lists of the trees shrink: the files the paused agents changed (their
 * calls' files, which Resume checks) stay complete.
 */
export function fitRecord(b: PauseBody, max = MAX_PAUSE_BYTES): PauseBody {
  const size = () => Buffer.byteLength(JSON.stringify(b), 'utf8') + 1;
  while (size() > max) {
    const t = b.trees.reduce<PauseTree | undefined>((m, x) => (x.changes.length > (m?.changes.length ?? 0) ? x : m), undefined);
    if (!t) break;
    const keep = Math.floor(t.changes.length / 2);
    t.moreChanges = (t.moreChanges ?? 0) + t.changes.length - keep;
    t.changes = t.changes.slice(0, keep);
  }
  return b;
}

// ---------------------------------------------------------------- state and the dashboard's view

/**
 * What happened to a paused run since its progress was saved, from the store: `relaunched` (a
 * resume appends a "started" line for each agent it continues or starts, see
 * WorkflowStore.launchedSince), each call `finished`, and `newRunAfter` (a run of the same script in
 * the same project started after the pause). Used by the dashboard and the terminal viewer.
 */
export function runSince(store: Pick<WorkflowStore, 'launchedSince' | 'callFinished' | 'getRuns'>, b: PauseBody): Pick<ViewContext, 'relaunched' | 'finished' | 'newRunAfter'> {
  const saved = Date.parse(b.savedAt) || 0;
  return {
    relaunched: store.launchedSince(b.runId, b.journalSeq),
    finished: (key) => store.callFinished(b.runId, key),
    newRunAfter: store.getRuns().some((x) => x.runId !== b.runId && x.project === b.project && x.name === b.workflowName && (x.startedAt ?? 0) > saved),
  };
}

/** Saved progress Resume has not used yet: snapshots kept, the run not relaunched since. */
export const freshRecord = (b: PauseBody | undefined, relaunched: boolean): b is PauseBody => !!b && !b.snapshotsDeleted && !relaunched;

/** The tree a record shows as "checkout", or its worktree folder's name. */
export const treeLabel = (t: Pick<PauseTree, 'kind' | 'root'>) => (t.kind === 'checkout' ? 'checkout' : path.basename(t.root) || 'worktree');

const stepText = (s?: PauseStep) => (s ? `${s.tool}${s.target ? `: ${s.target}` : ''}` : undefined);
const time = (s?: string) => {
  const t = s ? Date.parse(s) : NaN;
  return isFinite(t) ? t : undefined;
};

export interface ViewContext {
  /** The run was launched again since the pause (runSince). */
  relaunched: boolean;
  /** The call's latest attempt returned a result. */
  finished(key: string): boolean;
  /** A run of the same script in the same project started after the pause. */
  newRunAfter?: boolean;
  ownerOpen: boolean | null;
}

/** What happened to a paused call since: waiting for Resume, continued, finished, or a new run started instead. */
export function callOutcome(c: Pick<PauseCall, 'key'>, ctx: ViewContext): PauseCallView['outcome'] {
  if (!ctx.relaunched) return ctx.newRunAfter ? 'new-run' : 'waiting';
  return ctx.finished(c.key) ? 'finished' : 'continued';
}

/** The dashboard's view of a record. */
export function pauseView(b: PauseBody, ctx: ViewContext, now = Date.now()): PauseView {
  const trees: PauseTreeView[] = b.trees.map((t) => ({
    id: t.id,
    label: treeLabel(t),
    kind: t.kind,
    root: t.root,
    ...(t.branch ? { branch: t.branch } : {}),
    ...(t.base ? { base: t.base } : {}),
    ...(t.snapshot && !b.snapshotsDeleted ? { snapshot: t.snapshot } : {}),
    files: t.changes.length + (t.moreChanges ?? 0),
    added: t.changes.reduce((n, c) => n + (c.add ?? 0), 0),
    removed: t.changes.reduce((n, c) => n + (c.del ?? 0), 0),
    skipped: t.skipped,
    ...(t.error ? { error: SNAPSHOT_ERRORS[t.error] ?? SNAPSHOT_ERRORS['not-saved'], ...(SNAPSHOT_FIXES[t.error] ? { fix: SNAPSHOT_FIXES[t.error] } : {}) } : {}),
  }));
  const calls: PauseCallView[] = b.calls.map((c) => ({
    key: c.key,
    label: c.label,
    phase: c.phase,
    files: c.files,
    tried: c.tried,
    outside: c.outside,
    toolCalls: c.toolCalls,
    ...(c.cost !== undefined ? { cost: c.cost } : {}),
    ...(c.interrupted ? { interrupted: stepText(c.interrupted) } : {}),
    lastSteps: c.lastSteps.map((s) => stepText(s)!).filter(Boolean),
    todos: c.todos,
    ...(c.lastText ? { lastText: c.lastText } : {}),
    attempt: c.attempt,
    tree: c.tree,
    outcome: callOutcome(c, ctx),
  }));
  const completedAt = time(b.completedAt);
  const aside = setAsideCount(b);
  return {
    seq: b.seq,
    savedAt: time(b.savedAt) ?? now,
    ...(time(b.stoppedAt) !== undefined ? { stoppedAt: time(b.stoppedAt) } : {}),
    settled: b.settled,
    lateMs: b.lateMs,
    ownerOpen: ctx.ownerOpen,
    trees,
    calls,
    unattributed: b.unattributed,
    setAside: aside,
    ...(aside ? { setAsideList: pendingSetAside(b).flatMap((g) => g.paths).slice(0, 20) } : {}),
    ...(b.snapshotsDeleted ? { completed: { at: completedAt ?? now, summaryUntil: (completedAt ?? now) + COMPLETED_KEEP_MS } } : {}),
  };
}

// ---------------------------------------------------------------- the summary

const pad = (n: number) => String(n).padStart(2, '0');
/** Local time (the summary is read by the person who paused). */
const hhmm = (t: number) => `${pad(new Date(t).getHours())}:${pad(new Date(t).getMinutes())}`;
const hhmmss = (t: number) => `${hhmm(t)}:${pad(new Date(t).getSeconds())}`;
const utcOffset = (t: number) => {
  const m = -new Date(t).getTimezoneOffset();
  return `UTC${m >= 0 ? '+' : '−'}${pad(Math.floor(Math.abs(m) / 60))}:${pad(Math.abs(m) % 60)}`;
};
const date = (t: number) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hhmm(t)}`;
};
const md = (s: string) => s.replace(/([\\`*_[\]<>#|])/g, '\\$1');
const code = (s: string) => `\`${s.replace(/`/g, "'")}\``;
const usd = (n: number) => (n >= 1 ? `$${n.toFixed(2)}` : `$${n.toFixed(3)}`);
const TODO_MARK: Record<string, string> = { completed: '✔', in_progress: '▶', pending: '○' };
const STATE: Record<PauseCallView['outcome'], string> = { waiting: 'interrupted', continued: 'continued after Resume', finished: 'finished after Resume', 'new-run': 'interrupted (a new run started instead)' };

/** The Markdown summary of a record (Copy summary / Open summary). Times are local, with their UTC offset. */
export function summaryMarkdown(b: PauseBody, o: { agentsDone?: number; agentsTotal?: number; view?: PauseView } = {}): string {
  const out: string[] = [];
  const saved = time(b.savedAt) ?? 0;
  const stopped = time(b.stoppedAt);
  out.push(`## Paused: ${md(b.workflowName)} (${b.runId}), pause #${b.seq}`);
  const agents = o.agentsTotal ? ` · ${o.agentsDone ?? 0} of ${o.agentsTotal} agents finished` : '';
  out.push(`Paused ${date(saved)} (${utcOffset(saved)})${stopped ? ` · run stopped ${hhmmss(stopped)}` : ''} · saved ${hhmmss(saved)}${agents}`);
  const labels = b.calls.map((c) => md(c.label));
  const finished = o.agentsDone ?? 0;
  out.push(
    `On Resume, Claude Code continues each interrupted agent where it stopped${labels.length ? ` (${labels.slice(0, 8).join(', ')}${labels.length > 8 ? ', …' : ''})` : ''}.${finished ? ` ${finished} finished agent${finished === 1 ? ' is' : 's are'} usually reused from the cache.` : ''}`,
  );
  const tools = b.calls.reduce((n, c) => n + c.toolCalls, 0);
  const cost = b.calls.reduce((n, c) => n + (c.cost ?? 0), 0);
  out.push(`Interrupted agents so far: ${tools} tool call${tools === 1 ? '' : 's'}${cost ? `, ~${usd(cost)}` : ''}.`);
  if (!b.settled) out.push('Files were still changing when the snapshot was taken.');
  if (b.lateMs > 5 * 60_000) out.push(`Saved ${Math.round(b.lateMs / 60_000)} min after the run stopped: later edits to these files are included.`);
  if (b.snapshotsDeleted) out.push('The run completed after the pause; the snapshot was deleted.');
  for (const t of b.trees) {
    out.push('');
    if (t.snapshot && !b.snapshotsDeleted) {
      const add = t.changes.reduce((n, c) => n + (c.add ?? 0), 0);
      const del = t.changes.reduce((n, c) => n + (c.del ?? 0), 0);
      const n = t.changes.length + (t.moreChanges ?? 0);
      out.push(`**Snapshot${t.kind === 'worktree' ? ` of worktree ${md(treeLabel(t))}` : ''}** ${code(t.branch ?? '(detached)')} @ ${(t.base ?? '').slice(0, 7)} → ${t.snapshot.slice(0, 7)} (${code(t.ref ?? '')}), ${n} file${n === 1 ? '' : 's'}, +${add} −${del}${t.moreChanges ? ` (line counts of ${t.changes.length} of them)` : ''}`);
    } else if (t.error) {
      out.push(`**No snapshot${t.kind === 'worktree' ? ` of worktree ${md(treeLabel(t))}` : ''}:** ${SNAPSHOT_ERRORS[t.error] ?? SNAPSHOT_ERRORS['not-saved']}. The files were not changed; the agents' edits are still in the working tree.`);
    }
    if (t.skipped.length) out.push(`Skipped: ${t.skipped.slice(0, 10).map((s) => `${md(s.path)} (${md(s.reason)})`).join('; ')}${t.skipped.length > 10 ? `; and ${t.skipped.length - 10} more` : ''}`);
  }
  const statusOf = new Map(b.trees.flatMap((t) => t.changes.map((c) => [`${t.id}\0${c.path}`, c] as const)));
  for (const c of b.calls) {
    const v = o.view?.calls.find((x) => x.key === c.key);
    out.push('', `### ${md(c.label)}${c.phase ? ` · ${md(c.phase)}` : ''} · ${STATE[v?.outcome ?? 'waiting']}`);
    if (c.goal) {
      const first = c.goal.split('\n').find((l) => l.trim()) ?? '';
      out.push(`- Goal: ${md(first.trim().slice(0, 200))}${first.trim().length > 200 || c.goal.trim().includes('\n') ? ' …' : ''}`);
    }
    out.push(`- ${c.toolCalls} tool call${c.toolCalls === 1 ? '' : 's'}${c.interrupted ? ` · interrupted during ${code(stepText(c.interrupted)!)}` : ''}`);
    if (c.files.length) {
      out.push(
        `- Changed: ${c.files
          .slice(0, 20)
          .map((f) => {
            const ch = statusOf.get(`${c.tree}\0${f}`);
            const bits = [ch?.status === 'A' ? 'new' : ch?.status === 'D' ? 'deleted' : ch && (ch.add !== undefined || ch.del !== undefined) ? `+${ch.add ?? 0} −${ch.del ?? 0}` : '', c.sharedWith[f]?.length ? `also edited by ${c.sharedWith[f].map(md).join(', ')}` : ''].filter(Boolean);
            return `${md(f)}${bits.length ? ` (${bits.join('; ')})` : ''}`;
          })
          .join(', ')}${c.files.length > 20 ? ` and ${c.files.length - 20} more` : ''}`,
      );
    } else out.push('- No files changed');
    if (c.tried.length) out.push(`- Tried to edit: ${c.tried.slice(0, 10).map(md).join(', ')}`);
    if (c.outside.length) out.push(`- Changed outside the repository (not saved): ${c.outside.slice(0, 10).map(md).join(', ')}`);
    if (c.todos.length) out.push(`- Task list: ${c.todos.map((t) => `${TODO_MARK[t.status] ?? '○'} ${md(t.text)}`).join(' · ')}`);
    if (c.lastSteps.length) out.push(`- Last steps: ${c.lastSteps.map((s) => md(stepText(s)!.replace(': ', ' '))).join(' → ')}`);
    if (c.lastText) out.push(`- Last message: ${md(c.lastText.replace(/\s+/g, ' ').slice(0, 400))}${c.lastText.length > 400 ? ' …' : ''}`);
  }
  const aside = pendingSetAside(b);
  if (aside.length) {
    const n = aside.reduce((k, g) => k + g.paths.length, 0);
    out.push('', `**Set aside, not restored yet (${n} file${n === 1 ? '' : 's'}; their content is only in the snapshot):** ${aside.flatMap((g) => g.paths).slice(0, 20).map(md).join(', ')}${n > 20 ? ` and ${n - 20} more` : ''}`);
  }
  if (b.unattributed.length) out.push('', `**Other uncommitted changes (not attributed):** ${b.unattributed.slice(0, 30).map(md).join(', ')}${b.unattributed.length > 30 ? ` and ${b.unattributed.length - 30} more` : ''}`);
  return `${out.join('\n')}\n`;
}

// ---------------------------------------------------------------- files the host may write

/** Every path a record lets the extension write (Restore, Set Aside): attributed files of a tree. */
export function attributedFiles(b: PauseBody, treeId: string): string[] {
  return [...new Set(b.calls.filter((c) => c.tree === treeId).flatMap((c) => c.files))].filter(rel);
}

/**
 * The record's set-aside groups that still have files, each with its snapshot filled in (from the
 * tree of the same id when the group does not name one). Only groups whose content can be found are
 * returned with a snapshot.
 */
export function pendingSetAside(b: PauseBody): SetAsideGroup[] {
  const out: SetAsideGroup[] = [];
  for (const g of b.setAside ?? []) {
    const paths = (g?.paths ?? []).filter(rel);
    if (!paths.length) continue;
    const t = b.trees.find((x) => x.id === g.tree);
    const from = <K extends 'snapshot' | 'base' | 'untracked' | 'ref' | 'commonDir'>(k: K) => g[k] ?? (!g.snapshot && t?.snapshot ? t[k] : undefined);
    const root = g.root ?? t?.root;
    out.push({
      tree: g.tree,
      paths,
      ...(from('snapshot') ? { snapshot: from('snapshot') } : {}),
      ...(from('base') ? { base: from('base') } : {}),
      ...(from('untracked') ? { untracked: from('untracked') } : {}),
      ...(from('ref') ? { ref: from('ref') } : {}),
      ...(from('commonDir') ? { commonDir: from('commonDir') } : {}),
      ...(root ? { root } : {}),
    });
  }
  return out;
}

/** How many files are set aside and not restored yet. */
export const setAsideCount = (b: PauseBody) => pendingSetAside(b).reduce((n, g) => n + g.paths.length, 0);

/** The refs that hold set-aside files (never deleted by the sweep, or when a later pause replaces their snapshot). */
export function pinnedRefs(b: PauseBody): Set<string> {
  return new Set(pendingSetAside(b).flatMap((g) => (g.ref ? [g.ref] : [])));
}

/** A record without the set-aside files that were restored (they are back as at the pause). */
export function withoutSetAside(b: PauseBody, restored: ReadonlyArray<{ tree: string; paths: readonly string[] }>): PauseBody {
  const gone = new Set(restored.flatMap((r) => r.paths.map((p) => `${r.tree}\0${p}`)));
  const setAside = pendingSetAside(b)
    .map((g) => ({ ...g, paths: g.paths.filter((p) => !gone.has(`${g.tree}\0${p}`)) }))
    .filter((g) => g.paths.length);
  return { ...b, setAside };
}

/**
 * Which of a tree's attributed files Set Aside may take: not a file that another call of the run,
 * one that is not paused, also edited (its cached result would never redo it on Resume).
 */
export function setAsideEligible(b: PauseBody, treeId: string): { paths: string[]; shared: Array<{ path: string; reason: string }> } {
  const paused = new Set(b.calls.map((c) => c.label));
  const out: string[] = [];
  const shared: Array<{ path: string; reason: string }> = [];
  for (const p of attributedFiles(b, treeId)) {
    const others = [...new Set(b.calls.filter((c) => c.tree === treeId).flatMap((c) => c.sharedWith[p] ?? []))].filter((l) => !paused.has(l));
    if (others.length) shared.push({ path: p, reason: `also edited by ${others.slice(0, 3).join(', ')}, which is not paused (its cached result would not redo it)` });
    else out.push(p);
  }
  return { paths: out, shared };
}
