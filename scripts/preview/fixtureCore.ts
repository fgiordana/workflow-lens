// The preview fixture's Workflows, Tasks, Agents, Subagents and Skills data (the `state`,
// `definitions`, `skills`, `library` messages and the details the webview asks for). Invented.
import type {
  ActivityItem,
  AgentAttempt,
  AgentDefinition,
  AgentDetail,
  AgentRef,
  AgentStatus,
  AgentSummary,
  BackgroundTaskView,
  FileTouch,
  PhaseView,
  RequestsView,
  RunStatus,
  RunView,
  SessionView,
  SkillDefinition,
  SkillUse,
  StandaloneAgentView,
  TaskEvent,
  TokenUsage,
} from '../../src/shared/protocol';
import { addTokens, emptyTokens } from '../../src/shared/protocol';
import type { LibraryGroup, LibraryView } from '../../src/shared/library';
import { sumCosts } from '../../src/shared/pricing';
import { API, CONFIG_DIR, type Clock, HOME, MIN, PROJECTS_DIR, type Project, WEB, costOf, hex, tok, uuid } from './util';

// ---------------------------------------------------------------- ids

/** Session ids, shared by every section so links between them work. */
export const S = {
  /** atlas-api, open, waiting for a permission; runs triage-issues (running); a running background command. */
  main: uuid('refactor-auth'),
  /** atlas-api, open, busy; a stalled workflow, a Monitor and a background agent that can be stopped. */
  flaky: uuid('flaky-checkout'),
  /** atlas-web, open, idle; a completed triage-issues run. */
  web: uuid('dark-mode'),
  /** atlas-api, open, waiting for a plan approval. */
  plan: uuid('v2-migration'),
  /** billing-service (not in the workspace), open, waiting for an answer. */
  billing: uuid('invoice-rounding'),
  /** tidy-md, open, running a shell command the user typed. */
  deps: uuid('bump-deps'),
  /** atlas-web, open, no status recorded. */
  docs: uuid('docs-pass'),
  /** atlas-api, closed 2 days ago: two failed runs. */
  release: uuid('release-notes'),
  /** atlas-api, closed 5 days ago: a stopped run with two launches. */
  audit: uuid('audit-logging'),
  /** billing-service, closed 6 days ago. */
  spike: uuid('graphql-spike'),
};

export const agentId = (seed: string) => `a${hex(`agent:${seed}`, 17)}`;
export const taskId = (seed: string) => `b${hex(`task:${seed}`, 8)}`;
export const runId = (seed: string) => `wf_${hex(`run:${seed}`, 8)}-${hex(`run2:${seed}`, 3)}`;

export const R = {
  triage: runId('triage-1'),
  triageDone: runId('triage-0'),
  triageFailed: runId('triage-f'),
  release: runId('release-1'),
  refactor: runId('refactor-1'),
  audit: runId('audit-1'),
};

const OPUS = 'claude-opus-5-5';
const SONNET = 'claude-sonnet-5-5';
const HAIKU = 'claude-haiku-5-5';
/** A model with no known price (its tokens are counted as unpriced). */
const GATEWAY = 'acme-gateway-large';

const sessionDir = (p: Project, session: string) => `${PROJECTS_DIR}/${p.slug}/${session}`;

// ---------------------------------------------------------------- agents and runs

interface AgentSpec {
  key: string;
  label: string;
  phase: string;
  status: AgentStatus;
  model?: string;
  start?: number;
  end?: number;
  last?: number;
  tools: number;
  tokens: TokenUsage;
  lastAction?: string;
  cached?: boolean;
  attempts?: AgentAttempt[];
  children?: AgentSummary[];
  skills?: SkillUse[];
  /** Not the latest attempt's id: the seed. */
  seed?: string;
}

function agentOf(spec: AgentSpec): AgentSummary {
  const model = spec.model ?? SONNET;
  let tokens = spec.tokens;
  let cost = costOf(model, spec.tokens);
  let toolCalls = spec.tools;
  if (spec.attempts?.length) {
    tokens = spec.attempts.reduce((t, a) => addTokens(t, a.tokens), emptyTokens());
    cost = sumCosts(spec.attempts.map((a) => a.cost));
    toolCalls = spec.attempts.reduce((n, a) => n + a.toolCalls, 0);
  }
  return {
    key: spec.key,
    agentId: spec.attempts?.length ? spec.attempts[spec.attempts.length - 1].agentId : agentId(spec.seed ?? spec.key),
    label: spec.label,
    phase: spec.phase,
    status: spec.status,
    model,
    startedAt: spec.start,
    endedAt: spec.end,
    lastActivity: spec.last ?? spec.end ?? spec.start,
    toolCalls,
    tokens,
    cost,
    lastAction: spec.lastAction,
    cached: !!spec.cached,
    ...(spec.attempts ? { attempts: spec.attempts } : {}),
    ...(spec.children ? { children: spec.children } : {}),
    ...(spec.skills ? { skills: spec.skills } : {}),
  };
}

function attempt(seed: string, launch: number, status: AgentStatus, start: number, end: number, tools: number, tokens: TokenUsage, model = SONNET): AgentAttempt {
  return { agentId: agentId(`${seed}@${launch}`), launch, status, startedAt: start, lastActivity: end, toolCalls: tools, tokens, cost: costOf(model, tokens) };
}

interface RunSpec {
  id: string;
  name: string;
  description: string;
  p: Project;
  session: string;
  status: RunStatus;
  start: number;
  end?: number;
  last?: number;
  launches?: number;
  phases: string[];
  agents: AgentSpec[];
  superseded?: AgentSpec[];
  logs: string[];
  result?: unknown;
  error?: string;
  finalStatus?: string;
}

function runOf(spec: RunSpec): RunView {
  const agents = spec.agents.map(agentOf);
  const superseded = spec.superseded?.map(agentOf);
  const all = [...agents, ...(superseded ?? [])];
  const nested = agents.flatMap((a) => a.children ?? []);
  const dir = sessionDir(spec.p, spec.session);
  return {
    runId: spec.id,
    name: spec.name,
    description: spec.description,
    project: spec.p.slug,
    sessionId: spec.session,
    taskId: `w${hex(`wtask:${spec.id}`, 8)}`,
    scriptPath: `${dir}/workflows/scripts/${spec.name}-${spec.id}.js`,
    runDir: `${dir}/workflows/${spec.id}`,
    status: spec.status,
    finalStatus: spec.finalStatus,
    startedAt: spec.start,
    endedAt: spec.end,
    lastActivity: spec.last ?? spec.end ?? spec.start,
    launches: spec.launches ?? 1,
    phases: spec.phases.map((title, index): PhaseView => ({ index, title })),
    agents,
    ...(superseded ? { superseded } : {}),
    logs: spec.logs,
    result: spec.result,
    error: spec.error,
    totals: {
      tokens: [...all, ...nested].reduce((t, a) => addTokens(t, a.tokens), emptyTokens()),
      cost: sumCosts([...all, ...nested].map((a) => a.cost)),
      toolCalls: [...all, ...nested].reduce((n, a) => n + a.toolCalls, 0),
      agentsDone: agents.filter((a) => a.status === 'done' || a.status === 'cached').length,
      agentsTotal: agents.length,
    },
  };
}

