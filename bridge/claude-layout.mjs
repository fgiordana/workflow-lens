// Claude Code's on-disk layout: the single source of truth for where Claude Code keeps its files,
// what their names look like and how a run's journal reads.
//
// Used at runtime by the bridge scripts (through lib.mjs, so the installer copies this file with
// them), bundled into the extension (src/data/*, src/host/*) and into the terminal viewer
// (scripts/wf.ts). Dependency-free (Node built-ins only), no side effects on import and no
// import.meta (esbuild bundles it as CommonJS). Types: claude-layout.d.mts.
//
// The layout is internal to Claude Code and can change between versions:
//
//   <configDir>                                   $CLAUDE_CONFIG_DIR when set (absolute), else ~/.claude
//     settings.json                               user settings
//     agents/<name>.md                            user subagents
//     skills/<name>/SKILL.md                      user skills (the folder may hold scripts/, references/, …)
//     workflows/<name>.js                         user (saved) workflows, run by name
//     sessions/<pid>.json                         one per running Claude Code process
//     projects/<slug>/                            one per project folder (see projectSlug)
//       <session>.jsonl                           the session's main transcript
//       <session>/subagents/agent-<id>.jsonl      an Agent-tool agent (+ agent-<id>.meta.json)
//       <session>/subagents/workflows/<runId>/    a workflow run: journal.jsonl, agent-<id>.jsonl (+ .meta.json)
//       <session>/workflows/<runId>.json          the run's final state, written when it ends or stops
//       <session>/workflows/scripts/<name>-<runId>.js   the run's script
//   <project>/.claude/settings.json, settings.local.json, agents/   project settings and subagents
//   <project>/.claude/skills/<name>/SKILL.md      project skills
//   <project>/.claude/workflows/<name>.js         project (saved) workflows
//   <plugin root>/agents/, skills/<name>/SKILL.md  a plugin's subagents and skills
//   …/<session>/tasks/<taskId>.output             a background task's output (path recorded in the transcript)
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// ------------------------------------------------------------------ identifiers

/** Session ids (UUIDs, as Claude Code writes them). */
export const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Workflow run ids: `wf_` and 6 to 40 of [a-z0-9-] (Claude Code writes `wf_<8 hex>-<3 hex>`). */
export const RUN_ID_RE = /^wf_[a-z0-9-]{6,40}$/;
/** Project folder names under <configDir>/projects (see projectSlug). */
export const PROJECT_SLUG_RE = /^[A-Za-z0-9-]{1,255}$/;
/** Agent-tool agents (`subagents/agent-<id>.jsonl`). */
export const AGENT_ID_RE = /^[a-z0-9]{6,40}$/;
/** A workflow agent id from a journal: it names a file in the run folder, so it must be path-safe. */
export const RUN_AGENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** Journal keys ("v2:<hash>", or an agent id) are only used as map keys; bounded anyway. */
export const JOURNAL_KEY_RE = /^[^\u0000-\u001f]{1,256}$/;
/** Background task ids (shell commands, Monitors). */
export const TASK_ID_RE = /^[a-z0-9]{6,20}$/;
/** The task id a workflow run was launched as. */
export const WORKFLOW_TASK_ID_RE = /^w[a-z0-9]{6,20}$/;
/** Workflow script file names as Claude Code writes them: <name>-<runId>.js */
export const SCRIPT_NAME_RE = /^[A-Za-z0-9_.-]{1,200}\.js$/;
/** `<pid>.json` in <configDir>/sessions. */
export const LIVE_SESSION_FILE_RE = /^\d{1,10}\.json$/;
const AGENT_FILE_RE = /^agent-([a-z0-9]{6,40})\.(jsonl|meta\.json)$/;

// ------------------------------------------------------------------ the config folder and projects

/** Claude Code's project folder name: the absolute path with every character but [A-Za-z0-9] replaced by '-'. */
export const projectSlug = (projectPath) => String(projectPath).replace(/[^a-zA-Z0-9]/g, '-');

