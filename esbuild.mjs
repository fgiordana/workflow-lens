// Builds: extension host (CJS/node), webview (IIFE/browser), codicons assets,
// and on request the unit tests / fixture generator (CJS/node into dist-test/; with --fixture
// also the webview and the preview page's script).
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

const webview = { ...common, entryPoints: ['src/webview/main.tsx'], outfile: 'dist/webview.js', platform: 'browser', format: 'iife', target: 'es2022', jsx: 'automatic', jsxImportSource: 'preact', loader: { '.css': 'css' } };
const builds = [];
if (args.has('--tests') || args.has('--fixture')) {
  const entries = args.has('--tests')
    ? fs.readdirSync('test').filter((f) => f.endsWith('.test.ts')).map((f) => `test/${f}`)
    : ['scripts/fixture.ts'];
  // JSX and CSS settings: the preview test renders the webview's components in node.
  builds.push({ ...common, entryPoints: entries, outdir: 'dist-test', platform: 'node', format: 'cjs', target: 'node20', outExtension: { '.js': '.cjs' }, sourcemap: false, logLevel: 'warning', jsx: 'automatic', jsxImportSource: 'preact', loader: { '.css': 'empty' } });
  if (args.has('--fixture')) {
    // The preview page needs the webview and its own script (scripts/preview/page.ts).
    copyAssets();
    builds.push(webview);
    builds.push({ ...common, entryPoints: ['scripts/preview/page.ts'], outfile: 'dist/preview.js', platform: 'browser', format: 'iife', target: 'es2022' });
  }
} else {
  copyAssets();
  builds.push({ ...common, entryPoints: ['src/host/extension.ts'], outfile: 'dist/extension.js', platform: 'node', format: 'cjs', target: 'node20', external: ['vscode'] });
  builds.push(webview);
}

if (watch) {
  for (const b of builds) (await esbuild.context(b)).watch();
} else {
  await Promise.all(builds.map((b) => esbuild.build(b)));
}
