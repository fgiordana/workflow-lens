import type { AgentRef, DefRef, Section, SkillRef, TaskRef, WebviewToHost } from '../shared/protocol';
import type { HealthUi } from '../shared/health';
import type { CodeUi } from '../shared/code';
import { isSessionId } from './sessionFilter';

interface VsApi {
  postMessage(msg: unknown): void;
  getState(): unknown;
  setState(s: unknown): void;
}
declare function acquireVsCodeApi(): VsApi;

const api: VsApi =
  typeof acquireVsCodeApi === 'function'
    ? acquireVsCodeApi()
    : { postMessage: () => {}, getState: () => undefined, setState: () => {} };

export const post = (m: WebviewToHost) => api.postMessage(m);

export interface UiState {
  section: Section;
  runId?: string;
  /** Workflows section: the inspected agent (journal key, or '@<agentId>' for a nested agent). */
  agentKey?: string | null;
  /** Agents section: the inspected agent. */
  agentRef?: AgentRef | null;
  /** Background tasks section: the selected task. */
  task?: TaskRef | null;
  /** Subagents section: the selected definition. */
  def?: DefRef | null;
  /** Skills section: the selected skill. */
  skill?: SkillRef | null;
  filter: 'active' | 'finished' | 'all';
  search: string;
  tab: 'timeline' | 'logs' | 'result';
  inspectorTab: 'activity' | 'prompt' | 'output' | 'files' | 'images' | 'tokens' | 'requests';
  /** Sidebar width in px set by dragging the separator; undefined = the layout default. */
  sidebarWidth?: number;
  /** Sessions section: the selected session (open or recently closed). */
  liveSession?: string | null;
  /** Sessions section: the "Recently closed" group is expanded. */
  closedOpen?: boolean;
  /** Spend section: the range in days, and the chart shown as a table. */
  spendRange?: 7 | 30 | 90;
  spendTable?: boolean;
  /** Health section: tab, scope and selections (validated with healthUiOf when read). */
  health?: HealthUi;
  /** Context section: folder, tab and selection (checked again when read). */
  context?: import('./components/Context').ContextUi;
  /** Workflows section: the run list or the Library, and the Library's selected workflow name. */
  runsView?: 'runs' | 'library';
  libraryName?: string | null;
  /** Workflows section: the two runs being compared (A, B), or none. */
  compare?: [string, string] | null;
  /** Code section: the tab and what is selected in it. */
  code?: CodeUi;
  /** Workflows, Agents and Tasks lists: only this session's items (a session id), or none. */
  sessionFilter?: string | null;
}

const SECTIONS: Section[] = ['runs', 'tasks', 'agents', 'defs', 'skills', 'sessions', 'spend', 'health', 'context', 'code'];

export const loadUiState = (): UiState => {
  const s: UiState = {
    section: 'runs',
    filter: 'all',
    search: '',
    tab: 'timeline',
    inspectorTab: 'activity',
    ...((api.getState() as Partial<UiState>) ?? {}),
  };
  if (!SECTIONS.includes(s.section)) s.section = 'runs';
  if (typeof s.sidebarWidth !== 'number' || !Number.isFinite(s.sidebarWidth) || s.sidebarWidth <= 0) delete s.sidebarWidth;
  if (s.spendRange !== 7 && s.spendRange !== 30 && s.spendRange !== 90) delete s.spendRange;
  if (s.runsView !== 'library') delete s.runsView;
  if (s.compare && !(Array.isArray(s.compare) && s.compare.length === 2 && s.compare.every((x) => typeof x === 'string'))) s.compare = null;
  if (s.code && (typeof s.code !== 'object' || !['prs', 'worktrees', 'storage'].includes(s.code.tab))) delete s.code;
  if (s.sessionFilter !== undefined && s.sessionFilter !== null && !isSessionId(s.sessionFilter)) delete s.sessionFilter;
  return s;
};
export const saveUiState = (s: UiState) => api.setState(s);
