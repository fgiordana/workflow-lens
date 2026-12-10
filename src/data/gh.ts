// A pull request's live status from the GitHub CLI (`gh pr view <url> --json …`): the call, the
// parsing of its JSON, and the classification of its errors (gh missing, not logged in to the
// host, rate-limited, not found). Tokens or auth details gh prints are never kept. No VS Code
// dependency.
import type { PrErrorKind, PrState, PrStatus } from '../shared/code';
import { PR_URL_RE, summarizeChecks } from '../shared/code';
import { quietEnv, run, type ExecResult } from './exec';

export const GH_FIELDS = 'number,title,state,isDraft,mergedAt,reviewDecision,statusCheckRollup,headRefName,baseRefName,url,updatedAt';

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
