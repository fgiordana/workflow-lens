// The preview page's script (bundled to dist/preview.js): loads preview/fixture.json (or builds the
// synthetic fixture when there is none, or the empty one with ?empty=1), freezes Date.now at its
// time, installs the stand-in host as acquireVsCodeApi, then loads the real webview bundle.
import { FIXTURE_VERSION, type PreviewFixture, buildFixture, emptyFixture } from './fixture';
import { createPreviewHost, type PreviewHost } from './host';

declare global {
  interface Window {
    acquireVsCodeApi?: () => PreviewHost['api'];
    __previewReady?: boolean;
    __previewHost?: PreviewHost;
  }
}

async function loadFixture(q: URLSearchParams): Promise<PreviewFixture> {
  if (q.get('empty')) return emptyFixture();
  try {
    const r = await fetch('./fixture.json', { cache: 'no-store' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const fx = (await r.json()) as Partial<PreviewFixture> & { generatedAt: number };
    if (fx.version !== FIXTURE_VERSION) console.info(`[preview] fixture.json is version ${fx.version ?? 1}: the parts it lacks are empty.`);
    // An older file or a --real export has only some parts: the rest are empty.
    return { ...emptyFixture(fx.generatedAt), ...fx };
  } catch (e) {
    console.info(`[preview] no preview/fixture.json (${e instanceof Error ? e.message : e}): using the built-in synthetic fixture.`);
    return buildFixture();
  }
}

void (async () => {
  const q = new URLSearchParams(location.search);
  document.body.className = q.get('theme') === 'light' ? 'light vscode-light' : 'dark vscode-dark';
  const fx = await loadFixture(q);
  // Freeze "now" at fixture time so ages and elapsed times read as intended.
  const offset = Date.now() - fx.generatedAt;
  const realNow = Date.now.bind(Date);
  Date.now = () => realNow() - offset;
  const host = createPreviewHost(fx, q, (m) => window.dispatchEvent(new MessageEvent('message', { data: m })), {
    onMessage: (m) => console.debug('[webview → host]', m),
  });
  window.__previewHost = host;
  window.acquireVsCodeApi = () => host.api;
  const s = document.createElement('script');
  s.src = '../dist/webview.js';
  s.onload = () => setTimeout(() => (window.__previewReady = true), 250);
  document.body.appendChild(s);
})();
