// What Pause, Resume, Delete Progress and the sweep do with a run's working trees and its pause
// record, without VS Code (the host's dialogs, toasts and timing are in src/host/pause.ts).
// Unit-tested against real repositories in test/pause.test.ts.
//
//  - savePause: finds the trees the paused calls worked in (an isolated worktree each, or the
//    shared checkout), snapshots each (src/data/snapshot.ts: nothing in the working tree changes),
//    builds the record and writes it (src/data/pauses.ts), then deletes the previous pause's refs.
//  - planResume / restorePlan / applyResume: classifies the files the paused calls changed in the
//    shared checkout (kept / reverted / changed since) and the set-aside files (against the
//    snapshot they came from), restores set-aside files on the commit they were set aside on and,
//    when the user agrees, the reverted ones (and set-aside ones after HEAD moved).
//  - setAside: Set Aside (recorded first, then the files go back to the committed version).
//  - restoreSetAside: Restore Set-Aside Files without resuming.
//  - dropProgress: deletes the snapshot refs (old-value checked) and the record.
//  - sweepAction: what to do with a record when its run completed, or it is old (never while
//    set-aside files were not restored: their snapshot is their only copy).
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AttemptDetail, InterruptedCall } from './store';
import { COMPLETED_KEEP_MS, RECORD_KEEP_MS, attributedFiles, buildPauseRecord, deletePause, pendingSetAside, pinnedRefs, setAsideCount, withoutSetAside, writePause, type BuildCall, type PauseBody, type PauseTree, type SetAsideGroup } from './pauses';
import { FULL_SHA_RE, PAUSE_REF_PREFIX, classifyFiles, deleteSnapshotRef, gitNewEnough, gitVersion, lastPauseSeq, repoOf, restoreFiles, setAsideFiles, snapshotTree, type ClassifiedFile, type SnapshotRefs, type TreeSnapshot } from './snapshot';

/** One working tree a pause snapshots, and the calls that worked in it. */
export interface PlannedTree {
  id: string;
  kind: 'checkout' | 'worktree';
  /** A folder in it (the repository's top folder for the checkout, when known). */
  cwd: string;
  /** Set when it cannot be snapshotted (a SNAPSHOT_ERRORS code). */
  error?: string;
}

/**
 * The trees of a pause: each isolated attempt's own worktree (wt-1, wt-2, … in order), and the
 * shared checkout (the repository of the first non-isolated attempt's folder, else of the
 * project's folder) for every other attempt. An isolated attempt whose worktree is gone keeps an
 * entry with error 'worktree-removed'.
 */
export async function planTrees(calls: ReadonlyArray<{ agentId: string; detail?: Pick<AttemptDetail, 'cwd' | 'worktreePath' | 'isolated'> }>, projectRoot?: string): Promise<{ trees: PlannedTree[]; treeOf: Map<string, string> }> {
  const trees: PlannedTree[] = [];
  const treeOf = new Map<string, string>();
  const byRoot = new Map<string, string>();
  let checkout: PlannedTree | undefined;
  for (const c of calls) {
    const d = c.detail;
    const wt = d?.worktreePath ?? (d?.isolated ? d.cwd : undefined);
    if (d?.isolated && wt) {
      const key = path.resolve(wt);
      let id = byRoot.get(key);
      if (!id) {
        id = `wt-${trees.filter((t) => t.kind === 'worktree').length + 1}`;
        byRoot.set(key, id);
        trees.push({ id, kind: 'worktree', cwd: key, ...(fs.existsSync(key) ? {} : { error: 'worktree-removed' }) });
      }
      treeOf.set(c.agentId, id);
      continue;
    }
    if (!checkout) {
      const from = d?.cwd && fs.existsSync(d.cwd) ? d.cwd : projectRoot;
      const repo = from ? await repoOf(from) : undefined;
      checkout = { id: 'checkout', kind: 'checkout', cwd: repo?.root ?? from ?? projectRoot ?? '', ...(from ? {} : { error: 'not-a-repo' }) };
      trees.push(checkout);
    }
    treeOf.set(c.agentId, 'checkout');
  }
  return { trees, treeOf };
}

