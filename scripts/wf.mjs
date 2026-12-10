#!/usr/bin/env node
// Launcher of the terminal viewer (`npm run wf`, or `node <workflow-lens>/scripts/wf.mjs` from a
// project folder). The viewer itself is scripts/wf.ts, which runs the extension's data layer
// (src/data/store.ts), so its statuses match the extension's. This bundles it with esbuild into
// dist-test/wf.cjs (a few tens of milliseconds) and runs it with the same arguments.
// Options: see scripts/wf.ts (--project <dir>, --watch, -v, --all, --days <n>, --stall <min>, <filter>).
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(repo, 'dist-test', 'wf.cjs');
const res = await build({
  absWorkingDir: repo,
  entryPoints: [path.join(repo, 'scripts', 'wf.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  write: false,
  logLevel: 'warning',
  legalComments: 'none',
});
// Written atomically, so two viewers starting at once never run a half-written bundle.
fs.mkdirSync(path.dirname(out), { recursive: true });
const tmp = `${out}.${process.pid}.tmp`;
fs.writeFileSync(tmp, res.outputFiles[0].contents);
fs.renameSync(tmp, out);
createRequire(import.meta.url)(out);
