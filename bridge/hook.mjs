#!/usr/bin/env node
// Workflow Lens hook bridge — Claude Code FileChanged hook (async + asyncRewake).
//
// The VS Code extension appends control requests to <project>/.workflow-requests.jsonl.
// When that file changes, Claude Code runs this script with the hook input on stdin.
// We validate every new request strictly, acknowledge it as "delivered" (or "rejected")
// in .claude/workflow-control/acks.jsonl, and — if there is something to do — print a
// FIXED-TEMPLATE instruction on stderr and exit 2, which wakes Claude (even when idle).
// No free text from the request file ever reaches Claude: only validated enums, ids and
// paths, and a sanitized workflow name.
//
// Exit codes: 0 = nothing to do, 2 = wake Claude with the stderr message.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REQUESTS_FILE = '.workflow-requests.jsonl';
const MAX_AGE_MS = 10 * 60 * 1000;
const MAX_READ = 256 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RUN_RE = /^wf_[a-z0-9-]{6,40}$/;
const SESSION_RE = /^[A-Za-z0-9-]{8,64}$/;
const SAFE_PATH_RE = /^[A-Za-z0-9_./ -]+$/;
const TASK_RE = /^w[a-z0-9]{6,20}$/;
const ACTIONS = new Set(['stop', 'resume', 'restart']);

const slug = (p) => p.replace(/[^a-zA-Z0-9]/g, '-');
const safeName = (s) => String(s ?? '').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64) || 'workflow';

function readStdin() {
  try {
    return JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  } catch {
    return {};
  }
}

function tailLines(file) {
  const st = fs.statSync(file);
  const start = Math.max(0, st.size - MAX_READ);
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(st.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift(); // first line may be cut
    return lines.filter((l) => l.trim());
  } finally {
    fs.closeSync(fd);
  }
}

/** Pure validation, exported for tests. Returns {ok:true, req} or {ok:false, reason, mine}. */
export function validate(raw, ctx) {
  let r;
  try {
    r = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'malformed JSON', mine: false };
  }
  if (!r || typeof r !== 'object' || typeof r.id !== 'string' || !UUID_RE.test(r.id)) return { ok: false, reason: 'bad id', mine: false };
  // r.sessionId is the session that STARTED the run (it may be an earlier session of this
  // project after a restart). Which live session handles the request is decided by claim().
  if (typeof r.sessionId !== 'string' || !SESSION_RE.test(r.sessionId)) return { ok: false, reason: 'bad sessionId', mine: false, id: r.id };
  const fail = (reason) => ({ ok: false, reason, mine: true, id: r.id });
  if (r.v !== 1) return fail('unsupported version');
  if (!ACTIONS.has(r.action)) return fail('unknown action');
  if (typeof r.runId !== 'string' || !RUN_RE.test(r.runId)) return fail('bad runId');
  const t = Date.parse(r.requestedAt);
  if (!isFinite(t) || ctx.now - t > MAX_AGE_MS || t - ctx.now > 60_000) return fail('stale or future request');
  let scriptPath = '';
  if (r.action !== 'stop' || r.scriptPath) {
    const p = String(r.scriptPath ?? '');
    // The script must live in the run's own session folder of THIS project.
    const scriptsDir = path.join(ctx.projectsDir, slug(ctx.projectDir), r.sessionId, 'workflows', 'scripts') + path.sep;
    if (!p || !path.isAbsolute(p) || path.normalize(p) !== p || !SAFE_PATH_RE.test(p)) return fail('bad scriptPath');
    if (!p.startsWith(scriptsDir) || path.dirname(p) + path.sep !== scriptsDir) return fail('scriptPath outside the run\'s session folder');
    if (!path.basename(p).endsWith(`-${r.runId}.js`)) return fail('scriptPath does not match runId');
    if (!ctx.exists(p)) return fail('script not found');
    scriptPath = p;
  }
  // The run's background task id (from the session transcript) saves Claude a lookup; anything
  // that is not a plain workflow task id is dropped, not trusted.
  const taskId = typeof r.taskId === 'string' && TASK_RE.test(r.taskId) ? r.taskId : '';
  return { ok: true, req: { id: r.id, action: r.action, runId: r.runId, name: safeName(r.workflowName), scriptPath, taskId } };
}