export interface SaveInput {
  configDir: string;
  run: { runId: string; project: string; sessionId: string; name: string };
  /** The run's workspace folder (where its sessions run), when this window has it. */
  projectRoot?: string;
  calls: InterruptedCall[];
  detail(agentId: string): AttemptDetail | undefined;
  /** Every file the run's agents edited (absolute) and the calls that edited it. */
  editors: Map<string, string[]>;
  settled: boolean;
  stoppedAt?: number;
  /** WorkflowStore.journalPosition of the run now. */
  journalSeq: number;
  /** The run's current record (an earlier pause), if any. */
  prior?: PauseBody;
  now?: () => number;
}

export type SaveResult = { body: PauseBody; snapshots: TreeSnapshot[] } | { error: string };

/**
 * Snapshots the trees of a run's interrupted calls and writes its record, then deletes the refs of
 * the previous pause (except the ones that hold files still set aside: their only copy). The pause
 * number is above the record's and above every existing ref of the run (refs can outlive a
 * record), so an orphaned ref never blocks a pause. Nothing in a working tree changes. Fails
 * (nothing kept) when there is no interrupted call, when a ref cannot be written or already exists
 * (another window saving at the same moment: try again), or when the record cannot be written.
 */
export async function savePause(i: SaveInput): Promise<SaveResult> {
  if (!i.calls.length) return { error: 'no agent of this run was interrupted' };
  const now = i.now ?? Date.now;
  const withDetail = i.calls.map((c) => ({ call: c, agentId: c.agentId, detail: i.detail(c.agentId) }));
  const plan = await planTrees(withDetail, i.projectRoot);
  const version = await gitVersion(i.projectRoot && fs.existsSync(i.projectRoot) ? i.projectRoot : undefined);
  const versionError = !version ? 'git-missing' : !gitNewEnough(version) ? 'old-git' : undefined;
  let last = i.prior?.seq ?? 0;
  if (!versionError) for (const t of plan.trees) if (!t.error && t.cwd) last = Math.max(last, await lastPauseSeq(t.cwd, i.run.runId));
  const seq = last + 1;
  if (seq > 999) return { error: 'this run has too many pauses (delete its saved progress first)' };
  const snapshots: TreeSnapshot[] = [];
  const undo = async () => {
    for (const done of snapshots) if (done.ref && done.snapshot && done.commonDir) await deleteSnapshotRef(done.commonDir, done.ref, done.snapshot);
  };
  for (const t of plan.trees) {
    const err = t.error ?? versionError;
    if (err) {
      snapshots.push({ id: t.id, kind: t.kind, root: t.cwd, changes: [], skipped: [], error: err });
      continue;
    }
    const s = await snapshotTree({ cwd: t.cwd, runId: i.run.runId, seq, treeId: t.id, kind: t.kind, name: i.run.name, versionChecked: true });
    if (s.error === 'exists') {
      // Its ref appeared after the numbering above (another window is saving this run too).
      await undo();
      return { error: `a snapshot ref of pause #${seq} appeared meanwhile (${PAUSE_REF_PREFIX}${i.run.runId}/${seq}/${t.id}); try again` };
    }
    snapshots.push(s);
  }
  const calls: BuildCall[] = withDetail.map(({ call, detail }) => ({
    key: call.key,
    label: call.label,
    phase: call.phase,
    attempt: call.agentId,
    tree: plan.treeOf.get(call.agentId) ?? 'checkout',
    ...(detail ? { detail: { files: detail.files, steps: detail.steps, interrupted: detail.interrupted, todos: detail.todos, lastText: detail.lastText, toolCalls: detail.toolCalls, cost: detail.cost, task: detail.task } } : {}),
  }));
  const body = buildPauseRecord({ run: i.run, seq, settled: i.settled, stoppedAt: i.stoppedAt, savedAt: now(), journalSeq: i.journalSeq, trees: snapshots, calls, editors: i.editors, prior: i.prior });
  try {
    writePause(i.configDir, body);
  } catch (e) {
    await undo();
    return { error: `the record could not be written (${(e as Error).message.slice(0, 200)})` };
  }
  // The new record replaces the previous one: its snapshots go, unless they hold set-aside files.
  const pinned = pinnedRefs(body);
  for (const t of i.prior?.trees ?? []) if (t.ref && t.snapshot && t.commonDir && !pinned.has(t.ref)) await deleteSnapshotRef(t.commonDir, t.ref, t.snapshot);
  return { body, snapshots };
}

