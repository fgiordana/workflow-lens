// The preview fixture's Sessions, Spend, Health, Context and Code data: the views the host sends
// while those sections are shown. Invented; the ids follow the formats the host hands out (the
// webview sends them back, and the preview test checks them against the host's validators).
import type { RunView, StandaloneAgentView } from '../../src/shared/protocol';
import type { LiveSessionView, SessionsView } from '../../src/shared/sessions';
import { contextWindowOf } from '../../src/shared/sessions';
import type { BudgetStatus, SpendDay, SpendItemRow, SpendRange, SpendRow, SpendView } from '../../src/shared/spend';
import { KIND_LABEL, addDays, anomalyOf, inPeriod, localDay, periodLabel, trailingAverage } from '../../src/shared/spend';
import type { ConfiguredHook, HealthView, HookRun, HookRunStatus, McpServerView, ProblemExample, ProblemGroup } from '../../src/shared/health';
import type { ContextFile, ContextFileContent, ContextMemoryView, SettingEntry, SettingsSourceView, SettingsView } from '../../src/shared/context';
import type { ActorFiles, CleanupList, CodePrsView, CommitView, PrLink, PrStatus, RepoView, SessionCode, StorageProject, StorageSession, StorageView, WorktreeView, WorktreesView } from '../../src/shared/code';
import { CLEANUP_DAYS } from '../../src/shared/code';
import { API, BILLING, CONFIG_DIR, type Clock, DAY, HOME, MIN, PROJECTS_DIR, type Project, TIDY, WEB, hex, uuid } from './util';
import { R, S, agentId } from './fixtureCore';

const OPUS = 'claude-opus-5-5';
const SONNET = 'claude-sonnet-5-5';
const HAIKU = 'claude-haiku-5-5';

// ---------------------------------------------------------------- sessions (all projects)

export function buildLiveSessions(t: Clock): { live: LiveSessionView[]; closed: LiveSessionView[] } {
  const base = (id: string, p: Project, title: string, o: Partial<LiveSessionView>): LiveSessionView => {
    const model = o.model ?? SONNET;
    const ctx = o.contextTokens;
    return {
      sessionId: id,
      live: true,
      pid: 40_000 + parseInt(hex(id, 4), 16) % 9_000,
      title,
      project: p.slug,
      projectLabel: p.label,
      cwd: p.cwd,
      kind: 'interactive',
      entrypoint: 'cli',
      version: '2.4.1',
      state: 'idle',
      model,
      contextTokens: ctx,
      contextWindow: contextWindowOf(model, o.requestedModel),
      permissionMode: 'default',
      effort: 'high',
      compactKnown: true,
      inWorkspace: p === API || p === WEB,
      canOpenInClaude: p === API || p === WEB,
      ...o,
    };
  };
  const live: LiveSessionView[] = [
    base(S.main, API, 'Refactor the auth middleware', {
      state: 'waiting',
      rawStatus: 'waiting_for_permission',
      stateSince: t.m(3),
      waiting: { kind: 'permission', tool: 'Bash', detail: 'Push the branch to origin', since: t.m(3), episode: `toolu_${hex('wait1', 20)}@${t.m(3)}` },
      startedAt: t.h(2.2),
      lastActivity: t.m(3),
      model: OPUS,
      requestedModel: OPUS,
      contextTokens: 921_000,
      lastCompactAt: t.h(1.1),
      permissionMode: 'acceptEdits',
      entrypoint: 'claude-vscode',
      cost: { usd: 61.4, unpricedTokens: 0 },
    }),
    base(S.plan, API, 'Plan the v2 API migration', {
      state: 'waiting',
      rawStatus: 'idle',
      stateSince: t.m(4),
      waiting: { kind: 'plan', tool: 'ExitPlanMode', since: t.m(4), episode: `toolu_${hex('wait2', 20)}`, inferred: true },
      startedAt: t.m(48),
      lastActivity: t.m(4),
      model: OPUS,
      contextTokens: 96_000,
      permissionMode: 'plan',
      cost: { usd: 7.85, unpricedTokens: 0 },
    }),
    base(S.billing, BILLING, 'Investigate invoice rounding', {
      state: 'waiting',
      rawStatus: 'waiting_for_input',
      stateSince: t.m(12),
      waiting: { kind: 'question', tool: 'AskUserQuestion', detail: 'Round half-up or to even for EUR invoices?', since: t.m(12), episode: `toolu_${hex('wait3', 20)}` },
      startedAt: t.h(1.4),
      lastActivity: t.m(12),
      model: 'claude-sonnet-4-5',
      contextTokens: 183_000,
      compactKnown: false,
      cost: { usd: 4.12, unpricedTokens: 0 },
    }),
    base(S.flaky, API, 'Fix the flaky checkout test', {
      cwd: `${API.cwd}/.claude/worktrees/fix-checkout-flake`,
      worktree: { path: `${API.cwd}/.claude/worktrees/fix-checkout-flake`, name: 'fix-checkout-flake', branch: 'fix/checkout-flake', id: codeId('wt:named') },
      state: 'busy',
      rawStatus: 'busy',
      stateSince: t.s(40),
      startedAt: t.m(58),
      lastActivity: t.s(40),
      requestedModel: 'claude-sonnet-5-5[1m]',
      contextTokens: 752_000,
      effort: 'medium',
      cost: { usd: 18.9, unpricedTokens: 0 },
    }),
    base(S.deps, TIDY, 'Bump dependencies', { state: 'shell', rawStatus: 'running_shell_command', stateSince: t.m(1), startedAt: t.m(20), lastActivity: t.m(1), model: HAIKU, contextTokens: 22_400, cost: { usd: 0.31, unpricedTokens: 0 } }),
    base(S.web, WEB, 'Dark mode for the settings page', { state: 'idle', rawStatus: 'idle', stateSince: t.m(55), startedAt: t.h(27), lastActivity: t.m(55), contextTokens: 128_000, lastCompactAt: t.h(20), entrypoint: 'claude-vscode', cost: { usd: 23.7, unpricedTokens: 12_400 } }),
    base(S.docs, WEB, 'Docs pass on the component library', { state: 'unknown', rawStatus: undefined, startedAt: t.h(3.5), lastActivity: t.h(3), model: HAIKU, contextTokens: undefined, kind: 'bg', permissionMode: undefined, effort: undefined, compactKnown: false }),
  ];
  const closed: LiveSessionView[] = [
    base(S.release, API, 'Release notes for 3.2', { live: false, pid: undefined, state: 'closed', stateSince: t.h(49), startedAt: t.h(53.5), lastActivity: t.h(49), contextTokens: 410_000, cost: { usd: 14.6, unpricedTokens: 21_900 } }),
    base(S.audit, API, 'Audit logging for admin actions', { live: false, pid: undefined, state: 'closed', stateSince: t.d(5), startedAt: t.d(5.1), lastActivity: t.d(5), model: OPUS, contextTokens: 655_000, cost: { usd: 38.2, unpricedTokens: 0 } }),
    base(S.spike, BILLING, 'Spike: GraphQL gateway', { live: false, pid: undefined, state: 'closed', stateSince: t.d(6), startedAt: t.d(6.2), lastActivity: t.d(6), contextTokens: 54_000, compactKnown: false, cost: { usd: 2.9, unpricedTokens: 0 } }),
  ];
  return { live, closed };
}

export function sessionsView(fx: { live: LiveSessionView[]; closed: LiveSessionView[] }, watching: boolean, now: number, costLoading = false): SessionsView {
  return { live: fx.live, closed: watching ? fx.closed : null, waitingCount: fx.live.filter((s) => s.state === 'waiting' && s.inWorkspace).length, scope: 'all', costLoading, now };
}

// ---------------------------------------------------------------- spend