const TRIAGE_DESC = 'Groups the open issues by area, triages each area in parallel and writes a report with the top fixes.';

function buildRuns(t: Clock): RunView[] {
  const uiChild = agentOf({
    key: '@child',
    seed: 'triage-ui-child',
    label: 'Find the components that read the theme',
    phase: 'Triage',
    status: 'done',
    model: HAIKU,
    start: t.m(9),
    end: t.m(6),
    tools: 14,
    tokens: tok(4_200, 61_000, 9_800, 2_100),
  });
  const triage = runOf({
    id: R.triage,
    name: 'triage-issues',
    description: TRIAGE_DESC,
    p: API,
    session: S.main,
    status: 'running',
    start: t.m(18),
    last: t.s(20),
    phases: ['Collect', 'Triage', 'Report'],
    agents: [
      { key: 'collect', label: 'Collect open issues', phase: 'Collect', status: 'done', model: HAIKU, start: t.m(18), end: t.m(15), tools: 6, tokens: tok(2_100, 18_000, 6_400, 1_900) },
      { key: 'triage-auth', label: 'Triage: auth', phase: 'Triage', status: 'done', start: t.m(15), end: t.m(8), tools: 31, tokens: tok(9_800, 412_000, 38_000, 7_300, 2_100) },
      {
        key: 'triage-payments',
        label: 'Triage: payments',
        phase: 'Triage',
        status: 'done',
        start: t.m(15),
        end: t.m(6),
        tools: 44,
        tokens: tok(12_400, 690_000, 41_000, 9_900, 3_400),
        skills: [{ name: 'release-checklist', by: 'claude', at: t.m(12), tokens: 1_850, usd: 0.0037 }],
      },
      {
        key: 'triage-ui',
        label: 'Triage: ui',
        phase: 'Triage',
        status: 'running',
        start: t.m(15),
        last: t.s(20),
        tools: 27,
        tokens: tok(7_900, 288_000, 30_500, 5_600),
        lastAction: 'Bash: Run the theme snapshot tests',
        children: [uiChild],
      },
      { key: 'triage-infra', label: 'Triage: infra', phase: 'Triage', status: 'running', model: OPUS, start: t.m(15), last: t.m(1), tools: 19, tokens: tok(6_100, 205_000, 27_000, 4_400, 1_500), lastAction: 'Read: deploy/terraform/main.tf' },
      { key: 'report', label: 'Write the report', phase: 'Report', status: 'queued', tools: 0, tokens: emptyTokens() },
    ],
    logs: ['Collected 47 open issues in 4 areas', 'auth: 9 issues, 2 duplicates', 'payments: 14 issues, 1 needs a repro'],
  });
  const triageDone = runOf({
    id: R.triageDone,
    name: 'triage-issues',
    description: TRIAGE_DESC,
    p: WEB,
    session: S.web,
    status: 'completed',
    finalStatus: 'completed',
    start: t.h(26),
    end: t.h(25.6),
    phases: ['Collect', 'Triage', 'Report'],
    agents: [
      { key: 'collect', label: 'Collect open issues', phase: 'Collect', status: 'done', model: HAIKU, start: t.h(26), end: t.h(25.95), tools: 5, tokens: tok(1_900, 16_000, 6_100, 1_700) },
      { key: 'triage-auth', label: 'Triage: auth', phase: 'Triage', status: 'done', start: t.h(25.95), end: t.h(25.8), tools: 26, tokens: tok(8_100, 351_000, 35_000, 6_200) },
      { key: 'triage-payments', label: 'Triage: payments', phase: 'Triage', status: 'done', start: t.h(25.95), end: t.h(25.75), tools: 38, tokens: tok(10_200, 540_000, 39_000, 8_800) },
      { key: 'triage-ui', label: 'Triage: ui', phase: 'Triage', status: 'done', start: t.h(25.95), end: t.h(25.78), tools: 22, tokens: tok(6_400, 230_000, 28_000, 4_900) },
      { key: 'report', label: 'Write the report', phase: 'Report', status: 'done', model: OPUS, start: t.h(25.75), end: t.h(25.6), tools: 9, tokens: tok(14_000, 96_000, 22_000, 11_200, 4_000) },
    ],
    logs: ['Collected 39 open issues in 3 areas', 'auth: 7 issues', 'payments: 12 issues', 'ui: 20 issues', 'Report written to reports/triage-2026-12-10.md'],
    result: {
      report: 'reports/triage-2026-12-10.md',
      areas: { auth: 7, payments: 12, ui: 20 },
      topFixes: ['Debounce the theme toggle (ui-212)', 'Retry the webhook signature check once (pay-88)', 'Expire refresh tokens on password change (auth-41)'],
    },
  });
  const triageFailed = runOf({
    id: R.triageFailed,
    name: 'triage-issues',
    description: TRIAGE_DESC,
    p: API,
    session: S.release,
    status: 'failed',
    finalStatus: 'failed',
    start: t.h(53),
    end: t.h(52.8),
    phases: ['Collect', 'Triage', 'Report'],
    agents: [
      { key: 'collect', label: 'Collect open issues', phase: 'Collect', status: 'done', model: HAIKU, start: t.h(53), end: t.h(52.95), tools: 6, tokens: tok(2_000, 17_500, 6_300, 1_800) },
      { key: 'triage-auth', label: 'Triage: auth', phase: 'Triage', status: 'failed', start: t.h(52.95), end: t.h(52.8), tools: 12, tokens: tok(5_200, 120_000, 21_000, 2_100) },
      { key: 'triage-payments', label: 'Triage: payments', phase: 'Triage', status: 'stopped', start: t.h(52.95), end: t.h(52.8), tools: 9, tokens: tok(4_100, 98_000, 19_500, 1_600) },
    ],
    logs: ['Collected 44 open issues in 4 areas'],
    error: "Agent 'Triage: auth' failed: gh: HTTP 502 while listing issue comments (rate limited?)",
  });
  const release = runOf({
    id: R.release,
    name: 'release-notes',
    description: 'Drafts the release notes from the pull requests merged since the last tag.',
    p: API,
    session: S.release,
    status: 'failed',
    finalStatus: 'failed',
    start: t.h(50),
    end: t.h(49.7),
    phases: ['Collect', 'Draft'],
    agents: [
      { key: 'prs', label: 'Collect merged PRs', phase: 'Collect', status: 'done', model: HAIKU, start: t.h(50), end: t.h(49.9), tools: 8, tokens: tok(3_000, 22_000, 7_100, 2_600) },
      { key: 'draft', label: 'Draft notes', phase: 'Draft', status: 'failed', model: GATEWAY, start: t.h(49.9), end: t.h(49.7), tools: 4, tokens: tok(18_000, 0, 0, 3_900) },
    ],
    logs: ['Found 23 merged pull requests since v3.1.0', 'Drafting with the docs style guide'],
    error: "StructuredOutput did not match the schema: missing required property 'highlights'",
  });
  const refactor = runOf({
    id: R.refactor,
    name: 'refactor-auth',
    description: 'Splits the auth middleware into composable guards, one agent per guard, then runs the test suite.',
    p: API,
    session: S.audit,
    status: 'stopped',
    finalStatus: 'stopped',
    start: t.d(5),
    end: t.d(5) + 47 * MIN,
    launches: 2,
    phases: ['Plan', 'Implement', 'Verify'],
    agents: [
      { key: 'map', label: 'Map the auth middleware', phase: 'Plan', status: 'cached', cached: true, model: OPUS, start: t.d(5), end: t.d(5) + 6 * MIN, tools: 18, tokens: tok(8_000, 140_000, 24_000, 6_600) },
      {
        key: 'session-guard',
        label: 'Extract session guard',
        phase: 'Implement',
        status: 'done',
        start: t.d(5) + 21 * MIN,
        end: t.d(5) + 33 * MIN,
        tools: 0,
        tokens: emptyTokens(),
        attempts: [
          attempt('session-guard', 1, 'failed', t.d(5) + 7 * MIN, t.d(5) + 15 * MIN, 22, tok(6_000, 180_000, 25_000, 4_100)),
          attempt('session-guard', 2, 'done', t.d(5) + 21 * MIN, t.d(5) + 33 * MIN, 35, tok(9_500, 310_000, 33_000, 7_700)),
        ],
      },
      { key: 'apikey-guard', label: 'Extract API-key guard', phase: 'Implement', status: 'stopped', start: t.d(5) + 21 * MIN, end: t.d(5) + 47 * MIN, tools: 29, tokens: tok(8_800, 260_000, 30_000, 5_900) },
      { key: 'tests', label: 'Run the test suite', phase: 'Verify', status: 'queued', tools: 0, tokens: emptyTokens() },
    ],
    superseded: [{ key: 'token-guard', label: 'Extract token guard', phase: 'Implement', status: 'failed', start: t.d(5) + 7 * MIN, end: t.d(5) + 12 * MIN, tools: 11, tokens: tok(3_900, 90_000, 18_000, 2_200) }],
    logs: ['Plan: 3 guards (session, api-key, token)', 'Launch 2: token guard merged into the session guard', 'Stopped from the dashboard'],
  });
  const audit = runOf({
    id: R.audit,
    name: 'nightly-audit',
    description: 'Checks dependencies for advisories and licences, and opens issues for what it finds.',
    p: API,
    session: S.flaky,
    status: 'stalled',
    start: t.m(52),
    last: t.m(14),
    phases: ['Scan', 'Licences'],
    agents: [
      { key: 'deps', label: 'Scan dependencies', phase: 'Scan', status: 'done', model: HAIKU, start: t.m(52), end: t.m(41), tools: 12, tokens: tok(4_400, 51_000, 9_000, 3_100) },
      { key: 'licences', label: 'Check licences', phase: 'Licences', status: 'running', start: t.m(41), last: t.m(14), tools: 7, tokens: tok(2_900, 64_000, 11_000, 1_200), lastAction: 'Bash: npx license-checker --summary' },
    ],
    logs: ['2 advisories (1 high) in transitive dependencies'],
  });
  return [triage, audit, triageDone, release, triageFailed, refactor];
}