// ---------------------------------------------------------------- Resume

/** One group of set-aside files as Resume finds them (classified against the snapshot they came from). */
export interface AsideCheck {
  refs: SnapshotRefs;
  /** HEAD is not the commit they were set aside on. */
  moved: boolean;
  files: ClassifiedFile[];
  /** Still the committed version (restorable). */
  reverted: string[];
}

/** One checkout tree as Resume finds it. */
export interface ResumeCheck {
  tree: string;
  root: string;
  /** Where HEAD is now. */
  head?: string;
  branch?: string;
  /** HEAD is not the pause base any more (new commits, or another branch). */
  moved: boolean;
  /** The checkout is on another branch than at the pause. */
  branchChanged: boolean;
  /** The branch at the pause. */
  pausedBranch?: string;
  /** The files the paused calls changed (not the set-aside ones), against this pause's snapshot. */
  files: ClassifiedFile[];
  /** Of those, the ones the user put back to the committed version since the pause: restored only if they agree. */
  reverted: string[];
  /** Set-aside files, by the snapshot that holds them. */
  aside: AsideCheck[];
  error?: string;
}

const validRefs = (x: { snapshot?: string; base?: string; untracked?: string }): SnapshotRefs | undefined =>
  x.snapshot && x.base && FULL_SHA_RE.test(x.snapshot) && FULL_SHA_RE.test(x.base) ? { base: x.base, snapshot: x.snapshot, ...(x.untracked && FULL_SHA_RE.test(x.untracked) ? { untracked: x.untracked } : {}) } : undefined;

/**
 * Checks the files the paused calls changed in each shared-checkout tree that still has its
 * snapshot, and the files set aside (against the snapshot each group came from). `dirty(root)`:
 * files open with unsaved changes (relative), which count as changed. `asideOnly`: only the
 * set-aside files (the run was resumed since the pause, so its agents' files are theirs again).
 */
export async function planResume(b: PauseBody, dirty: (root: string) => ReadonlySet<string> = () => new Set(), asideOnly = false): Promise<ResumeCheck[]> {
  const out: ResumeCheck[] = [];
  if (b.snapshotsDeleted) return out;
  const groups = pendingSetAside(b);
  const ids = [...new Set([...b.trees.filter((t) => t.kind === 'checkout').map((t) => t.id), ...groups.map((g) => g.tree)])];
  for (const id of ids) {
    const t = b.trees.find((x) => x.id === id);
    const tRefs = t && t.kind === 'checkout' ? validRefs(t) : undefined;
    const gs = groups.filter((g) => g.tree === id && validRefs(g));
    const root = t?.root ?? gs[0]?.root ?? '';
    const asidePaths = new Set(gs.flatMap((g) => g.paths));
    const paths = tRefs && !asideOnly ? attributedFiles(b, id).filter((p) => !asidePaths.has(p)) : [];
    if (!paths.length && !gs.length) continue;
    const base: ResumeCheck = { tree: id, root, moved: false, branchChanged: false, ...(t?.branch ? { pausedBranch: t.branch } : {}), files: [], reverted: [], aside: [] };
    if (!root || !fs.existsSync(root)) {
      out.push({ ...base, error: 'the folder is gone' });
      continue;
    }
    let head: string | undefined;
    let branch: string | undefined;
    let error: string | undefined;
    if (paths.length && tRefs) {
      const c = await classifyFiles(root, tRefs, paths, dirty(root));
      ({ head, branch } = c);
      error = c.error;
      base.files = c.files;
      base.reverted = c.files.filter((f) => f.state === 'reverted').map((f) => f.path);
    }
    for (const g of gs) {
      const refs = validRefs(g)!;
      const c = await classifyFiles(root, refs, g.paths, dirty(root));
      head ??= c.head;
      branch ??= c.branch;
      error ??= c.error;
      base.aside.push({ refs, moved: !!c.head && c.head !== refs.base, files: c.files, reverted: c.files.filter((f) => f.state === 'reverted').map((f) => f.path) });
    }
    const pauseBase = tRefs?.base ?? gs[0]?.base;
    const branchChanged = !!branch && !!t?.branch && branch !== t.branch;
    out.push({ ...base, ...(head ? { head } : {}), ...(branch ? { branch } : {}), moved: !!head && (head !== pauseBase || branchChanged), branchChanged, ...(error ? { error } : {}) });
  }
  return out;
}