/** One SpendView per range. Budgets sit at 50 % (daily), 85 % (weekly) and 105 % (monthly). */
export function buildSpend(t: Clock, runs: RunView[]): Record<SpendRange, SpendView> {
  const today = localDay(t.now);
  const firstDay = addDays(today, -84);
  const days: SpendDay[] = [];
  for (let i = 89; i >= 0; i--) {
    const day = addDays(today, -i);
    const dow = new Date(t.now - i * DAY).getDay();
    const weekend = dow === 0 || dow === 6;
    let usd = day < firstDay ? 0 : weekend ? (i % 3 === 0 ? 0 : 3 + (i % 5)) : 18 + ((i * 7) % 23) + (i < 30 ? 9 : 0);
    if (i === 0) usd = 94.6; // today: more than twice the trailing average (the anomaly note)
    const workflow = usd * (0.32 + (i % 4) * 0.04);
    const agent = usd * 0.18;
    days.push({ day, usd: round2(usd), main: round2(usd - workflow - agent), workflow: round2(workflow), agent: round2(agent), unpricedTokens: i % 17 === 3 ? 21_900 : 0 });
  }
  const byDay = new Map(days.map((d) => [d.day, d.usd]));
  const sumIf = (f: (day: string) => boolean) => round2(days.filter((d) => f(d.day)).reduce((n, d) => n + d.usd, 0));
  const spentToday = sumIf((d) => inPeriod('daily', d, today));
  const week = sumIf((d) => inPeriod('weekly', d, today));
  const month = sumIf((d) => inPeriod('monthly', d, today));
  const budget = (period: BudgetStatus['period'], spent: number, pct: number): BudgetStatus => ({ period, spent, limit: Math.round((spent / pct) * 100) / 100, label: periodLabel(period, today) });
  const budgets = [budget('daily', spentToday, 0.5), budget('weekly', week, 0.85), budget('monthly', month, 1.05)];
  const runRow = (r: RunView): SpendItemRow => ({
    key: r.runId,
    label: r.name,
    detail: r.runDir,
    usd: r.totals.cost.usd,
    tokens: r.totals.tokens.input + r.totals.tokens.cacheRead + r.totals.tokens.cacheWrite + r.totals.tokens.output,
    unpricedTokens: r.totals.cost.unpricedTokens,
    sessionId: r.sessionId,
    project: r.project,
    projectLabel: r.project === API.slug ? API.label : WEB.label,
    runId: r.runId,
    lastAt: r.lastActivity,
  });
  const out = {} as Record<SpendRange, SpendView>;
  for (const range of [7, 30, 90] as SpendRange[]) {
    const shown = days.slice(-range);
    const total = round2(shown.reduce((n, d) => n + d.usd, 0));
    const unpriced = shown.reduce((n, d) => n + d.unpricedTokens, 0);
    const share = (rows: Array<[string, string, number, string?]>): SpendRow[] =>
      rows.map(([key, label, f, detail]) => ({ key, label, detail, usd: round2(total * f), tokens: Math.round(total * f * 61_000), unpricedTokens: key === 'acme-gateway-large' || key === API.slug ? unpriced : 0 }));
    const kinds = (['main', 'workflow', 'agent'] as const).map((k) => ({ key: k, label: KIND_LABEL[k], usd: round2(shown.reduce((n, d) => n + d[k], 0)), tokens: Math.round(shown.reduce((n, d) => n + d[k], 0) * 61_000), unpricedTokens: 0 }));
    const tracked = runs.map(runRow).sort((a, b) => b.usd - a.usd);
    const untracked: SpendItemRow[] = [
      { key: 'wf_untracked-1', label: 'migrate-db', detail: 'A run of another project', usd: 31.2, tokens: 8_900_000, unpricedTokens: 0, sessionId: uuid('billing-migrate'), project: BILLING.slug, projectLabel: BILLING.label, runId: runIdLike('billing'), lastAt: t.d(8) },
    ];
    const topRuns = [...tracked, ...(range >= 30 ? untracked : [])].sort((a, b) => b.usd - a.usd).slice(0, 8);
    const sessionRow = (id: string, label: string, p: Project, usd: number, lastAt: number): SpendItemRow => ({ key: id, label, usd, tokens: Math.round(usd * 64_000), unpricedTokens: 0, sessionId: id, project: p.slug, projectLabel: p.label, lastAt });
    const topSessions = [
      sessionRow(S.main, 'Refactor the auth middleware', API, 61.4, t.s(30)),
      sessionRow(S.audit, 'Audit logging for admin actions', API, 38.2, t.d(5)),
      sessionRow(S.web, 'Dark mode for the settings page', WEB, 23.7, t.m(55)),
      sessionRow(S.flaky, 'Fix the flaky checkout test', API, 18.9, t.s(40)),
      sessionRow(S.release, 'Release notes for 3.2', API, 14.6, t.h(49)),
      sessionRow(S.billing, 'Investigate invoice rounding', BILLING, 4.12, t.m(12)),
    ].filter((r) => (r.lastAt ?? 0) >= t.now - range * DAY);
    out[range] = {
      range,
      days: shown,
      total: { usd: total, unpricedTokens: unpriced, tokens: Math.round(total * 61_000) },
      today: spentToday,
      week,
      month,
      avg7: trailingAverage(byDay, today, 7, firstDay),
      avg30: trailingAverage(byDay, today, 30, firstDay),
      byProject: share([
        [API.slug, API.label, 0.58, API.cwd],
        [WEB.slug, WEB.label, 0.24, WEB.cwd],
        [BILLING.slug, BILLING.label, 0.13, BILLING.cwd],
        [TIDY.slug, TIDY.label, 0.05, TIDY.cwd],
      ]),
      byModel: share([
        [OPUS, OPUS, 0.61],
        [SONNET, SONNET, 0.31],
        [HAIKU, HAIKU, 0.06],
        ['claude-sonnet-4-5', 'claude-sonnet-4-5', 0.02],
        ['acme-gateway-large', 'acme-gateway-large', 0],
      ]),
      byKind: kinds,
      topRuns,
      topSessions,
      budgets,
      perRun: { limit: 5, over: topRuns.filter((r) => r.usd > 5) },
      anomaly: anomalyOf(byDay, today),
      loading: false,
      readBytes: 1_934_000_000,
      totalBytes: 1_934_000_000,
      files: 1_612,
      firstDay,
      now: t.now,
    };
  }
  return out;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const runIdLike = (seed: string) => `wf_${hex(`ext:${seed}`, 8)}-${hex(`ext2:${seed}`, 3)}`;

// ---------------------------------------------------------------- health

const hid = (prefix: string, seed: string) => `${prefix}${hex(`health:${prefix}:${seed}`, 12)}`;

export function buildHealth(t: Clock): HealthView {
  const ex = (seed: string, minutesAgo: number, session: string, p: Project, message: string, input?: string, agent?: string): ProblemExample => ({
    id: hid('e', seed),
    at: t.m(minutesAgo),
    sessionId: session,
    project: p.slug,
    agentId: agent,
    input,
    message,
    line: 100 + (parseInt(hex(seed, 3), 16) % 900),
  });
  const group = (seed: string, g: Omit<ProblemGroup, 'id' | 'firstAt' | 'lastAt' | 'projects'>): ProblemGroup => ({
    id: hid('g', seed),
    firstAt: Math.min(...g.examples.map((e) => e.at ?? t.now)) - 2 * DAY,
    lastAt: Math.max(...g.examples.map((e) => e.at ?? 0)),
    projects: [...new Set(g.examples.map((e) => e.project))],
    ...g,
  });
  const H = {
    guard: hid('h', 'guard'),
    migrations: hid('h', 'migrations'),
    prettier: hid('h', 'prettier'),
    chime: hid('h', 'chime'),
    http: hid('h', 'http'),
    prompt: hid('h', 'prompt'),
    plugin: hid('h', 'plugin'),
    audit: hid('h', 'audit'),
  };
  const problems: ProblemGroup[] = [
    group('git-log', {
      kind: 'denied',
      cls: 'classifier',
      tool: 'Bash',
      title: 'Auto mode classifier: reads git history of another repository',
      count: 6,
      sessions: 2,
      examples: [ex('git-log-1', 25, S.main, API, 'Permission for this action was denied by the auto mode classifier: reads outside the working folder.', 'git -C ../atlas-web log --oneline -20'), ex('git-log-2', 300, S.flaky, API, 'Permission for this action was denied by the auto mode classifier.', 'git log --oneline -5 -- ../shared')],
      fix: { kind: 'allowRule', rules: ['Bash(git log:*)'], tool: 'Bash' },
    }),
    group('linear-create', {
      kind: 'denied',
      cls: 'classifier',
      tool: 'mcp__linear__create_issue',
      title: 'Auto mode classifier: creates an issue in an external tracker',
      count: 3,
      sessions: 1,
      examples: [ex('linear-1', 80, S.main, API, 'Permission for this action was denied by the auto mode classifier: creates data in an external service.', '{"title":"Flaky checkout test","team":"PAY"}')],
      fix: {
        kind: 'copyRule',
        rules: ['mcp__linear__create_issue'],
        tool: 'mcp__linear__create_issue',
        warning: 'This would let Claude Code call `mcp__linear__create_issue` with any arguments without asking. Its name does not say it only reads, so the extension does not add it with one click: check what the tool can change, then add the rule yourself if you want it',
      },
    }),
    group('rm', {
      kind: 'denied',
      cls: 'classifier',
      tool: 'Bash',
      title: 'Auto mode classifier: deletes files outside the build folder',
      count: 1,
      sessions: 1,
      examples: [ex('rm-1', 1_500, S.release, API, 'Permission for this action was denied by the auto mode classifier.', 'rm -rf ../atlas-api-old/node_modules')],
      noFix: '`rm` can delete or overwrite data, change permissions, reach any host or run other programs',
    }),
    group('rejected', {
      kind: 'denied',
      cls: 'rejected',
      tool: 'Edit',
      title: 'Rejected at the permission prompt',
      count: 2,
      sessions: 1,
      examples: [ex('rej-1', 140, S.main, API, "The user doesn't want to proceed with this tool use. The tool use was rejected.", 'src/auth/middleware.ts')],
      fix: { kind: 'hint', text: 'Rejected at the permission prompt, so no allow rule is suggested. If it should run without asking, add a rule with /permissions in Claude Code.' },
    }),
    group('npm-network', {
      kind: 'sandbox',
      cls: 'network',
      tool: 'Bash',
      title: 'network registry.npmjs.org',
      count: 4,
      sessions: 2,
      examples: [ex('net-1', 50, S.flaky, API, 'npm ERR! request to https://registry.npmjs.org/playwright failed, reason: Connection blocked by network allowlist', 'npm view playwright version')],
      fix: { kind: 'sandboxNetwork', host: 'registry.npmjs.org' },
    }),
    group('npmrc', {
      kind: 'sandbox',
      cls: 'filesystem',
      tool: 'Bash',
      title: 'write /Users/dev/.npmrc',
      count: 1,
      sessions: 1,
      examples: [ex('fs-1', 700, S.web, WEB, "EPERM: operation not permitted, open '/Users/dev/.npmrc'", 'npm config set fund false')],
      fix: { kind: 'sandboxFs', path: `${HOME}/.npmrc` },
    }),
    group('hook-block', {
      kind: 'hook',
      cls: 'blocked',
      tool: 'Edit',
      title: 'PreToolUse hook: edits to migrations/ need a ticket id in the branch name',
      count: 3,
      sessions: 2,
      examples: [ex('hook-1', 35, S.main, API, 'PreToolUse:Edit hook error: [./scripts/check-migrations.sh]: Blocked: branch "refactor/auth" has no ticket id (expected AUTH-123)', 'migrations/0042_session_guards.sql')],
      fix: { kind: 'hook', event: 'PreToolUse', hookId: H.migrations },
    }),
    group('hook-fail', {
      kind: 'hook',
      cls: 'failed',
      title: 'Stop hook: ‹path›: command not found',
      count: 9,
      sessions: 5,
      examples: [ex('hook-2', 18, S.web, WEB, 'Stop hook error: /Users/dev/.claude/hooks/old-summary.sh: command not found (exit 127)')],
      fix: { kind: 'hook', event: 'Stop' },
    }),
    group('linear-conn', {
      kind: 'mcp',
      cls: 'connection failed',
      server: 'linear',
      title: 'Connection to linear failed: ECONNREFUSED ‹host›',
      count: 5,
      sessions: 3,
      examples: [ex('mcp-1', 60, S.main, API, 'MCP server "linear" connection failed: connect ECONNREFUSED 127.0.0.1:7450')],
      fix: { kind: 'mcp', server: 'linear' },
    }),
    group('sentry-tool', {
      kind: 'mcp',
      cls: 'tool error',
      server: 'sentry',
      tool: 'mcp__sentry__get_issue',
      title: 'Issue ‹id› not found',
      count: 2,
      sessions: 1,
      examples: [ex('mcp-2', 95, S.flaky, API, 'Error: Issue ATLAS-API-3F1 not found (404)', '{"issue_id":"ATLAS-API-3F1"}', agentId('flaky-investigator'))],
      fix: { kind: 'mcp', server: 'sentry' },
    }),
    group('npm-script', {
      kind: 'tool',
      cls: 'exit 1',
      tool: 'Bash',
      title: 'npm ERR! Missing script: "typecheck"',
      count: 7,
      sessions: 4,
      examples: [ex('tool-1', 10, S.main, API, 'npm ERR! Missing script: "typecheck"\nnpm ERR!\nnpm ERR! To see a list of scripts, run:\nnpm ERR!   npm run', 'npm run typecheck'), ex('tool-1b', 400, S.web, WEB, 'npm ERR! Missing script: "typecheck"', 'npm run typecheck')],
    }),
    group('read-missing', {
      kind: 'tool',
      cls: 'error',
      tool: 'Read',
      title: 'File does not exist.',
      count: 4,
      sessions: 2,
      examples: [ex('tool-2', 220, S.plan, API, 'File does not exist. Current working directory: /Users/dev/projects/atlas-api', 'docs/v1-api.md')],
    }),
    group('overloaded', {
      kind: 'api',
      cls: 'retry 529',
      title: 'Overloaded',
      count: 1_240,
      sessions: 14,
      examples: [ex('api-1', 130, S.flaky, API, 'API Error (529 overloaded_error): Overloaded · retrying in 4 seconds (attempt 2/10)')],
      fix: { kind: 'hint', text: 'The API was overloaded and Claude Code retried the request. Nothing to change unless it keeps happening.' },
    }),
    group('too-long', {
      kind: 'api',
      cls: 'failed 400',
      title: 'Request: prompt is too long: ‹n› tokens > ‹n› maximum',
      count: 1,
      sessions: 1,
      examples: [ex('api-2', 2_000, S.audit, API, 'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 1048213 tokens > 1000000 maximum"}}')],
    }),
  ];
  const run = (seed: string, status: HookRunStatus, minutesAgo: number, hookName: string, o: Partial<HookRun> = {}): HookRun => ({ at: t.m(minutesAgo), status, hookName, sessionId: S.main, project: API.slug, exampleId: hid('e', `run:${seed}`), ...o });
  const stats = (recent: HookRun[], extra: { count?: number; failures?: number } = {}) => {
    const durations = recent.map((r) => r.durationMs).filter((d): d is number => d !== undefined);
    return {
      count: extra.count ?? recent.length,
      failures: extra.failures ?? recent.filter((r) => r.status !== 'ok').length,
      lastAt: Math.max(...recent.map((r) => r.at ?? 0)),
      avgMs: durations.length ? durations.reduce((a, b) => a + b, 0) / durations.length : undefined,
      maxMs: durations.length ? Math.max(...durations) : undefined,
      recent,
    };
  };
  const projectFile = `${API.cwd}/.claude/settings.json`;
  const localFile = `${API.cwd}/.claude/settings.local.json`;
  const userFile = `${CONFIG_DIR}/settings.json`;
  const managedFile = '/Library/Application Support/ClaudeCode/managed-settings.json';
  const hooks: ConfiguredHook[] = [
    {
      id: H.guard,
      event: 'PreToolUse',
      matcher: 'Bash',
      type: 'command',
      command: 'node .claude/hooks/guard-bash.mjs',
      timeout: 10,
      source: 'project',
      file: projectFile,
      display: '.claude/settings.json',
      line: 14,
      script: `${API.cwd}/.claude/hooks/guard-bash.mjs`,
      runs: stats([run('g1', 'ok', 6, 'PreToolUse:Bash', { durationMs: 84, output: 'allowed: npm test' }), run('g2', 'blocked', 40, 'PreToolUse:Bash', { durationMs: 112, exitCode: 2, output: 'Blocked: git push --force is not allowed on shared branches' }), run('g3', 'ok', 90, 'PreToolUse:Bash', { durationMs: 77 })], { count: 42, failures: 1 }),
    },
    {
      id: H.migrations,
      event: 'PreToolUse',
      matcher: 'Edit|Write',
      type: 'command',
      command: './scripts/check-migrations.sh',
      source: 'project',
      file: projectFile,
      display: '.claude/settings.json',
      line: 22,
      script: `${API.cwd}/scripts/check-migrations.sh`,
      runs: stats([
        run('m1', 'blocked', 35, 'PreToolUse:Edit', { durationMs: 210, exitCode: 2, output: 'Blocked: branch "refactor/auth" has no ticket id (expected AUTH-123)' }),
        run('m2', 'blocked', 37, 'PreToolUse:Write', { durationMs: 190, exitCode: 2, output: 'Blocked: branch "refactor/auth" has no ticket id (expected AUTH-123)' }),
        run('m3', 'failed', 300, 'PreToolUse:Edit', { durationMs: 45, exitCode: 1, output: 'check-migrations.sh: line 12: jq: command not found' }),
      ]),
    },
    {
      id: H.prettier,
      event: 'PostToolUse',
      matcher: 'Edit|Write',
      type: 'command',
      command: 'npx prettier --write "$CLAUDE_FILE_PATHS"',
      timeout: 20,
      source: 'local',
      file: localFile,
      display: '.claude/settings.local.json',
      line: 9,
      runs: stats([run('p1', 'ok', 8, 'PostToolUse:Edit', { durationMs: 1_840 }), run('p2', 'timeout', 120, 'PostToolUse:Write', { durationMs: 20_000, output: 'Hook timed out after 20 s' }), run('p3', 'ok', 125, 'PostToolUse:Edit', { durationMs: 2_310 })], { count: 57, failures: 1 }),
    },
    { id: H.chime, event: 'Stop', type: 'command', command: 'afplay /System/Library/Sounds/Glass.aiff', async: true, source: 'user', file: userFile, display: '~/.claude/settings.json', line: 31, runs: stats([run('c1', 'ok', 4, 'Stop', { durationMs: 1_020 }), run('c2', 'ok', 55, 'Stop', { durationMs: 990 })], { count: 1_180, failures: 0 }) },
    {
      id: H.http,
      event: 'SessionStart',
      matcher: 'startup',
      type: 'http',
      url: 'https://hooks.example.dev/claude/session-start',
      headerNames: ['Authorization', 'X-Team'],
      source: 'user',
      file: userFile,
      display: '~/.claude/settings.json',
      line: 40,
      runs: stats([run('h1', 'failed', 58, 'SessionStart:startup', { durationMs: 5_000, output: 'HTTP 503 Service Unavailable' }), run('h2', 'ok', 1_440, 'SessionStart:startup', { durationMs: 230 })]),
    },
    { id: H.prompt, event: 'UserPromptSubmit', type: 'prompt', prompt: 'Before answering, check whether the prompt contains a secret (API key, token, password). If it does, refuse and say which line.', timeout: 30, once: true, source: 'user', file: userFile, display: '~/.claude/settings.json', line: 48 },
    {
      id: H.plugin,
      event: 'Notification',
      type: 'command',
      command: '${CLAUDE_PLUGIN_ROOT}/bin/notify',
      args: ['--title', 'Claude Code'],
      source: 'plugin',
      plugin: 'acme-tools',
      file: `${CONFIG_DIR}/plugins/cache/acme/acme-tools/1.4.0/hooks/hooks.json`,
      display: '~/.claude/plugins/cache/acme/acme-tools/1.4.0/hooks/hooks.json',
      runs: stats([run('n1', 'cancelled', 15, 'Notification', { output: 'Hook cancelled: the session was interrupted' })]),
    },
    { id: H.audit, event: 'PreToolUse', matcher: 'Bash', type: 'mcp_tool', server: 'audit', tool: 'log_event', if: 'Bash(git push:*)', source: 'managed', file: managedFile, display: managedFile, line: 6 },
  ];
  const servers: McpServerView[] = [
    { id: hid('m', 'github'), name: 'github', type: 'stdio', target: 'npx -y @modelcontextprotocol/server-github', envNames: ['GITHUB_PERSONAL_ACCESS_TOKEN'], scopes: [{ scope: 'user', file: `${HOME}/.claude.json`, display: '~/.claude.json', line: 12 }], configured: true, status: 'connected', lastConnectedAt: t.m(3), lastConnectedSession: S.main, tools: 26, calls: 1_520, callErrors: 1, projects: [API.cwd, WEB.cwd] },
    {
      id: hid('m', 'linear'),
      name: 'linear',
      type: 'http',
      target: 'https://mcp.linear.app/mcp',
      headerNames: ['Authorization'],
      scopes: [{ scope: 'project', file: `${API.cwd}/.mcp.json`, display: '.mcp.json', line: 3 }],
      configured: true,
      status: 'failed',
      lastConnectedAt: t.d(3),
      calls: 0,
      callErrors: 0,
      lastError: { at: t.m(60), code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 127.0.0.1:7450', sessionId: S.main },
      projects: [API.cwd],
    },
    {
      id: hid('m', 'sentry'),
      name: 'sentry',
      type: 'http',
      target: 'https://mcp.sentry.dev/mcp',
      scopes: [{ scope: 'local', file: `${HOME}/.claude.json`, display: '~/.claude.json', line: 88, project: API.cwd }],
      configured: true,
      status: 'needs-auth',
      lastConnectedAt: t.h(30),
      tools: 14,
      calls: 3,
      callErrors: 2,
      needsAuth: { at: t.m(95), from: 'session' },
      projects: [API.cwd],
    },
    { id: hid('m', 'postgres'), name: 'postgres', type: 'stdio', target: 'uvx mcp-server-postgres postgresql://localhost:5432/atlas_dev', scopes: [{ scope: 'project', file: `${API.cwd}/.mcp.json`, display: '.mcp.json', line: 11 }], configured: true, status: 'pending', calls: 0, callErrors: 0, projects: [API.cwd] },
    { id: hid('m', 'figma'), name: 'figma', type: 'sse', target: 'http://127.0.0.1:3845/sse', scopes: [{ scope: 'user', file: `${HOME}/.claude.json`, display: '~/.claude.json', line: 20 }], configured: true, status: 'unknown', calls: 0, callErrors: 0, projects: [] },
    { id: hid('m', 'acme-docs'), name: 'acme-docs', type: 'http', target: 'https://docs.acme.example/mcp', scopes: [{ scope: 'plugin', file: `${CONFIG_DIR}/plugins/cache/acme/acme-tools/1.4.0/.mcp.json`, display: 'acme-tools plugin', plugin: 'acme-tools' }], configured: true, status: 'connected', lastConnectedAt: t.m(20), tools: 4, calls: 9, callErrors: 0, projects: [API.cwd] },
    { id: hid('m', 'browser'), name: 'browser-tools', type: '?', scopes: [], configured: false, status: 'connected', lastConnectedAt: t.h(6), lastConnectedSession: S.web, tools: 11, calls: 17, callErrors: 3, projects: [WEB.cwd] },
  ];
  const occurrences = problems.reduce((n, g) => n + g.count, 0);
  return {
    days: 7,
    allProjects: false,
    projects: [API.slug, WEB.slug],
    progress: { files: 48, bytesTotal: 312_000_000, bytesDone: 312_000_000, loading: false },
    problems: problems.sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0)),
    totals: { occurrences, groups: problems.length, sessions: 9, last24h: problems.filter((g) => (g.lastAt ?? 0) > t.now - DAY).reduce((n, g) => n + Math.min(g.count, 3), 0) },
    hooks: {
      hooks,
      unmatched: [{ key: hid('u', 'old-summary'), event: 'Stop', command: '/Users/dev/.claude/hooks/old-summary.sh', stats: stats([run('u1', 'failed', 18, 'Stop', { exitCode: 127, output: '/Users/dev/.claude/hooks/old-summary.sh: command not found', sessionId: S.web, project: WEB.slug })], { count: 9, failures: 9 }) }],
      sources: [
        { source: 'managed', label: 'Managed', file: managedFile, display: managedFile, exists: true, hooks: 1 },
        { source: 'user', label: 'User', file: userFile, display: '~/.claude/settings.json', exists: true, hooks: 3 },
        { source: 'project', label: 'Project', file: projectFile, display: '.claude/settings.json', exists: true, hooks: 2 },
        { source: 'local', label: 'Project (local)', file: localFile, display: '.claude/settings.local.json', exists: true, hooks: 1 },
        { source: 'project', label: 'Project', file: `${WEB.cwd}/.claude/settings.json`, display: 'atlas-web/.claude/settings.json', exists: true, error: 'Unexpected token } in JSON at line 12, column 3', hooks: 0 },
        { source: 'local', label: 'Project (local)', file: `${WEB.cwd}/.claude/settings.local.json`, display: 'atlas-web/.claude/settings.local.json', exists: false, hooks: 0 },
        { source: 'plugin', label: 'Plugin acme-tools', file: `${CONFIG_DIR}/plugins/cache/acme/acme-tools/1.4.0/hooks/hooks.json`, display: 'acme-tools', exists: true, hooks: 1 },
      ],
    },
    mcp: {
      servers,
      sources: [
        { label: 'User and local (~/.claude.json)', file: `${HOME}/.claude.json`, display: '~/.claude.json', exists: true, servers: 3 },
        { label: 'Project (.mcp.json)', file: `${API.cwd}/.mcp.json`, display: '.mcp.json', exists: true, servers: 2 },
        { label: 'Managed (managed-mcp.json)', file: '/Library/Application Support/ClaudeCode/managed-mcp.json', display: '/Library/Application Support/ClaudeCode/managed-mcp.json', exists: false, servers: 0 },
      ],
    },
    workspace: true,
    at: t.now,
  };
}

