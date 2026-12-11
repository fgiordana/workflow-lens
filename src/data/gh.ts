// A pull request's live status from the GitHub CLI (`gh pr view <url> --json …`), and the merged
// pull requests of a branch (`gh pr list --head <branch> --state merged`, a worktree's secondary
// squash-merge signal): the calls, the parsing of their JSON, and the classification of their
// errors (gh missing, not logged in to the host, rate-limited, not found), and the hosts gh may be
// asked about at all. Tokens or auth details gh prints are never kept. No VS Code dependency.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { PrErrorKind, PrState, PrStatus } from '../shared/code';
import { PR_URL_RE, parsePrUrl, summarizeChecks } from '../shared/code';
import { quietEnv, run, type ExecResult } from './exec';
import { isSafeBranch } from './gitOps';

export const GH_FIELDS = 'number,title,state,isDraft,mergedAt,reviewDecision,statusCheckRollup,headRefName,baseRefName,headRefOid,url,updatedAt';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const time = (v: unknown) => {
  const t = typeof v === 'string' && v ? Date.parse(v) : NaN;
  return isFinite(t) && t > 0 ? t : undefined;
};
const str = (v: unknown, n = 300) => (typeof v === 'string' && v ? v.slice(0, n) : undefined);

/** Parses `gh pr view --json` output into a status (undefined when it is not one). */
export function parseGhPr(url: string, text: string, now = Date.now()): PrStatus | undefined {
  let o: Json;
  try {
    o = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!o || typeof o !== 'object') return undefined;
  const state = typeof o.state === 'string' ? o.state.toUpperCase() : '';
  if (state !== 'OPEN' && state !== 'CLOSED' && state !== 'MERGED') return undefined;
  const review = typeof o.reviewDecision === 'string' && o.reviewDecision ? o.reviewDecision.toUpperCase().slice(0, 40) : undefined;
  return {
    url,
    fetchedAt: now,
    state: state as PrState,
    isDraft: o.isDraft === true,
    title: str(o.title, 500),
    mergedAt: time(o.mergedAt),
    reviewDecision: review,
    checks: summarizeChecks(o.statusCheckRollup),
    head: str(o.headRefName),
    base: str(o.baseRefName),
    headOid: typeof o.headRefOid === 'string' && /^[0-9a-f]{40,64}$/.test(o.headRefOid) ? o.headRefOid : undefined,
    updatedAt: time(o.updatedAt),
  };
}

/** Removes anything token-like from an error message and keeps its first meaningful line. */
export function cleanGhMessage(s: string): string {
  const line =
    s
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l && !/^\s*-\s/.test(l)) ?? '';
  return line
    .replace(/\b(gh[opsur]_[A-Za-z0-9_]{6,}|github_pat_[A-Za-z0-9_]{10,})\b/g, '***')
    .replace(/\b(authorization)\b\s*[:=]?.*/gi, '$1: ***')
    .replace(/\b(token|bearer)\b\s*[:=]?\s*\S+/gi, '$1 ***')
    .slice(0, 300);
}

/** What went wrong, from gh's exit and stderr. */
export function classifyGhError(r: Pick<ExecResult, 'stderr' | 'missing' | 'timedOut' | 'aborted' | 'code'>, host: string): { kind: PrErrorKind; message: string } {
  if (r.missing) return { kind: 'missing', message: 'The GitHub CLI (gh) is not installed or not on the PATH.' };
  if (r.timedOut) return { kind: 'timeout', message: 'gh did not answer in time.' };
  if (r.aborted) return { kind: 'timeout', message: 'The lookup was cancelled.' };
  const e = r.stderr || '';
  if (/rate limit|secondary rate|abuse detection|HTTP 429/i.test(e)) return { kind: 'rate', message: 'GitHub rate limit reached; trying again later.' };
  if (/gh auth login|not logged in|authentication required|HTTP 401|Bad credentials|token .*(invalid|expired)|requires authentication/i.test(e)) {
    return { kind: 'auth', message: `gh is not logged in to ${host}: run gh auth login --hostname ${host}.` };
  }
  if (/Could not resolve to a PullRequest|Could not resolve to a Repository|HTTP 404|not found/i.test(e)) return { kind: 'notfound', message: 'Not found (deleted, or no access with the account gh uses).' };
  if (/HTTP 403/i.test(e)) return { kind: 'auth', message: `Access denied by ${host} (HTTP 403): gh may not be logged in to this host, or the token lacks access.` };
  if (/HTTP 40[05]|none of the git remotes|is not a valid|unknown host|no such host|could not resolve host|dial tcp|connection refused|TLS/i.test(e)) {
    return { kind: 'other', message: `${host} did not answer like a GitHub server: ${cleanGhMessage(e)}` };
  }
  return { kind: 'other', message: cleanGhMessage(e) || `gh exited with code ${r.code}.` };
}

/** Looks a pull request up with gh. The URL must be a validated PR URL. */
export async function fetchPrStatus(url: string, opts: { timeoutMs?: number; gh?: string; exec?: typeof run } = {}): Promise<PrStatus> {
  const m = PR_URL_RE.exec(url);
  if (!m) return { url, fetchedAt: Date.now(), error: { kind: 'other', message: 'Not a pull request URL.' } };
  const host = m[1];
  const exec = opts.exec ?? run;
  const r = await exec(opts.gh ?? 'gh', ['pr', 'view', url, '--json', GH_FIELDS], { timeoutMs: opts.timeoutMs ?? 20_000, maxBuffer: 4 * 1024 * 1024, env: quietEnv() });
  if (r.code === 0) {
    const s = parseGhPr(url, r.stdout);
    if (s) return s;
    return { url, fetchedAt: Date.now(), error: { kind: 'other', message: 'gh returned something that is not a pull request.' } };
  }
  return { url, fetchedAt: Date.now(), error: classifyGhError(r, host) };
}