/** Claude Code's config folder: $CLAUDE_CONFIG_DIR when set (absolute), else ~/.claude. */
export function configDirFrom(env = process.env) {
  const d = typeof env?.CLAUDE_CONFIG_DIR === 'string' ? env.CLAUDE_CONFIG_DIR.trim() : '';
  return d && path.isAbsolute(d) ? path.normalize(d) : path.join(os.homedir(), '.claude');
}
export const projectsDirOf = (configDir) => path.join(configDir, 'projects');
/** <configDir>/projects of configDirFrom(env). */
export const defaultProjectsDir = (env = process.env) => projectsDirOf(configDirFrom(env));
/** A project's folder: <projectsDir>/<projectSlug(projectPath)>. */
export const projectDirOf = (projectsDir, projectPath) => path.join(projectsDir, projectSlug(projectPath));
/** Running Claude Code processes: <configDir>/sessions/<pid>.json. */
export const liveSessionsDir = (configDir) => path.join(configDir, 'sessions');
export const userSettingsPath = (configDir) => path.join(configDir, 'settings.json');
export const projectSettingsPath = (root) => path.join(root, '.claude', 'settings.json');
export const localSettingsPath = (root) => path.join(root, '.claude', 'settings.local.json');
export const userAgentsDir = (configDir) => path.join(configDir, 'agents');
export const projectAgentsDir = (root) => path.join(root, '.claude', 'agents');
export const userSkillsDir = (configDir) => path.join(configDir, 'skills');
export const projectSkillsDir = (root) => path.join(root, '.claude', 'skills');
/** A plugin's skills folder: <plugin root>/skills/ */
export const pluginSkillsDir = (pluginRoot) => path.join(pluginRoot, 'skills');
/** The file that makes a folder a skill. */
export const SKILL_FILE = 'SKILL.md';
/** <skill folder>/SKILL.md */
export const skillFileOf = (skillDir) => path.join(skillDir, SKILL_FILE);
/** Saved workflows of the user: <configDir>/workflows/<name>.js (Claude Code lists them as "user workflows"). */
export const userWorkflowsDir = (configDir) => path.join(configDir, 'workflows');
/** Saved workflows of a project: <project>/.claude/workflows/<name>.js (the Workflow tool runs them by name). */
export const projectWorkflowsDir = (root) => path.join(root, '.claude', 'workflows');
/** File names of saved workflows (the name Claude Code runs them by is the part before .js). */
export const SAVED_WORKFLOW_FILE_RE = /^[A-Za-z0-9_.-]{1,128}\.js$/;

// ------------------------------------------------------------------ sessions

/** <projectDir>/<sessionId>.jsonl */
export const sessionTranscript = (projectDir, sessionId) => path.join(projectDir, `${sessionId}.jsonl`);
/** <projectDir>/<sessionId>/ */
export const sessionDirOf = (projectDir, sessionId) => path.join(projectDir, sessionId);
/** The session id of a main transcript's file name (`<sessionId>.jsonl`), else undefined. */
export function sessionIdOfTranscript(name) {
  if (typeof name !== 'string' || !name.endsWith('.jsonl')) return undefined;
  const id = name.slice(0, -'.jsonl'.length);
  return SESSION_ID_RE.test(id) ? id : undefined;
}
/** Agent-tool agents of a session: <sessionDir>/subagents/ */
export const sessionAgentsDir = (sessionDir) => path.join(sessionDir, 'subagents');
/** agent-<id>.jsonl in an agents folder (a session's subagents/ or a run folder). */
export const agentTranscript = (dir, agentId) => path.join(dir, `agent-${agentId}.jsonl`);
/** agent-<id>.meta.json in an agents folder. */
export const agentMetaPath = (dir, agentId) => path.join(dir, `agent-${agentId}.meta.json`);
/** The agent id of an `agent-<id>.jsonl` or `agent-<id>.meta.json` file name, else undefined. */
export const agentIdOfFile = (name) => (typeof name === 'string' ? name.match(AGENT_FILE_RE)?.[1] : undefined);

// ------------------------------------------------------------------ workflow runs