// ---------------------------------------------------------------- agent details

const FILES_API = (paths: Array<[string, string[], number]>, at: number): FileTouch[] =>
  paths.map(([rel, ops, count], i) => ({ path: `${API.cwd}/${rel}`, display: rel, ops, count, lastAt: at - i * MIN }));

/** A believable activity log for an agent, ending as its status says. */
function activityFor(a: AgentSummary, topic: string, files: FileTouch[]): ActivityItem[] {
  if (a.startedAt === undefined) return []; // queued: nothing yet
  const start = a.startedAt;
  const end = a.endedAt ?? a.lastActivity ?? start;
  const at = (f: number) => Math.round(start + (end - start) * f);
  const first = files[0]?.display ?? 'README.md';
  const items: ActivityItem[] = [
    { id: 'i1', at: at(0), kind: 'text', title: `Starting with ${topic}: I'll look for the related code first.` },
    { id: 'i2', at: at(0.05), kind: 'tool', tool: 'Grep', title: `Grep: ${topic.split(' ')[0]}`, input: JSON.stringify({ pattern: topic.split(' ')[0], path: 'src', output_mode: 'files_with_matches' }, null, 2), output: files.map((f) => f.display).join('\n') || 'No matches', durationMs: 320 },
    { id: 'i3', at: at(0.12), kind: 'thinking', title: 'Thinking', output: `The ${topic} logic is split across ${files.length || 1} files; the middleware is the entry point.` },
    { id: 'i4', at: at(0.2), kind: 'tool', tool: 'Read', title: `Read: ${first}`, input: JSON.stringify({ file_path: files[0]?.path ?? `${API.cwd}/README.md` }, null, 2), output: '1\timport { Router } from "express";\n2\timport { requireSession } from "./guards";\n…', durationMs: 40 },
    {
      id: 'i5',
      at: at(0.45),
      kind: 'tool',
      tool: 'Bash',
      title: 'Bash: Run the related tests',
      input: 'npm test -- --runInBand src/auth',
      output: ' PASS  src/auth/session.test.ts (4.1 s)\n PASS  src/auth/apikey.test.ts (2.7 s)\n\nTests:       38 passed, 38 total\nTime:        7.9 s',
      durationMs: 9_400,
    },
  ];
  if (a.skills?.length) items.push({ id: 'i5s', at: at(0.5), kind: 'tool', tool: 'Skill', title: `Skill: ${a.skills[0].name}`, input: JSON.stringify({ skill: a.skills[0].name }), output: 'Launching skill', skill: { name: a.skills[0].name, tokens: a.skills[0].tokens } });
  if (files.some((f) => f.ops.includes('edit'))) {
    items.push({ id: 'i6', at: at(0.7), kind: 'tool', tool: 'Edit', title: `Edit: ${first}`, input: JSON.stringify({ file_path: files[0].path, old_string: 'requireSession(req)', new_string: 'await requireSession(req)' }, null, 2), output: 'The file has been updated.', durationMs: 60 });
  }
  if (a.status === 'running') {
    items.push({ id: 'i7', at: a.lastActivity, kind: 'tool', tool: 'Bash', title: a.lastAction ?? 'Bash: Run the snapshot tests', input: 'npm run test:snapshots -- --filter theme', pending: true });
  } else if (a.status === 'failed') {
    items.push({ id: 'i7', at: at(0.95), kind: 'tool', tool: 'Bash', title: 'Bash: Fetch the issue comments', input: 'gh api repos/atlas-dev/atlas-api/issues/comments --paginate', output: 'gh: HTTP 502: Bad Gateway (https://api.github.com/repos/atlas-dev/atlas-api/issues/comments?per_page=100)', isError: true, durationMs: 31_000 });
    items.push({ id: 'i8', at: at(1), kind: 'text', title: 'I could not read the issue comments (HTTP 502), so this area is not triaged.' });
  } else if (a.status === 'done' || a.status === 'cached') {
    items.push({ id: 'i8', at: at(1), kind: 'text', title: `Done: ${topic} reviewed.`, output: `## ${topic}\n\n- **3 issues** can be closed as duplicates\n- The guard in \`${first}\` should await the session lookup\n- Tests: 38 passed` });
  }
  return items;
}

