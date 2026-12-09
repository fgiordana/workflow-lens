#!/usr/bin/env node
// Workflow Lens SessionStart hook: tell Claude about workflow runs of this project that were
// interrupted (their agents were started but never finished, and nothing has happened for a
// while), so it can offer to resume them right away. Output is a FIXED template: only
// validated run ids and names reduced to [A-Za-z0-9_.-] are included.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const IDLE_MS = Number(process.env.WORKFLOW_LENS_IDLE_MINUTES || 10) * 60_000;
const MAX_AGE_MS = 3 * 86400_000;
const RUN_RE = /^wf_[a-z0-9-]{6,40}$/;
const safe = (s) => String(s ?? '').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64) || 'workflow';
const slug = (p) => p.replace(/[^a-zA-Z0-9]/g, '-');
const ls = (d) => { try { return fs.readdirSync(d); } catch { return []; } };
const mtime = (f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };

export function findInterrupted(projectsDir, projectDir, now = Date.now()) {
  const out = [];
  const base = path.join(projectsDir, slug(projectDir));
  for (const session of ls(base)) {
    const wf = path.join(base, session, 'subagents', 'workflows');
    for (const runId of ls(wf).filter((n) => RUN_RE.test(n))) {
      const dir = path.join(wf, runId);
      const journal = path.join(dir, 'journal.jsonl');
      let started = new Map();
      try {
        for (const l of fs.readFileSync(journal, 'utf8').split('\n')) {
          if (!l.trim()) continue;
          let e; try { e = JSON.parse(l); } catch { continue; }
          if (!e.key) continue;
          if (e.type === 'started') started.set(e.key, true);
          if (e.type === 'result') started.set(e.key, false);
        }
      } catch { continue; }
      const unfinished = [...started.values()].filter(Boolean).length;
      if (!unfinished) continue; // finished or never ran an agent
      const finalFile = path.join(base, session, 'workflows', `${runId}.json`);
      // A final-state file at least as new as the journal means the run was stopped on purpose.
      if (mtime(finalFile) && mtime(finalFile) >= mtime(journal) - 2000) continue;
      let last = Math.max(mtime(journal), mtime(finalFile));
      for (const f of ls(dir)) if (f.endsWith('.jsonl')) last = Math.max(last, mtime(path.join(dir, f)));
      if (now - last < IDLE_MS || now - last > MAX_AGE_MS) continue;
      const scripts = path.join(base, session, 'workflows', 'scripts');
      const script = ls(scripts).find((n) => n.endsWith(`-${runId}.js`));
      if (!script) continue;
      out.push({ runId, name: safe(script.slice(0, -(runId.length + 4))), unfinished, idleMin: Math.round((now - last) / 60000), scriptPath: path.join(scripts, script) });
    }
  }
  return out.sort((a, b) => a.idleMin - b.idleMin).slice(0, 8);
}

export function message(runs) {
  return [
    'Workflow Lens: these workflow runs of this project were interrupted (agents started but never finished, and no activity for a while). Tell the user briefly and ask whether to resume each one; do NOT resume them without the user saying so. To resume: Workflow({scriptPath, resumeFromRunId}).',
    ...runs.map((r) => `- "${r.name}" (run ${r.runId}): ${r.unfinished} unfinished agent(s), idle ${r.idleMin} min, scriptPath "${r.scriptPath}"`),
  ].join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  try {
    const projectDir = process.env.CLAUDE_PROJECT_DIR || process.cwd();
    const projectsDir = process.env.WORKFLOW_LENS_PROJECTS_DIR || path.join(os.homedir(), '.claude', 'projects');
    const runs = findInterrupted(projectsDir, projectDir);
    if (runs.length) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: message(runs) } }));
  } catch {
    /* never block session start */
  }
}