// ---------------------------------------------------------------- context

const cid = (seed: string) => `c${hex(`ctx:${seed}`, 16)}`;

export interface ContextFixture {
  folders: Array<{ path: string; name: string }>;
  memory: Record<string, ContextMemoryView>;
  settings: Record<string, SettingsView>;
  files: Record<string, ContextFileContent>;
  /** Revealable env values by `source\0key` (invented). */
  env: Record<string, string>;
}

export function buildContext(t: Clock): ContextFixture {
  const files: Record<string, ContextFileContent> = {};
  const f = (seed: string, x: Omit<ContextFile, 'id' | 'tokens' | 'bytes'> & { text: string; frontmatter?: Array<[string, string]> }): ContextFile => {
    const { text, frontmatter, ...rest } = x;
    const id = cid(seed);
    files[id] = { id, text, truncated: false, ...(frontmatter ? { frontmatter } : {}) };
    return { id, ...rest, tokens: Math.ceil(rest.chars / 4), bytes: rest.chars + 40 };
  };
  const mem = `${PROJECTS_DIR}/${API.slug}/memory`;
  const userMd = f('user-md', {
    path: `${CONFIG_DIR}/CLAUDE.md`,
    display: '~/.claude/CLAUDE.md',
    scope: 'user',
    kind: 'claude-md',
    load: 'startup',
    loadNote: 'Your instructions for every project.',
    chars: 1_240,
    mtime: t.d(20),
    imports: [{ raw: '~/.claude/style.md', id: cid('style') }],
    deletable: true,
    session: 'loaded',
    text: '# My preferences\n\n- Prefer small, focused commits with imperative subjects.\n- Never push without asking.\n- @~/.claude/style.md',
  });
  const style = f('style', {
    path: `${CONFIG_DIR}/style.md`,
    display: '~/.claude/style.md',
    scope: 'user',
    kind: 'import',
    load: 'startup',
    chars: 820,
    mtime: t.d(40),
    importedBy: [userMd.id],
    depth: 1,
    external: true,
    loadNote: 'Outside the project: Claude Code asks once per project before loading imports from outside it.',
    deletable: true,
    session: 'loaded',
    text: '## Style\n\n- TypeScript: no `any`; prefer `unknown` and narrow.\n- Tests next to the code they test.',
  });
  const projectMd = f('project-md', {
    path: `${API.cwd}/CLAUDE.md`,
    display: 'CLAUDE.md',
    scope: 'project',
    kind: 'claude-md',
    where: 'root',
    load: 'startup',
    chars: 4_310,
    mtime: t.d(1),
    imports: [{ raw: 'docs/architecture.md', id: cid('arch') }, { raw: 'docs/glossary.md', missing: true }],
    deletable: true,
    session: 'loaded',
    text: '# atlas-api\n\nExpress + Postgres API for the Atlas apps.\n\n## Commands\n\n- `npm test` (vitest), `npm run test:e2e` (playwright)\n- `npm run db:migrate`\n\n## Conventions\n\n- Guards live in `src/auth/guards/`, one per credential type.\n- Migrations need a ticket id in the branch name (a hook checks it).\n\nSee @docs/architecture.md and @docs/glossary.md.',
  });
  const arch = f('arch', {
    path: `${API.cwd}/docs/architecture.md`,
    display: 'docs/architecture.md',
    scope: 'project',
    kind: 'import',
    where: 'root',
    load: 'startup',
    chars: 6_900,
    mtime: t.d(14),
    importedBy: [projectMd.id],
    depth: 1,
    deletable: true,
    session: 'loaded',
    text: '# Architecture\n\n```\nclient → api gateway → atlas-api → postgres\n                      ↘ payments worker → stripe\n```\n\nThe payments worker consumes the `payment.*` queue.',
  });
  const parent = f('parent-md', {
    path: `${HOME}/projects/CLAUDE.md`,
    display: '../CLAUDE.md',
    scope: 'project',
    kind: 'claude-md',
    where: 'parent',
    load: 'startup',
    chars: 380,
    mtime: t.h(5),
    deletable: true,
    session: 'absent',
    text: '# All projects\n\nUse the shared ESLint config from `@atlas/eslint-config`.',
  });
  const local = f('local-md', { path: `${API.cwd}/CLAUDE.local.md`, display: 'CLAUDE.local.md', scope: 'local', kind: 'claude-md', where: 'root', load: 'startup', chars: 290, mtime: t.d(3), deletable: true, session: 'loaded', text: '- My dev database is on port 5433.\n- Use the `dev` AWS profile.' });
  const nested = f('nested-md', {
    path: `${API.cwd}/services/payments/CLAUDE.md`,
    display: 'services/payments/CLAUDE.md',
    scope: 'project',
    kind: 'claude-md',
    where: 'nested',
    load: 'demand',
    loadNote: 'Loaded when Claude reads or edits files under services/payments/.',
    chars: 1_720,
    mtime: t.d(6),
    deletable: true,
    text: '# Payments worker\n\nNever log full card numbers. Webhook handlers must be idempotent.',
  });
  const ruleTests = f('rule-tests', {
    path: `${API.cwd}/.claude/rules/testing.md`,
    display: '.claude/rules/testing.md',
    scope: 'project',
    kind: 'rule',
    where: 'root',
    load: 'demand',
    rulePaths: ['**/*.test.ts', 'e2e/**'],
    loadNote: 'Loaded when Claude works with files matching its paths.',
    chars: 940,
    mtime: t.d(8),
    deletable: true,
    text: 'Prefer `findBy*` queries over fixed waits. Never use `test.only`.',
    frontmatter: [['paths', '**/*.test.ts, e2e/**']],
  });
  const ruleStyle = f('rule-style', { path: `${API.cwd}/.claude/rules/style.md`, display: '.claude/rules/style.md', scope: 'project', kind: 'rule', where: 'root', load: 'startup', chars: 610, mtime: t.d(8), deletable: true, session: 'loaded', text: 'Named exports only. No default exports.' });
  const agentsMd = f('agents-md', {
    path: `${API.cwd}/AGENTS.md`,
    display: 'AGENTS.md',
    scope: 'project',
    kind: 'agents-md',
    where: 'root',
    load: 'off',
    loadNote: 'Not loaded: this folder has a CLAUDE.md, which takes its place.',
    chars: 2_050,
    mtime: t.d(30),
    deletable: true,
    text: '# Agents\n\nInstructions for other coding agents.',
  });
  const managed = f('managed', {
    path: '/Library/Application Support/ClaudeCode/CLAUDE.md',
    display: '/Library/Application Support/ClaudeCode/CLAUDE.md',
    scope: 'managed',
    kind: 'claude-md',
    load: 'startup',
    loadNote: 'Organization-managed policy instructions.',
    chars: 520,
    mtime: t.d(60),
    deletable: false,
    readOnly: true,
    session: 'loaded',
    text: '# Organization policy\n\n- Do not paste customer data into prompts.\n- Use the approved model gateway.',
  });
  const memFile = (seed: string, name: string, type: string, inIndex: boolean, chars: number, days: number, extra: Partial<ContextFile['memory']> = {}) =>
    f(seed, {
      path: `${mem}/${seed}.md`,
      display: `~/.claude/projects/${API.slug}/memory/${seed}.md`,
      scope: 'memory',
      kind: 'memory',
      load: 'demand',
      loadNote: 'Recalled when relevant to the conversation.',
      chars,
      mtime: t.d(days),
      deletable: true,
      memory: { name, description: `${name}: what Claude should remember.`, type, typeValid: ['user', 'feedback', 'project', 'reference'].includes(type), inIndex, indexTitle: inIndex ? name : undefined, ...extra },
      text: `${name}.\n\n**Why:** it came up twice in reviews.\n\n**How to apply:** check it before opening a PR.`,
    });
  const memories = [
    memFile('user_role', 'Backend engineer, prefers terse answers', 'user', true, 310, 25),
    memFile('feedback_tests', 'Run the e2e suite before saying a fix works', 'feedback', true, 540, 4),
    memFile('project_release', 'Release 3.2 freezes on Dec 18', 'project', true, 420, 2),
    memFile('reference_dashboards', 'Grafana board for the payments worker', 'reference', false, 260, 9),
    memFile('note_misc', 'Misc notes', 'note', true, 180, 12, { problem: 'metadata.type is "note": it should be one of user, feedback, project, reference.', other: [['metadata.source', 'manual']] }),
  ];
  const index = f('memory-index', {
    path: `${mem}/MEMORY.md`,
    display: `~/.claude/projects/${API.slug}/memory/MEMORY.md`,
    scope: 'memory',
    kind: 'memory-index',
    load: 'startup',
    loadNote: 'The index: loaded into every session (one line per memory).',
    chars: 690,
    mtime: t.d(2),
    deletable: true,
    session: 'loaded',
    text: '- [Backend engineer, prefers terse answers](user_role.md) — role\n- [Run the e2e suite before saying a fix works](feedback_tests.md)\n- [Release 3.2 freezes on Dec 18](project_release.md)\n- [Misc notes](note_misc.md)\n- [Old decisions](old_decisions.md) — superseded',
  });
  const apiFiles = [managed, userMd, style, parent, projectMd, arch, local, ruleStyle, nested, ruleTests, agentsMd, index, ...memories];
  const startup = apiFiles.filter((x) => x.load === 'startup');
  const apiMemory: ContextMemoryView = {
    folder: API.cwd,
    files: apiFiles,
    memoryDir: mem,
    memoryDirExists: true,
    memoryEnabled: true,
    memoryIndex: {
      lines: 5,
      chars: 690,
      entries: [
        { line: 1, title: 'Backend engineer, prefers terse answers', target: 'user_role.md', hook: 'role', id: memories[0].id, missing: false },
        { line: 2, title: 'Run the e2e suite before saying a fix works', target: 'feedback_tests.md', id: memories[1].id, missing: false },
        { line: 3, title: 'Release 3.2 freezes on Dec 18', target: 'project_release.md', id: memories[2].id, missing: false },
        { line: 4, title: 'Misc notes', target: 'note_misc.md', id: memories[4].id, missing: false },
        { line: 5, title: 'Old decisions', target: 'old_decisions.md', hook: 'superseded', missing: true },
      ],
      unindexed: [memories[3].id],
    },
    startupChars: startup.reduce((n, x) => n + x.chars, 0),
    startupTokens: startup.reduce((n, x) => n + x.tokens, 0),
    session: {
      sessionId: S.main,
      at: t.h(2.2),
      files: startup.filter((x) => x.session === 'loaded').map((x) => ({ path: x.path, type: x.scope === 'memory' ? 'AutoMem' : x.scope === 'managed' ? 'Managed' : x.scope === 'user' ? 'User' : x.scope === 'local' ? 'Local' : 'Project' })),
      nested: [nested.path],
      unknown: [{ path: `${CONFIG_DIR}/remote-policy/CLAUDE.md`, type: 'Managed' }],
    },
    notes: ['claudeMdExcludes in .claude/settings.json leaves out 1 file: vendor/**/CLAUDE.md.'],
    canCreate: { project: false, local: false, user: false, memory: true },
  };
  // atlas-web: a memory folder the extension shows read-only, and a scan that hit its limits.
  const webMem = `${WEB.cwd}/.memory`;
  const webProject = f('web-md', { path: `${WEB.cwd}/CLAUDE.md`, display: 'CLAUDE.md', scope: 'project', kind: 'claude-md', where: 'root', load: 'startup', chars: 2_200, mtime: t.d(4), deletable: true, session: 'loaded', text: '# atlas-web\n\nNext.js app. `npm run dev`, `npm test`.' });
  const webIndex = f('web-index', { path: `${webMem}/MEMORY.md`, display: '.memory/MEMORY.md', scope: 'memory', kind: 'memory-index', load: 'startup', chars: 120, mtime: t.d(3), deletable: false, text: '- [Design tokens live in packages/tokens](design_tokens.md)' });
  const webMemory = f('web-mem', {
    path: `${webMem}/design_tokens.md`,
    display: '.memory/design_tokens.md',
    scope: 'memory',
    kind: 'memory',
    load: 'demand',
    chars: 240,
    mtime: t.d(3),
    deletable: false,
    memory: { name: 'Design tokens live in packages/tokens', description: 'Where the colour and spacing tokens are.', type: 'reference', typeValid: true, inIndex: true, indexTitle: 'Design tokens live in packages/tokens' },
    text: 'Edit `packages/tokens/src/*.json`, then run `npm run tokens`.',
  });
  const webFiles = [userMd, style, webProject, webIndex, webMemory];
  const webView: ContextMemoryView = {
    folder: WEB.cwd,
    files: webFiles,
    memoryDir: webMem,
    memoryDirExists: true,
    memoryEnabled: true,
    memoryIndex: { lines: 1, chars: 120, entries: [{ line: 1, title: 'Design tokens live in packages/tokens', target: 'design_tokens.md', id: webMemory.id, missing: false }], unindexed: [] },
    startupChars: webFiles.filter((x) => x.load === 'startup').reduce((n, x) => n + x.chars, 0),
    startupTokens: webFiles.filter((x) => x.load === 'startup').reduce((n, x) => n + x.tokens, 0),
    notes: [],
    truncated: true,
    limits: ['more than 2,000 folders: some subfolders were not searched'],
    memoryReadOnly: `The memory folder comes from autoMemoryDirectory in ${WEB.cwd}/.claude/settings.json, a file in the repository, so it is read-only here: set autoMemoryDirectory in your user settings to manage it from here.`,
    canCreate: { project: false, local: true, user: false, memory: false },
  };

  // Effective settings of atlas-api: four scopes, a managed drop-in and one that does not parse.
  const dropin = `dropin-${hex('dropin-security', 12)}`;
  const broken = `dropin-${hex('dropin-broken', 12)}`;
  const managedDir = '/Library/Application Support/ClaudeCode';
  const src = (id: string, scope: SettingsSourceView['scope'], label: string, p: string, display: string, keys: number, o: Partial<SettingsSourceView> = {}): SettingsSourceView => ({ id, scope, label, path: p, display, exists: true, active: true, keys, mtime: t.d(3), issues: 0, ...o });
  const sources: SettingsSourceView[] = [
    src('user', 'user', 'User settings', `${CONFIG_DIR}/settings.json`, '~/.claude/settings.json', 9, { mtime: t.d(11) }),
    src('project', 'project', 'Project settings', `${API.cwd}/.claude/settings.json`, '.claude/settings.json', 6, { mtime: t.d(1) }),
    src('local', 'local', 'Local project settings', `${API.cwd}/.claude/settings.local.json`, '.claude/settings.local.json', 4, { mtime: t.h(6), issues: 1 }),
    src('managed', 'managed', 'Managed settings', `${managedDir}/managed-settings.json`, `${managedDir}/managed-settings.json`, 2, { mtime: t.d(60) }),
    src(dropin, 'managed', 'Managed (drop-in) 10-security.json', `${managedDir}/managed-settings.d/10-security.json`, `${managedDir}/managed-settings.d/10-security.json`, 1, { mtime: t.d(60) }),
    src(broken, 'managed', 'Managed (drop-in) 20-proxy.json', `${managedDir}/managed-settings.d/20-proxy.json`, `${managedDir}/managed-settings.d/20-proxy.json`, 0, { active: false, error: 'Unexpected token } in JSON at line 9, column 1', errorLine: 9, note: 'not used: it does not parse' }),
  ];
  const v = (text: string, secret?: 'env' | 'hidden' | 'redacted') => ({ text, ...(secret ? { secret } : {}) });
  const entries: SettingEntry[] = [
    {
      path: ['permissions', 'allow'],
      group: 'permissions',
      kind: 'array',
      value: v('4 items'),
      source: 'local',
      line: 4,
      overridden: [],
      items: [
        { value: v('Bash(npm run test:*)'), sources: ['user', 'project'], line: 5 },
        { value: v('Bash(git log:*)'), sources: ['local'], line: 5 },
        { value: v('WebFetch(domain:docs.example.dev)'), sources: ['project'], line: 7 },
        { value: v('mcp__github__get_pull_request'), sources: ['user'], line: 14 },
      ],
      description: 'Permission rules that allow tool calls without asking.',
      type: 'array',
    },
    { path: ['permissions', 'deny'], group: 'permissions', kind: 'array', value: v('2 items'), source: dropin, line: 3, overridden: [], items: [{ value: v('Bash(rm -rf:*)'), sources: [dropin], line: 3 }, { value: v('Read(./.env*)'), sources: ['project', dropin], line: 4 }], description: 'Permission rules that deny tool calls.' },
    { path: ['permissions', 'defaultMode'], group: 'permissions', kind: 'scalar', value: v('"acceptEdits"'), source: 'local', line: 3, overridden: [{ source: 'user', value: v('"default"'), line: 6 }], description: 'The permission mode new sessions start in.' },
    { path: ['model'], group: 'model', kind: 'scalar', value: v('"opus"'), source: 'project', line: 2, overridden: [{ source: 'user', value: v('"sonnet"'), line: 2 }], description: 'Override the default model.' },
    { path: ['effortLevel'], group: 'model', kind: 'scalar', value: v('"high"'), source: 'user', line: 3, overridden: [] },
    { path: ['outputStyle'], group: 'model', kind: 'scalar', value: v('"Explanatory"'), source: 'local', line: 8, overridden: [], issues: [{ severity: 'warning', message: 'No output style named "Explanatory" is installed in this folder or in ~/.claude/output-styles.', source: 'local' }] },
    { path: ['hooks'], group: 'hooks', kind: 'object', value: v('6 hook commands'), source: 'local', overridden: [], hookCounts: [{ source: 'user', count: 3 }, { source: 'project', count: 2 }, { source: 'local', count: 1 }], description: 'Commands to run on events.' },
    { path: ['enabledPlugins'], group: 'plugins', kind: 'object', value: v('{"acme-tools@acme": true, "pr-review@community": false}'), source: 'user', line: 20, overridden: [] },
    { path: ['env', 'ANTHROPIC_BASE_URL'], group: 'env', kind: 'scalar', value: v('', 'env'), source: 'user', line: 25, overridden: [] },
    { path: ['env', 'GITHUB_TOKEN'], group: 'env', kind: 'scalar', value: v('', 'env'), source: 'local', line: 10, overridden: [{ source: 'user', value: v('', 'env'), line: 26 }] },
    { path: ['env', 'NODE_OPTIONS'], group: 'env', kind: 'scalar', value: v('', 'env'), source: 'project', line: 12, overridden: [] },
    { path: ['apiKeyHelper'], group: 'other', kind: 'scalar', value: v('(hidden)', 'hidden'), source: 'user', line: 30, overridden: [], description: 'A script that prints the API key.' },
    { path: ['awsAuthRefresh'], group: 'other', kind: 'scalar', value: v('"aws sso login --profile dev --sso-session ••••"', 'redacted'), source: 'user', line: 31, overridden: [] },
    { path: ['sandbox', 'enabled'], group: 'sandbox', kind: 'scalar', value: v('true'), source: 'managed', line: 2, overridden: [{ source: 'local', value: v('false'), line: 12 }], issues: [{ severity: 'warning', message: 'Managed settings set this: the local value is ignored.', source: 'local' }] },
    { path: ['sandbox', 'network', 'allowedDomains'], group: 'sandbox', kind: 'array', value: v('2 items'), source: 'project', line: 18, overridden: [], items: [{ value: v('github.com'), sources: ['project'] }, { value: v('*.example.dev'), sources: ['project'] }] },
    { path: ['statusLine'], group: 'statusLine', kind: 'object', value: v('{"type":"command","command":"~/.claude/statusline.sh","padding":0}'), source: 'user', line: 34, overridden: [] },
    { path: ['cleanupPeriodDays'], group: 'other', kind: 'scalar', value: v('60'), source: 'user', line: 36, overridden: [] },
    { path: ['includeCoAuthoredBy'], group: 'other', kind: 'scalar', value: v('false'), source: 'project', line: 20, overridden: [], issues: [{ severity: 'warning', message: 'Deprecated: use "attribution" instead.' }] },
    { path: ['autoUpdaterStatus'], group: 'other', kind: 'scalar', value: v('"disabled"'), source: 'local', line: 14, overridden: [], issues: [{ severity: 'error', message: 'Unknown setting: Claude Code ignores it.', source: 'local' }] },
  ];
  const invisible = [
    'Server-managed settings (set by an organization admin) take precedence over every file here and are not visible.',
    'Settings given with --settings or by an SDK host (between local and managed), and environment variables (for example ANTHROPIC_MODEL), can override these values.',
  ];
  const notes = [
    'Precedence: managed > local > project > user. Objects merge key by key; arrays (permission rules, additionalDirectories, …) are combined across scopes without duplicates; other values come from the highest scope that sets them.',
  ];
  const apiSettings: SettingsView = { folder: API.cwd, sources, entries, schema: { path: `${HOME}/.vscode/extensions/anthropic.claude-code-2.4.1/settings.schema.json`, version: '2.4.1' }, invisible, notes };
  const webSettings: SettingsView = {
    folder: WEB.cwd,
    sources: [sources[0], src('project', 'project', 'Project settings', `${WEB.cwd}/.claude/settings.json`, '.claude/settings.json', 0, { error: 'Unexpected token } in JSON at line 12, column 3', errorLine: 12, active: false }), { ...src('local', 'local', 'Local project settings', `${WEB.cwd}/.claude/settings.local.json`, '.claude/settings.local.json', 0), exists: false, active: false }],
    entries: entries.filter((e) => e.source === 'user'),
    schemaError: 'The settings schema of the Claude Code extension could not be read: descriptions and checks are missing.',
    invisible,
    notes,
  };
  return {
    folders: [
      { path: API.cwd, name: API.label },
      { path: WEB.cwd, name: WEB.label },
    ],
    memory: { [API.cwd]: apiMemory, [WEB.cwd]: webView },
    settings: { [API.cwd]: apiSettings, [WEB.cwd]: webSettings },
    files,
    env: {
      [`user\0ANTHROPIC_BASE_URL`]: 'https://llm-gateway.example.dev/v1',
      [`local\0GITHUB_TOKEN`]: 'ghp_preview0000000000000000000000000000',
      [`user\0GITHUB_TOKEN`]: 'ghp_preview1111111111111111111111111111',
      [`project\0NODE_OPTIONS`]: '--max-old-space-size=4096',
    },
  };
}

