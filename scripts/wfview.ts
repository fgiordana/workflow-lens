// The terminal view of `npm run wf` (scripts/wf.ts): a project's workflow runs as the extension
// sees them. Everything comes from the extension's own data layer (WorkflowStore), so statuses,
// launches, attempts, superseded agents and costs are the extension's; this file only lays them
// out as text. No VS Code dependency, no side effects (unit-tested in test/wf.test.ts).
import { configDirFrom, projectSlug, projectsDirOf } from '../bridge/claude-layout.mjs';
import { WorkflowStore } from '../src/data/store';
import { fmtCostShort, fmtDuration } from '../src/shared/format';
import type { AgentStatus, AgentSummary, RunStatus, RunView } from '../src/shared/protocol';
import { runSince, type PauseBody } from '../src/data/pauses';

export interface WfStoreOptions {
  /** The project folder (its Claude project is <configDir>/projects/<projectSlug(root)>). */
  root: string;
  env?: NodeJS.ProcessEnv;
  /** Runs (and sessions) with activity in the last `days` days. */
  days: number;
  stallMinutes?: number;
  now?: () => number;
}

/** Claude Code's projects folder for `env` (CLAUDE_CONFIG_DIR, else ~/.claude). */
export const projectsDirFor = (env: NodeJS.ProcessEnv = process.env) => projectsDirOf(configDirFrom(env));

/** The store for one project, with the extension's defaults (stall time, tracked sessions, budget). */
export function createStore(o: WfStoreOptions): WorkflowStore {
  const projectsDir = projectsDirFor(o.env);
  return new WorkflowStore({
    projectsDir,
    projects: [projectSlug(o.root)],
    workspaceRoot: o.root,
    historyDays: o.days,
    stallMinutes: o.stallMinutes,
    now: o.now,
  });
}

/** Reads everything there is to read (a one-shot view; --watch lets the store load progressively). */
export function loadAll(store: WorkflowStore, maxSlices = 100_000): number {
  let slices = 0;
  do {
    store.refresh();
    slices++;
  } while (store.loading && slices < maxSlices);
  return slices;
}

export interface RenderOptions {
  root: string;
  now: number;
  verbose?: boolean;
  color?: boolean;
  /** Only runs whose name or id contains this. */
  filter?: string;
  showCost?: boolean;
  /** Pause records by run id (readPauseRecords): a run with saved progress waiting for Resume shows as paused. */
  pauses?: ReadonlyMap<string, { body: PauseBody } | { error: string }>;
}

/** A run with saved progress (a Pause in Workflow Lens) waiting for Resume, as the dashboard decides it: not relaunched since, and no newer run of its script (see runSince). */
export function pausedRun(store: WorkflowStore, r: RunView, rec: { body: PauseBody } | { error: string } | undefined): PauseBody | undefined {
  if (!rec || !('body' in rec) || rec.body.snapshotsDeleted || !rec.body.calls.length || r.status === 'running' || r.status === 'stalled') return undefined;
  const since = runSince(store, rec.body);
  return since.relaunched || since.newRunAfter ? undefined : rec.body;
}

type Paint = (s: string) => string;
interface Palette {
  dim: Paint;
  bold: Paint;
  green: Paint;
  yellow: Paint;
  red: Paint;
  cyan: Paint;
}
const ansi = (code: number): Paint => (s) => `\x1b[${code}m${s}\x1b[0m`;
const palette = (on: boolean): Palette => {
  const id: Paint = (s) => s;
  return on
    ? { dim: ansi(2), bold: ansi(1), green: ansi(32), yellow: ansi(33), red: ansi(31), cyan: ansi(36) }
    : { dim: id, bold: id, green: id, yellow: id, red: id, cyan: id };
};

/** Files changed listed per agent without -v (the dashboard and -v list them all). */
const MAX_FILES = 8;
const firstLine = (s: string, n = 160) => s.split('\n')[0].slice(0, n);
const ago = (ms: number) => fmtDuration(Math.max(0, ms)).split(' ')[0];

/** The status line of a run, as the extension reports it. */
export function runStatusText(r: RunView, now: number, c: Palette = palette(false)): string {
  const idle = r.lastActivity ? now - r.lastActivity : undefined;
  const working = r.agents.filter((a) => a.status === 'running').length;
  const raw = r.finalStatus && r.finalStatus.toLowerCase() !== r.status ? ` (${firstLine(r.finalStatus, 40)})` : '';
  const s: Record<RunStatus, () => string> = {
    running: () => c.cyan(`running${working ? ` · ${working} agent(s) working` : ''}`),
    stalled: () => c.yellow(`quiet${idle !== undefined ? ` for ${ago(idle)}` : ''} (stalled?)`),
    completed: () => c.green('completed'),
    failed: () => c.red(`failed${raw}${r.error ? `: ${firstLine(r.error, 120)}` : ''}`),
    stopped: () => c.yellow(`stopped${raw}`),
    unknown: () => c.dim(`unknown${idle !== undefined ? ` · no activity for ${ago(idle)}` : ''}`),
  };
  return s[r.status]();
}