/** A small inline picture for the Images tab (the second image has no preview, like a deleted file). */
const SAMPLE_IMAGE =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"><rect width="320" height="200" fill="#1f2937"/><rect x="90" y="40" width="140" height="120" rx="8" fill="#374151"/><rect x="110" y="70" width="100" height="12" rx="3" fill="#9ca3af"/><rect x="110" y="95" width="100" height="12" rx="3" fill="#9ca3af"/><rect x="110" y="125" width="100" height="18" rx="4" fill="#3b82f6"/></svg>');

function detailOf(ref: AgentRef, a: AgentSummary, topic: string, files: FileTouch[], extra: Partial<AgentDetail> = {}): AgentDetail {
  const activity = activityFor(a, topic, files);
  return {
    ...a,
    ref,
    prompt: [
      { label: 'Prompt', text: `You are triaging **${topic}** in the atlas-api repository.\n\n1. Read the related code and tests.\n2. List the issues that are duplicates or already fixed.\n3. Return a short summary with the top fix.` },
      ...(a.phase ? [{ label: 'Workflow context', text: `Phase: ${a.phase}. Work in ${API.cwd}; do not push.` }] : []),
    ],
    activity,
    activityTotal: activity.length,
    files,
    images:
      a.status === 'done' && files.length > 1
        ? [
            { path: `${API.cwd}/docs/screens/login-before.png`, display: 'docs/screens/login-before.png', uri: SAMPLE_IMAGE, op: 'read', lastAt: activity[1]?.at },
            { path: `${API.cwd}/docs/screens/login-after.png`, display: 'docs/screens/login-after.png', op: 'write', lastAt: activity[2]?.at },
          ]
        : [],
    result: a.status === 'done' || a.status === 'cached' ? { summary: `${topic}: 3 duplicates, 1 fix proposed`, closed: 3 } : undefined,
    transcriptPath: `${PROJECTS_DIR}/${API.slug}/${extra.sessionId ?? S.main}/subagents/agent-${a.agentId}.jsonl`,
    ...extra,
  };
}

export function buildDetails(runs: RunView[], agents: StandaloneAgentView[], t: Clock) {
  const details: Record<string, Record<string, AgentDetail>> = {};
  const sessionDetails: Record<string, AgentDetail> = {};
  const files = FILES_API(
    [
      ['src/auth/middleware.ts', ['read', 'edit'], 6],
      ['src/auth/guards/session.ts', ['write'], 2],
      ['src/auth/session.test.ts', ['read', 'edit'], 3],
      ['docs/auth.md', ['read'], 1],
    ],
    t.m(2),
  );
  for (const r of runs) {
    details[r.runId] = {};
    for (const a of r.agents) {
      details[r.runId][a.key] = detailOf({ scope: 'run', runId: r.runId, agentKey: a.key }, a, a.label.replace(/^Triage: /, '').toLowerCase(), a.status === 'queued' ? [] : files.slice(0, a.key.length % 4 + 1), { sessionId: r.sessionId });
      for (const c of a.children ?? []) {
        sessionDetails[`${r.sessionId}/${c.agentId}`] = detailOf({ scope: 'session', sessionId: r.sessionId, agentId: c.agentId }, c, 'theme readers', files.slice(3), { sessionId: r.sessionId, agentType: 'Explore', parentAgentId: a.agentId });
      }
    }
  }
  const walk = (list: StandaloneAgentView[]) => {
    for (const a of list) {
      sessionDetails[`${a.sessionId}/${a.agentId}`] = detailOf({ scope: 'session', sessionId: a.sessionId, agentId: a.agentId }, a, a.label.toLowerCase(), files.slice(0, 2), {
        sessionId: a.sessionId,
        agentType: a.agentType,
        background: a.background,
        parentAgentId: a.parentAgentId,
      });
      walk(a.children ?? []);
    }
  };
  walk(agents);
  return { details, sessionDetails };
}

/** The Requests tab of an agent: three API calls (none before it starts). */
export function requestsFor(d: AgentDetail): RequestsView | null {
  if (d.startedAt === undefined) return null;
  const model = d.model ?? SONNET;
  const base = d.startedAt;
  const rows = [0, 1, 2].map((i) => {
    const tokens = tok(1_200 + i * 300, 24_000 + i * 9_000, i === 0 ? 8_000 : 900, 400 + i * 250);
    return {
      id: `req_${hex(`${d.agentId}:${i}`, 20)}`,
      n: i + 1,
      at: base + i * 40_000,
      model,
      settings: { model, betas: ['context-management-2025-06-27'], maxTokens: 32_000, contextEdits: [], cacheBreakpoints: ['system[0] (ephemeral)', 'messages[-1] (ephemeral)'], shapeHash: 'shp1', keep: i * 2, added: 2, messages: i * 2 + 2 },
      response: { messageId: `msg_${hex(`${d.agentId}:m${i}`, 20)}`, stopReason: i === 2 ? 'end_turn' : 'tool_use', model, tokens, usd: costOf(model, tokens).usd, durationMs: 3_200 + i * 900, blocks: [{ kind: 'text' as const, text: i === 2 ? 'Summary written.' : 'Reading the middleware next.' }] },
      flags: i === 0 ? ['cache miss'] : [],
      added: [{ role: 'user', source: 'transcript' as const, blocks: [{ kind: i === 0 ? ('text' as const) : ('tool_result' as const), text: i === 0 ? d.prompt[0]?.text.slice(0, 200) : 'PASS src/auth/session.test.ts' }] }],
    };
  });
  const tokens = rows.reduce((t, r) => addTokens(t, r.response.tokens), emptyTokens());
  return {
    rows: rows.slice().reverse(),
    summary: { calls: 3, noResponse: 0, tokens, usd: rows.reduce((n, r) => n + (r.response.usd ?? 0), 0), unpricedTokens: 0, cacheHitRate: tokens.cacheRead / (tokens.input + tokens.cacheRead + tokens.cacheWrite), models: [{ model, calls: 3 }], firstAt: rows[0].at, lastAt: rows[2].at },
    total: 1_250,
    olderUnlisted: 1_247,
    maxRows: 25,
    skippedBytes: 0,
    fileBytes: 182_400,
    loading: false,
    shapes: [{ hash: 'shp1', system: [{ text: 'You are a Claude agent working in a workflow…', chars: 9_800 }], tools: ['Bash', 'Read', 'Edit', 'Grep', 'Glob'].map((name) => ({ name, chars: 1_400 })) }],
  };
}

