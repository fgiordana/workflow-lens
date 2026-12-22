// A stand-in for the extension host on the preview page: it answers the webview's messages from
// the fixture the way src/host does (state on ready, a section's data while it is shown, details
// on selection, a simulated request lifecycle for Stop), so every section and tab works without
// VS Code. The switch is exhaustive over WebviewToHost: a new message type fails the typecheck
// until the preview handles (or deliberately ignores) it.
import type { AgentDetail, AgentRef, BackgroundTaskView, BridgeInfo, ControlAction, ControlRequestState, HostToWebview, RunView, StandaloneAgentView, WebviewToHost } from '../../src/shared/protocol';
import type { UiState } from '../../src/webview/vscode';
import type { HealthTab } from '../../src/shared/health';
import type { CodeTab } from '../../src/shared/code';
import type { ContextTab, ContextView, SettingsGroup } from '../../src/shared/context';
import type { SpendRange } from '../../src/shared/spend';
import { requestsFor } from './fixtureCore';
import { sessionsView } from './fixtureSections';
import { applyPausePreview, pauseViewOf } from './fixturePause';
import type { PreviewFixture } from './fixture';

/** The page's query string (URLSearchParams in the browser). */
export interface Query {
  get(name: string): string | null;
}

export interface PreviewHostOptions {
  /** Delay of the replies, in ms (the host answers asynchronously; 0 in tests). */
  delay?: number;
  /** Delay between the steps of a simulated Stop request. */
  requestStepMs?: number;
  /** Every message the webview posts (the page logs them to the console). */
  onMessage?: (m: WebviewToHost) => void;
  /** Replaces setTimeout (tests run the timers themselves). */
  schedule?: (fn: () => void, ms: number) => void;
}

export interface PreviewHost {
  /** What acquireVsCodeApi() returns on the page. */
  api: { postMessage(m: unknown): void; getState(): unknown; setState(s: unknown): void };
  /** The simulated control requests (Stop, Resume, …), newest last. */
  requests(): ControlRequestState[];
}

const flat = <T extends { children?: T[] }>(list: T[]): T[] => list.flatMap((a) => [a, ...flat(a.children ?? [])]);
const findRun = (fx: PreviewFixture, q: string | null) => (q ? fx.runs.find((r) => r.runId === q || r.name === q) : undefined);
const HEALTH_TABS: HealthTab[] = ['problems', 'hooks', 'mcp'];
const CODE_TABS: CodeTab[] = ['prs', 'worktrees', 'storage'];