/** Run folders of a session: <sessionDir>/subagents/workflows/ */
export const runsDirOf = (sessionDir) => path.join(sessionDir, 'subagents', 'workflows');
/** <sessionDir>/subagents/workflows/<runId>/ */
export const runDirOf = (sessionDir, runId) => path.join(runsDirOf(sessionDir), runId);
/** <runDir>/journal.jsonl */
export const journalPath = (runDir) => path.join(runDir, 'journal.jsonl');
/** Final state files of a session: <sessionDir>/workflows/ */
export const finalsDirOf = (sessionDir) => path.join(sessionDir, 'workflows');
/** <sessionDir>/workflows/<runId>.json */
export const finalStatePath = (sessionDir, runId) => path.join(finalsDirOf(sessionDir), `${runId}.json`);
/** <sessionDir>/workflows/scripts/ */
export const scriptsDirOf = (sessionDir) => path.join(sessionDir, 'workflows', 'scripts');
/** True when `name` is the file name of run `runId`'s script (<name>-<runId>.js). */
export const isRunScript = (name, runId) => typeof name === 'string' && name.endsWith(`-${runId}.js`) && SCRIPT_NAME_RE.test(name);
/** The workflow name part of a run script's file name. */
export const scriptBaseName = (name, runId) => name.slice(0, -(runId.length + 4));
/** The workflow name and run id in a run script's file name (<name>-<runId>.js), else undefined. */
export function parseRunScriptName(name) {
  if (typeof name !== 'string' || !SCRIPT_NAME_RE.test(name)) return undefined;
  const m = /^(.+)-(wf_[a-z0-9-]{6,40})\.js$/.exec(name);
  return m && RUN_ID_RE.test(m[2]) ? { name: m[1], runId: m[2] } : undefined;
}

const listDir = (d) => {
  try {
    return fs.readdirSync(d);
  } catch {
    return [];
  }
};

/** Session folders of a project folder (names that are session ids). */
export const listSessionDirs = (projectDir) => listDir(projectDir).filter((n) => SESSION_ID_RE.test(n));

/** Ids of the runs of a session: run folders and final state files, each once. */
export function listRunIds(sessionDir) {
  const ids = new Set(listDir(runsDirOf(sessionDir)).filter((n) => RUN_ID_RE.test(n)));
  for (const n of listDir(finalsDirOf(sessionDir))) {
    if (n.endsWith('.json') && RUN_ID_RE.test(n.slice(0, -5))) ids.add(n.slice(0, -5));
  }
  return [...ids];
}

/** The path of run `runId`'s script in its session folder, or undefined. */
export function findRunScript(sessionDir, runId) {
  const dir = scriptsDirOf(sessionDir);
  const name = listDir(dir).find((n) => isRunScript(n, runId));
  return name ? path.join(dir, name) : undefined;
}

// ------------------------------------------------------------------ background tasks

/** True when `p` has the shape of task `taskId`'s output file: absolute, normalized, …/<sessionId>/tasks/<taskId>.output. */
export function isTaskOutputPath(p, sessionId, taskId) {
  if (typeof p !== 'string' || !p || p.length > 4096 || p.includes('\0')) return false;
  if (!TASK_ID_RE.test(taskId) || !path.isAbsolute(p) || path.normalize(p) !== p) return false;
  if (path.basename(p) !== `${taskId}.output`) return false;
  const dir = path.dirname(p);
  return path.basename(dir) === 'tasks' && path.basename(path.dirname(dir)) === sessionId;
}

// ------------------------------------------------------------------ the journal

/**
 * A run's journal (journal.jsonl) folded into its calls and their attempts. Lines:
 *   {"type":"launched"}                                  a launch of the script (not always written on resume)
 *   {"type":"started","key","agentId","label","phase"}   an attempt of the call `key` starts
 *   {"type":"result","key","agentId","result",…}          it returned (result null: it failed)
 *   {"type":"failed"|…,"key","agentId","error"?}         it ended otherwise
 * Every "started" line of a new agent id is a new attempt of its call (a re-read journal names the
 * same agent again); any other line ends the attempt it names, else the call's latest one.
 */