/** What Resume restores and what it asks about (see PauseController.beforeResume). */
export interface RestorePlan {
  /** Set-aside files restored without asking: still the committed version, on the commit they were set aside on. */
  auto: number;
  /** Files Resume offers to restore: reverted files, and set-aside files when HEAD moved. */
  offer: string[];
  /** The checkout is on another branch than at the pause (the first such tree). */
  branchSwitch?: { tree: string; from?: string; to?: string };
  /** HEAD has new commits on the same branch (no question for that alone). */
  newCommits: boolean;
}

export function restorePlan(checks: readonly ResumeCheck[]): RestorePlan {
  let auto = 0;
  const offer: string[] = [];
  for (const c of checks) {
    if (c.error) continue;
    offer.push(...c.reverted);
    for (const a of c.aside) {
      if (a.moved || c.branchChanged) offer.push(...a.reverted);
      else auto += a.reverted.length;
    }
  }
  const sw = checks.find((c) => c.branchChanged && !c.error);
  return {
    auto,
    offer: [...new Set(offer)],
    ...(sw ? { branchSwitch: { tree: sw.tree, ...(sw.pausedBranch ? { from: sw.pausedBranch } : {}), ...(sw.branch ? { to: sw.branch } : {}) } } : {}),
    newCommits: checks.some((c) => c.moved && !c.branchChanged && !c.error),
  };
}

/**
 * Restores what Resume restores, each file checked again just before it is written: set-aside files
 * on the commit they were set aside on always; reverted files, and set-aside files after HEAD moved,
 * only when `restore` (the user agreed). Returns how many files came back and which set-aside files
 * did (they leave the record's set-aside list, see recordRestoredAside).
 */
export async function applyResume(
  b: PauseBody,
  checks: ResumeCheck[],
  restore: boolean,
  dirty: (root: string) => ReadonlySet<string> = () => new Set(),
): Promise<{ restored: string[]; restoredAside: Array<{ tree: string; paths: string[] }>; errors: string[] }> {
  const restored: string[] = [];
  const restoredAside: Array<{ tree: string; paths: string[] }> = [];
  const errors: string[] = [];
  for (const c of checks) {
    if (c.error) continue;
    const t = b.trees.find((x) => x.id === c.tree);
    const tRefs = t ? validRefs(t) : undefined;
    if (restore && c.reverted.length && tRefs) {
      const r = await restoreFiles(c.root, tRefs, c.reverted, dirty(c.root));
      restored.push(...r.restored);
      if (r.error) errors.push(r.error);
    }
    // A set-aside file someone already put back as it was at the pause needs nothing.
    const back: string[] = c.aside.flatMap((a) => a.files.filter((f) => f.state === 'kept').map((f) => f.path));
    for (const a of c.aside) {
      const want = a.moved || c.branchChanged ? (restore ? a.reverted : []) : a.reverted;
      if (!want.length) continue;
      const r = await restoreFiles(c.root, a.refs, want, dirty(c.root));
      back.push(...r.restored);
      restored.push(...r.restored);
      if (r.error) errors.push(r.error);
    }
    if (back.length) restoredAside.push({ tree: c.tree, paths: back });
  }
  return { restored, restoredAside, errors };
}

