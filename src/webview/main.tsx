import { render } from 'preact';
import { useCallback, useEffect, useState } from 'preact/hooks';
import type { AgentDetail, BridgeInfo, ControlRequestState, HostToWebview, RunView } from '../shared/protocol';
import { Empty } from './components/common';
import { ShowCost } from './components/Cost';
import { Inspector } from './components/Inspector';
import { RunList, filterRuns } from './components/RunList';
import { RunPanel } from './components/RunPanel';
import { loadUiState, post, saveUiState, type UiState } from './vscode';
import './styles.css';

function App() {
  const [runs, setRuns] = useState<RunView[] | null>(null);
  const [requests, setRequests] = useState<ControlRequestState[]>([]);
  const [bridge, setBridge] = useState<BridgeInfo>({ installed: false });
  const [detail, setDetail] = useState<AgentDetail | null>(null);
  const [showCost, setShowCost] = useState(true);
  const [ui, setUiRaw] = useState<UiState>(loadUiState);
  const [now, setNow] = useState(Date.now());
  const [skew, setSkew] = useState(0);

  const setUi = useCallback((p: Partial<UiState>) => {
    setUiRaw((u) => {
      const next = { ...u, ...p };
      saveUiState(next);
      return next;
    });
  }, []);

  const selectAgent = useCallback(
    (runId: string | undefined, agentKey: string | null) => {
      setUi({ runId, agentKey });
      setDetail(null);
      if (runId) post({ type: 'selectAgent', ref: agentKey ? { scope: 'run', runId, agentKey } : null });
    },
    [setUi],
  );

  useEffect(() => {
    const onMsg = (e: MessageEvent<HostToWebview>) => {
      const m = e.data;
      if (!m || typeof m !== 'object') return;
      if (m.type === 'state') {
        setRuns(m.runs);
        setRequests(m.requests);
        setBridge(m.bridge);
        setShowCost(m.showCost !== false);
        setSkew(m.now - Date.now());
      } else if (m.type === 'agentDetail') {
        setDetail(m.detail);
      } else if (m.type === 'select') {
        setUi({ runId: m.runId, agentKey: m.agentKey ?? null, tab: 'timeline' });
        setDetail(null);
        if (m.agentKey) post({ type: 'selectAgent', ref: { scope: 'run', runId: m.runId, agentKey: m.agentKey } });
      }
    };
    window.addEventListener('message', onMsg);
    post({ type: 'ready' });
    const ui0 = loadUiState();
    if (ui0.runId && ui0.agentKey) post({ type: 'selectAgent', ref: { scope: 'run', runId: ui0.runId, agentKey: ui0.agentKey } });
    return () => window.removeEventListener('message', onMsg);
  }, [setUi]);

  // Live clock (only matters while something runs).
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && ui.agentKey) selectAgent(ui.runId, null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [ui.agentKey, ui.runId, selectAgent]);

  if (!runs) return <Empty icon="loading~spin" title="Loading workflows…" />;
  if (!runs.length) {
    return (
      <Empty icon="type-hierarchy" title="No workflows yet">
        Runs appear here as soon as Claude starts a workflow in this workspace.
      </Empty>
    );
  }

  const clock = now + skew;
  const visible = filterRuns(runs, ui);
  const run = runs.find((r) => r.runId === ui.runId) ?? visible[0] ?? runs[0];
  const inspecting = !!ui.agentKey && run.runId === ui.runId;

  return (
    <ShowCost.Provider value={showCost}>
      <div class={`app ${inspecting ? 'inspecting' : ''}`}>
        <RunList runs={runs} ui={{ ...ui, runId: run.runId }} now={clock} onUi={setUi} onSelect={(id) => selectAgent(id, null)} />
        <main class="main">
          <RunPanel
            run={run}
            now={clock}
            ui={ui}
            requests={requests}
            bridge={bridge}
            onUi={setUi}
            onSelectAgent={(key) => selectAgent(run.runId, key)}
          />
          {inspecting && (
            <Inspector
              detail={detail && detail.key === ui.agentKey ? detail : null}
              loading={!detail || detail.key !== ui.agentKey}
              now={clock}
              tab={ui.inspectorTab}
              onTab={(t) => setUi({ inspectorTab: t })}
              onClose={() => selectAgent(run.runId, null)}
            />
          )}
        </main>
      </div>
    </ShowCost.Provider>
  );
}

render(<App />, document.getElementById('app')!);
