import { render } from 'preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type {
  AgentDefinition,
  AgentDetail,
  AgentRef,
  BackgroundTaskView,
  BridgeInfo,
  ControlRequestState,
  HostToWebview,
  RequestsView,
  RunOutput,
  RunView,
  Section,
  SessionView,
  SkillDefinition,
  SkillRef,
  StandaloneAgentView,
  TaskRef,
} from '../shared/protocol';
import type { SessionsView } from '../shared/sessions';
import type { SpendView } from '../shared/spend';
import { runAgentRef, sameRef } from '../shared/protocol';
import { findGroup, type LibraryView } from '../shared/library';
import { findDef, usageByAgentType, withUsage } from '../shared/definitions';
import { findSkill, knownSkillNames, skillUsage, withSkillUsage } from '../shared/skills';
import { clampSidebarWidth, inspectorPhase } from './a11y';
import { AgentList } from './components/AgentList';
import type { WindowWorktreeView } from '../shared/windowWorktree';
import type { WorktreeLink } from '../shared/worktreeLens';
import { WorktreeLinks } from './components/WorktreeActions';
import { CodeList, CodeMain, codeTotal, codeUiOf, receiveCode, useCodeStore } from './components/Code';
import { Empty } from './components/common';
import { ShowCost } from './components/Cost';
import { DefinitionList, DefinitionPanel, DefinitionsOverview, defForType } from './components/Definitions';
import { Inspector } from './components/Inspector';
import { RunList, filterRuns } from './components/RunList';
import { RunPanel } from './components/RunPanel';
import { SkillList, SkillPanel, SkillsOverview } from './components/Skills';
import { HealthList, HealthMain, healthUi } from './components/Health';
import { healthBadgeCount, type HealthView } from '../shared/health';
import { ContextList, ContextMain } from './components/Context';
import { SessionsOverview } from './components/Sessions';
import { SidebarHead, SidebarResizer } from './components/Sidebar';
import { TaskList } from './components/TaskList';
import { TaskPanel, type TaskEvents, type TaskOutput, type TaskOutputFull } from './components/TaskPanel';
import { LiveSessionList, LiveSessionPanel, LiveSessionsOverview, findLiveSession } from './components/LiveSessions';
import { SpendPanel, SpendSide } from './components/Spend';
import { CompareView } from './components/CompareView';
import { LibraryList, LibraryOverview, LibraryPanel, RunsViewTabs } from './components/Library';
import { loadUiState, post, saveUiState, type UiState } from './vscode';
import { firstSessionSection, inSession, keepsSessionFilter, sessionFilterInfo, showSessionItems } from './sessionFilter';
import './styles.css';

const isRunActive = (r: RunView) => r.status === 'running' || r.status === 'stalled';