// ---------------------------------------------------------------- tasks

export interface TaskOutputFixture {
  text: string;
  /** With ANSI colours (the Full output mode). */
  raw: string;
  size: number;
  mtime?: number;
  rate?: number;
}

function buildTasks(t: Clock): { tasks: BackgroundTaskView[]; outputs: Record<string, TaskOutputFixture>; events: Record<string, TaskEvent[]> } {
  const tasks: BackgroundTaskView[] = [
    {
      id: taskId('watch'),
      kind: 'bash',
      sessionId: S.main,
      project: API.slug,
      toolUseId: `toolu_${hex('tu-watch', 24)}`,
      description: 'Run the unit tests in watch mode',
      command: 'npm run test:watch -- --reporter=dot',
      status: 'running',
      startedAt: t.m(25),
      lastActivity: t.s(8),
      events: 0,
      outputSize: 48_211,
      outputMtime: t.s(8),
      launchTool: 'Bash',
      cwd: API.cwd,
    },
    {
      id: taskId('ci-monitor'),
      kind: 'monitor',
      sessionId: S.flaky,
      project: API.slug,
      description: 'Watch CI for PR #418',
      command: 'gh run watch --exit-status $(gh run list --branch fix/checkout-flake -L1 --json databaseId -q ".[0].databaseId")',
      status: 'running',
      startedAt: t.m(33),
      lastActivity: t.m(2),
      events: 1_105,
      lastEvent: 'checkout-e2e: in progress (3/4 shards done)',
      outputSize: 6_920,
      outputMtime: t.m(2),
      expiresAt: t.now + 27 * MIN,
      launchTool: 'Monitor',
      cwd: API.cwd,
    },
    {
      id: taskId('pytest'),
      kind: 'bash',
      sessionId: S.flaky,
      project: API.slug,
      ownerAgentId: agentId('flaky-investigator'),
      ownerLabel: 'Investigate the flaky checkout test',
      description: 'Run the checkout tests 20 times',
      command: 'for i in $(seq 20); do npx playwright test e2e/checkout.spec.ts --reporter=line || echo "run $i failed"; done',
      status: 'running',
      startedAt: t.m(11),
      lastActivity: t.m(3),
      events: 0,
      outputSize: 129_400,
      outputMtime: t.m(3),
      launchTool: 'Bash',
      cwd: API.cwd,
    },
    {
      id: taskId('build'),
      kind: 'bash',
      sessionId: S.release,
      project: API.slug,
      description: 'Build the release bundle',
      command: 'npm run build',
      status: 'completed',
      exitCode: 0,
      summary: 'Background command "Build the release bundle" completed (exit code 0)',
      startedAt: t.h(50.5),
      endedAt: t.h(50.45),
      events: 0,
      outputSize: 3_480,
      launchTool: 'Bash',
      cwd: API.cwd,
    },
    {
      id: taskId('lint'),
      kind: 'bash',
      sessionId: S.release,
      project: API.slug,
      description: 'Lint the changed files',
      command: 'npx eslint $(git diff --name-only origin/main -- "*.ts")',
      status: 'failed',
      exitCode: 1,
      summary: 'Background command "Lint the changed files" failed (exit code 1)',
      startedAt: t.h(50.4),
      endedAt: t.h(50.39),
      events: 0,
      outputSize: 1_210,
      launchTool: 'Bash',
      cwd: API.cwd,
    },
    {
      id: taskId('server'),
      kind: 'bash',
      sessionId: S.web,
      project: WEB.slug,
      description: 'Serve the storybook',
      command: 'npm run storybook -- --port 6006 --no-open',
      status: 'killed',
      summary: 'Background command "Serve the storybook" was stopped',
      startedAt: t.h(27),
      endedAt: t.h(25.5),
      events: 0,
      outputSize: 22_800,
      launchTool: 'Bash',
      cwd: WEB.cwd,
    },
    {
      id: taskId('tail'),
      kind: 'monitor',
      sessionId: S.audit,
      project: API.slug,
      description: 'Watch the dev server log for errors',
      command: 'tail -F logs/dev.log | grep --line-buffered -E "ERROR|WARN"',
      status: 'stopped',
      startedAt: t.d(5),
      endedAt: t.d(5) + 50 * MIN,
      events: 2,
      lastEvent: 'WARN deprecated option sessionTtl',
      outputSize: 410,
      launchTool: 'Monitor',
      cwd: API.cwd,
    },
  ];
  const watchText = [
    '',
    ' RUN  v3.2.4 /Users/dev/projects/atlas-api',
    '',
    ' ✓ src/auth/session.test.ts (18 tests) 412ms',
    ' ✓ src/auth/apikey.test.ts (9 tests) 188ms',
    ' ✗ src/auth/middleware.test.ts (11 tests | 1 failed) 301ms',
    '   → rejects an expired refresh token: expected 401, received 500',
    ' ✓ src/payments/webhook.test.ts (14 tests) 920ms',
    '',
    ' Test Files  1 failed | 3 passed (4)',
    '      Tests  1 failed | 51 passed (52)',
    '',
    ' WATCHING for file changes… press h to show help, q to quit',
  ].join('\n');
  const watchRaw = watchText
    .replace(/✓/g, '\u001b[32m✓\u001b[39m')
    .replace(/✗/g, '\u001b[31m✗\u001b[39m')
    .replace('1 failed', '\u001b[31m1 failed\u001b[39m')
    .replace('WATCHING', '\u001b[1m\u001b[36mWATCHING\u001b[39m\u001b[22m');
  const outputs: Record<string, TaskOutputFixture> = {
    [`${S.main}/${taskId('watch')}`]: { text: watchText, raw: watchRaw, size: 48_211, mtime: t.s(8), rate: 42 },
    [`${S.flaky}/${taskId('ci-monitor')}`]: { text: 'checkout-e2e: queued\ncheckout-e2e: in progress (1/4 shards done)\nunit: completed (success)\nlint: completed (success)\ncheckout-e2e: in progress (3/4 shards done)\n', raw: '', size: 6_920, mtime: t.m(2) },
    [`${S.flaky}/${taskId('pytest')}`]: {
      text: Array.from({ length: 14 }, (_, i) => (i === 6 || i === 11 ? `run ${i + 1} failed\n  1) e2e/checkout.spec.ts:42 › pays with a saved card: Timeout 30000ms exceeded waiting for "Payment received"` : `  1 passed (${(8 + (i % 3) * 0.7).toFixed(1)}s)`)).join('\n'),
      raw: '',
      size: 129_400,
      mtime: t.m(3),
      rate: 0,
    },
    [`${S.release}/${taskId('build')}`]: { text: '> atlas-api@3.2.0 build\n> tsc -p tsconfig.build.json && node scripts/bundle.mjs\n\nbundle: dist/server.js 1.4 MB\nbundle: dist/worker.js 380 KB\n', raw: '', size: 3_480 },
    [`${S.release}/${taskId('lint')}`]: {
      text: '/Users/dev/projects/atlas-api/src/auth/middleware.ts\n  42:7  error  \'token\' is assigned a value but never used  @typescript-eslint/no-unused-vars\n\n✖ 1 problem (1 error, 0 warnings)\n',
      raw: '',
      size: 1_210,
    },
    [`${S.web}/${taskId('server')}`]: { text: 'storybook v9.1 started\n  Local:   http://localhost:6006/\n  On your network: http://192.168.1.20:6006/\n', raw: '', size: 22_800 },
  };
  for (const o of Object.values(outputs)) if (!o.raw) o.raw = o.text;
  const events: Record<string, TaskEvent[]> = {
    [`${S.flaky}/${taskId('ci-monitor')}`]: [
      { at: t.m(31), text: 'checkout-e2e: queued' },
      { at: t.m(24), text: 'checkout-e2e: in progress (1/4 shards done)' },
      { at: t.m(20), text: 'unit: completed (success)' },
      { at: t.m(19), text: 'lint: completed (success)' },
      { at: t.m(2), text: 'checkout-e2e: in progress (3/4 shards done)' },
    ],
    [`${S.audit}/${taskId('tail')}`]: [
      { at: t.d(5) + 12 * MIN, text: 'WARN deprecated option sessionTtl' },
      { at: t.d(5) + 50 * MIN, text: 'Monitor ended: the session ended', end: true },
    ],
  };
  return { tasks, outputs, events };
}