/** The webview's initial UI state from the query string (?section=…, ?run=…, ?sub=…, ?pick=…). */
export function initialUiState(fx: PreviewFixture, q: Query): UiState {
  const defQ = q.get('def');
  const pickDef = defQ ? (fx.defs.find((d) => d.name === defQ && !d.shadowedBy) ?? fx.defs.find((d) => d.name === defQ)) : undefined;
  const skillQ = q.get('skill');
  const pickSkill = skillQ ? (fx.skills.find((x) => x.name === skillQ && !x.shadowedBy) ?? fx.skills.find((x) => x.name === skillQ)) : undefined;
  const taskQ = q.get('task');
  const pickTask = taskQ ? fx.tasks.find((t) => t.id === taskQ || t.description === taskQ) : undefined;
  const agentQ = q.get('sagent');
  const pickAgent = agentQ ? flat(fx.agents).find((a) => a.agentId === agentQ || a.label === agentQ) : undefined;
  const pickRun = findRun(fx, q.get('run')) ?? fx.runs[0];
  const runAgentQ = q.get('agent');
  const pickRunAgent = pickRun && runAgentQ ? pickRun.agents.find((a) => a.key === runAgentQ || a.label === runAgentQ) : undefined;
  const sub = q.get('sub');
  const pick = q.get('pick');
  const state: UiState = {
    section: (q.get('section') as UiState['section']) || (pickTask ? 'tasks' : pickAgent ? 'agents' : pickDef ? 'defs' : pickSkill ? 'skills' : 'runs'),
    def: pickDef ? { id: pickDef.id, source: pickDef.source, name: pickDef.name } : null,
    skill: pickSkill ? { id: pickSkill.id, source: pickSkill.source, name: pickSkill.name } : null,
    task: pickTask ? { sessionId: pickTask.sessionId, taskId: pickTask.id } : null,
    agentRef: pickAgent ? { scope: 'session', sessionId: pickAgent.sessionId, agentId: pickAgent.agentId } : null,
    runId: pickRun?.runId,
    agentKey: pickRunAgent ? pickRunAgent.key : null,
    filter: (q.get('filter') as UiState['filter']) || 'all',
    search: '',
    tab: (q.get('tab') as UiState['tab']) || 'timeline',
    inspectorTab: (q.get('itab') as UiState['inspectorTab']) || 'activity',
  };
  if (q.get('view') === 'library') Object.assign(state, { runsView: 'library', libraryName: q.get('lib') || null });
  const partner = q.get('compare') && pickRun ? (fx.runs.find((r) => r.runId !== pickRun.runId && r.name === pickRun.name) ?? fx.runs.find((r) => r.runId !== pickRun.runId)) : undefined;
  if (partner && pickRun) state.compare = [pickRun.runId, partner.runId];
  switch (state.section) {
    case 'sessions': {
      const all = [...fx.liveSessions.live, ...fx.liveSessions.closed];
      state.liveSession = pick ? (all.find((s) => s.sessionId === pick || s.title === pick)?.sessionId ?? null) : (fx.liveSessions.live[0]?.sessionId ?? null);
      state.closedOpen = q.get('closed') === '1';
      break;
    }
    case 'spend': {
      const r = Number(q.get('range'));
      if (r === 7 || r === 30 || r === 90) state.spendRange = r;
      state.spendTable = q.get('table') === '1';
      break;
    }
    case 'health': {
      const tab = HEALTH_TABS.includes(sub as HealthTab) ? (sub as HealthTab) : 'problems';
      const h = fx.health;
      const id =
        tab === 'problems'
          ? (h.problems.find((g) => g.id === pick || g.title === pick) ?? h.problems[0])?.id
          : tab === 'hooks'
            ? (h.hooks.hooks.find((x) => x.id === pick || x.command === pick || x.event === pick) ?? h.hooks.hooks[0])?.id
            : (h.mcp.servers.find((s) => s.id === pick || s.name === pick) ?? h.mcp.servers[0])?.id;
      state.health = { tab, days: Number(q.get('days')) || 7, all: q.get('all') === '1', [tab === 'problems' ? 'problem' : tab === 'hooks' ? 'hook' : 'server']: id ?? null };
      break;
    }
    case 'context': {
      const tab: ContextTab = sub === 'settings' ? 'settings' : 'memory';
      const folder = fx.context.folders.find((f) => f.name === q.get('folder') || f.path === q.get('folder'))?.path ?? fx.context.folders[0]?.path ?? null;
      const files = folder ? (fx.context.memory[folder]?.files ?? []) : [];
      const file = pick ? files.find((f) => f.id === pick || f.display === pick || f.display.endsWith(`/${pick}`)) : files.find((f) => f.scope === 'project');
      state.context = { folder, tab, file: file?.id ?? null, group: (q.get('group') as SettingsGroup | null) ?? null };
      break;
    }
    case 'code': {
      const tab = CODE_TABS.includes(sub as CodeTab) ? (sub as CodeTab) : 'prs';
      const all = q.get('all') === '1';
      const view = fx.code.prs[all ? 'all' : 'workspace'];
      const session = tab === 'prs' ? (view.sessions.find((s) => s.sessionId === pick || s.title === pick) ?? view.sessions[0])?.sessionId : undefined;
      const worktree = tab === 'worktrees' ? fx.code.worktrees.repos.flatMap((r) => r.worktrees).find((w) => w.id === pick || w.branch === pick || w.path.endsWith(`/${pick}`))?.id : undefined;
      const project = tab === 'storage' ? (fx.code.storage.projects.find((p) => p.slug === pick || p.label === pick) ?? fx.code.storage.projects[0])?.slug : undefined;
      state.code = { tab, all, session: session ?? null, worktree: worktree ?? null, project: project ?? null };
      break;
    }
  }
  return state;
}

/** The bridge state from ?bridge=off|outdated|broken. */
function bridgeOf(q: Query): BridgeInfo {
  const b = q.get('bridge');
  return {
    installed: b !== 'off' && b !== 'broken',
    state: b === 'off' || b === 'outdated' || b === 'broken' ? b : 'installed',
    detail: '.claude/settings.local.json',
    reason: b === 'outdated' ? 'version 0.1.0 is installed; this extension has 0.2.0' : b === 'broken' ? 'the FileChanged hook runs ~/.claude/workflow-lens/bridge/hook.mjs, which does not exist' : undefined,
  };
}

