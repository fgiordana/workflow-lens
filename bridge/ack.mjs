#!/usr/bin/env node
// Workflow Lens: acknowledge a control request after handling it.
//   node <config>/workflow-lens/bridge/ack.mjs <request-id> done [ok|already-stopped]
//   node <config>/workflow-lens/bridge/ack.mjs <request-id> failed unknown-task|not-found|tool-error|declined|other
// (the installed copy; the hook's message names the exact path)
// Only fixed reason codes are accepted, never free text (so Claude never has to quote text in a
// shell command). The project is the one recorded when the hook claimed the request; the ack is
// signed with the one-time key of that claim (so this script, which Claude runs in its own shell,
// needs no access to the bridge key; only a claim made by an older hook falls back to it) and
// appended to <project>/.claude/workflow-control/acks.jsonl.
import * as path from 'node:path';
import { SESSION_ID_RE, configDirFrom } from './claude-layout.mjs';
import { DONE_CODES, FAILED_CODES, UUID_RE, appendAck, claimAckKey, readClaim, readKey } from './lib.mjs';

const USAGE = `usage: ack.mjs <request-id> done [${DONE_CODES.join('|')}]\n       ack.mjs <request-id> failed ${FAILED_CODES.join('|')}`;

function ack(id, status, code) {
  const configDir = configDirFrom(process.env);
  const c = readClaim(configDir, id);
  const root = typeof c?.root === 'string' ? c.root : '';
  if (c?.by !== 'hook' || !path.isAbsolute(root) || path.normalize(root) !== root || !SESSION_ID_RE.test(String(c.session))) {
    throw new Error(`request ${id} was not delivered through the hook bridge`);
  }
  const key = claimAckKey(c) ?? readKey(configDir);
  if (!key) throw new Error(`no key to acknowledge ${id} with (no bridge key in ${path.join(configDir, 'workflow-lens')})`);
  appendAck(root, key, { id, status, code, session: c.session, at: new Date().toISOString() });
  return `acknowledged ${id}: ${status}${code === 'ok' ? '' : ` (${code})`}`;
}

const [id, status, given, ...extra] = process.argv.slice(2);
const code = given ?? (status === 'done' ? 'ok' : 'other');
const codes = status === 'done' ? DONE_CODES : status === 'failed' ? FAILED_CODES : [];
if (!UUID_RE.test(id ?? '') || !codes.includes(code) || extra.length) {
  console.error(USAGE);
  process.exitCode = 64;
} else {
  try {
    console.log(ack(id, status, code));
  } catch (e) {
    console.error(`workflow-lens ack: ${e?.message ?? e}`);
    process.exitCode = 1;
  }
}
