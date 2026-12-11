// The session filter of the Workflows, Agents and Tasks lists: one session id in the UI state,
// set from a session's detail ("Show workflows / agents / tasks of this session") or a Spend row.
// Pure helpers (no Preact), shared by the lists, main.tsx and the tests.
import type { AgentRef, BackgroundTaskView, RunView, SessionView, StandaloneAgentView, TaskRef } from '../shared/protocol';

const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A Claude Code session id (a lowercase UUID). */
export const isSessionId = (x: unknown): x is string => typeof x === 'string' && SESSION_ID_RE.test(x);

/** The item belongs to the filtered session, or no session filter is set. */
export const inSession = (filter: string | null | undefined, sessionId: string): boolean => !filter || filter === sessionId;

export type FilteredSection = 'runs' | 'agents' | 'tasks';

/** What the lists show about the filter: the session's title, and whether the dashboard knows it at all. */
export interface SessionFilterInfo {
  id: string;
  title: string;
  /** The session is tracked (or has workflows, agents or tasks here): false explains an empty list differently. */
  known: boolean;
}

export function sessionFilterInfo(
  id: string | null | undefined,
  data: { sessions: SessionView[]; runs: RunView[]; agents: StandaloneAgentView[]; tasks: BackgroundTaskView[]; titles?: (id: string) => string | undefined },
): SessionFilterInfo | null {
  if (!isSessionId(id)) return null;
  const s = data.sessions.find((x) => x.sessionId === id);
  const known = !!s || data.runs.some((r) => r.sessionId === id) || data.agents.some((a) => a.sessionId === id) || data.tasks.some((t) => t.sessionId === id);
  return { id, title: s?.title || data.titles?.(id) || `Session ${id.slice(0, 8)}`, known };
}

/** How many workflows, agents and tasks of a session the dashboard has. */
export function sessionItemCounts(id: string, data: { runs: RunView[]; agents: StandaloneAgentView[]; tasks: BackgroundTaskView[] }): Record<FilteredSection, number> {
  return {
    runs: data.runs.filter((r) => r.sessionId === id).length,
    agents: data.agents.filter((a) => a.sessionId === id).length,
    tasks: data.tasks.filter((t) => t.sessionId === id).length,
  };
}

/**
 * The UI state change that shows a section filtered to a session: every item of it (the status
 * filter and the search are cleared), the session's most recent workflow selected.
 */
export function showSessionItems(section: FilteredSection, id: string, runs: RunView[]) {
  // A comparison of runs of another session would show under the filter later (in any section).
  const base = { section, sessionFilter: id, filter: 'all' as const, search: '', compare: null };
  if (section === 'runs') {
    const run = runs.find((r) => r.sessionId === id);
    return { ...base, runsView: 'runs' as const, agentKey: null, ...(run ? { runId: run.runId } : {}) };
  }
  if (section === 'agents') return { ...base, agentRef: null };
  return { ...base, task: null };
}

/** The first section with something of the session in it (workflows, then agents, then tasks), if any. */
export function firstSessionSection(id: string, data: { runs: RunView[]; agents: StandaloneAgentView[]; tasks: BackgroundTaskView[] }): FilteredSection | undefined {
  const n = sessionItemCounts(id, data);
  return n.runs ? 'runs' : n.agents ? 'agents' : n.tasks ? 'tasks' : undefined;
}

/**
 * Whether a UI change keeps the session filter: showing a given run, agent or task of another
 * session (a link from another section, the tree views, Compare with…) leaves it, so what was
 * asked for is listed and shown.
 */
export function keepsSessionFilter(
  p: { runId?: string; agentRef?: AgentRef | null; task?: TaskRef | null; compare?: [string, string] | null },
  filter: string,
  runs: Pick<RunView, 'runId' | 'sessionId'>[],
): boolean {
  const other = (sessionId: string | undefined) => sessionId !== undefined && sessionId !== filter;
  const runSession = (id: string) => runs.find((r) => r.runId === id)?.sessionId;
  if (p.runId && other(runSession(p.runId))) return false;
  if (p.agentRef && other(p.agentRef.scope === 'session' ? p.agentRef.sessionId : runSession(p.agentRef.runId))) return false;
  if (p.task && other(p.task.sessionId)) return false;
  if (p.compare && p.compare.some((id) => other(runSession(id)))) return false;
  return true;
}
