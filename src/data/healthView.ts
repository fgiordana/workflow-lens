// Builds the Health section's view from what the scanner found in transcripts and the hook and
// MCP configuration (vscode-free: the host model and the tests use it).
import * as path from 'node:path';
import type { HealthView, McpSourceFile } from '../shared/health';
import type { HealthScanner } from './healthScan';
import { attachRuns, matchRun, type HookConfig } from './hookConfig';
import { mcpHealth, type ServerEntry } from './mcpConfig';
import { aggregateProblems, serverResolver, type Aggregated } from './problems';

export interface HealthViewInput {
  scanner: HealthScanner;
  days: number;
  allProjects: boolean;
  hookConfig?: HookConfig;
  mcpEntries: ServerEntry[];
  mcpSources: McpSourceFile[];
  needsAuth: Map<string, number | undefined>;
  /** A workspace folder is open. */
  workspace: boolean;
  /** The workspace folders: without allProjects, servers configured for other projects in ~/.claude.json are left out. */
  folders?: readonly string[];
  now?: number;
}

/** The view, and the aggregation behind it (the host resolves actions against its members). */
export function buildHealthView(i: HealthViewInput): { view: HealthView; agg: Aggregated } {
  const now = i.now ?? Date.now();
  const { scanner } = i;
  const since = scanner.since;
  const files = scanner.transcripts();
  const problems = () => files.flatMap((t) => t.problems);
  const hookConfig = i.hookConfig ?? { view: { hooks: [], sources: [] }, raw: [] };
  const agg = aggregateProblems(problems(), { since, now, serverName: serverResolver(i.mcpEntries.map((e) => e.name)) });
  // A failing hook's group opens the configured hook when its command matches one.
  for (const g of agg.groups) {
    if (g.fix?.kind !== 'hook') continue;
    const e = agg.members.get(g.id)?.find((x) => x.hookCommand);
    const id = e ? matchRun({ event: e.hookEvent ?? '', command: e.hookCommand }, hookConfig.raw) : undefined;
    if (id) g.fix = { ...g.fix, hookId: id };
  }
  const runs = attachRuns(
    hookConfig,
    files.flatMap((t) => t.hookRuns),
    since,
  );
  const folders = (i.folders ?? []).map((f) => path.resolve(f));
  const entries = i.allProjects || !folders.length ? i.mcpEntries : i.mcpEntries.filter((e) => e.ref.scope !== 'local' || (e.ref.project !== undefined && folders.includes(path.resolve(e.ref.project))));
  const servers = mcpHealth({
    entries,
    records: files.flatMap((t) => t.mcp),
    calls: files.flatMap((t) => t.calls.map((c) => ({ ...c, project: t.meta.project, sessionId: t.meta.sessionId }))),
    problems: problems(),
    needsAuthCache: i.needsAuth,
    since,
  });
  const p = scanner.progress();
  const view: HealthView = {
    days: i.days,
    allProjects: i.allProjects,
    projects: scanner.options.projects ?? [],
    progress: { files: p.files, bytesTotal: p.bytesTotal, bytesDone: p.bytesDone, loading: p.loading, capped: p.capped || undefined },
    problems: agg.groups,
    totals: agg.totals,
    hooks: { ...hookConfig.view, hooks: runs.hooks, unmatched: runs.unmatched },
    mcp: { servers, sources: i.mcpSources },
    workspace: i.workspace,
    at: now,
  };
  return { view, agg };
}
