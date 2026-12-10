// Serializes the real workflow data of this project into preview/fixture.json so the
// preview harness (preview/index.html) renders the dashboard with real content.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { WorkflowStore, defaultProjectsDir, projectSlug } from '../src/data/store';
import { fmtCost } from '../src/shared/format';

// The project whose workflow runs to serialize: `npm run preview:fixture -- <project-dir>` (default: where npm was run).
const workspace = path.resolve(process.argv[2] || process.env.INIT_CWD || process.cwd());
const store = new WorkflowStore({ projectsDir: defaultProjectsDir(), projects: [projectSlug(workspace)], workspaceRoot: workspace, historyDays: 30 });
store.refresh();
const runs = store.getRuns();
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
const out = path.resolve(__dirname, '..', 'preview', 'fixture.json');
fs.writeFileSync(out, JSON.stringify({ generatedAt: Date.now(), runs, details }));
console.log(`fixture: ${runs.length} runs, ${runs.reduce((n, r) => n + r.agents.length, 0)} agents → ${path.relative(process.cwd(), out)} (${(fs.statSync(out).size / 1024).toFixed(0)} KB)`);
for (const r of runs) console.log(`  ${r.status.padEnd(9)} ${r.name.padEnd(20)} ${r.runId}  agents ${r.totals.agentsDone}/${r.totals.agentsTotal}  tools ${r.totals.toolCalls}  out ${r.totals.tokens.output}  est. ${fmtCost(r.totals.cost)}`);
