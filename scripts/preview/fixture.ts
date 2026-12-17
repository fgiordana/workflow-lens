// The preview page's fixture (preview/fixture.json): everything the host would send, typed with
// the protocol's own types so a protocol change that the fixture no longer matches fails the
// typecheck. `buildFixture` invents it all (no data from this machine); `emptyFixture` is the
// same shape with nothing in it (the empty states).
import type { AgentDefinition, AgentDetail, BackgroundTaskView, RunView, SessionView, SkillDefinition, StandaloneAgentView, TaskEvent } from '../../src/shared/protocol';
import type { LiveSessionView } from '../../src/shared/sessions';
import type { SpendRange, SpendView } from '../../src/shared/spend';
import type { HealthView } from '../../src/shared/health';
import type { LibraryView } from '../../src/shared/library';
import type { WorktreesView } from '../../src/shared/code';
import type { WorktreeLink } from '../../src/shared/worktreeLens';
import { type TaskOutputFixture, buildCore } from './fixtureCore';
import { type CodeFixture, type ContextFixture, buildCode, buildContext, buildHealth, buildLiveSessions, buildSpend } from './fixtureSections';
import { clock } from './util';

export const FIXTURE_VERSION = 2;

export interface PreviewFixture {
  version: number;
  /** "Now" for the page (Date.now is frozen there). */
  generatedAt: number;
  /** Invented data (false: the opt-in --real export of one project's runs). */
  synthetic: boolean;
  /** Runs with their logs and result; the preview host strips them from `state` like the real one. */
  runs: RunView[];
  tasks: BackgroundTaskView[];
  agents: StandaloneAgentView[];
  sessions: SessionView[];
  /** runId → journal key → detail. */
  details: Record<string, Record<string, AgentDetail>>;
  /** `${sessionId}/${agentId}` → detail. */
  sessionDetails: Record<string, AgentDetail>;
  /** `${sessionId}/${taskId}` → output and Monitor events. */
  outputs: Record<string, TaskOutputFixture>;
  taskEvents: Record<string, TaskEvent[]>;
  defs: AgentDefinition[];
  skills: SkillDefinition[];
  library: LibraryView;
  liveSessions: { live: LiveSessionView[]; closed: LiveSessionView[] };
  spend: Record<SpendRange, SpendView>;
  health: HealthView;
  context: ContextFixture;
  code: CodeFixture;
  /** The worktrees the dashboard links to (Changes, Show / Hide in Explorer), as the host lists them in `state`. */
  worktreeLinks: WorktreeLink[];
}

/** The dashboard's worktree links for the Worktrees tab's worktrees: the main checkouts are this window's folders, one Claude worktree was added to the Explorer. */
export function worktreeLinksOf(v: WorktreesView): WorktreeLink[] {
  return v.repos.flatMap((r) =>
    r.worktrees
      .filter((w) => !w.bare)
      .map((w): WorktreeLink => ({
        id: w.id,
        repo: r.repo,
        path: w.path,
        name: w.path.split('/').pop() ?? w.path,
        ...(w.branch ? { branch: w.branch } : w.head ? { head: w.head.slice(0, 12) } : {}),
        main: w.main,
        ...(w.runId ? { runId: w.runId } : {}),
        ...(w.prunable ? { prunable: true } : {}),
        ...(w.main ? { explorer: 'user' as const } : w.branch === 'fix/checkout-flake' ? { explorer: 'added' as const } : {}),
      })),
  );
}

/** The synthetic fixture, as of `now` (default: the current time rounded down to the minute). */
export function buildFixture(now = Math.floor(Date.now() / 60_000) * 60_000): PreviewFixture {
  const t = clock(now);
  const core = buildCore(t);
  const code = buildCode(t, core.runs, core.agents);
  return {
    version: FIXTURE_VERSION,
    generatedAt: now,
    synthetic: true,
    ...core,
    liveSessions: buildLiveSessions(t),
    spend: buildSpend(t, core.runs),
    health: buildHealth(t),
    context: buildContext(t),
    code,
    worktreeLinks: worktreeLinksOf(code.worktrees),
  };
}

/** Every part present and empty: the sections' empty states. */
export function emptyFixture(now = Date.now()): PreviewFixture {
  const spend = (range: SpendRange): SpendView => ({
    range,
    days: [],
    total: { usd: 0, unpricedTokens: 0, tokens: 0 },
    today: 0,
    week: 0,
    month: 0,
    avg7: 0,
    avg30: 0,
    byProject: [],
    byModel: [],
    byKind: [],
    topRuns: [],
    topSessions: [],
    budgets: [],
    loading: false,
    readBytes: 0,
    totalBytes: 0,
    files: 0,
    now,
  });
  return {
    version: FIXTURE_VERSION,
    generatedAt: now,
    synthetic: true,
    runs: [],
    tasks: [],
    agents: [],
    sessions: [],
    details: {},
    sessionDetails: {},
    outputs: {},
    taskEvents: {},
    defs: [],
    skills: [],
    library: { groups: [], folders: ['.claude/workflows', '~/.claude/workflows'] },
    liveSessions: { live: [], closed: [] },
    spend: { 7: spend(7), 30: spend(30), 90: spend(90) },
    health: {
      days: 7,
      allProjects: false,
      projects: [],
      progress: { files: 0, bytesTotal: 0, bytesDone: 0, loading: false },
      problems: [],
      totals: { occurrences: 0, groups: 0, sessions: 0, last24h: 0 },
      hooks: { hooks: [], unmatched: [], sources: [] },
      mcp: { servers: [], sources: [] },
      workspace: false,
      at: now,
    },
    // No workspace folder: the host still reads the user-level files (none here).
    context: {
      folders: [],
      memory: { '': { folder: null, files: [], memoryDirExists: false, memoryEnabled: true, startupChars: 0, startupTokens: 0, notes: [], canCreate: { project: false, local: false, user: true, memory: false } } },
      settings: { '': { folder: null, sources: [], entries: [], invisible: [], notes: [] } },
      files: {},
      env: {},
    },
    code: {
      prs: { workspace: { scope: 'workspace', sessions: [], prs: [], loading: false }, all: { scope: 'all', sessions: [], prs: [], loading: false } },
      statuses: [],
      files: {},
      worktrees: { repos: [], staleDays: 14, loading: false },
      storage: { configDir: '/Users/dev/.claude', projectsDir: '/Users/dev/.claude/projects', projects: [], folders: [], totalBytes: 0, loading: false },
      cleanup: {},
    },
    worktreeLinks: [],
  };
}