/**
 * Writes the record without the set-aside files that came back (nothing to write when none did),
 * then deletes the refs of earlier pauses that only those files still needed.
 */
export async function recordRestoredAside(configDir: string, b: PauseBody, restoredAside: ReadonlyArray<{ tree: string; paths: readonly string[] }>): Promise<PauseBody> {
  if (!restoredAside.some((r) => r.paths.length)) return b;
  const next = withoutSetAside(b, restoredAside);
  writePause(configDir, next);
  const still = new Set([...pinnedRefs(next), ...b.trees.flatMap((t) => (t.ref ? [t.ref] : []))]);
  for (const g of pendingSetAside(b)) if (g.ref && g.snapshot && g.commonDir && !still.has(g.ref)) await deleteSnapshotRef(g.commonDir, g.ref, g.snapshot);
  return next;
}

/**
 * Set Aside: puts `paths` of a checkout tree back to their committed version (src/data/snapshot.ts
 * setAsideFiles). The record lists them first, so their snapshot ref is kept even when something
 * fails after the files changed; then it lists only the files that were set aside (a listed file
 * that was not is still as in the snapshot, so Resume finds it kept and drops it). Throws when the
 * record cannot be written before anything changed.
 */
export async function setAside(configDir: string, b: PauseBody, tree: PauseTree, paths: string[], dirty: ReadonlySet<string> = new Set()): Promise<{ body: PauseBody; setAside: string[]; skipped: Array<{ path: string; reason: string }>; error?: string }> {
  const refs = validRefs(tree);
  if (!refs || tree.kind !== 'checkout') return { body: b, setAside: [], skipped: paths.map((p) => ({ path: p, reason: 'no snapshot of the shared checkout' })) };
  const groups = pendingSetAside(b);
  const same = groups.find((g) => g.tree === tree.id && g.snapshot === tree.snapshot);
  const listing = (ps: string[]): PauseBody => {
    const add = (g: SetAsideGroup) => ({ ...g, paths: [...new Set([...g.paths, ...ps])] });
    const fresh: SetAsideGroup = { tree: tree.id, paths: ps, snapshot: refs.snapshot, base: refs.base, ...(refs.untracked ? { untracked: refs.untracked } : {}), ...(tree.ref ? { ref: tree.ref } : {}), ...(tree.commonDir ? { commonDir: tree.commonDir } : {}), root: tree.root };
    const next = same ? groups.map((g) => (g === same ? add(g) : g)) : ps.length ? [...groups, fresh] : groups;
    return { ...b, setAside: next };
  };
  const all = listing(paths);
  writePause(configDir, all);
  const r = await setAsideFiles(tree.root, refs, paths, dirty);
  const done = listing(r.setAside);
  try {
    writePause(configDir, done);
    return { body: done, ...r };
  } catch {
    return { body: all, ...r }; // the extra files stay listed, and their ref with them
  }
}

/**
 * Restore Set-Aside Files (without resuming): every set-aside file that is still the committed
 * version comes back from its snapshot (checked again just before it is written); the others are
 * left alone and stay in the record. Writes the record without the restored ones.
 */