// ---------------------------------------------------------------- code

const codeId = (seed: string) => hex(`code:${seed}`, 20);

export interface CodeFixture {
  prs: Record<'workspace' | 'all', CodePrsView>;
  statuses: PrStatus[];
  files: Record<string, ActorFiles[]>;
  worktrees: WorktreesView;
  storage: StorageView;
  cleanup: Record<string, CleanupList>;
}

export function buildCode(t: Clock, runs: RunView[], agents: StandaloneAgentView[]): CodeFixture {
  const gh = (repo: string, n: number, host = 'github.com') => `https://${host}/${repo}/pull/${n}`;
  const P = {
    flaky: gh('atlas-dev/atlas-api', 418),
    auth: gh('atlas-dev/atlas-api', 421),
    release: gh('atlas-dev/atlas-api', 409),
    spike: gh('atlas-dev/atlas-api', 402),
    web: gh('atlas-dev/atlas-web', 133),
    billing: gh('platform/billing-service', 77, 'github.example-corp.com'),
    gone: gh('atlas-dev/atlas-web', 98),
  };
  const link = (url: string, sessions: string[], firstAt: number, lastAt: number, createdBy?: PrLink['createdBy']): PrLink => {
    const m = /^https:\/\/([^/]+)\/([^/]+\/[^/]+)\/pull\/(\d+)$/.exec(url)!;
    return { url, host: m[1], repo: m[2], number: Number(m[3]), firstAt, lastAt, sessions, ...(createdBy ? { createdBy } : {}) };
  };
  const investigator = agents.find((a) => a.label.startsWith('Investigate'))!;
  const triageRun = runs.find((r) => r.runId === R.triage)!;
  const prs: PrLink[] = [
    link(P.flaky, [S.flaky], t.m(30), t.m(2), { kind: 'agent', sessionId: S.flaky, agentId: investigator.agentId, label: investigator.label }),
    link(P.auth, [S.main, S.audit], t.d(5), t.m(20), { kind: 'run', sessionId: S.main, runId: triageRun.runId, agentId: triageRun.agents[1].agentId, agentKey: triageRun.agents[1].key, label: triageRun.agents[1].label }),
    link(P.release, [S.release], t.h(50), t.h(49), { kind: 'session', sessionId: S.release }),
    link(P.web, [S.web], t.h(25.5), t.h(25.4)),
    link(P.spike, [S.audit], t.d(5), t.d(5)),
    link(P.gone, [S.web], t.d(6), t.d(6)),
  ];
  const billingPr = link(P.billing, [S.billing, S.spike], t.d(6), t.m(15), { kind: 'session', sessionId: S.billing });
  const checks = (pass: number, fail: number, pending: number, skipped: number) => ({ pass, fail, pending, skipped, total: pass + fail + pending + skipped });
  const statuses: PrStatus[] = [
    { url: P.flaky, fetchedAt: t.m(1), state: 'OPEN', title: 'Fix flaky checkout test: await the payment webhook', reviewDecision: 'CHANGES_REQUESTED', checks: checks(9, 1, 2, 1), head: 'fix/checkout-flake', base: 'main', updatedAt: t.m(5) },
    { url: P.auth, fetchedAt: t.m(1), state: 'OPEN', isDraft: true, title: 'WIP: split the auth middleware into composable guards', reviewDecision: 'REVIEW_REQUIRED', checks: checks(0, 0, 4, 0), head: 'refactor/auth-guards', base: 'main', updatedAt: t.m(20) },
    { url: P.release, fetchedAt: t.m(1), state: 'MERGED', title: 'Release notes for 3.2', mergedAt: t.d(1.8), reviewDecision: 'APPROVED', checks: checks(8, 0, 0, 0), head: 'docs/release-3.2', base: 'main', updatedAt: t.d(1.8) },
    { url: P.spike, fetchedAt: t.m(1), state: 'CLOSED', title: 'Spike: GraphQL gateway in front of the REST API', checks: checks(3, 2, 0, 1), head: 'spike/graphql', base: 'main', updatedAt: t.d(4) },
    { url: P.web, pending: true },
    { url: P.gone, fetchedAt: t.m(1), error: { kind: 'notfound', message: 'GraphQL: Could not resolve to a PullRequest with the number of 98. (repository.pullRequest)' } },
    { url: P.billing, fetchedAt: t.m(1), error: { kind: 'auth', message: 'gh: To get started with GitHub CLI, please run: gh auth login -h github.example-corp.com' } },
  ];
  const commit = (seed: string, subject: string, branch: string, repo: string, at: number, actor: CommitView['actor'], inferred?: boolean): CommitView => ({ id: codeId(seed), sha: hex(`sha:${seed}`, 40), branch, subject, repo, at, actor, ...(inferred ? { inferred } : {}) });
  const sMain = { kind: 'session' as const, sessionId: S.main };
  const sessions: SessionCode[] = [
    {
      sessionId: S.flaky,
      project: API.slug,
      title: 'Fix the flaky checkout test',
      live: true,
      lastAt: t.m(2),
      prs: [P.flaky],
      commits: [
        commit('c1', 'test(e2e): wait for "Payment received" instead of a fixed timeout', 'fix/checkout-flake', API.cwd, t.m(28), { kind: 'agent', sessionId: S.flaky, agentId: investigator.agentId, label: investigator.label }),
        commit('c2', 'fix(webhook): ack before processing so retries do not double-charge', 'fix/checkout-flake', API.cwd, t.m(26), { kind: 'session', sessionId: S.flaky }),
      ],
      fileCount: 5,
    },
    {
      sessionId: S.main,
      project: API.slug,
      title: 'Refactor the auth middleware',
      live: true,
      lastAt: t.m(3),
      prs: [P.auth],
      commits: [
        commit('c3', 'refactor(auth): extract the session guard', 'refactor/auth-guards', API.cwd, t.m(70), sMain),
        commit('c4', 'refactor(auth): extract the API-key guard', 'refactor/auth-guards', API.cwd, t.m(44), { kind: 'run', sessionId: S.main, runId: triageRun.runId, agentId: triageRun.agents[1].agentId, agentKey: triageRun.agents[1].key, label: triageRun.agents[1].label }),
        commit('c5', 'test(auth): cover expired refresh tokens', 'refactor/auth-guards', API.cwd, t.m(21), sMain, true),
      ],
      fileCount: 12,
    },
    { sessionId: S.web, project: WEB.slug, title: 'Dark mode for the settings page', live: true, lastAt: t.h(25.4), prs: [P.web, P.gone], commits: [commit('c6', 'feat(settings): dark mode toggle', 'feat/dark-settings', WEB.cwd, t.h(25.6), { kind: 'session', sessionId: S.web })], fileCount: 9 },
    { sessionId: S.release, project: API.slug, title: 'Release notes for 3.2', live: false, lastAt: t.h(49), prs: [P.release], commits: [commit('c7', 'docs: release notes for 3.2', 'docs/release-3.2', `${API.cwd}/.claude/worktrees/docs-release-3.2`, t.h(49.5), { kind: 'session', sessionId: S.release })], fileCount: 2 },
    { sessionId: S.audit, project: API.slug, title: 'Audit logging for admin actions', live: false, lastAt: t.d(5), prs: [P.spike, P.auth], commits: [], fileCount: 1_031 },
    { sessionId: S.plan, project: API.slug, title: 'Plan the v2 API migration', live: true, lastAt: t.m(9), prs: [], commits: [], fileCount: 1 },
  ];
  const allSessions: SessionCode[] = [
    ...sessions,
    { sessionId: S.billing, project: BILLING.slug, title: 'Investigate invoice rounding', live: true, lastAt: t.m(15), prs: [P.billing], commits: [commit('c8', 'fix(invoice): round half to even for EUR', 'fix/eur-rounding', BILLING.cwd, t.m(16), { kind: 'session', sessionId: S.billing })], fileCount: 3 },
    { sessionId: S.spike, project: BILLING.slug, title: 'Spike: GraphQL gateway', live: false, lastAt: t.d(6), prs: [P.billing], commits: [], fileCount: 0 },
  ].sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0));
  sessions.sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0));
  const fileList = (cwd: string, list: Array<[string, string[], number]>, at: number) => list.map(([rel, ops, count], i) => ({ path: `${cwd}/${rel}`, display: rel, ops, count, lastAt: at - i * MIN }));
  const files: Record<string, ActorFiles[]> = {
    [S.main]: [
      { actor: sMain, files: fileList(API.cwd, [['src/auth/middleware.ts', ['read', 'edit'], 9], ['src/auth/guards/session.ts', ['write', 'edit'], 4], ['src/auth/guards/apikey.ts', ['write'], 1]], t.m(20)) },
      { actor: { kind: 'run', sessionId: S.main, runId: triageRun.runId, agentId: triageRun.agents[1].agentId, agentKey: triageRun.agents[1].key, label: triageRun.agents[1].label }, files: fileList(API.cwd, [['src/auth/session.test.ts', ['edit'], 3]], t.m(40)) },
      { actor: { kind: 'agent', sessionId: S.main, agentId: agents[2].agentId, label: agents[2].label }, files: fileList(API.cwd, [['docs/auth.md', ['edit'], 2], ['docs/api/sessions.md', ['write'], 1], ['docs/api/keys.md', ['write'], 1], ['docs/README.md', ['edit'], 1]], t.m(28)), more: 4 },
    ],
    [S.flaky]: [
      { actor: { kind: 'session', sessionId: S.flaky }, files: fileList(API.cwd, [['services/payments/webhook.ts', ['edit'], 3]], t.m(26)) },
      { actor: { kind: 'agent', sessionId: S.flaky, agentId: investigator.agentId, label: investigator.label }, files: fileList(API.cwd, [['e2e/checkout.spec.ts', ['edit'], 5], ['e2e/helpers/payments.ts', ['edit'], 2], ['e2e/fixtures/cards.json', ['read'], 1], ['playwright.config.ts', ['edit'], 1]], t.m(28)) },
    ],
  };
  const repoDir = API.cwd;
  const wt = (seed: string, x: Omit<WorktreeView, 'id' | 'repo' | 'main' | 'claude' | 'origin'> & Partial<Pick<WorktreeView, 'main' | 'claude' | 'origin'>>): WorktreeView => ({
    id: codeId(`wt:${seed}`),
    repo: repoDir,
    main: false,
    claude: false,
    origin: 'other',
    ...x,
  });
  const apiTrees: WorktreeView[] = [
    wt('main', { path: repoDir, branch: 'main', head: hex('head-main', 40), main: true, dirty: 2, ahead: 0, behind: 3, compareWith: 'origin/main', lastCommitAt: t.h(4), lastCommitSubject: 'Merge pull request #417 from atlas-dev/deps', activeAt: t.m(10) }),
    wt('wf', {
      path: `${repoDir}/.claude/worktrees/${R.triage}-2`,
      branch: `worktree-${R.triage}-2`,
      head: hex('head-wf', 40),
      claude: true,
      origin: 'workflow',
      runId: R.triage,
      sessionId: S.main,
      sessionTitle: 'Refactor the auth middleware',
      dirty: 4,
      ahead: 2,
      behind: 0,
      compareWith: 'main',
      lastCommitAt: t.m(12),
      lastCommitSubject: 'triage(ui): snapshot the theme provider',
      merged: false,
      activeAt: t.m(1),
      size: { bytes: 412_000_000, files: 38_211 },
    }),
    wt('named', {
      path: `${repoDir}/.claude/worktrees/fix-checkout-flake`,
      branch: 'fix/checkout-flake',
      head: hex('head-named', 40),
      claude: true,
      origin: 'named',
      sessionId: S.flaky,
      sessionTitle: 'Fix the flaky checkout test',
      sessionCount: 2,
      dirty: 0,
      ahead: 3,
      behind: 1,
      compareWith: 'origin/fix/checkout-flake',
      lastCommitAt: t.m(26),
      lastCommitSubject: 'fix(webhook): ack before processing so retries do not double-charge',
      merged: false,
      activeAt: t.m(26),
      size: { bytes: 396_000_000, files: 37_950, running: true },
    }),
    // Its pull request was squash-merged: git does not see the branch as merged (its commits are not on main).
    wt('squash', {
      path: `${repoDir}/.claude/worktrees/docs-release-3.2`,
      branch: 'docs/release-3.2',
      head: hex('head-squash', 40),
      claude: true,
      origin: 'named',
      sessionId: S.release,
      sessionTitle: 'Release notes for 3.2',
      dirty: 0,
      ahead: 4,
      behind: 11,
      compareWith: 'main',
      lastCommitAt: t.h(49.5),
      lastCommitSubject: 'docs: release notes for 3.2',
      merged: false,
      activeAt: t.h(49),
    }),
    wt('merged', { path: `${repoDir}/.claude/worktrees/session-guard`, branch: 'feat/session-guard', head: hex('head-merged', 40), claude: true, origin: 'named', sessionId: S.audit, sessionTitle: 'Audit logging for admin actions', dirty: 0, ahead: 0, behind: 6, compareWith: 'main', lastCommitAt: t.d(5), lastCommitSubject: 'feat(auth): session guard', merged: true, activeAt: t.d(5), stale: 'merged', size: { bytes: 2_400_000_000, files: 210_000, partial: true } }),
    wt('idle', { path: `${HOME}/projects/atlas-api-spike`, branch: 'spike/graphql', head: hex('head-idle', 40), dirty: 0, ahead: 7, behind: 64, compareWith: 'main', lastCommitAt: t.d(32), lastCommitSubject: 'spike: schema stitching prototype', merged: false, activeAt: t.d(31), stale: 'idle' }),
    wt('locked', {
      path: `${repoDir}/.claude/worktrees/${runIdLike('locked')}-1`,
      branch: `worktree-${runIdLike('locked')}-1`,
      head: hex('head-locked', 40),
      claude: true,
      origin: 'workflow',
      runId: runIdLike('locked'),
      locked: 'claude agent agent-a91c2e (pid 48211)',
      dirty: 1,
      ahead: 1,
      behind: 0,
      compareWith: 'main',
      lastCommitAt: t.d(9),
      lastCommitSubject: 'wip',
      merged: false,
      activeAt: t.d(9),
    }),
    wt('missing', { path: `${repoDir}/.claude/worktrees/${runIdLike('gone')}-3`, branch: `worktree-${runIdLike('gone')}-3`, claude: true, origin: 'workflow', runId: runIdLike('gone'), prunable: 'gitdir file points to non-existent location', stale: 'missing' }),
    wt('detached', { path: `${HOME}/projects/atlas-api-bisect`, head: hex('head-detached', 40), detached: true, dirty: 0, lastCommitAt: t.d(3), lastCommitSubject: 'chore: bump vitest', activeAt: t.d(2) }),
  ];
  const webTrees: WorktreeView[] = [
    { id: codeId('wt:web-main'), repo: WEB.cwd, path: WEB.cwd, branch: 'main', head: hex('web-main', 40), main: true, claude: false, origin: 'other', dirty: 0, ahead: 0, behind: 0, compareWith: 'origin/main', lastCommitAt: t.h(25.6), lastCommitSubject: 'feat(settings): dark mode toggle', activeAt: t.h(25.6) },
  ];
  const repos: RepoView[] = [
    { id: codeId('repo:api'), repo: API.cwd, defaultBranch: 'main', worktrees: apiTrees },
    { id: codeId('repo:web'), repo: WEB.cwd, defaultBranch: 'main', worktrees: webTrees },
  ];
  const ss = (seed: string, bytes: number, days: number, o: Partial<StorageSession> = {}): StorageSession => ({ sessionId: uuid(`store:${seed}`), bytes, transcriptBytes: Math.round(bytes * 0.62), folderBytes: Math.round(bytes * 0.38), mtime: t.d(days), ...o });
  const proj = (p: Project, bytes: number, sessions: number, largest: StorageSession[], o: Partial<StorageProject> = {}): StorageProject => ({ slug: p.slug, label: p === API || p === WEB ? p.label : undefined, bytes, sessions, largest, otherBytes: Math.round(bytes * 0.01), ...o });
  const storage: StorageView = {
    configDir: CONFIG_DIR,
    projectsDir: PROJECTS_DIR,
    projects: [
      proj(API, 1_920_000_000, 1_214, [ss('a1', 182_000_000, 5, { sessionId: S.audit, title: 'Audit logging for admin actions' }), ss('a2', 131_000_000, 0, { sessionId: S.main, live: true, title: 'Refactor the auth middleware' }), ss('a3', 96_000_000, 40), ss('a4', 71_000_000, 75), ss('a5', 64_000_000, 120)]),
      proj(WEB, 431_000_000, 88, [ss('w1', 52_000_000, 1, { sessionId: S.web, live: true, title: 'Dark mode for the settings page' }), ss('w2', 31_000_000, 66)]),
      proj(BILLING, 96_400_000, 23, [ss('b1', 18_000_000, 6, { sessionId: S.spike }), ss('b2', 9_100_000, 0, { sessionId: S.billing, live: true })]),
      proj(TIDY, 12_800_000, 7, [ss('t1', 4_200_000, 0, { sessionId: S.deps, live: true })], { partial: true }),
    ],
    folders: [
      { name: 'file-history', path: `${CONFIG_DIR}/file-history`, bytes: 812_000_000, files: 41_200, about: 'Copies of files before Claude edited them (checkpoints for rewinding).' },
      { name: 'shell-snapshots', path: `${CONFIG_DIR}/shell-snapshots`, bytes: 38_400_000, files: 1_930, about: 'Snapshots of your shell environment, taken for Bash commands.' },
      { name: 'debug', path: `${CONFIG_DIR}/debug`, bytes: 214_000_000, files: 640, about: 'Debug logs.' },
      { name: 'paste-cache', path: `${CONFIG_DIR}/paste-cache`, bytes: 9_600_000, files: 112, about: 'Large pastes and images from the prompt.' },
      { name: 'plugins', path: `${CONFIG_DIR}/plugins`, bytes: 156_000_000, files: 12_400, partial: true, about: 'Installed plugins and marketplaces (cache and data).' },
      { name: 'todos', path: `${CONFIG_DIR}/todos`, bytes: 1_200_000, files: 880, about: 'Todo lists of sessions.' },
      { name: 'plans', path: `${CONFIG_DIR}/plans`, bytes: 410_000, files: 31, about: 'Plans written in plan mode.' },
      { name: 'statsig', path: `${CONFIG_DIR}/statsig`, bytes: 88_000, files: 6 },
    ],
    taskOutputs: { name: 'claude-501', path: '/private/tmp/claude-501', bytes: 61_000_000, files: 230, about: 'Output files of background shell commands and Monitors.', projects: [{ slug: API.slug, bytes: 52_000_000 }, { slug: WEB.slug, bytes: 8_100_000 }, { slug: TIDY.slug, bytes: 900_000 }] },
    totalBytes: 3_850_000_000,
    loading: false,
    scannedAt: t.m(6),
  };
  const cleanup: Record<string, CleanupList> = {};
  for (const days of CLEANUP_DAYS) {
    const n = days === 30 ? 9 : days === 60 ? 6 : days === 90 ? 4 : 1;
    cleanup[`${API.slug}:${days}`] = {
      slug: API.slug,
      days,
      sessions: Array.from({ length: n }, (_, i) => ss(`old-${i}`, 41_000_000 - i * 3_700_000, days + 3 + i * 9, { title: ['Spike: rate limiter', 'Try pgbouncer', 'Upgrade to Express 5', 'Investigate slow /search', 'Session store benchmark', 'Rename env vars', 'Docker compose for dev', 'Fix CORS on staging', 'Logger cleanup'][i] })),
      skipped: { live: 2, recent: 0 },
    };
    cleanup[`${WEB.slug}:${days}`] = { slug: WEB.slug, days, sessions: [], skipped: { live: 1, recent: 0 } };
    cleanup[`${BILLING.slug}:${days}`] = { slug: BILLING.slug, days, sessions: [ss('bill-old', 7_400_000, days + 10, { title: 'Stripe API upgrade' })], skipped: { live: 1, recent: 1 } };
    cleanup[`${TIDY.slug}:${days}`] = { slug: TIDY.slug, days, sessions: [], skipped: { live: 0, recent: 0 }, error: `EACCES: permission denied, scandir '${PROJECTS_DIR}/${TIDY.slug}'` };
  }
  return {
    prs: {
      workspace: { scope: 'workspace', sessions, prs, loading: false },
      all: { scope: 'all', sessions: allSessions, prs: [...prs, billingPr].sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0)), loading: false },
    },
    statuses,
    files,
    worktrees: { repos, staleDays: 14, loading: false },
    storage,
    cleanup,
  };
}