// ---------------------------------------------------------------- agents outside workflows

function standalone(o: {
  seed: string;
  session: string;
  p: Project;
  label: string;
  agentType: string;
  builtInType?: boolean;
  fork?: boolean;
  background?: boolean;
  status: AgentStatus;
  taskStatus?: StandaloneAgentView['taskStatus'];
  model?: string;
  start: number;
  end?: number;
  last?: number;
  tools: number;
  tokens: TokenUsage;
  lastAction?: string;
  parent?: string;
  depth?: number;
  children?: StandaloneAgentView[];
  skills?: SkillUse[];
}): StandaloneAgentView {
  const { children: _none, ...a } = agentOf({ key: agentId(o.seed), seed: o.seed, label: o.label, phase: '', status: o.status, model: o.model, start: o.start, end: o.end, last: o.last, tools: o.tools, tokens: o.tokens, lastAction: o.lastAction, skills: o.skills });
  return {
    ...a,
    sessionId: o.session,
    project: o.p.slug,
    agentType: o.agentType,
    builtInType: !!o.builtInType,
    fork: !!o.fork,
    background: !!o.background,
    taskStatus: o.taskStatus,
    parentAgentId: o.parent,
    spawnDepth: o.depth ?? 0,
    ...(o.children ? { children: o.children } : {}),
  };
}

function buildAgents(t: Clock): StandaloneAgentView[] {
  const investigator = agentId('flaky-investigator');
  return [
    standalone({
      seed: 'flaky-investigator',
      session: S.flaky,
      p: API,
      label: 'Investigate the flaky checkout test',
      agentType: 'test-investigator',
      background: true,
      status: 'running',
      start: t.m(21),
      last: t.s(40),
      tools: 1_033,
      tokens: tok(11_000, 380_000, 36_000, 6_100, 2_400),
      lastAction: 'Bash: Run the checkout tests 20 times',
      children: [
        standalone({
          seed: 'flaky-explore',
          session: S.flaky,
          p: API,
          label: 'Find where the payment webhook is awaited',
          agentType: 'Explore',
          builtInType: true,
          status: 'done',
          model: HAIKU,
          start: t.m(19),
          end: t.m(16),
          tools: 21,
          tokens: tok(3_800, 72_000, 12_000, 1_900),
          parent: investigator,
          depth: 1,
        }),
      ],
    }),
    standalone({ seed: 'explore-storage', session: S.main, p: API, label: 'Explore session storage', agentType: 'Explore', builtInType: true, status: 'done', model: HAIKU, start: t.m(40), end: t.m(36), tools: 24, tokens: tok(4_100, 88_000, 13_500, 2_300) }),
    standalone({
      seed: 'docs-writer',
      session: S.main,
      p: API,
      label: 'Update the auth API docs',
      agentType: 'docs-writer',
      background: true,
      status: 'done',
      taskStatus: 'completed',
      start: t.m(34),
      end: t.m(27),
      tools: 12,
      tokens: tok(5_600, 61_000, 15_000, 4_800),
      skills: [{ name: 'pdf-forms', by: 'claude', at: t.m(30), tokens: 2_400, usd: 0.0048, failed: true }],
    }),
    standalone({ seed: 'plan-migration', session: S.plan, p: API, label: 'Draft the v2 migration plan', agentType: 'Plan', builtInType: true, status: 'failed', model: OPUS, start: t.m(15), end: t.m(9), tools: 17, tokens: tok(9_000, 120_000, 26_000, 3_300, 1_800) }),
    standalone({ seed: 'review-fork', session: S.web, p: WEB, label: 'Summarize the review comments', agentType: 'fork', fork: true, status: 'done', start: t.h(25.5), end: t.h(25.4), tools: 6, tokens: tok(2_200, 140_000, 3_000, 1_400) }),
  ];
}

// ---------------------------------------------------------------- sessions (state message)

