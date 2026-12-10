// Subagent definition helpers shared by the host and the webview (no Node or VS Code dependency).
import type { AgentDefinition, AgentSummary, CostEstimate, DefRef, DefSource, DefUsage, RunView, StandaloneAgentView } from './protocol';
import { sumCosts } from './pricing';

export const DEF_SOURCES: readonly DefSource[] = ['project', 'user', 'plugin', 'builtin', 'listed'];

export const DEF_SOURCE_LABEL: Record<DefSource, string> = {
  project: 'Project',
  user: 'User',
  plugin: 'Plugin',
  builtin: 'Built-in',
  listed: 'Listed only',
};

export const isDefSource = (x: unknown): x is DefSource => typeof x === 'string' && (DEF_SOURCES as readonly string[]).includes(x);

/** AgentDefinition.id: 'd' + 16 hex digits, with a counter suffix in the (unexpected) case of a collision. */
export const DEF_ID_RE = /^d[0-9a-f]{16}(?:-\d{1,4})?$/;

/** Frontmatter colors Claude Code understands, mapped to VS Code theme colors. */
export const DEF_COLORS: Record<string, { theme: string; css: string }> = {
  red: { theme: 'charts.red', css: 'var(--vscode-charts-red)' },
  orange: { theme: 'charts.orange', css: 'var(--vscode-charts-orange)' },
  yellow: { theme: 'charts.yellow', css: 'var(--vscode-charts-yellow)' },
  green: { theme: 'charts.green', css: 'var(--vscode-charts-green)' },
  blue: { theme: 'charts.blue', css: 'var(--vscode-charts-blue)' },
  purple: { theme: 'charts.purple', css: 'var(--vscode-charts-purple)' },
  pink: { theme: 'terminal.ansiMagenta', css: 'var(--vscode-terminal-ansiMagenta)' },
  magenta: { theme: 'terminal.ansiMagenta', css: 'var(--vscode-terminal-ansiMagenta)' },
  cyan: { theme: 'terminal.ansiCyan', css: 'var(--vscode-terminal-ansiCyan)' },
};

// ---------------------------------------------------------------- references (definitions and skills)

/** What the reference helpers need: an opaque id, a source and a name (and, for display lookups, shadowing). */
export interface Referable<S extends string = string> {
  id: string;
  source: S;
  name: string;
  shadowedBy?: S;
}

/** A validated reference from a command argument or the webview (see parseRef). */
export type Lookup<S extends string> = { id: string } | { source: S; name: string };

/** The reference to an item (what the webview sends and keeps as its selection). */
export const refTo = <S extends string>(d: Referable<S>): { id: string; source: S; name: string } => ({ id: d.id, source: d.source, name: d.name });

/** True when `ref` points at `d`: by id when both have one, else by source and name (a reference saved before ids). */
export const sameRefTo = <S extends string>(d: Referable<S>, ref?: Partial<Referable<S>> | null): boolean =>
  !!ref && (ref.id && d.id ? d.id === ref.id : d.source === ref.source && d.name === ref.name);

/**
 * Validates an untrusted (webview / command argument) reference. An `id` is authoritative: when
 * one is present it must match `idRe`, and the name is not used. Without one, a source and a name
 * (free-form frontmatter text, bounded, no control characters) are accepted.
 */
export function parseRef<S extends string>(x: unknown, idRe: RegExp, isSource: (s: unknown) => s is S): Lookup<S> | undefined {
  if (!x || typeof x !== 'object') return undefined;
  const o = x as Record<string, unknown>;
  if (o.id !== undefined) return typeof o.id === 'string' && idRe.test(o.id) ? { id: o.id } : undefined;
  return isSource(o.source) && typeof o.name === 'string' && o.name.length > 0 && o.name.length <= 300 && !/[\u0000-\u001f\u007f]/.test(o.name)
    ? { source: o.source, name: o.name }
    : undefined;
}

/**
 * Strict lookup for actions (open, delete): by id, or without one by source and name when
 * exactly one item matches. Undefined when the reference is missing or ambiguous.
 */
export function resolveRef<S extends string, T extends Referable<S>>(items: T[], ref: Lookup<S>): T | undefined {
  const m = 'id' in ref ? items.filter((d) => d.id === ref.id) : items.filter((d) => d.source === ref.source && d.name === ref.name);
  return m.length === 1 ? m[0] : undefined;
}