export async function restoreSetAside(configDir: string, b: PauseBody, dirty: (root: string) => ReadonlySet<string> = () => new Set()): Promise<{ body: PauseBody; restored: string[]; left: Array<{ path: string; reason: string }>; errors: string[] }> {
  const checks = (await planResume(b, dirty)).filter((c) => c.aside.length || c.error);
  const done: Array<{ tree: string; paths: string[] }> = [];
  const restored: string[] = [];
  const left: Array<{ path: string; reason: string }> = [];
  const errors: string[] = [];
  for (const c of checks) {
    if (c.error) {
      errors.push(c.error);
      continue;
    }
    const back: string[] = [];
    for (const a of c.aside) {
      if (a.reverted.length) {
        const r = await restoreFiles(c.root, a.refs, a.reverted, dirty(c.root));
        back.push(...r.restored);
        restored.push(...r.restored);
        if (r.error) errors.push(r.error);
      }
      for (const f of a.files) {
        if (back.includes(f.path)) continue;
        if (f.state === 'kept') back.push(f.path); // already as at the pause: nothing to do
        else left.push({ path: f.path, reason: f.note ?? (f.state === 'reverted' ? 'it could not be written' : 'it was changed since it was set aside') });
      }
    }
    if (back.length) done.push({ tree: c.tree, paths: back });
  }
  return { body: await recordRestoredAside(configDir, b, done), restored, left, errors };
}

// ---------------------------------------------------------------- delete and sweep

/** Every snapshot ref a record holds (this pause's trees, set-aside groups'), checked to be ours. */
export function refsOf(b: PauseBody): Array<{ ref: string; sha: string; commonDir: string }> {
  const out: Array<{ ref: string; sha: string; commonDir: string }> = [];
  for (const t of b.trees) if (t.ref && t.snapshot && t.commonDir) out.push({ ref: t.ref, sha: t.snapshot, commonDir: t.commonDir });
  for (const g of pendingSetAside(b)) if (g.ref && g.snapshot && g.commonDir) out.push({ ref: g.ref, sha: g.snapshot, commonDir: g.commonDir });
  const seen = new Set<string>();
  return out.filter((r) => r.ref.startsWith(`${PAUSE_REF_PREFIX}${b.runId}/`) && FULL_SHA_RE.test(r.sha) && path.isAbsolute(r.commonDir) && !seen.has(r.ref) && !!seen.add(r.ref));
}

/** Deletes a record's snapshot refs (each only if it still points at its snapshot); returns how many. */
export async function dropRefs(b: PauseBody): Promise<number> {
  let n = 0;
  for (const r of refsOf(b)) if (await deleteSnapshotRef(r.commonDir, r.ref, r.sha)) n++;
  return n;
}

/** Delete Progress: the refs, then the record. The working trees are not touched. */
export async function dropProgress(configDir: string, b: PauseBody): Promise<number> {
  const n = await dropRefs(b);
  deletePause(configDir, b.runId);
  return n;
}

/**
 * The sweep's decision for one record: 'complete' (the run completed since the pause: delete the
 * snapshots, keep the summary a while), 'delete' (the summary's time is up, the run's folder is
 * gone, or the record is older than RECORD_KEEP_MS), or null. Never while files set aside at a
 * pause were not restored: their snapshot is the only copy of them (the dashboard and Restore
 * Set-Aside Files offer them back; only an explicit Delete drops them).
 */
export function sweepAction(b: PauseBody | undefined, o: { mtimeMs: number; completed: boolean; runGone: boolean; now: number }): 'complete' | 'delete' | null {
  if (b && setAsideCount(b) > 0) return null;
  if (o.runGone || o.now - o.mtimeMs > RECORD_KEEP_MS) return 'delete';
  if (!b) return null;
  if (b.snapshotsDeleted) {
    const at = Date.parse(b.completedAt ?? '') || o.mtimeMs;
    return o.now - at > COMPLETED_KEEP_MS ? 'delete' : null;
  }
  return o.completed ? 'complete' : null;
}

/** The 'complete' step: refs deleted, the record kept as a summary. */
export async function completeRecord(configDir: string, b: PauseBody, now = Date.now()): Promise<PauseBody> {
  await dropRefs(b);
  const next: PauseBody = { ...b, snapshotsDeleted: true, completedAt: new Date(now).toISOString() };
  writePause(configDir, next);
  return next;
}
