// Builds: extension host (CJS/node), webview (IIFE/browser), codicons assets,
// and on request the unit tests / fixture generator (CJS/node into dist-test/).
import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const args = new Set(process.argv.slice(2));
const watch = args.has('--watch');
const common = { bundle: true, sourcemap: true, logLevel: 'info', legalComments: 'none' };

function copyAssets() {
  fs.mkdirSync('dist/media', { recursive: true });
  for (const f of ['codicon.css', 'codicon.ttf']) {
    fs.copyFileSync(path.join('node_modules/@vscode/codicons/dist', f), path.join('dist/media', f));
  }
}

const builds = [];
if (args.has('--tests') || args.has('--fixture')) {
  const entries = args.has('--tests')
    ? fs.readdirSync('test').filter((f) => f.endsWith('.test.ts')).map((f) => `test/${f}`)
    : ['scripts/fixture.ts'];
  builds.push({ ...common, entryPoints: entries, outdir: 'dist-test', platform: 'node', format: 'cjs', target: 'node20', outExtension: { '.js': '.cjs' }, sourcemap: false, logLevel: 'warning' });
} else {
  copyAssets();
  builds.push({ ...common, entryPoints: ['src/host/extension.ts'], outfile: 'dist/extension.js', platform: 'node', format: 'cjs', target: 'node20', external: ['vscode'] });
  builds.push({ ...common, entryPoints: ['src/webview/main.tsx'], outfile: 'dist/webview.js', platform: 'browser', format: 'iife', target: 'es2022', jsx: 'automatic', jsxImportSource: 'preact', loader: { '.css': 'css' } });
}

if (watch) {
  for (const b of builds) (await esbuild.context(b)).watch();
} else {
  await Promise.all(builds.map((b) => esbuild.build(b)));
}
