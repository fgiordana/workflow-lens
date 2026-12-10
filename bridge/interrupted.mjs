#!/usr/bin/env node
// Workflow Lens SessionStart hook: tell Claude about workflow runs of this project that were
// interrupted (their agents were started but never finished, and nothing has happened for a
// while), so it can offer to resume them right away. Output is a FIXED template: only validated
// run ids, names reduced to [A-Za-z0-9_.-] and script paths that pass the same checks as bridge
// requests are included (see findInterrupted in lib.mjs; Claude Code's layout and the journal are
// read through claude-layout.mjs, as in the extension). Entry point only; it always runs.
import { configDirFrom, projectsDirOf } from './claude-layout.mjs';
import { findInterrupted, interruptedMessage } from './lib.mjs';

try {
  const minutes = Number(process.env.WORKFLOW_LENS_IDLE_MINUTES);
  const idleMs = (isFinite(minutes) && minutes > 0 ? minutes : 10) * 60_000;
  const projectDir = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const runs = findInterrupted(projectsDirOf(configDirFrom(process.env)), projectDir, Date.now(), idleMs);
  if (runs.length) process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: interruptedMessage(runs) } })}\n`);
} catch {
  /* never block session start */
}