export function createPreviewHost(fx: PreviewFixture, q: Query, post: (m: HostToWebview) => void, opts: PreviewHostOptions = {}): PreviewHost {
  let ui: UiState = initialUiState(fx, q);
  // A copy, as postMessage makes: later changes here (a request's state) do not reach sent messages.
  const send = (m: HostToWebview) => post(structuredClone(m));
  const schedule = opts.schedule ?? ((fn: () => void, ms: number) => void setTimeout(fn, ms));
  const delay = opts.delay ?? 10;
  const reply = (m: HostToWebview) => schedule(() => send(m), delay);
  const runs: RunView[] = fx.runs.map((r) => ({ ...r }));
  const tasks = fx.tasks.map((t) => ({ ...t }));
  const agents = structuredClone(fx.agents);
  const requests: ControlRequestState[] = [];
  // Show / Hide in Explorer flips these (the real host adds or removes a workspace folder).
  const worktreeLinks = structuredClone(fx.worktreeLinks ?? []);
  let watching = false;
  let healthScope = { days: 7, allProjects: false };
  // What the Context and Code sections last asked for (their refresh keeps it, like the host's).
  let contextShown: { folder: string | null; tab: ContextTab } = { folder: null, tab: 'memory' };
  let codeShown: { all: boolean; session?: string | null } = { all: false };
  const now = () => Date.now();
  const bytes = (s: string) => new TextEncoder().encode(s).length;

  // ?request=<state>: a Stop request of the first run in that state (the banner's look).
  const reqState = q.get('request') as ControlRequestState['state'] | null;
  if (reqState && runs[0]) requests.push({ id: 'preview-0', runId: runs[0].runId, action: 'stop', workflowName: runs[0].name, state: reqState, requestedAt: now() - 3_000, updatedAt: now() - 1_000 });
  // ?pause=stopping|waiting-chat|saving|saved|failed|completed: a Pause in progress, or saved progress (the stopped run).
  applyPausePreview(runs, q.get('pause'), now());

  const stateMsg = (): HostToWebview => ({
    type: 'state',
    // Like the real host: logs and result come in runOutput for the selected run only.
    runs: runs.map(({ logs, result, ...r }) => ({ ...r, logs: [], logCount: logs.length, hasResult: result !== undefined })),
    tasks: tasks.map(({ eventLog: _e, ...t }) => t),
    agents,
    sessions: fx.sessions,
    requests: [...requests],
    bridge: bridgeOf(q),
    showCost: q.get('cost') !== 'off',
    now: now(),
    worktreeLinks: [...worktreeLinks],
  });
  const detailOf = (ref: AgentRef): AgentDetail | null => (ref.scope === 'run' ? (fx.details[ref.runId]?.[ref.agentKey] ?? null) : (fx.sessionDetails[`${ref.sessionId}/${ref.agentId}`] ?? null));
  const live = () => sessionsView(fx.liveSessions, watching, now(), q.get('loading') === '1');

  /** A Stop / Resume / Restart request walking queued → delivered → done, then its effect. */
  const simulate = (action: ControlAction, label: string, fields: Partial<ControlRequestState>, effect: () => void) => {
    const step = opts.requestStepMs ?? 900;
    const r: ControlRequestState = { id: `preview-${requests.length + 1}`, runId: '', action, workflowName: label, state: 'queued', requestedAt: now(), updatedAt: now(), ...fields };
    requests.push(r);
    reply(stateMsg());
    schedule(() => {
      Object.assign(r, { state: 'delivered', updatedAt: now() });
      send(stateMsg());
    }, step);
    schedule(() => {
      Object.assign(r, { state: 'done', updatedAt: now() });
      effect();
      send(stateMsg());
    }, 2 * step);
  };

  const contextView = (folder: string | null, tab: ContextTab): ContextView => {
    const c = fx.context;
    const f = c.folders.find((x) => x.path === folder)?.path ?? c.folders[0]?.path ?? null;
    // No folder: the user-level view (keyed ''), like the host's scan without a workspace.
    const memory = c.memory[f ?? ''];
    const settings = c.settings[f ?? ''];
    return { folders: c.folders, folder: f, tab, ...(tab === 'memory' ? (memory ? { memory } : { error: 'Not in the fixture.' }) : settings ? { settings } : { error: 'Not in the fixture.' }) };
  };

  const onMessage = (m: WebviewToHost) => {
    opts.onMessage?.(m);
    switch (m.type) {
      case 'ready':
        reply(stateMsg());
        reply({ type: 'definitions', defs: fx.defs, projectScope: true });
        reply({ type: 'skills', skills: fx.skills, projectScope: true });
        reply({ type: 'liveSessions', view: live() });
        break;
      case 'selectRun': {
        const r = m.runId ? fx.runs.find((x) => x.runId === m.runId) : undefined;
        if (r) reply({ type: 'runOutput', runId: r.runId, logs: r.logs, result: r.result });
        break;
      }
      case 'selectAgent':
        if (m.ref) reply({ type: 'agentDetail', ref: m.ref, detail: detailOf(m.ref) });
        break;
      case 'selectTask': {
        if (!m.sessionId) break;
        const key = `${m.sessionId}/${m.taskId}`;
        const out = fx.outputs[key];
        reply(out ? { type: 'taskOutput', sessionId: m.sessionId, taskId: m.taskId, text: out.text, size: out.size, truncated: out.size > bytes(out.text), mtime: out.mtime, rate: out.rate } : { type: 'taskOutput', sessionId: m.sessionId, taskId: m.taskId, text: '', size: 0, truncated: false, error: 'No output file in the fixture.' });
        const events = fx.taskEvents[key];
        if (events) reply({ type: 'taskEvents', sessionId: m.sessionId, taskId: m.taskId, events, dropped: 0 });
        break;
      }
      case 'loadTaskOutput': {
        const out = fx.outputs[`${m.sessionId}/${m.taskId}`];
        if (m.bytes !== null && out) reply({ type: 'taskOutputFull', sessionId: m.sessionId, taskId: m.taskId, text: out.raw, size: out.size, from: Math.max(0, out.size - bytes(out.raw)), capped: false, maxBytes: 4 * 1024 * 1024 });
        break;
      }
      case 'selectRequests': {
        if (!m.ref) break;
        const d = detailOf(m.ref);
        reply({ type: 'agentRequests', ref: m.ref, view: d ? requestsFor(d) : null });
        break;
      }
      case 'action': {
        const run = runs.find((r) => r.runId === m.runId);
        if (!run) break;
        // Stop (and Pause, which is a stop) settles the run and its unfinished agents, as the store
        // does; Pause then "saves" (a fixture view). Resume and Restart start a new run in the real
        // extension: here only the request is shown.
        const pause = m.action === 'pause';
        if (pause) run.pausing = { state: 'stopping', since: now() };
        simulate(m.action === 'pause' ? 'stop' : m.action, run.name, { runId: run.runId, ...(pause ? { purpose: 'pause' as const } : {}) }, () => {
          if (m.action !== 'stop' && !pause) return;
          const at = now();
          const agentsOf = run.agents.map((a) => (a.status === 'running' || a.status === 'queued' ? { ...a, status: 'stopped' as const, endedAt: a.startedAt ? at : undefined } : a));
          Object.assign(run, { status: 'stopped', endedAt: at, agents: agentsOf } satisfies Partial<RunView>);
          if (!pause) return;
          run.pausing = { state: 'saving', since: at };
          schedule(() => {
            Object.assign(run, { pausing: undefined, interrupted: 1, pause: pauseViewOf(run, now()) });
            send(stateMsg());
          }, opts.requestStepMs ?? 900);
        });
        break;
      }
      case 'pauseOp': {
        // Cancel (only while the stop waits in the chat, as in VS Code), Delete, Set Aside and Restore
        // Set-Aside Files change what the card shows; the others open editors or dialogs in VS Code.
        const run = runs.find((r) => r.runId === m.runId);
        if (!run) break;
        if (m.op === 'cancelPause' && run.pausing?.state === 'waiting-chat') run.pausing = undefined;
        else if (m.op === 'delete') run.pause = undefined;
        else if (m.op === 'setAside' && run.pause) {
          // VS Code asks which files first; the preview sets aside every file of the paused agents.
          const files = [...new Set(run.pause.calls.flatMap((c) => c.files))];
          run.pause = { ...run.pause, setAside: files.length, setAsideList: files };
        } else if (m.op === 'restoreSetAside' && run.pause?.setAside) run.pause = { ...run.pause, setAside: 0, setAsideList: undefined };
        else break;
        reply(stateMsg());
        break;
      }
      case 'stopTask': {
        const t = tasks.find((x) => x.sessionId === m.sessionId && x.id === m.taskId);
        if (!t) break;
        simulate('stop-task', t.description ?? t.id, { sessionId: t.sessionId, taskId: t.id }, () => Object.assign(t, { status: 'killed', endedAt: now(), summary: `Background command "${t.description ?? t.id}" was stopped` } satisfies Partial<BackgroundTaskView>));
        break;
      }
      case 'stopAgent': {
        const a = flat(agents).find((x) => x.sessionId === m.sessionId && x.agentId === m.agentId);
        if (!a) break;
        simulate('stop-task', a.label, { sessionId: a.sessionId, taskId: a.agentId }, () => Object.assign(a, { status: 'stopped', taskStatus: 'killed', endedAt: now() } satisfies Partial<StandaloneAgentView>));
        break;
      }
      case 'watchSessions':
        watching = m.on;
        reply({ type: 'liveSessions', view: live() });
        break;
      case 'watchSpend':
        if (m.range !== null) {
          const view = fx.spend[m.range as SpendRange];
          reply({ type: 'spend', view: q.get('loading') === '1' ? { ...view, loading: true, readBytes: Math.round(view.totalBytes * 0.4) } : view });
        }
        break;
      case 'healthView':
        if (!m.visible) break;
        healthScope = { days: m.days ?? healthScope.days, allProjects: m.allProjects ?? healthScope.allProjects };
        reply({ type: 'health', view: { ...fx.health, ...healthScope, at: now() } });
        break;
      case 'contextView':
        if (!m.visible) break;
        contextShown = { folder: m.folder, tab: m.tab };
        reply({ type: 'context', view: contextView(m.folder, m.tab) });
        if (m.selected) reply({ type: 'contextFile', id: m.selected, content: fx.context.files[m.selected] ?? null });
        break;
      case 'contextAction':
        if (m.action === 'revealEnv') reply({ type: 'contextEnvValue', source: m.source, key: m.key, value: fx.context.env[`${m.source}\0${m.key}`] ?? null });
        else if (m.action === 'refresh') reply({ type: 'context', view: contextView(m.folder ?? contextShown.folder, contextShown.tab) });
        break;
      case 'libraryVisible':
        if (m.visible) reply({ type: 'library', view: fx.library });
        break;
      case 'compareRuns': {
        const a = runs.find((r) => r.runId === m.runId);
        const b = a && (runs.find((r) => r.runId !== a.runId && r.name === a.name) ?? runs.find((r) => r.runId !== a.runId));
        if (a && b) reply({ type: 'compare', runIds: [a.runId, b.runId] });
        break;
      }
      case 'code': {
        const c = fx.code;
        if (m.action === 'view' || m.action === 'refresh') {
          const tab = m.tab;
          if (m.action === 'view') codeShown = { all: !!m.all, session: m.session };
          const { all, session } = codeShown;
          if (tab === 'prs') {
            const v = c.prs[all ? 'all' : 'workspace'];
            reply({ type: 'code', kind: 'prs', view: { ...v, sessions: v.sessions.map((s) => (s.sessionId === session ? { ...s, files: c.files[s.sessionId] ?? [] } : s)) } });
          } else if (tab === 'worktrees') reply({ type: 'code', kind: 'worktrees', view: c.worktrees });
          else if (tab === 'storage') reply({ type: 'code', kind: 'storage', view: c.storage });
        } else if (m.action === 'visiblePrs') {
          const statuses = c.statuses.filter((s) => m.urls.includes(s.url));
          if (statuses.length) reply({ type: 'code', kind: 'status', statuses });
        } else if (m.action === 'cleanupList') {
          reply({ type: 'code', kind: 'cleanup', list: c.cleanup[`${m.slug}:${m.days}`] ?? { slug: m.slug, days: m.days, sessions: [], skipped: { live: 0, recent: 0 } } });
        }
        break;
      }
      case 'worktreeLens': {
        // Show / Hide in Explorer: the toggle's state follows (a folder of the user's own stays). Changes
        // would focus the Worktree Changes view in VS Code: the page only logs it.
        const w = worktreeLinks.find((x) => x.id === m.id);
        if (!w || m.action === 'changes' || w.explorer === 'user') break;
        if (m.action === 'show') w.explorer = 'added';
        else delete w.explorer;
        reply(stateMsg());
        break;
      }
      // Actions that would open an editor, a terminal, a confirmation or the clipboard in VS Code:
      // the page logs them (onMessage) and changes nothing.
      case 'openTaskOutput':
      case 'followTaskOutput':
      case 'openFile':
      case 'openScript':
      case 'openJournal':
      case 'openTranscript':
      case 'revealRun':
      case 'installBridge':
      case 'copy':
      case 'defAction':
      case 'skillAction':
      case 'sessionAction':
      case 'healthAction':
      case 'libraryAction':
      case 'diffRuns':
      case 'killTask': // the real host lists the task's processes and asks first; the preview has none
        break;
      default: {
        const never: never = m;
        void never;
      }
    }
  };

  return {
    api: {
      postMessage: (m: unknown) => onMessage(m as WebviewToHost),
      getState: () => ui,
      setState: (s: unknown) => {
        ui = s as UiState;
      },
    },
    requests: () => requests,
  };
}