function buildSessions(runs: RunView[], agents: StandaloneAgentView[], tasks: BackgroundTaskView[], t: Clock): SessionView[] {
  const rows: Array<[string, Project, string, boolean, number, TokenUsage, string, SkillUse[]?]> = [
    [S.main, API, 'Refactor the auth middleware', true, t.s(30), tok(42_000, 2_900_000, 180_000, 31_000, 9_000), OPUS, [{ name: 'release-checklist', by: 'user', at: t.m(44), tokens: 1_850, usd: 0.0074 }]],
    [S.flaky, API, 'Fix the flaky checkout test', true, t.s(40), tok(18_000, 1_200_000, 95_000, 14_000), SONNET],
    [S.web, WEB, 'Dark mode for the settings page', true, t.m(55), tok(26_000, 1_800_000, 120_000, 22_000), SONNET, [{ name: 'frontend-design', by: 'auto', at: t.h(26), tokens: 3_100 }]],
    [S.plan, API, 'Plan the v2 API migration', true, t.m(4), tok(9_000, 410_000, 60_000, 8_800, 4_000), OPUS],
    [S.docs, WEB, 'Docs pass on the component library', true, t.h(3), tok(3_000, 90_000, 12_000, 2_600), HAIKU],
    [S.release, API, 'Release notes for 3.2', false, t.h(49), tok(14_000, 700_000, 70_000, 9_900), SONNET],
    [S.audit, API, 'Audit logging for admin actions', false, t.d(5), tok(21_000, 1_400_000, 110_000, 17_000), OPUS],
  ];
  return rows.map(([sessionId, p, title, live, lastActivity, tokens, model, skills]) => {
    const mainCost = costOf(model, tokens);
    const mine = runs.filter((r) => r.sessionId === sessionId);
    const myAgents = agents.filter((a) => a.sessionId === sessionId);
    return {
      sessionId,
      project: p.slug,
      title,
      live,
      lastActivity,
      mainCost,
      totalCost: sumCosts([mainCost, ...mine.map((r) => r.totals.cost), ...myAgents.map((a) => a.cost)]),
      runIds: mine.map((r) => r.runId),
      agentCount: myAgents.length,
      taskCount: tasks.filter((x) => x.sessionId === sessionId).length,
      ...(skills ? { skills } : {}),
    };
  });
}

// ---------------------------------------------------------------- subagent definitions and skills


function buildDefs(): AgentDefinition[] {
  const d = (seed: string, x: Omit<AgentDefinition, 'id'>): AgentDefinition => ({ id: `d${hex(`def:${seed}`, 16)}`, ...x });
  return [
    d('test-investigator', {
      name: 'test-investigator',
      description: 'Reproduces flaky or failing tests, finds the root cause and proposes the smallest fix. Use for intermittent CI failures.',
      model: 'sonnet',
      tools: ['Bash', 'Read', 'Grep', 'Glob', 'Edit'],
      color: 'orange',
      source: 'project',
      path: `${API.cwd}/.claude/agents/test-investigator.md`,
      display: '.claude/agents/test-investigator.md',
      editable: true,
      settings: [['maxTurns', '40']],
      prompt: 'You investigate failing tests.\n\n1. Reproduce the failure (run it several times if it is flaky).\n2. Find the root cause: timing, shared state, network.\n3. Propose the smallest fix and explain why it works.',
      promptLength: 260,
    }),
    d('docs-writer', {
      name: 'docs-writer',
      description: 'Keeps the API reference in docs/ in sync with the code.',
      model: 'haiku',
      tools: ['Read', 'Grep', 'Edit', 'Write'],
      color: 'green',
      source: 'project',
      path: `${API.cwd}/.claude/agents/docs-writer.md`,
      display: '.claude/agents/docs-writer.md',
      editable: true,
      prompt: 'Update docs/ to match the code. Never change code.',
      promptLength: 52,
    }),
    d('docs-writer-user', {
      name: 'docs-writer',
      description: 'My personal docs agent (older version).',
      model: 'sonnet',
      source: 'user',
      path: `${HOME}/.claude/agents/docs-writer.md`,
      display: '~/.claude/agents/docs-writer.md',
      editable: true,
      shadowedBy: 'project',
      prompt: 'Write docs.',
      promptLength: 11,
    }),
    d('code-reviewer', {
      name: 'code-reviewer',
      description: 'Reviews a diff for correctness, security and readability before a PR is opened.',
      model: 'inherit',
      disallowedTools: ['Write', 'Edit'],
      color: 'purple',
      source: 'user',
      path: `${HOME}/.claude/agents/code-reviewer.md`,
      display: '~/.claude/agents/code-reviewer.md',
      editable: true,
      prompt: 'Review the diff. Report problems with file and line, most severe first.',
      promptLength: 73,
    }),
    d('broken', {
      name: 'migration-helper',
      source: 'project',
      path: `${API.cwd}/.claude/agents/migration-helper.md`,
      display: '.claude/agents/migration-helper.md',
      editable: true,
      parseError: 'The frontmatter has no description: Claude Code skips this file.',
      prompt: 'Help with database migrations.',
      promptLength: 30,
    }),
    d('security', {
      name: 'acme-tools:security-auditor',
      description: 'Audits dependencies and code paths for known vulnerability patterns.',
      model: 'opus',
      tools: ['Read', 'Grep', 'Glob', 'WebFetch'],
      source: 'plugin',
      plugin: 'acme-tools',
      path: `${CONFIG_DIR}/plugins/cache/acme/acme-tools/1.4.0/agents/security-auditor.md`,
      display: '~/.claude/plugins/cache/acme/acme-tools/1.4.0/agents/security-auditor.md',
      editable: false,
      prompt: 'Audit for OWASP top 10 patterns.',
      promptLength: 32,
    }),
    d('general', { name: 'general-purpose', description: 'General-purpose agent for researching complex questions and multi-step tasks.', source: 'builtin', editable: false }),
    d('explore', { name: 'Explore', description: 'Fast read-only agent for searching a codebase.', model: 'haiku', source: 'builtin', editable: false }),
    d('plan', { name: 'Plan', description: 'Software architect agent for designing implementation plans.', source: 'builtin', editable: false }),
    d('listed', { name: 'release-helper', description: 'Prepares release branches.', source: 'listed', editable: false, fromListingOnly: true }),
  ];
}

