#!/usr/bin/env node
// Workflow Lens: acknowledge a control request after handling it.
//   node <workflow-lens>/bridge/ack.mjs <request-id> done|failed ["short note"]
// Appends to <project>/.claude/workflow-control/acks.jsonl, which the extension watches.
import fs from 'node:fs';
import path from 'node:path';

const [id, status, ...rest] = process.argv.slice(2);
if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id ?? '') || !['done', 'failed'].includes(status)) {
  console.error('usage: ack.mjs <request-id> done|failed ["note"]');
  process.exit(64);
}
const note = rest.join(' ').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200);

// Project root: nearest ancestor of cwd holding the requests file, else CLAUDE_PROJECT_DIR, else cwd. (The script
// lives in the Workflow Lens repo, not in the project.)
function findRoot() {
  for (let d = process.cwd(); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.workflow-requests.jsonl'))) return d;
    if (path.dirname(d) === d) break;
  }
  return process.env.CLAUDE_PROJECT_DIR || process.cwd();
}
const file = path.join(findRoot(), '.claude', 'workflow-control', 'acks.jsonl');
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.appendFileSync(file, JSON.stringify({ id, status, note: note || undefined, at: new Date().toISOString() }) + '\n');
console.log(`acknowledged ${id}: ${status}`);
