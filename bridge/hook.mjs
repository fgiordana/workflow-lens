#!/usr/bin/env node
// Workflow Lens hook bridge: Claude Code FileChanged hook (async + asyncRewake).
//
// The VS Code extension appends signed control requests to <project>/.workflow-requests.jsonl.
// When that file changes, Claude Code runs this script with the hook input on stdin. Requests
// that are authentic (HMAC with the key in <configDir>/workflow-lens/bridge.key), unexpired, not
// cancelled, addressed to this session (or to any session of this project) and not yet claimed
// are claimed, acknowledged as "delivered" (or "rejected") in .claude/workflow-control/acks.jsonl,
// and turned into a FIXED-TEMPLATE instruction on stderr with exit code 2, which wakes Claude
// (even when idle). Everything else is ignored. The logic lives in lib.mjs (unit-tested), Claude
// Code's layout (config folder, project slug, ids, paths) in claude-layout.mjs.
// "Install Hook Bridge…" copies this folder's scripts to <configDir>/workflow-lens/bridge/ and
// points the settings at that copy (see src/host/bridgeInstall.ts).
//
// This file is only an entry point: it always runs (no "am I the main module" check, which breaks
// for symlinked paths and paths with spaces or non-ASCII characters).
// Exit codes: 0 = nothing to do, 2 = wake Claude with the stderr message, 1 = error (non-blocking).
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configDirFrom } from './claude-layout.mjs';
import { runHook } from './lib.mjs';

try {
  let input = {};
  try {
    input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  } catch {
    /* not JSON: nothing to do */
  }
  const r = runHook(input, {
    configDir: configDirFrom(process.env),
    projectDir: process.env.CLAUDE_PROJECT_DIR || '',
    ackScript: path.join(path.dirname(fileURLToPath(import.meta.url)), 'ack.mjs'),
  });
  if (r.stderr) process.stderr.write(`${r.stderr}\n`);
  process.exitCode = r.code;
} catch (e) {
  process.stderr.write(`workflow-lens hook error: ${e?.message ?? e}\n`);
  process.exitCode = 1; // non-blocking error; never wake Claude with an unvalidated message
}
