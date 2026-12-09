import type { WebviewToHost } from '../shared/protocol';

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
  runId?: string;
  agentKey?: string | null;
  filter: 'active' | 'finished' | 'all';
  search: string;
  tab: 'timeline' | 'logs' | 'result';
  inspectorTab: 'activity' | 'prompt' | 'output' | 'files' | 'images' | 'tokens';
}

export const loadUiState = (): UiState => ({
  filter: 'all',
  search: '',
  tab: 'timeline',
  inspectorTab: 'activity',
  ...((api.getState() as Partial<UiState>) ?? {}),
});
export const saveUiState = (s: UiState) => api.setState(s);