function App() {
  const [runs, setRuns] = useState<RunView[] | null>(null);
  const [tasks, setTasks] = useState<BackgroundTaskView[]>([]);
  const [agents, setAgents] = useState<StandaloneAgentView[]>([]);
  const [sessions, setSessions] = useState<SessionView[]>([]);
  const [requests, setRequests] = useState<ControlRequestState[]>([]);
  const [bridge, setBridge] = useState<BridgeInfo>({ installed: false });
  // The detail / output the host sent last, with the reference it answers (replies can arrive late).
  const [detail, setDetail] = useState<{ ref: AgentRef; detail: AgentDetail | null } | null>(null);
  const [output, setOutput] = useState<TaskOutput | null>(null);
  const [fullOutput, setFullOutput] = useState<TaskOutputFull | null>(null);
  const [taskEvents, setTaskEvents] = useState<TaskEvents | null>(null);
  // The API requests of the inspected agent (Requests tab) and how many rows it asked for.
  const [reqs, setReqs] = useState<{ ref: AgentRef; view: RequestsView | null } | null>(null);
  const [reqLimit, setReqLimit] = useState<{ key: string; limit: number }>({ key: '', limit: 25 });
  const [runOutput, setRunOutput] = useState<RunOutput | null>(null);
  const [defs, setDefs] = useState<AgentDefinition[]>([]);
  // Whether the host has answered: an empty list then means none, not still loading.
  const [defsLoaded, setDefsLoaded] = useState(false);
  const [projectScope, setProjectScope] = useState(false);
  const [skills, setSkills] = useState<SkillDefinition[]>([]);
  const [skillsLoaded, setSkillsLoaded] = useState(false);
  const [health, setHealth] = useState<HealthView | null>(null);
  const [library, setLibrary] = useState<LibraryView | null>(null);
  const [showCost, setShowCost] = useState(true);
  const [windowWorktrees, setWindowWorktrees] = useState<WindowWorktreeView[]>([]);
  const [worktreeLinks, setWorktreeLinks] = useState<WorktreeLink[]>([]);
  const [ui, setUiRaw] = useState<UiState>(loadUiState);
  const code = useCodeStore();
  const appRef = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState(Date.now());
  const [skew, setSkew] = useState(0);
  // Sessions of every project and the all-projects spend (sent by the host apart from `state`).
  const [liveView, setLiveView] = useState<SessionsView | null>(null);
  const [spendView, setSpendView] = useState<SpendView | null>(null);
  const [visible, setVisible] = useState(() => document.visibilityState !== 'hidden');
  // The latest runs, for setUi (a link to a run of another session leaves the session filter).
  const runsRef = useRef<RunView[]>([]);
  runsRef.current = runs ?? [];

  const setUi = useCallback((p: Partial<UiState>) => {
    setUiRaw((u) => {
      const next = { ...u, ...p };
      if (next.sessionFilter && !('sessionFilter' in p) && !keepsSessionFilter(p, next.sessionFilter, runsRef.current)) next.sessionFilter = null;
      saveUiState(next);
      return next;
    });
  }, []);

  // First effect: the listener and 'ready' go out before any selection message.
  useEffect(() => {
    const onMsg = (e: MessageEvent<HostToWebview>) => {
      const m = e.data;
      if (!m || typeof m !== 'object') return;
      if (m.type === 'state') {
        setRuns(m.runs);
        setTasks(m.tasks ?? []);
        setAgents(m.agents ?? []);
        setSessions(m.sessions ?? []);
        setRequests(m.requests);
        setBridge(m.bridge);
        setShowCost(m.showCost !== false);
        setSkew(m.now - Date.now());
        setWindowWorktrees(Array.isArray(m.windowWorktrees) ? m.windowWorktrees : []);
        setWorktreeLinks(Array.isArray(m.worktreeLinks) ? m.worktreeLinks : []);
      } else if (m.type === 'agentDetail') {
        setDetail({ ref: m.ref, detail: m.detail });
      } else if (m.type === 'runOutput') {
        setRunOutput(m);
      } else if (m.type === 'taskOutput') {
        setOutput(m);
      } else if (m.type === 'taskOutputFull') {
        setFullOutput(m);
      } else if (m.type === 'taskEvents') {
        setTaskEvents(m);
      } else if (m.type === 'agentRequests') {
        setReqs({ ref: m.ref, view: m.view });
      } else if (m.type === 'definitions') {
        setDefs(Array.isArray(m.defs) ? m.defs : []);
        setDefsLoaded(true);
        setProjectScope(!!m.projectScope);
      } else if (m.type === 'skills') {
        setSkills(Array.isArray(m.skills) ? m.skills : []);
        setSkillsLoaded(true);
        setProjectScope(!!m.projectScope);
      } else if (m.type === 'health') {
        setHealth(m.view ?? null);
      } else if (m.type === 'select') {
        const section: Section = m.section ?? (m.task ? 'tasks' : m.ref ? 'agents' : m.def ? 'defs' : m.skill ? 'skills' : 'runs');
        if (section === 'defs') setUi({ section, def: m.def ?? null });
        else if (section === 'skills') setUi({ section, skill: m.skill ?? null });
        else if (section === 'tasks') setUi({ section, ...(m.task ? { task: m.task } : {}) });
        else if (section === 'agents') setUi({ section, ...(m.ref ? { agentRef: m.ref } : {}) });
        else if (m.runId) setUi({ section, runId: m.runId, agentKey: m.agentKey ?? null, tab: 'timeline', runsView: 'runs', compare: null });
        else setUi({ section });
      } else if (m.type === 'liveSessions') {
        setLiveView(m.view && Array.isArray(m.view.live) ? m.view : null);
      } else if (m.type === 'spend') {
        setSpendView(m.view && Array.isArray(m.view.days) ? m.view : null);
      } else if (m.type === 'selectSession') {
        if (typeof m.sessionId === 'string') setUi({ section: 'sessions', liveSession: m.sessionId });
      } else if (m.type === 'library') {
        setLibrary(m.view && Array.isArray(m.view.groups) ? m.view : null);
      } else if (m.type === 'compare') {
        if (Array.isArray(m.runIds) && m.runIds.length === 2) setUi({ section: 'runs', runsView: 'runs', compare: [m.runIds[0], m.runIds[1]], agentKey: null });
      } else if (m.type === 'code') {
        receiveCode(m);
      }
    };
    window.addEventListener('message', onMsg);
    post({ type: 'ready' });
    return () => window.removeEventListener('message', onMsg);
  }, [setUi]);

  // The host reads closed sessions and the all-projects spend only while their section is shown.
  useEffect(() => {
    const onVis = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);
  const watchSessions = visible && ui.section === 'sessions';
  useEffect(() => post({ type: 'watchSessions', on: watchSessions }), [watchSessions]);
  const spendRange = visible && ui.section === 'spend' ? (ui.spendRange ?? 30) : null;
  useEffect(() => post({ type: 'watchSpend', range: spendRange }), [spendRange]);

  // Live clock (only matters while something runs).
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  // What the host should send: the inspected agent and the selected task of the current section.
  const visibleRuns = runs ? filterRuns(runs, ui) : [];
  // With a session filter, only that session's runs can be the shown one.
  const runPool = runs ? runs.filter((r) => inSession(ui.sessionFilter, r.sessionId)) : [];
  const run = runs ? (runPool.find((r) => r.runId === ui.runId) ?? visibleRuns[0] ?? runPool[0]) : undefined;
  const inspectingRun = ui.section === 'runs' && !!run && !!ui.agentKey && run.runId === ui.runId;
  // The shown run's logs and result are not in `state`: the host sends them for this run only.
  const shownRunId = ui.section === 'runs' ? (run?.runId ?? null) : null;
  useEffect(() => post({ type: 'selectRun', runId: shownRunId }), [shownRunId]);
  const wanted: AgentRef | null = inspectingRun && run && ui.agentKey ? runAgentRef(run, ui.agentKey) : ui.section === 'agents' ? (ui.agentRef ?? null) : null;
  const wantedKey = JSON.stringify(wanted);
  useEffect(() => post({ type: 'selectAgent', ref: wanted }), [wantedKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // When the wanted agent was asked for (the host may never answer, e.g. for a stale reference).
  const asked = useRef({ key: '', at: 0 });
  if (asked.current.key !== wantedKey) asked.current = { key: wantedKey, at: Date.now() };
  const wantedTask: TaskRef | null = ui.section === 'tasks' ? (ui.task ?? null) : null;
  const taskKey = JSON.stringify(wantedTask);
  useEffect(() => post(wantedTask ? { type: 'selectTask', ...wantedTask } : { type: 'selectTask', sessionId: null }), [taskKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // The Requests tab reads the agent's transcript on demand: the host only does so while the tab is open.
  const wantRequests = ui.inspectorTab === 'requests' && wanted ? wanted : null;
  const limit = reqLimit.key === wantedKey ? reqLimit.limit : 25;
  useEffect(() => post({ type: 'selectRequests', ref: wantRequests, limit }), [wantRequests ? wantedKey : '', limit]); // eslint-disable-line react-hooks/exhaustive-deps

  // The host scans workflow scripts only while the Library is shown.
  const libraryShown = ui.section === 'runs' && ui.runsView === 'library';
  useEffect(() => post({ type: 'libraryVisible', visible: libraryShown }), [libraryShown]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (ui.section === 'runs' && ui.compare && ui.runsView !== 'library') setUi({ compare: null });
      else if (ui.section === 'runs' && ui.agentKey) setUi({ agentKey: null });
      else if (ui.section === 'agents' && ui.agentRef) setUi({ agentRef: null });
      else if (ui.section === 'tasks' && ui.task) setUi({ task: null });
      else if (ui.section === 'defs' && ui.def) setUi({ def: null });
      else if (ui.section === 'skills' && ui.skill) setUi({ skill: null });
      else if (ui.section === 'sessions' && ui.liveSession) setUi({ liveSession: null });
      else if ((ui.section === 'agents' || ui.section === 'tasks' || (ui.section === 'runs' && ui.runsView !== 'library')) && ui.sessionFilter) setUi({ sessionFilter: null });
      else if (ui.section === 'health') {
        const h = healthUi(ui);
        const key = h.tab === 'problems' ? 'problem' : h.tab === 'hooks' ? 'hook' : 'server';
        if (h[key]) setUi({ health: { ...h, [key]: null } });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [ui.section, ui.agentKey, ui.agentRef, ui.task, ui.def, ui.skill, ui.liveSession, ui.health, ui.compare, ui.runsView, ui.sessionFilter, setUi]);

  // Subagent usage comes from the agents in `state`, so the definitions message stays rare.
  const usage = useMemo(() => usageByAgentType(agents, runs ?? []), [agents, runs]);
  const defsU = useMemo(() => withUsage(defs, usage), [defs, usage]);
  // Skill usage too: from the skill loads of the sessions and agents in `state`.
  const sUsage = useMemo(() => skillUsage(runs ?? [], agents, sessions, knownSkillNames(skills)), [runs, agents, sessions, skills]);
  const skillsU = useMemo(() => withSkillUsage(skills, sUsage), [skills, sUsage]);

  if (!runs) return <Empty icon="loading~spin" title="Loading…" />;

  const clock = now + skew;
  const shown = detail && sameRef(detail.ref, wanted) ? detail : null;
  const phase = inspectorPhase(shown, Date.now() - asked.current.at);
  const running: Record<Section, number> = {
    runs: runs.filter(isRunActive).length,
    tasks: tasks.filter((t) => t.status === 'running').length,
    agents: agents.filter((a) => a.status === 'running').length,
    defs: 0,
    skills: 0,
    // The Sessions badge counts sessions waiting for you.
    sessions: liveView?.waitingCount ?? 0,
    spend: 0,
    health: healthBadgeCount(health),
    context: 0,
    code: 0,
  };
  const total: Record<Section, number> = {
    runs: runs.length,
    tasks: tasks.length,
    agents: agents.length,
    defs: defs.length,
    skills: skills.length,
    sessions: liveView?.live.length ?? 0,
    spend: 0,
    health: health?.totals.groups ?? 0,
    context: 0,
    code: codeTotal(code),
  };
  const showSkill = (skill: SkillRef) => setUi({ section: 'skills', skill });
  // The session filter of the Workflows, Agents and Tasks lists, and the session pull requests (chips).
  const sessionFilter = sessionFilterInfo(ui.sessionFilter, { sessions, runs, agents, tasks, titles: (id) => findLiveSession(liveView, id)?.title });
  const prsBySession = new Map(sessions.map((s) => [s.sessionId, s.prs]));
  const prsOf = (id: string) => prsBySession.get(id);
  // A session's worktree: its row in the Code section's Worktrees tab (the id comes from the host's own scan).
  const showWorktree = (id: string) => setUi({ section: 'code', code: { ...codeUiOf(ui), tab: 'worktrees', worktree: id } });
  const sessionItems = (id: string) => {
    const sec = firstSessionSection(id, { runs, agents, tasks });
    return sec ? () => setUi(showSessionItems(sec, id, runs)) : undefined;
  };
  const showType = (type: string) => {
    const def = defForType(defs, type);
    if (def) setUi({ section: 'defs', def });
  };
  const inspector = (full: boolean, onClose: () => void) => (
    <Inspector
      detail={phase === 'ready' ? (shown?.detail ?? null) : null}
      loading={phase === 'loading'}
      now={clock}
      tab={ui.inspectorTab}
      onTab={(t) => setUi({ inspectorTab: t })}
      onClose={onClose}
      full={full}
      onAgentType={defForType(defs, shown?.detail?.agentType) ? showType : undefined}
      requests={reqs && sameRef(reqs.ref, wanted) ? reqs : undefined}
      onMoreRequests={() => setReqLimit({ key: wantedKey, limit: Math.min(400, limit + 25) })}
      skills={skills}
      onSkill={showSkill}
      stopRequests={requests}
    />
  );

  let list;
  let main;
  if (ui.section === 'skills') {
    const skill = findSkill(skillsU, ui.skill);
    list = <SkillList skills={skillsU} loaded={skillsLoaded} ui={ui} onUi={setUi} onSelect={(r) => setUi({ skill: r })} />;
    main = skill ? (
      <SkillPanel
        skill={skill}
        skills={skillsU}
        now={clock}
        onSelect={(r) => setUi({ skill: r })}
        onRun={(runId, agentKey) => setUi({ section: 'runs', runId, agentKey: agentKey ?? null, tab: 'timeline', runsView: 'runs', compare: null })}
        onAgent={(ref) => setUi({ section: 'agents', agentRef: ref })}
        onBack={() => setUi({ skill: null })}
      />
    ) : (
      <SkillsOverview skills={skillsU} loaded={skillsLoaded} projectScope={projectScope} onSelect={(r) => setUi({ skill: r })} />
    );
  } else if (ui.section === 'defs') {
    const def = findDef(defsU, ui.def);
    list = <DefinitionList defs={defsU} loaded={defsLoaded} ui={ui} onUi={setUi} onSelect={(r) => setUi({ def: r })} />;
    main = def ? (
      <DefinitionPanel
        def={def}
        defs={defsU}
        agents={agents}
        now={clock}
        onSelect={(r) => setUi({ def: r })}
        onAgent={(ref) => setUi({ section: 'agents', agentRef: ref })}
        onBack={() => setUi({ def: null })}
      />
    ) : (
      <DefinitionsOverview defs={defsU} loaded={defsLoaded} projectScope={projectScope} onSelect={(r) => setUi({ def: r })} />
    );
  } else if (ui.section === 'tasks') {
    const task = ui.task ? tasks.find((t) => t.sessionId === ui.task!.sessionId && t.id === ui.task!.taskId) : undefined;
    list = <TaskList tasks={tasks} sessions={sessions} ui={ui} now={clock} onUi={setUi} onSelect={(t) => setUi({ task: t })} sessionFilter={sessionFilter} />;
    main = task ? (
      <TaskPanel
        task={task}
        output={output}
        full={fullOutput}
        events={taskEvents}
        session={sessions.find((s) => s.sessionId === task.sessionId)}
        now={clock}
        onAgent={(ref) => setUi({ section: 'agents', agentRef: ref, inspectorTab: 'activity' })}
        requests={requests}
      />
    ) : tasks.length ? (
      <SessionsOverview sessions={sessions} now={clock} hint="Select a background task to see its command and output." />
    ) : (
      <Empty icon="terminal" title="No background tasks yet">
        Shell commands Claude runs in the background, and its Monitors, appear here.
      </Empty>
    );
  } else if (ui.section === 'agents') {
    list = <AgentList agents={agents} sessions={sessions} ui={ui} now={clock} onUi={setUi} onSelect={(ref) => setUi({ agentRef: ref })} sessionFilter={sessionFilter} />;
    main = ui.agentRef ? (
      inspector(true, () => setUi({ agentRef: null }))
    ) : agents.length ? (
      <SessionsOverview sessions={sessions} now={clock} hint="Select an agent to inspect its activity, prompt, output, files and cost." />
    ) : (
      <Empty icon="organization" title="No agents yet">
        Agents Claude starts with the Agent tool (outside workflows) appear here, foreground and background.
      </Empty>
    );
  } else if (ui.section === 'sessions') {
    const sel = findLiveSession(liveView, ui.liveSession);
    list = <LiveSessionList view={liveView} ui={ui} now={clock} onUi={setUi} onSelect={(id) => setUi({ liveSession: id })} prsOf={prsOf} onWorktree={showWorktree} />;
    main = sel ? (
      <LiveSessionPanel
        session={sel}
        now={clock}
        costLoading={!!liveView?.costLoading}
        runs={runs}
        agents={agents}
        tasks={tasks}
        onBack={() => setUi({ liveSession: null })}
        onRun={(runId) => setUi({ section: 'runs', runId, agentKey: null, tab: 'timeline', runsView: 'runs', compare: null })}
        onAgent={(ref) => setUi({ section: 'agents', agentRef: ref })}
        onTask={(task) => setUi({ section: 'tasks', task })}
        prs={prsOf(sel.sessionId)}
        onShow={(sec) => setUi(showSessionItems(sec, sel.sessionId, runs))}
        onWorktree={showWorktree}
      />
    ) : (
      <LiveSessionsOverview
        view={liveView}
        now={clock}
        ui={ui}
        onUi={setUi}
        onSelect={(id) => setUi({ liveSession: id })}
        missing={!!ui.liveSession && !!liveView?.closed}
        prsOf={prsOf}
        onWorktree={showWorktree}
      />
    );
  } else if (ui.section === 'spend') {
    list = <SpendSide view={spendView} ui={ui} onUi={setUi} />;
    main = (
      <SpendPanel
        view={spendView}
        ui={ui}
        onUi={setUi}
        onSession={(id) => setUi({ section: 'sessions', liveSession: id })}
        knownRun={(id) => runs.some((r) => r.runId === id)}
        onRun={(runId) => setUi({ section: 'runs', runId, agentKey: null, tab: 'timeline', runsView: 'runs', compare: null })}
        sessionItems={sessionItems}
      />
    );
  } else if (ui.section === 'health') {
    list = <HealthList view={health} ui={ui} onUi={setUi} now={clock} />;
    main = <HealthMain view={health} ui={ui} onUi={setUi} now={clock} />;
  } else if (ui.section === 'context') {
    list = <ContextList ui={ui} onUi={setUi} />;
    main = <ContextMain ui={ui} onUi={setUi} />;
  } else if (ui.section === 'code') {
    list = <CodeList ui={ui} onUi={setUi} now={clock} />;
    main = (
      <CodeMain
        ui={ui}
        onUi={setUi}
        now={clock}
        runs={runs}
        agents={agents}
        sessions={sessions}
        onRun={(runId, agentKey) => setUi({ section: 'runs', runId, agentKey: agentKey ?? null, tab: 'timeline', runsView: 'runs', compare: null })}
        onAgent={(ref) => setUi({ section: 'agents', agentRef: ref })}
        onSession={(id) => setUi({ section: 'sessions', liveSession: id })}
      />
    );
  } else if (ui.runsView === 'library') {
    // Block 5: the Library (saved workflows and run scripts by workflow name).
    const group = findGroup(library, ui.libraryName);
    list = (
      <>
        <RunsViewTabs view="library" onView={(v) => setUi({ runsView: v })} />
        <LibraryList view={library} ui={ui} now={clock} onUi={setUi} onSelect={(name) => setUi({ libraryName: name })} />
      </>
    );
    main = group ? (
      <LibraryPanel
        group={group}
        requests={requests}
        runs={runs}
        now={clock}
        onRun={(runId) => setUi({ runsView: 'runs', runId, agentKey: null, compare: null, tab: 'timeline' })}
        onBack={() => setUi({ libraryName: null })}
      />
    ) : (
      <LibraryOverview view={library} />
    );
  } else if (ui.compare && runs.some((r) => r.runId === ui.compare![0]) && runs.some((r) => r.runId === ui.compare![1])) {
    // Block 5: two runs compared (Compare with…, or Ctrl/Cmd+click in the run list).
    const [ida, idb] = ui.compare;
    list = (
      <>
        <RunsViewTabs view="runs" onView={(v) => setUi({ runsView: v })} />
        <RunList runs={runs} ui={{ ...ui, runId: ida }} now={clock} onUi={setUi} onSelect={(id) => setUi({ runId: id, agentKey: null, compare: null })} compare={idb} onCompare={(id) => id !== ida && setUi({ compare: [ida, id] })} sessionFilter={sessionFilter} />
      </>
    );
    main = (
      <CompareView
        a={runs.find((r) => r.runId === ida)!}
        b={runs.find((r) => r.runId === idb)!}
        now={clock}
        onClose={() => setUi({ compare: null })}
        onSwap={() => setUi({ compare: [idb, ida], runId: idb })}
        onRun={(runId) => setUi({ runId, agentKey: null, compare: null, tab: 'timeline' })}
      />
    );
  } else {
    list = (
      <>
        <RunsViewTabs view="runs" onView={(v) => setUi({ runsView: v })} />
        <RunList
          runs={runs}
          ui={{ ...ui, runId: run?.runId }}
          now={clock}
          onUi={setUi}
          onSelect={(id) => setUi({ runId: id, agentKey: null, compare: null })}
          onCompare={(id) => run && id !== run.runId && setUi({ runId: run.runId, compare: [run.runId, id], agentKey: null })}
          sessionFilter={sessionFilter}
        />
      </>
    );
    main = run ? (
      <>
        <RunPanel
          run={run}
          now={clock}
          ui={ui}
          requests={requests}
          bridge={bridge}
          onUi={setUi}
          onSelectAgent={(key) => setUi({ runId: run.runId, agentKey: key })}
          output={runOutput?.runId === run.runId ? runOutput : null}
          skills={skills}
          onSkill={showSkill}
        />
        {inspectingRun && inspector(false, () => setUi({ agentKey: null }))}
      </>
    ) : sessionFilter ? (
      <Empty icon="type-hierarchy" title={`No workflows in ${sessionFilter.title}`}>
        The list is filtered to one session (clear the filter at the top of the list, or press Esc).
      </Empty>
    ) : (
      <Empty icon="type-hierarchy" title="No workflows yet">
        Runs appear here as soon as Claude starts a workflow in this workspace.
      </Empty>
    );
  }

  return (
    <ShowCost.Provider value={showCost}>
      <WorktreeLinks.Provider value={worktreeLinks}>
        <div
          ref={appRef}
          class={`app section-${ui.section} ${inspectingRun ? 'inspecting' : ''}`}
          style={ui.sidebarWidth ? { '--sidebar-w': `${clampSidebarWidth(ui.sidebarWidth, window.innerWidth)}px` } : undefined}
        >
          <aside class="sidebar" aria-label="Workflow Lens">
            <SidebarHead section={ui.section} running={running} total={total} onSection={(s) => setUi({ section: s })} worktrees={windowWorktrees} />
            {list}
            <SidebarResizer appRef={appRef} width={ui.sidebarWidth} onWidth={(w) => setUi({ sidebarWidth: w })} />
          </aside>
          <main class="main">{main}</main>
        </div>
      </WorktreeLinks.Provider>
    </ShowCost.Provider>
  );
}

render(<App />, document.getElementById('app')!);
