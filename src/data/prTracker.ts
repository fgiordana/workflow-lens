// The pull requests of one transcript, for the PR chips on workflow runs, agents and sessions:
// Claude Code's `pr-link` records (main transcripts; it writes one whenever the conversation
// opens or links a pull request) and the URLs a `gh pr create` Bash call printed (agent and
// workflow agent transcripts, which have no pr-link records; the store's main-transcript reader
// only passes pr-link records on). Fed the records the store already reads for its views, so the chips
// cost no extra file reads: the Code section's scanner (which reads every transcript of the
// projects in scope) only runs while a Code tab is on screen. No VS Code dependency.
import { parsePrUrl } from '../shared/code';
import { isPrCreateCommand, prUrlsIn } from './codeLinks';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

/** At most this many pull requests are kept per transcript (the most recent). */
const MAX_PRS = 50;
const MAX_PENDING = 100;

const textOf = (content: Json): string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b: Json) => (b && typeof b === 'object' && typeof b.text === 'string' ? b.text : ''))
    .filter(Boolean)
    .join('\n');
};

export class PrTracker {
  /** Normalized URL -> when it was last linked or created (0 when the record had no time). */
  private seen = new Map<string, number>();
  /** `gh pr create` calls whose result has not been read yet, by tool_use id. */
  private pending = new Set<string>();

  get size(): number {
    return this.seen.size;
  }

  /** Reads one transcript record; true when a new pull request was found. */
  ingest(e: Json): boolean {
    if (!e || typeof e !== 'object') return false;
    const t = typeof e.timestamp === 'string' ? Date.parse(e.timestamp) : NaN;
    const at = isFinite(t) ? t : 0;
    if (e.type === 'pr-link') {
      const p = parsePrUrl(e.prUrl);
      return p ? this.add(p.url, at) : false;
    }
    const content = e.message?.content;
    if (!Array.isArray(content)) return false;
    if (e.type === 'assistant') {
      for (const b of content) {
        if (!b || b.type !== 'tool_use' || b.name !== 'Bash' || typeof b.id !== 'string' || !isPrCreateCommand(b.input?.command)) continue;
        if (this.pending.size >= MAX_PENDING) this.pending.delete(this.pending.values().next().value as string);
        this.pending.add(b.id);
      }
      return false;
    }
    if (e.type !== 'user' || !this.pending.size) return false;
    let changed = false;
    for (const b of content) {
      if (!b || b.type !== 'tool_result' || !this.pending.delete(String(b.tool_use_id)) || b.is_error === true) continue;
      for (const url of prUrlsIn(textOf(b.content))) if (this.add(url, at)) changed = true;
    }
    return changed;
  }

  private add(url: string, at: number): boolean {
    const cur = this.seen.get(url);
    if (cur !== undefined) {
      if (at > cur) this.seen.set(url, at);
      return false;
    }
    if (this.seen.size >= MAX_PRS) {
      // Drop the oldest, unless the new one is older still.
      let oldest: string | undefined;
      for (const [u, t] of this.seen) if (oldest === undefined || t < this.seen.get(oldest)!) oldest = u;
      if (oldest === undefined || at < this.seen.get(oldest)!) return false;
      this.seen.delete(oldest);
    }
    this.seen.set(url, at);
    return true;
  }

  /** The pull request URLs, most recent first. */
  urls(): string[] {
    return [...this.seen.entries()].sort((a, b) => b[1] - a[1]).map(([u]) => u);
  }
}

/** Several URL lists merged, in order, without duplicates, at most `max`. */
export function mergeUrls(lists: ReadonlyArray<readonly string[] | undefined>, max = MAX_PRS): string[] {
  const out = new Set<string>();
  for (const l of lists) for (const u of l ?? []) if (out.size < max) out.add(u);
  return [...out];
}
