// A small static server for the preview page: only preview/ and dist/ of the repository, only
// GET/HEAD, bound to 127.0.0.1, and only for Host headers naming this machine (so a web page
// cannot reach it through DNS rebinding). No directory listings, no other files.
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';

export const PREVIEW_HOST = '127.0.0.1';
export const DEFAULT_PORT = 5177;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.ttf': 'font/ttf',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

/** The file a request path names, when it is inside `<root>/preview` or `<root>/dist`; else undefined. */
export function resolveStatic(root: string, urlPath: string): string | undefined {
  let p: string;
  try {
    p = decodeURIComponent(urlPath.split(/[?#]/)[0]);
  } catch {
    return undefined;
  }
  if (p.includes('\0') || p.includes('\\')) return undefined;
  const norm = path.posix.normalize(p);
  const m = /^\/(preview|dist)\/(.+)$/.exec(norm);
  if (!m || m[2].split('/').some((s) => s === '..' || s.startsWith('.'))) return undefined;
  const base = path.resolve(root, m[1]);
  const file = path.resolve(base, m[2]);
  if (!file.startsWith(base + path.sep)) return undefined;
  // Symbolic links must not lead out of the folder either.
  try {
    const real = fs.realpathSync(file);
    const realBase = fs.realpathSync(base);
    if (!real.startsWith(realBase + path.sep) || !fs.statSync(real).isFile()) return undefined;
    return real;
  } catch {
    return undefined;
  }
}

/** Host headers this server answers: 127.0.0.1 or localhost, on its port. */
export const allowedHost = (host: string | undefined, port: number) => host === `${PREVIEW_HOST}:${port}` || host === `localhost:${port}`;

export function handler(root: string, port: () => number): http.RequestListener {
  return (req, res) => {
    const send = (code: number, text: string, headers: Record<string, string> = {}) => {
      res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff', ...headers });
      res.end(req.method === 'HEAD' ? undefined : text);
    };
    if (!allowedHost(req.headers.host, port())) return send(421, 'Misdirected request\n');
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, 'Method not allowed\n', { Allow: 'GET, HEAD' });
    const url = req.url ?? '/';
    if (url === '/' || url === '/preview' || url === '/preview/') return send(302, 'Found\n', { Location: '/preview/index.html' });
    const file = resolveStatic(root, url);
    if (!file) return send(404, 'Not found\n');
    // The file can go away in between (a rebuild of dist/): answer 404, do not crash.
    let size: number;
    try {
      size = fs.statSync(file).size;
    } catch {
      return send(404, 'Not found\n');
    }
    const headers = { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Length': String(size) };
    if (req.method === 'HEAD') {
      res.writeHead(200, headers);
      return void res.end();
    }
    const stream = fs.createReadStream(file);
    stream.once('open', () => {
      res.writeHead(200, headers);
      stream.pipe(res);
    });
    stream.once('error', () => (res.headersSent ? res.destroy() : send(404, 'Not found\n')));
  };
}

/** Listens on 127.0.0.1 at `port` (or the next free one of ten). */
export function startPreviewServer(root: string, port = DEFAULT_PORT): Promise<{ server: http.Server; port: number; url: string }> {
  let current = port;
  const server = http.createServer(handler(root, () => current));
  return new Promise((resolve, reject) => {
    const tryListen = (attempt: number) => {
      server.once('error', (e: NodeJS.ErrnoException) => {
        if (e.code === 'EADDRINUSE' && attempt < 10 && port !== 0) {
          current++;
          tryListen(attempt + 1);
        } else reject(e);
      });
      server.listen(current, PREVIEW_HOST, () => {
        server.removeAllListeners('error');
        const addr = server.address();
        current = typeof addr === 'object' && addr ? addr.port : current;
        resolve({ server, port: current, url: `http://${PREVIEW_HOST}:${current}/preview/index.html` });
      });
    };
    tryListen(0);
  });
}

/** Links to each section's main views, for the console. */
export function sectionUrls(base: string): Array<[string, string]> {
  return [
    ['Workflows', `${base}?section=runs`],
    ['  Library', `${base}?view=library`],
    ['  Compare', `${base}?compare=1`],
    ['Tasks (Stop)', `${base}?section=tasks`],
    ['Agents', `${base}?section=agents`],
    ['Subagents', `${base}?section=defs`],
    ['Skills', `${base}?section=skills`],
    ['Sessions', `${base}?section=sessions&closed=1`],
    ['Spend', `${base}?section=spend&range=30`],
    ['Health', `${base}?section=health&sub=problems`],
    ['Context', `${base}?section=context&sub=memory`],
    ['Code', `${base}?section=code&sub=worktrees`],
  ];
}
