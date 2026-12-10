// Serializes the real workflow data of this project into preview/fixture.json so the
// preview harness (preview/index.html) renders the dashboard with real content.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { discoverDefinitions } from '../src/data/definitions';
import { readOutputTail } from '../src/data/output';
import { discoverSkills } from '../src/data/skills';
import { WorkflowStore, defaultProjectsDir, projectSlug } from '../src/data/store';
import type { StandaloneAgentView } from '../src/shared/protocol';
import { fmtCost } from '../src/shared/format';

// The project whose workflow runs to serialize: `npm run preview:fixture -- <project-dir>` (default: where npm was run).
const workspace = path.resolve(process.argv[2] || process.env.INIT_CWD || process.cwd());
const store = new WorkflowStore({ projectsDir: defaultProjectsDir(), projects: [projectSlug(workspace)], workspaceRoot: workspace, historyDays: 30 });
// Large transcripts are read progressively: tick until everything is loaded.
for (let i = 0; i < 1000 && (i === 0 || store.loading); i++) store.refresh();
const { runs, tasks, agents, sessions } = store.getSnapshot();
const details: Record<string, Record<string, unknown>> = {};
for (const r of runs) {
  details[r.runId] = {};
  for (const a of r.agents) {
    const d = store.getAgentDetail({ scope: 'run', runId: r.runId, agentKey: a.key });
    if (!d) continue;
    // The preview is served by Vite from the project root: map images to /@fs/ URLs.
    for (const img of d.images) img.uri = `/@fs${img.path}`;
    details[r.runId][a.key] = d;
  }
}
// Session agents (standalone and nested), keyed by `<sessionId>/<agentId>`.
const sessionDetails: Record<string, unknown> = {};
const addAgent = (sessionId: string, agentId: string) => {
  const d = store.getAgentDetail({ scope: 'session', sessionId, agentId });
  if (!d) return;
  for (const img of d.images) img.uri = `/@fs${img.path}`;
  sessionDetails[`${sessionId}/${agentId}`] = d;
};
const walk = (list: StandaloneAgentView[]) => list.forEach((a) => (addAgent(a.sessionId, a.agentId), walk((a.children ?? []) as StandaloneAgentView[])));
walk(agents);
for (const r of runs) for (const a of r.agents) for (const c of a.children ?? []) addAgent(r.sessionId, c.agentId);
// The end of each task's output (most recent 40 tasks).
const outputs: Record<string, unknown> = {};
for (const t of tasks.slice(0, 40)) {
  const f = store.taskOutputPath(t.sessionId, t.id);
  if (!f) continue;
  try {
    outputs[`${t.sessionId}/${t.id}`] = { sessionId: t.sessionId, taskId: t.id, ...readOutputTail(f, 16 * 1024) };
  } catch {
    /* unreadable */
  }
}
// Subagent definitions visible from the workspace (files, plugins, built-ins, the latest session's listing).
const defs = discoverDefinitions({ workspaceRoot: workspace, configDir: path.dirname(defaultProjectsDir()), listing: store.agentListing(projectSlug(workspace))?.listing });
// Skills visible from the workspace (folders, enabled plugins, the latest session's listing).
const skills = discoverSkills({ workspaceRoot: workspace, configDir: path.dirname(defaultProjectsDir()), listing: store.skillListing(projectSlug(workspace))?.listing });
const out = path.resolve(__dirname, '..', 'preview', 'fixture.json');
fs.writeFileSync(out, JSON.stringify({ generatedAt: Date.now(), runs, details, tasks, agents, sessions, sessionDetails, outputs, defs, skills }));
console.log(`        ${defs.length} subagent definitions, ${skills.length} skills`);
console.log(`        ${tasks.length} background tasks, ${agents.length} agents outside workflows, ${sessions.length} sessions`);
console.log(`fixture: ${runs.length} runs, ${runs.reduce((n, r) => n + r.agents.length, 0)} agents → ${path.relative(process.cwd(), out)} (${(fs.statSync(out).size / 1024).toFixed(0)} KB)`);
for (const r of runs) console.log(`  ${r.status.padEnd(9)} ${r.name.padEnd(20)} ${r.runId}  agents ${r.totals.agentsDone}/${r.totals.agentsTotal}  tools ${r.totals.toolCalls}  out ${r.totals.tokens.output}  est. ${fmtCost(r.totals.cost)}`);
