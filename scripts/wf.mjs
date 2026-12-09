#!/usr/bin/env node
// Inspect Claude Code workflow runs of a project: per-agent status, runtime,
// tool-call count, last action and files touched. Reads ~/.claude/projects/<project>/.
// The project is --project <dir>, else the directory npm was run from (INIT_CWD), else cwd.
//
//   npm run wf -- --project <dir>   runs with activity in the last 24h
//   ... --watch                     refresh every 5 s
//   ... -v                          also show each agent's last 6 actions
//   ... --all                       include older runs
//   ... <filter>                    only runs whose name or id contains <filter>
//   node <workflow-lens>/scripts/wf.mjs   (from the project folder) works too
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    watch: { type: 'boolean', short: 'w' },
    verbose: { type: 'boolean', short: 'v' },
    all: { type: 'boolean' },
    project: { type: 'string', short: 'p' },
  },
});
const ROOT = path.resolve(opt.project || process.env.INIT_CWD || process.cwd());
const filter = positionals[0];
const PROJECT = path.join(os.homedir(), '.claude', 'projects', ROOT.replace(/[^a-zA-Z0-9]/g, '-'));

const c = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`, bold: (s) => `\x1b[1m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`, yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`, cyan: (s) => `\x1b[36m${s}\x1b[0m`,
};
const ago = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
};
const rel = (p) => (p && p.startsWith(ROOT + '/') ? p.slice(ROOT.length + 1) : p);
const readJsonl = (f) => {
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).flatMap((l) => {
    try { return [JSON.parse(l)]; } catch { return []; }
  });
};

function describeTool(b) {
  const i = b.input || {};
  switch (b.name) {
    case 'Bash': return `Bash: ${i.description || String(i.command || '').split('\n')[0]}`.slice(0, 110);
    case 'Write': case 'Edit': case 'Read': return `${b.name} ${rel(i.file_path)}`;
    case 'StructuredOutput': return 'StructuredOutput (returning result)';
    default: return `${b.name} ${JSON.stringify(i).slice(0, 80)}`;
  }
}

function agentInfo(dir, agentId) {
  const meta = (() => {
    try { return JSON.parse(fs.readFileSync(path.join(dir, `agent-${agentId}.meta.json`), 'utf8')); } catch { return {}; }
  })();
  const entries = readJsonl(path.join(dir, `agent-${agentId}.jsonl`));
  let first = null, last = null, tools = 0;
  const actions = [];
  const files = new Set();
  for (const e of entries) {
    const t = e.timestamp ? Date.parse(e.timestamp) : null;
    if (t) { first ??= t; last = t; }
    const content = e.message?.content;
    if (e.type !== 'assistant' || !Array.isArray(content)) continue;
    for (const b of content) {
      if (b.type !== 'tool_use') continue;
      tools++;
      actions.push({ t, text: describeTool(b) });
      if ((b.name === 'Write' || b.name === 'Edit') && b.input?.file_path) files.add(rel(b.input.file_path));
    }
  }
  return { meta, first, last, tools, actions, files: [...files] };
}

function collectRuns() {
  if (!fs.existsSync(PROJECT)) return [];
  const runs = [];
  for (const session of fs.readdirSync(PROJECT)) {
    const wfDir = path.join(PROJECT, session, 'subagents', 'workflows');
    const scriptsDir = path.join(PROJECT, session, 'workflows', 'scripts');
    if (!fs.existsSync(wfDir)) continue;
    const scripts = fs.existsSync(scriptsDir) ? fs.readdirSync(scriptsDir) : [];
    for (const runId of fs.readdirSync(wfDir)) {
      const dir = path.join(wfDir, runId);
      const script = scripts.find((s) => s.endsWith(`-${runId}.js`));
      const name = script ? script.slice(0, -(runId.length + 4)) : runId;
      if (filter && !name.includes(filter) && !runId.includes(filter)) continue;
      // Journal: latest status per agent call (resumes append new "started" lines).
      const calls = new Map();
      let finished = false;
      for (const e of readJsonl(path.join(dir, 'journal.jsonl'))) {
        if (e.key && e.label) calls.set(e.key, { label: e.label, phase: e.phase, agentId: e.agentId, status: e.type });
        else if (e.key && calls.has(e.key)) calls.get(e.key).status = e.type;
        if (/^(completed|finished|done|returned)$/.test(e.type)) finished = true;
      }
      const agents = [...calls.values()].map((a) => ({ ...a, ...agentInfo(dir, a.agentId) }));
      const lastActivity = Math.max(0, ...agents.map((a) => a.last || 0), fs.statSync(dir).mtimeMs);
      runs.push({ runId, name, session, dir, agents, lastActivity, finished });
    }
  }
  return runs.sort((a, b) => a.lastActivity - b.lastActivity);
}

function render() {
  const now = Date.now();
  const runs = collectRuns().filter((r) => opt.all || filter || now - r.lastActivity < 24 * 3600e3);
  const out = [];
  if (!runs.length) out.push(`No workflow runs found${filter ? ` matching '${filter}'` : ''} under ${PROJECT}`);
  for (const r of runs) {
    const idle = now - r.lastActivity;
    const running = r.agents.filter((a) => a.status === 'started');
    const state = r.finished ? c.green('finished')
      : running.length && idle < 10 * 60e3 ? c.cyan(`active · ${running.length} agent(s) working`)
      : running.length ? c.yellow(`no activity for ${ago(idle)} (stopped or stalled?)`)
      : c.dim('idle');
    out.push('', `${c.bold(r.name)}  ${c.dim(r.runId)}  ${state}`);
    let phase = null;
    for (const a of r.agents) {
      if (a.phase !== phase) { phase = a.phase; out.push(`  ${c.bold(phase || '(no phase)')}`); }
      const icon = a.status === 'result' ? c.green('✓') : a.status === 'started' ? c.cyan('●') : c.red('✗');
      const dur = a.first ? ago((a.status === 'started' ? now : a.last) - a.first) : '-';
      const lastAct = a.actions.at(-1);
      out.push(`    ${icon} ${a.label.padEnd(22)} ${a.status.padEnd(8)} ${dur.padStart(7)}  ${String(a.tools).padStart(3)} tools` +
        (a.status === 'started' && a.last ? c.dim(`  · last activity ${ago(now - a.last)} ago`) : ''));
      if (a.status === 'started' && lastAct) out.push(`        ${c.dim('↳')} ${lastAct.text}`);
      if (a.files.length) out.push(`        ${c.dim('files:')} ${a.files.join(', ')}`);
      if (opt.verbose) for (const x of a.actions.slice(-6)) out.push(c.dim(`          ${x.t ? new Date(x.t).toLocaleTimeString() : ''}  ${x.text}`));
    }
  }
  return out.join('\n');
}

if (opt.watch) {
  const tick = () => {
    process.stdout.write('\x1b[2J\x1b[H' + render() + `\n\n${c.dim(`refreshed ${new Date().toLocaleTimeString()} · Ctrl+C to quit`)}\n`);
  };
  tick();
  setInterval(tick, 5000);
} else {
  console.log(render());
}