function buildSkills(): SkillDefinition[] {
  const s = (seed: string, x: Omit<SkillDefinition, 'id'>): SkillDefinition => ({ id: `s${hex(`skill:${seed}`, 16)}`, ...x });
  return [
    s('release-checklist', {
      name: 'release-checklist',
      description: 'Runs the release checklist: version bump, changelog, tag, and the smoke tests.',
      source: 'project',
      dir: `${API.cwd}/.claude/skills/release-checklist`,
      path: `${API.cwd}/.claude/skills/release-checklist/SKILL.md`,
      display: '.claude/skills/release-checklist',
      editable: true,
      settings: [
        ['allowed-tools', 'Bash(npm version:*), Bash(git tag:*), Read'],
        ['argument-hint', '<major|minor|patch>'],
      ],
      body: '# Release checklist\n\n1. `npm version $ARGUMENTS`\n2. Update CHANGELOG.md from the merged PRs\n3. `git tag` and push\n4. Run `npm run smoke`',
      bodyLength: 140,
      files: ['scripts/smoke.sh', 'templates/changelog.md'],
      fileCount: 2,
    }),
    s('pdf-forms', {
      name: 'pdf-forms',
      title: 'PDF form filler',
      description: 'Fills PDF forms from a JSON file.',
      source: 'user',
      dir: `${HOME}/.claude/skills/pdf-forms`,
      path: `${HOME}/.claude/skills/pdf-forms/SKILL.md`,
      display: '~/.claude/skills/pdf-forms',
      editable: true,
      notListed: true,
      body: 'Use `scripts/fill.py <form.pdf> <data.json>`.',
      bodyLength: 46,
      files: ['scripts/fill.py'],
      fileCount: 1,
    }),
    s('changelog', {
      name: 'acme-tools:changelog',
      description: 'Writes changelog entries in the Keep a Changelog format.',
      source: 'plugin',
      plugin: 'acme-tools',
      dir: `${CONFIG_DIR}/plugins/cache/acme/acme-tools/1.4.0/skills/changelog`,
      path: `${CONFIG_DIR}/plugins/cache/acme/acme-tools/1.4.0/skills/changelog/SKILL.md`,
      display: '~/.claude/plugins/cache/acme/acme-tools/1.4.0/skills/changelog',
      editable: false,
      body: 'Group entries under Added, Changed, Fixed, Removed.',
      bodyLength: 52,
    }),
    s('frontend-design', { name: 'frontend-design', description: 'Design guidance for frontend work (bundled with Claude Code).', source: 'listed', editable: false, fromListingOnly: true }),
    s('broken-skill', {
      name: 'db-snapshot',
      source: 'project',
      dir: `${API.cwd}/.claude/skills/db-snapshot`,
      path: `${API.cwd}/.claude/skills/db-snapshot/SKILL.md`,
      display: '.claude/skills/db-snapshot',
      editable: true,
      parseError: 'The frontmatter is not valid YAML (line 3: unexpected ":"), so Claude Code may not load it.',
      body: 'Take a snapshot of the dev database.',
      bodyLength: 36,
    }),
    s('release-checklist-user', {
      name: 'release-checklist',
      description: 'An older copy of the release checklist.',
      source: 'user',
      dir: `${HOME}/.claude/skills/release-checklist`,
      path: `${HOME}/.claude/skills/release-checklist/SKILL.md`,
      display: '~/.claude/skills/release-checklist',
      editable: true,
      shadowedBy: 'project',
      body: 'Old checklist.',
      bodyLength: 14,
    }),
  ];
}

// ---------------------------------------------------------------- library

function buildLibrary(runs: RunView[], t: Clock): LibraryView {
  const sid = (seed: string) => hex(`script:${seed}`, 24);
  const byName = new Map<string, LibraryGroup>();
  const group = (name: string, description?: string) => {
    let g = byName.get(name);
    if (!g) byName.set(name, (g = { name, description, scripts: [], runs: [], lastAt: undefined }));
    return g;
  };
  const triage = group('triage-issues', TRIAGE_DESC);
  triage.scripts.push(
    { id: sid('triage-user'), source: 'user', path: `${CONFIG_DIR}/workflows/triage-issues.js`, display: '~/.claude/workflows/triage-issues.js', name: 'triage-issues', description: TRIAGE_DESC, mtime: t.d(9), size: 4_210 },
    { id: sid('triage-project'), source: 'project', path: `${API.cwd}/.claude/workflows/triage-issues.js`, display: '.claude/workflows/triage-issues.js', name: 'triage-issues', metaName: 'issue-triage', description: TRIAGE_DESC, mtime: t.d(2), size: 4_480, blocked: undefined },
  );
  group('release-notes', 'Drafts the release notes from the pull requests merged since the last tag.').scripts.push({
    id: sid('release-project'),
    source: 'project',
    path: `${API.cwd}/.claude/workflows/release-notes.js`,
    display: '.claude/workflows/release-notes.js',
    name: 'release-notes',
    mtime: t.d(12),
    size: 2_950,
  });
  group('bump-deps', 'Upgrades dependencies one at a time and runs the tests after each.').scripts.push({
    id: sid('bump-user'),
    source: 'user',
    path: `${CONFIG_DIR}/workflows/bump-deps.js`,
    display: '~/.claude/workflows/bump-deps.js',
    name: 'bump-deps',
    metaName: 'upgrade-deps',
    mtime: t.d(30),
    size: 1_870,
    blocked: 'Claude Code runs user workflows by name: the file name and the meta name must be the same, and use only letters, digits, _ . -',
  });
  runs.forEach((r, i) => {
    const g = group(r.name, r.description);
    const id = sid(`session:${r.runId}`);
    g.scripts.push({ id, source: 'session', path: r.scriptPath!, display: r.scriptPath!.replace(CONFIG_DIR, '~/.claude'), name: r.name, mtime: r.startedAt, size: 4_000 + i * 120, runId: r.runId, sessionId: r.sessionId, project: r.project });
    g.runs.push({
      runId: r.runId,
      sessionId: r.sessionId,
      scriptId: id,
      tracked: true,
      status: r.status,
      startedAt: r.startedAt,
      endedAt: r.endedAt,
      ...(r.name === 'refactor-auth' ? { argsTooLarge: true } : r.name === 'triage-issues' ? { args: i % 2 ? '{"labels":["bug"],"since":"2026-11-01","areas":["auth","payments","ui","infra"],"maxIssues":60}' : '{"labels":["bug"],"maxIssues":50}', argsTruncated: i % 2 === 1 } : { args: '' }),
    });
  });
  // A run older than the dashboard's window: only its script and args are known.
  triage.runs.push({ runId: runId('triage-old'), sessionId: uuid('old-triage'), tracked: false, args: undefined });
  for (const g of byName.values()) {
    g.runs.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
    g.scripts.sort((a, b) => Number(a.source === 'session') - Number(b.source === 'session') || (b.mtime ?? 0) - (a.mtime ?? 0));
    g.lastAt = Math.max(0, ...g.runs.map((r) => r.startedAt ?? 0), ...g.scripts.map((s) => s.mtime ?? 0)) || undefined;
  }
  return { groups: [...byName.values()].sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0)), folders: ['.claude/workflows', '~/.claude/workflows'] };
}

// ---------------------------------------------------------------- all of it

export function buildCore(t: Clock) {
  const runs = buildRuns(t);
  const { tasks, outputs, events } = buildTasks(t);
  const agents = buildAgents(t);
  const sessions = buildSessions(runs, agents, tasks, t);
  const { details, sessionDetails } = buildDetails(runs, agents, t);
  return { runs, tasks, outputs, taskEvents: events, agents, sessions, details, sessionDetails, defs: buildDefs(), skills: buildSkills(), library: buildLibrary(runs, t) };
}

