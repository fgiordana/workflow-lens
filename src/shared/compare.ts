// Comparing two workflow runs: their totals, and their phases and agents aligned by label (the
// n-th agent with a label in one run against the n-th with the same label in the other), with
// the differences. Pure; the webview computes it from the runs in `state`.
import { totalTokens, type AgentStatus, type AgentSummary, type RunStatus, type RunView } from './protocol';

export interface RunFigures {
  runId: string;
  name: string;
  status: RunStatus;
  startedAt?: number;
  /** Wall time: end − start, or now − start while it runs. */
  durationMs?: number;
  usd: number;
  tokens: number;
  outputTokens: number;
  toolCalls: number;
  agents: number;
  agentsDone: number;
  launches: number;
}

export interface AgentFigures {
  key: string;
  status: AgentStatus;
  durationMs?: number;
  usd: number;
  tokens: number;
  toolCalls: number;
  model?: string;
  cached: boolean;
}

export interface AgentRow {
  /** label, or label #n for the n-th agent with that label (n ≥ 2). */
  label: string;
  phase: string;
  a?: AgentFigures;
  b?: AgentFigures;
}

export interface PhaseFigures {
  agents: number;
  failed: number;
  usd: number;
  tokens: number;
  toolCalls: number;
  /** First start to last end of its agents. */
  durationMs?: number;
}

export interface PhaseRow {
  phase: string;
  a?: PhaseFigures;
  b?: PhaseFigures;
}

export interface RunComparison {
  a: RunFigures;
  b: RunFigures;
  phases: PhaseRow[];
  agents: AgentRow[];
}

const span = (start?: number, end?: number) => (start !== undefined && end !== undefined && end >= start ? end - start : undefined);

export function runFigures(r: RunView, now: number): RunFigures {
  const end = r.endedAt ?? (r.status === 'running' || r.status === 'stalled' ? now : r.lastActivity);
  return {
    runId: r.runId,
    name: r.name,
    status: r.status,
    startedAt: r.startedAt,
    durationMs: span(r.startedAt, end),
    usd: r.totals.cost.usd,
    tokens: totalTokens(r.totals.tokens),
    outputTokens: r.totals.tokens.output,
    toolCalls: r.totals.toolCalls,
    agents: r.agents.length,
    agentsDone: r.totals.agentsDone,
    launches: r.launches,
  };
}

function agentFigures(a: AgentSummary, now: number): AgentFigures {
  const end = a.endedAt ?? (a.status === 'running' ? now : a.lastActivity);
  return { key: a.key, status: a.status, durationMs: span(a.startedAt, end), usd: a.cost.usd, tokens: totalTokens(a.tokens), toolCalls: a.toolCalls, model: a.model, cached: a.cached };
}

/**
 * Agents keyed by label and occurrence, in the run's order: `key` is (label, n), so an agent really
 * labelled "x #2" never meets the second "x"; `label` is how the row is shown ("x", "x #2", …).
 */
function byLabel(r: RunView): Array<{ key: string; label: string; agent: AgentSummary }> {
  const seen = new Map<string, number>();
  return r.agents.map((agent) => {
    const base = agent.label || agent.key;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return { key: JSON.stringify([base, n]), label: n === 1 ? base : `${base} #${n}`, agent };
  });
}

function phaseFigures(agents: AgentSummary[], now: number): PhaseFigures {
  let start: number | undefined;
  let end: number | undefined;
  const f: PhaseFigures = { agents: agents.length, failed: 0, usd: 0, tokens: 0, toolCalls: 0 };
  for (const a of agents) {
    if (a.status === 'failed') f.failed++;
    f.usd += a.cost.usd;
    f.tokens += totalTokens(a.tokens);
    f.toolCalls += a.toolCalls;
    const e = a.endedAt ?? (a.status === 'running' ? now : a.lastActivity);
    if (a.startedAt !== undefined) start = start === undefined ? a.startedAt : Math.min(start, a.startedAt);
    if (e !== undefined) end = end === undefined ? e : Math.max(end, e);
  }
  f.durationMs = span(start, end);
  return f;
}

/** Phase names in order: run a's declared phases, then b's, then any others in the order agents used them. */
function phaseOrder(a: RunView, b: RunView): string[] {
  const out: string[] = [];
  const add = (p: string) => !out.includes(p) && out.push(p);
  for (const r of [a, b]) for (const p of [...r.phases].sort((x, y) => x.index - y.index)) add(p.title);
  for (const r of [a, b]) for (const ag of r.agents) add(ag.phase);
  return out;
}

export function compareRuns(a: RunView, b: RunView, now: number): RunComparison {
  const la = byLabel(a);
  const lb = byLabel(b);
  const rows = new Map<string, AgentRow>();
  for (const { key, label, agent } of la) rows.set(key, { label, phase: agent.phase, a: agentFigures(agent, now) });
  for (const { key, label, agent } of lb) {
    const row = rows.get(key);
    if (row) row.b = agentFigures(agent, now);
    else rows.set(key, { label, phase: agent.phase, b: agentFigures(agent, now) });
  }
  const order = phaseOrder(a, b);
  const agents = [...rows.values()].sort((x, y) => order.indexOf(x.phase) - order.indexOf(y.phase));
  const phases: PhaseRow[] = [];
  for (const p of order) {
    const pa = a.agents.filter((x) => x.phase === p);
    const pb = b.agents.filter((x) => x.phase === p);
    if (!pa.length && !pb.length) continue;
    phases.push({ phase: p, ...(pa.length ? { a: phaseFigures(pa, now) } : {}), ...(pb.length ? { b: phaseFigures(pb, now) } : {}) });
  }
  return { a: runFigures(a, now), b: runFigures(b, now), phases, agents };
}

/** b − a, or undefined when either is unknown. */
export const delta = (a: number | undefined, b: number | undefined) => (a === undefined || b === undefined ? undefined : b - a);

/** Relative change of b against a (0.25 = 25% more), or undefined (unknown, or a is 0). */
export const ratio = (a: number | undefined, b: number | undefined) => (a === undefined || b === undefined || a === 0 ? undefined : (b - a) / a);

/** Runs to offer for comparison with `run`: the same workflow first (newest first), then the others. */
export function compareCandidates(run: Pick<RunView, 'runId' | 'name'>, runs: RunView[]): Array<{ run: RunView; same: boolean }> {
  return runs
    .filter((r) => r.runId !== run.runId)
    .map((r) => ({ run: r, same: r.name === run.name }))
    .sort((x, y) => Number(y.same) - Number(x.same) || (y.run.startedAt ?? 0) - (x.run.startedAt ?? 0));
}

/** Pretty JSON of a run's result or logs, for the diff editor (stable key order is not imposed). */
export function outputDocument(what: 'result' | 'logs', out: { logs: string[]; result?: unknown; truncated?: boolean } | undefined): string {
  if (!out) return '// This run is no longer tracked by the dashboard.\n';
  const note = out.truncated ? '// Long values were clipped when the run was read (see the dashboard).\n' : '';
  if (what === 'logs') return note + JSON.stringify(out.logs, null, 2) + '\n';
  return note + (out.result === undefined ? '// No result (the run has not finished, or returned nothing).\n' : JSON.stringify(out.result, null, 2) + '\n');
}

/** A signed difference for display ("+1.2k", "−3m 10s", "±0"), or '' when unknown. */
export function fmtDelta(d: number | undefined, fmt: (n: number) => string): string {
  if (d === undefined || !Number.isFinite(d)) return '';
  if (d === 0) return '±0';
  return `${d > 0 ? '+' : '−'}${fmt(Math.abs(d))}`;
}