export class JournalState {
  /** @param {{clipResult?: (v: unknown) => unknown, clipError?: (s: string) => string}} [opts] */
  constructor(opts = {}) {
    /** Journal entries applied (positions for attempt.seq / endSeq). */
    this.seq = 0;
    /** "launched" lines seen. */
    this.launchedLines = 0;
    /** Calls by key, in journal order. */
    this.calls = new Map();
    this.clipResult = opts.clipResult ?? ((v) => v);
    this.clipError = opts.clipError ?? ((s) => s);
  }

  /** Applies one parsed journal line (anything else is ignored). */
  apply(e) {
    if (!e || typeof e !== 'object') return;
    const seq = this.seq++;
    if (e.type === 'launched') {
      this.launchedLines++;
      return;
    }
    const key = typeof e.key === 'string' ? e.key : typeof e.agentId === 'string' ? e.agentId : undefined;
    if (!key || !JOURNAL_KEY_RE.test(key) || typeof e.type !== 'string') return;
    let c = this.calls.get(key);
    if (!c) {
      c = { key, label: '', phase: '', attempts: [] };
      this.calls.set(key, c);
    }
    if (typeof e.label === 'string') c.label = e.label.slice(0, 300);
    if (typeof e.phase === 'string') c.phase = e.phase.slice(0, 300);
    const agentId = typeof e.agentId === 'string' && RUN_AGENT_ID_RE.test(e.agentId) ? e.agentId : '';
    let at = agentId ? c.attempts.find((x) => x.agentId === agentId) : undefined;
    if (e.type === 'started') {
      if (!at) c.attempts.push({ agentId, seq, launchedLines: this.launchedLines, status: 'started', hasResult: false });
      return;
    }
    // A result or failure line: for the attempt it names, else the latest one.
    if (!at && !agentId) at = c.attempts[c.attempts.length - 1];
    if (!at) {
      at = { agentId, seq, launchedLines: this.launchedLines, status: 'started', hasResult: false };
      c.attempts.push(at);
    }
    at.endSeq = seq;
    if (e.type === 'result') {
      at.status = 'result';
      at.result = this.clipResult(e.result);
      at.hasResult = true;
    } else {
      at.status = e.type.slice(0, 40);
      const err = typeof e.error === 'string' ? e.error : typeof e.message === 'string' ? e.message : undefined;
      at.error = err !== undefined ? this.clipError(err) : undefined;
    }
  }

  /** Calls whose latest attempt started and has no result or failure line yet. */
  unfinished() {
    let n = 0;
    for (const c of this.calls.values()) if (c.attempts[c.attempts.length - 1]?.status === 'started') n++;
    return n;
  }
}

/** Parses journal text (whole lines; malformed ones are skipped) into a JournalState. */
export function parseJournal(text, opts) {
  const j = new JournalState(opts);
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue;
    try {
      j.apply(JSON.parse(line));
    } catch {
      /* malformed line */
    }
  }
  return j;
}

// ------------------------------------------------------------------ the final state file

/** Activity this close after the final file's time still belongs to the launch it describes. */
export const FINAL_SLACK_MS = 2000;

/** When the final state was written: its `timestamp`, else the file's mtime (undefined when neither is known). */
export function finalTime(final, mtimeMs) {
  const t = typeof final?.timestamp === 'string' ? Date.parse(final.timestamp) : NaN;
  return isFinite(t) ? t : mtimeMs || undefined;
}

/**
 * True when a final state file written at `finalAt` describes the run's latest launch: nothing
 * (journal line, agent record) happened more than FINAL_SLACK_MS after it. A resume appends to
 * the journal and the agent transcripts after the final file of the previous launch.
 */
export const finalCovers = (finalAt, lastActivityAt) => !!finalAt && !((lastActivityAt ?? 0) > finalAt + FINAL_SLACK_MS);

/** A run's status from its final state file's `status` (and `error`). */
export function finalRunStatus(final) {
  const s = String(final?.status ?? '').toLowerCase();
  if (/complete|success|done|finish/.test(s)) return final?.error ? 'failed' : 'completed';
  if (/kill|stop|abort|cancel/.test(s)) return 'stopped';
  if (/fail|error/.test(s)) return 'failed';
  return final?.error ? 'failed' : 'unknown';
}