const ICON: Record<AgentStatus, (c: Palette) => string> = {
  done: (c) => c.green('✓'),
  cached: (c) => c.dim('✓'),
  running: (c) => c.cyan('●'),
  failed: (c) => c.red('✗'),
  stopped: (c) => c.yellow('■'),
  queued: (c) => c.dim('○'),
};

/** Renders the runs of `store`'s snapshot (oldest activity first, so the newest ends up at the bottom of the terminal). */
export function renderRuns(store: WorkflowStore, o: RenderOptions): string {
  const c = palette(!!o.color);
  const runs = store
    .getSnapshot()
    .runs.filter((r) => !o.filter || r.name.includes(o.filter) || r.runId.includes(o.filter))
    .sort((a, b) => (a.lastActivity ?? 0) - (b.lastActivity ?? 0));
  const out: string[] = [];
  if (!runs.length) out.push(`No workflow runs found${o.filter ? ` matching '${o.filter}'` : ''} for ${o.root}`);
  for (const r of runs) {
    const end = r.endedAt ?? (r.status === 'running' || r.status === 'stalled' ? o.now : r.lastActivity);
    const facts = [
      r.launches > 1 ? `${r.launches} launches` : '',
      r.startedAt && end ? fmtDuration(end - r.startedAt) : '',
      `${r.totals.agentsDone}/${r.totals.agentsTotal} agents`,
      o.showCost === false ? '' : fmtCostShort(r.totals.cost),
      r.loading ? 'loading…' : '',
    ].filter(Boolean);
    const paused = pausedRun(store, r, o.pauses?.get(r.runId));
    const status = paused ? c.yellow(`paused (saved progress of ${paused.calls.length} agent(s), pause #${paused.seq}; resume it from the VS Code dashboard)`) : runStatusText(r, o.now, c);
    out.push('', `${c.bold(r.name)}  ${c.dim(r.runId)}  ${status}${c.dim(facts.map((f) => `  · ${f}`).join(''))}`);
    // Agents grouped by phase, in the script's phase order (as in the dashboard's timeline).
    const order = new Map(r.phases.map((p, i) => [p.title, i]));
    const byPhase = new Map<string, AgentSummary[]>();
    for (const a of r.agents) byPhase.set(a.phase, [...(byPhase.get(a.phase) ?? []), a]);
    for (const phase of [...byPhase.keys()].sort((x, y) => (order.get(x) ?? Infinity) - (order.get(y) ?? Infinity))) {
      out.push(`  ${c.bold(phase || '(no phase)')}`);
      for (const a of byPhase.get(phase)!) out.push(...agentLines(store, r, a, o, c));
    }
    if (r.superseded?.length) out.push(c.dim(`  left behind by an earlier launch: ${r.superseded.map((a) => `${a.label} (${a.status})`).join(', ')}`));
  }
  return out.join('\n');
}

function agentLines(store: WorkflowStore, r: RunView, a: AgentSummary, o: RenderOptions, c: Palette): string[] {
  const out: string[] = [];
  const end = a.endedAt ?? (a.status === 'running' ? o.now : a.lastActivity);
  const dur = a.startedAt && end ? fmtDuration(end - a.startedAt) : '-';
  const extra = [
    a.attempts && a.attempts.length > 1 ? `${a.attempts.length} attempts` : '',
    a.status === 'running' && a.lastActivity ? `last activity ${ago(o.now - a.lastActivity)} ago` : '',
    a.children?.length ? `${a.children.length} nested agent(s)` : '',
  ].filter(Boolean);
  const cost = o.showCost === false ? '' : fmtCostShort(a.cost);
  out.push(
    `    ${ICON[a.status](c)} ${a.label.padEnd(22)} ${a.status.padEnd(8)} ${dur.padStart(8)}  ${String(a.toolCalls).padStart(3)} tools${cost ? `  ${cost}` : ''}` +
      c.dim(extra.map((x) => `  · ${x}`).join('')),
  );
  if (a.status === 'running' && a.lastAction) out.push(`        ${c.dim('↳')} ${firstLine(a.lastAction)}`);
  const d = a.agentId ? store.getAgentDetail({ scope: 'run', runId: r.runId, agentKey: a.key }) : null;
  if (d?.files.length) {
    const max = o.verbose ? Infinity : MAX_FILES;
    const more = d.files.length > max ? `, … ${d.files.length - max} more` : '';
    out.push(`        ${c.dim('files:')} ${d.files.slice(0, max).map((f) => f.display).join(', ')}${more}`);
  }
  if (o.verbose && d) {
    for (const x of d.activity.filter((i) => i.kind === 'tool').slice(-6)) {
      out.push(c.dim(`          ${x.at ? new Date(x.at).toLocaleTimeString() : ''}  ${firstLine(x.title)}`));
    }
  }
  return out;
}
