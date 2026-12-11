// `npm run preview:fixture`: writes preview/fixture.json for the preview page (preview/index.html)
// and serves the page on 127.0.0.1.
//
//   npm run preview:fixture                          synthetic data for every section (invented)
//   npm run preview:fixture -- --no-serve            only write the file
//   npm run preview:fixture -- --port 5200           another port (or PORT=5200)
//   npm run preview:fixture -- --real <project-dir>  that project's real runs, tasks, agents,
//                                                    subagents and skills instead (stays on this
//                                                    machine; the newer sections are left empty)
import * as fs from 'node:fs';
import * as path from 'node:path';
import { discoverDefinitions } from '../src/data/definitions';
import { readOutputTail } from '../src/data/output';
import { discoverSkills } from '../src/data/skills';
import { WorkflowStore, defaultProjectsDir, projectSlug } from '../src/data/store';
import type { AgentDetail, StandaloneAgentView } from '../src/shared/protocol';
import { fmtCost } from '../src/shared/format';
import { type PreviewFixture, buildFixture, emptyFixture } from './preview/fixture';
import type { TaskOutputFixture } from './preview/fixtureCore';
import { DEFAULT_PORT, sectionUrls, startPreviewServer } from './preview/serve';

const root = path.resolve(__dirname, '..');
const out = path.join(root, 'preview', 'fixture.json');

function usage(msg: string): never {
  console.error(`${msg}\nusage: npm run preview:fixture [-- --no-serve] [--port <n>] [--real <project-dir>]`);
  process.exit(2);
}

function parseArgs(argv: string[]) {
  const o = { serve: true, port: Number(process.env.PORT) || DEFAULT_PORT, real: undefined as string | undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--no-serve') o.serve = false;
    else if (a === '--port') {
      o.port = Number(argv[++i]);
      if (!Number.isInteger(o.port) || o.port < 0 || o.port > 65535) usage('--port needs a port number');
    } else if (a === '--real') {
      const dir = argv[++i];
      if (!dir) usage('--real needs a project folder');
      o.real = path.resolve(process.env.INIT_CWD || process.cwd(), dir);
    } else usage(`unknown argument: ${a}${a.startsWith('-') ? '' : ' (to export a project\'s real runs, use --real <project-dir>)'}`);
  }
  return o;
}

/** One project's real data (the opt-in export; nothing of it is invented). */
function realFixture(workspace: string): PreviewFixture {
  const store = new WorkflowStore({ projectsDir: defaultProjectsDir(), projects: [projectSlug(workspace)], workspaceRoot: workspace, historyDays: 30 });
  // Large transcripts are read progressively: tick until everything is loaded.
  for (let i = 0; i < 1000 && (i === 0 || store.loading); i++) store.refresh();
  const { runs, tasks, agents, sessions } = store.getSnapshot();
  // Images are not served (the preview server only serves preview/ and dist/): no previews.
  const noUris = (d: AgentDetail) => (d.images.forEach((img) => delete img.uri), d);
  const details: PreviewFixture['details'] = {};
  for (const r of runs) {
    details[r.runId] = {};
    for (const a of r.agents) {
      const d = store.getAgentDetail({ scope: 'run', runId: r.runId, agentKey: a.key });
      if (d) details[r.runId][a.key] = noUris(d);
    }
  }
  // Session agents (standalone and nested), keyed by `<sessionId>/<agentId>`.
  const sessionDetails: PreviewFixture['sessionDetails'] = {};
  const addAgent = (sessionId: string, agentId: string) => {
    const d = store.getAgentDetail({ scope: 'session', sessionId, agentId });
    if (d) sessionDetails[`${sessionId}/${agentId}`] = noUris(d);
  };
  const walk = (list: StandaloneAgentView[]) => list.forEach((a) => (addAgent(a.sessionId, a.agentId), walk(a.children ?? [])));
  walk(agents);
  for (const r of runs) for (const a of r.agents) for (const c of a.children ?? []) addAgent(r.sessionId, c.agentId);
  // The end of each task's output (most recent 40 tasks), and Monitor events.
  const outputs: Record<string, TaskOutputFixture> = {};
  const taskEvents: PreviewFixture['taskEvents'] = {};
  for (const t of tasks.slice(0, 40)) {
    if (t.eventLog?.length) taskEvents[`${t.sessionId}/${t.id}`] = t.eventLog;
    const f = store.taskOutputPath(t.sessionId, t.id);
    if (!f) continue;
    try {
      const tail = readOutputTail(f, 16 * 1024);
      outputs[`${t.sessionId}/${t.id}`] = { text: tail.text, raw: tail.text, size: tail.size, mtime: t.outputMtime };
    } catch {
      /* unreadable */
    }
  }
  const configDir = path.dirname(defaultProjectsDir());
  const defs = discoverDefinitions({ workspaceRoot: workspace, configDir, listing: store.agentListing(projectSlug(workspace))?.listing });
  const skills = discoverSkills({ workspaceRoot: workspace, configDir, listing: store.skillListing(projectSlug(workspace))?.listing });
  console.log(`        ${defs.length} subagent definitions, ${skills.length} skills`);
  console.log(`        ${tasks.length} background tasks, ${agents.length} agents outside workflows, ${sessions.length} sessions`);
  for (const r of runs) console.log(`  ${r.status.padEnd(9)} ${r.name.padEnd(20)} ${r.runId}  agents ${r.totals.agentsDone}/${r.totals.agentsTotal}  tools ${r.totals.toolCalls}  out ${r.totals.tokens.output}  est. ${fmtCost(r.totals.cost)}`);
  return { ...emptyFixture(), synthetic: false, runs, tasks, agents, sessions, details, sessionDetails, outputs, taskEvents, defs, skills };
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const fx = o.real ? realFixture(o.real) : buildFixture();
  // A --real export holds this machine's data: readable by you only (the worktree may be in /tmp).
  if (!fx.synthetic && fs.existsSync(out)) fs.chmodSync(out, 0o600);
  fs.writeFileSync(out, JSON.stringify(fx), fx.synthetic ? undefined : { mode: 0o600 });
  const kb = (fs.statSync(out).size / 1024).toFixed(0);
  console.log(`fixture: ${fx.synthetic ? 'synthetic' : `real data of ${o.real}`}: ${fx.runs.length} runs, ${fx.tasks.length} tasks, ${fx.liveSessions.live.length} open sessions → ${path.relative(process.cwd(), out)} (${kb} KB)`);
  if (!o.serve) return;
  const { url } = await startPreviewServer(root, o.port);
  console.log(`\nPreview (127.0.0.1 only; Ctrl+C to stop): ${url}\n`);
  for (const [label, link] of sectionUrls(url)) console.log(`  ${label.padEnd(14)} ${link}`);
  console.log('\nOther parameters: theme=light, empty=1, bridge=off|outdated|broken, request=queued|delivered|done|failed, cost=off, sub=, pick=, all=1, loading=1 (see README).');
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