/** How long a status stays fresh: open PRs change often; merged and closed ones rarely; errors are retried. */
export function statusTtl(s: PrStatus): number {
  if (s.error) return s.error.kind === 'rate' ? 10 * 60e3 : s.error.kind === 'missing' || s.error.kind === 'auth' ? 15 * 60e3 : 3 * 60e3;
  if (s.state === 'OPEN') return 5 * 60e3;
  return 6 * 3600e3;
}

export const isFresh = (s: PrStatus | undefined, now = Date.now()): boolean => !!s?.fetchedAt && now - s.fetchedAt < statusTtl(s) && now >= s.fetchedAt;

/** A merged pull request of a branch, from `gh pr list --head <branch> --state merged`. */
export interface MergedPr {
  number: number;
  url: string;
  headOid: string;
  base: string;
}

/** Parses `gh pr list --json number,url,headRefOid,baseRefName` output (entries that are not well-formed are dropped). */
export function parseGhPrList(text: string): MergedPr[] | undefined {
  let o: Json;
  try {
    o = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!Array.isArray(o)) return undefined;
  const out: MergedPr[] = [];
  for (const x of o.slice(0, 50)) {
    const p = parsePrUrl(x?.url);
    if (!p || p.number !== x.number || typeof x.headRefOid !== 'string' || !/^[0-9a-f]{40,64}$/.test(x.headRefOid) || typeof x.baseRefName !== 'string') continue;
    out.push({ number: p.number, url: p.url, headOid: x.headRefOid, base: x.baseRefName.slice(0, 250) });
  }
  return out;
}

/**
 * The merged pull requests whose head branch has this name, in the repository of `cwd` (gh finds
 * it from the git remotes). The branch must be a validated branch name.
 */
export async function fetchMergedPrsOfBranch(cwd: string, branch: string, opts: { timeoutMs?: number; gh?: string; exec?: typeof run } = {}): Promise<{ prs: MergedPr[] } | { error: { kind: PrErrorKind; message: string } }> {
  if (!isSafeBranch(branch)) return { error: { kind: 'other', message: 'Not a branch name.' } };
  const exec = opts.exec ?? run;
  const r = await exec(opts.gh ?? 'gh', ['pr', 'list', '--head', branch, '--state', 'merged', '--json', 'number,url,headRefOid,baseRefName', '--limit', '20'], {
    cwd,
    timeoutMs: opts.timeoutMs ?? 20_000,
    maxBuffer: 1024 * 1024,
    env: quietEnv(),
  });
  if (r.code !== 0) return { error: classifyGhError(r, 'the repository\'s GitHub host') };
  const prs = parseGhPrList(r.stdout);
  return prs ? { prs } : { error: { kind: 'other', message: 'gh returned something that is not a list of pull requests.' } };
}

// ---------------------------------------------------------------- hosts gh may be asked about

/** gh's hosts file: `$GH_CONFIG_DIR/hosts.yml`, else `$XDG_CONFIG_HOME/gh/`, `%AppData%\\GitHub CLI\\` on Windows, `~/.config/gh/`. */
export function ghHostsFile(env: NodeJS.ProcessEnv = process.env, home = os.homedir(), platform: string = process.platform): string {
  if (env.GH_CONFIG_DIR) return path.join(env.GH_CONFIG_DIR, 'hosts.yml');
  if (env.XDG_CONFIG_HOME) return path.join(env.XDG_CONFIG_HOME, 'gh', 'hosts.yml');
  const appData = env.AppData ?? env.APPDATA;
  if (platform === 'win32' && appData) return path.join(appData, 'GitHub CLI', 'hosts.yml');
  return path.join(home, '.config', 'gh', 'hosts.yml');
}

const HOST_RE = /^[a-z0-9.-]{1,253}(?::\d{1,5})?$/;

/** The hosts in gh's hosts.yml (its top-level keys; nothing else of the file is read or kept). */
export function parseGhHostsYml(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^["']?([A-Za-z0-9.:-]+)["']?:\s*$/.exec(line);
    const h = m?.[1].toLowerCase();
    if (h && HOST_RE.test(h)) out.push(h);
  }
  return out;
}

let hostsCache: { file: string; mtime: number; hosts: string[] } | undefined;

/**
 * The hosts whose pull requests may be looked up: github.com, GH_HOST, and the hosts gh is logged
 * in to. A pull request URL in a transcript can name any host, and gh sends GH_ENTERPRISE_TOKEN
 * (or GITHUB_ENTERPRISE_TOKEN) to every host that is not github.com, so others are never asked.
 */
export function ghHosts(env: NodeJS.ProcessEnv = process.env, file = ghHostsFile(env)): Set<string> {
  const out = new Set(['github.com']);
  const own = env.GH_HOST?.trim().toLowerCase();
  if (own && HOST_RE.test(own)) out.add(own);
  try {
    const st = fs.statSync(file);
    if (!hostsCache || hostsCache.file !== file || hostsCache.mtime !== st.mtimeMs) {
      hostsCache = { file, mtime: st.mtimeMs, hosts: st.size > 1024 * 1024 ? [] : parseGhHostsYml(fs.readFileSync(file, 'utf8')) };
    }
    for (const h of hostsCache.hosts) out.add(h);
  } catch {
    /* gh has no hosts file yet */
  }
  return out;
}