/**
 * Resolves a reference for display (the webview's selection): by id when it has one; a
 * reference without an id (saved before ids) falls back to the effective item of that source
 * and name. The host resolves actions strictly instead (resolveRef).
 */
export function findRef<S extends string, T extends Referable<S>>(items: T[], ref: Partial<Referable<S>> | null | undefined): T | undefined {
  if (!ref) return undefined;
  if (ref.id) return items.find((d) => d.id === ref.id);
  const same = items.filter((d) => d.source === ref.source && d.name === ref.name);
  return same.find((d) => !d.shadowedBy) ?? same[0];
}

/** The reference to a definition (what the webview sends and keeps as its selection). */
export const defRef = (d: AgentDefinition): DefRef => refTo(d);

/** True when `ref` points at `d`: by id when both have one, else by source and name (a reference saved before ids). */
export const sameDef = (d: AgentDefinition, ref?: Partial<DefRef> | null): boolean => sameRefTo(d, ref);

/** A validated definition reference from a command argument or the webview (see parseDefRef). */
export type DefLookup = Lookup<DefSource>;

/** Validates an untrusted definition reference (see parseRef). */
export const parseDefRef = (x: unknown): DefLookup | undefined => parseRef(x, DEF_ID_RE, isDefSource);

/** Strict lookup for actions (see resolveRef). */
export const resolveDef = (defs: AgentDefinition[], ref: DefLookup): AgentDefinition | undefined => resolveRef(defs, ref);

/** The definition Claude Code uses for `name` (the one no other definition shadows). */
export const effectiveDef = (defs: AgentDefinition[], name: string) => defs.find((d) => d.name === name && !d.shadowedBy);

/** Resolves a reference for display (see findRef). */
export const findDef = (defs: AgentDefinition[], ref: Partial<DefRef> | null | undefined): AgentDefinition | undefined => findRef(defs, ref);

/** Session agents of one type, flattened (top-level agents, their children, and agents nested under workflow agents). */
export function agentsOfType(agents: StandaloneAgentView[], runs: RunView[], type?: string): StandaloneAgentView[] {
  const out: StandaloneAgentView[] = [];
  const visit = (a: AgentSummary) => {
    const s = a as Partial<StandaloneAgentView>;
    if (typeof s.agentType === 'string' && (type === undefined || s.agentType === type)) out.push(a as StandaloneAgentView);
    for (const c of a.children ?? []) visit(c);
  };
  agents.forEach(visit);
  for (const r of runs) for (const a of r.agents) for (const c of a.children ?? []) visit(c);
  return out;
}

/** How often each agent type ran in the tracked sessions, and what it cost. */
export function usageByAgentType(agents: StandaloneAgentView[], runs: RunView[]): Map<string, DefUsage> {
  const acc = new Map<string, { count: number; running: number; lastAt?: number; costs: CostEstimate[] }>();
  for (const a of agentsOfType(agents, runs)) {
    let u = acc.get(a.agentType);
    if (!u) acc.set(a.agentType, (u = { count: 0, running: 0, costs: [] }));
    u.count++;
    if (a.status === 'running') u.running++;
    const at = a.lastActivity ?? a.startedAt;
    if (at && (!u.lastAt || at > u.lastAt)) u.lastAt = at;
    u.costs.push(a.cost);
  }
  const out = new Map<string, DefUsage>();
  for (const [type, u] of acc) out.set(type, { count: u.count, running: u.running, lastAt: u.lastAt, cost: sumCosts(u.costs) });
  return out;
}

/** Attaches usage to the effective definition of each name (a shadowed definition is not the one that ran). */
export function withUsage(defs: AgentDefinition[], usage: Map<string, DefUsage>): AgentDefinition[] {
  return defs.map((d) => {
    const u = d.shadowedBy ? undefined : usage.get(d.name);
    return u ? { ...d, usage: u } : d.usage ? { ...d, usage: undefined } : d;
  });
}

/** A compact key of the usage map, to tell whether views showing usage need a refresh. */
export function usageKey(usage: Map<string, DefUsage>): string {
  return [...usage]
    .map(([k, u]) => `${k}:${u.count}:${u.running}:${Math.round(u.cost.usd * 100)}:${u.cost.unpricedTokens > 0 ? 1 : 0}`)
    .sort()
    .join('|');
}
