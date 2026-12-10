import type { AgentRef, DefRef, Section, SkillRef, TaskRef, WebviewToHost } from '../shared/protocol';
import type { CodeUi } from '../shared/code';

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
  /** Code section: the tab and what is selected in it. */
  code?: CodeUi;
}

const SECTIONS: Section[] = ['runs', 'tasks', 'agents', 'defs', 'skills', 'code'];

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
  if (s.code && (typeof s.code !== 'object' || !['prs', 'worktrees', 'storage'].includes(s.code.tab))) delete s.code;
  return s;
};
export const saveUiState = (s: UiState) => api.setState(s);