/** Fixed-template instruction for Claude (exported for tests). */
export function instruction(reqs, ackScript) {
  const lines = [
    `Workflow Lens: the user requested ${reqs.length === 1 ? 'an action' : `${reqs.length} actions`} on running workflows from the VS Code extension (hook bridge; see "Workflow Lens bridge" in CLAUDE.md). Do this now:`,
  ];
  reqs.forEach((q, i) => {
    const what = `"${q.name}" (run ${q.runId})`;
    if (q.action === 'stop') {
      lines.push(
        q.taskId
          ? `${i + 1}. STOP workflow ${what}: call TaskStop with task_id "${q.taskId}" (the task that run was launched as; if that id is unknown to you, use the task ID you launched the run with).`
          : `${i + 1}. STOP workflow ${what}: call TaskStop with the task ID you launched that run with.`,
      );
    }
    if (q.action === 'resume') lines.push(`${i + 1}. RESUME workflow ${what}: if it is still running, stop it first; then call Workflow({scriptPath: "${q.scriptPath}", resumeFromRunId: "${q.runId}"}).`);
    if (q.action === 'restart') lines.push(`${i + 1}. RESTART workflow ${what} from scratch: if it is still running, stop it first; then call Workflow({scriptPath: "${q.scriptPath}"}).`);
    lines.push(`   Then acknowledge: node "${ackScript}" ${q.id} done "<short note>"   (or: failed "<reason>")`);
  });
  return lines.join('\n');
}

/** Atomically claim a request so that, with several live sessions, exactly one acts on it. */
function claim(root, id) {
  const dir = path.join(root, '.claude', 'workflow-control', 'claims');
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.closeSync(fs.openSync(path.join(dir, id), 'wx'));
    return true;
  } catch {
    return false;
  }
}

function appendAck(root, ack) {
  const file = path.join(root, '.claude', 'workflow-control', 'acks.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify({ ...ack, at: new Date().toISOString() }) + '\n');
}

function main() {
  const input = readStdin();
  const filePath = typeof input.file_path === 'string' ? input.file_path : '';
  if (path.basename(filePath) !== REQUESTS_FILE || input.event === 'unlink') return 0;
  const sessionId = String(input.session_id ?? '');
  if (!SESSION_RE.test(sessionId)) return 0;
  const root = path.dirname(filePath);
  const ctx = {
    sessionId,
    now: Date.now(),
    projectDir: process.env.CLAUDE_PROJECT_DIR || input.cwd || root,
    projectsDir: process.env.WORKFLOW_LENS_PROJECTS_DIR || path.join(os.homedir(), '.claude', 'projects'),
    exists: (p) => fs.existsSync(p),
  };
  const stateFile = path.join(root, '.claude', 'workflow-control', `state-${sessionId}.json`);
  let processed = [];
  try {
    processed = JSON.parse(fs.readFileSync(stateFile, 'utf8')).processed ?? [];
  } catch {
    /* first run */
  }
  const seen = new Set(processed);
  const todo = [];
  for (const line of tailLines(filePath)) {
    const v = validate(line, ctx);
    if (!v.mine && !v.ok) continue;
    const id = v.ok ? v.req.id : v.id;
    if (seen.has(id)) continue;
    seen.add(id);
    processed.push(id);
    if (v.ok) {
      if (!claim(root, id)) continue; // another live session took it
      todo.push(v.req);
      appendAck(root, { id, status: 'delivered' });
    } else {
      if (!claim(root, id)) continue;
      appendAck(root, { id, status: 'rejected', note: v.reason });
    }
  }
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify({ processed: processed.slice(-500) }));
  if (!todo.length) return 0;
  const ackScript = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ack.mjs');
  process.stderr.write(instruction(todo, ackScript) + '\n');
  return 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    process.exitCode = main();
  } catch (e) {
    process.stderr.write(`workflow-lens hook error: ${e?.message ?? e}\n`);
    process.exitCode = 1; // non-blocking error; never wake Claude with an unvalidated message
  }
}
