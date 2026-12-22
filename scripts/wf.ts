// `npm run wf`: a terminal view of a project's Claude Code workflow runs: per-agent status,
// runtime, tool calls, estimated cost, last action and files changed. It runs the extension's
// own data layer (src/data/store.ts), so its statuses are the extension's: the final state file
// settles completed, failed and stopped runs, and launches, attempts and superseded agents are
// told apart the same way. scripts/wf.mjs bundles this file with esbuild and runs it.
//
//   npm run wf -- --project <dir>   runs with activity in the last 24 h (default project: the
//                                   folder npm was run from, INIT_CWD, else the current folder)
//   ... --watch (-w)                keep watching: reads only what was appended, redraws on change
//   ... -v                          also show each agent's last 6 actions
//   ... --all | --days <n>          include older runs (all of them, or the last n days)
//   ... --stall <minutes>           quiet time before a run is flagged as stalled (default 10)
//   ... <filter>                    only runs whose name or id contains <filter> (any age)
//   node <workflow-lens>/scripts/wf.mjs   (from the project folder) works too
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import { createStore, loadAll, projectsDirFor, renderRuns } from './wfview';
import { readPauseRecords } from '../src/data/pauses';
import { configDirFrom } from '../bridge/claude-layout.mjs';

const USAGE = 'usage: npm run wf -- [--project <dir>] [--watch] [-v] [--all | --days <n>] [--stall <minutes>] [--no-color] [<filter>]\n';
const args = (() => {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        watch: { type: 'boolean', short: 'w' },
        verbose: { type: 'boolean', short: 'v' },
        all: { type: 'boolean' },
        days: { type: 'string' },
        stall: { type: 'string' },
        project: { type: 'string', short: 'p' },
        'no-color': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
    process.exit(64);
  }
})();
const { values: opt, positionals } = args;

if (opt.help) {
  process.stdout.write(USAGE);
  process.exit(0);
}

const root = path.resolve(opt.project || process.env.INIT_CWD || process.cwd());
const filter = positionals[0];
const num = (s: string | undefined) => (s !== undefined && isFinite(Number(s)) && Number(s) > 0 ? Number(s) : undefined);
// A filter looks at runs of any age, as --all does.
const days = num(opt.days) ?? (opt.all || filter ? 36500 : 1);
const store = createStore({ root, days, stallMinutes: num(opt.stall) });
const color = !opt['no-color'] && !!process.stdout.isTTY && process.env.NO_COLOR === undefined;
// Saved progress of runs paused in Workflow Lens (records that are not valid are ignored).
const pauses = () => {
  try {
    return readPauseRecords(configDirFrom(process.env));
  } catch {
    return new Map();
  }
};
const render = () => renderRuns(store, { root, now: Date.now(), verbose: opt.verbose, color, filter, pauses: pauses() });

if (opt.watch) {
  const draw = () => process.stdout.write(`\x1b[2J\x1b[H${render()}\n\n${color ? '\x1b[2m' : ''}${projectsDirFor()} · refreshed ${new Date().toLocaleTimeString()} · Ctrl+C to quit${color ? '\x1b[0m' : ''}\n`);
  let pending: NodeJS.Timeout | undefined;
  // Redraw on changes (at most twice a second), and every 5 s for the clocks.
  store.on('change', () => {
    pending ??= setTimeout(() => {
      pending = undefined;
      draw();
    }, 500);
  });
  store.start(2000);
  draw();
  setInterval(draw, 5000);
  process.on('SIGINT', () => {
    store.dispose();
    process.stdout.write('\n');
    process.exit(0);
  });
} else {
  loadAll(store);
  process.stdout.write(`${render()}\n`);
}
