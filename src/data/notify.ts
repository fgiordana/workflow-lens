// Which run status changes deserve a notification. Statuses are recomputed on every poll and
// some depend on the clock (running -> stalled), so a run that keeps going quiet and waking up
// would otherwise toast every time it crosses the threshold. No VS Code dependency.
import type { RunStatus, RunView } from '../shared/protocol';

export type RunNoticeKind = 'completed' | 'failed' | 'stopped' | 'stalled';

export interface RunNotice {
  run: RunView;
  kind: RunNoticeKind;
  prev: RunStatus;
}

export interface RunNotifierOptions {
  /** A run is not reported as stalled again within this long of the last report (default 30 min). */
  stallCooldownMs?: number;
  now?: () => number;
}

const DEFAULT_STALL_COOLDOWN_MS = 30 * 60e3;

/**
 * Turns successive run lists into notifications, once per real transition:
 *  - completed / failed: on entering the status (a relaunch that ends again is a new transition);
 *  - stopped: only when the run was running (not when it was already quiet or unknown);
 *  - stalled: on going quiet while running, at most once per cooldown per run (a run that ends
 *    in between starts afresh).
 * The first list only primes the state, and a run seen for the first time is never reported.
 * A run that is still being read (`loading`: its final file, journal or transcripts are not all
 * in) has a provisional status, often "unknown" for a run that ended long ago: it is neither
 * reported nor recorded, so its first settled status primes it, and a run that is read again
 * (a reload) is compared with what it was before.
 */
export class RunNotifier {
  private last = new Map<string, RunStatus>();
  private stalledAt = new Map<string, number>();
  private primed = false;
  private readonly cooldown: number;
  private readonly now: () => number;

  constructor(opts: RunNotifierOptions = {}) {
    this.cooldown = Math.max(0, opts.stallCooldownMs ?? DEFAULT_STALL_COOLDOWN_MS);
    this.now = opts.now ?? Date.now;
  }

  /** Folds in the current runs; returns what to notify about (always tracked, even when not shown). */
  update(runs: readonly RunView[]): RunNotice[] {
    const out: RunNotice[] = [];
    const seen = new Set<string>();
    const now = this.now();
    for (const r of runs) {
      seen.add(r.runId);
      if (r.loading) continue;
      const prev = this.last.get(r.runId);
      this.last.set(r.runId, r.status);
      if (!this.primed || prev === undefined || prev === r.status) continue;
      switch (r.status) {
        case 'completed':
        case 'failed':
          this.stalledAt.delete(r.runId);
          out.push({ run: r, kind: r.status, prev });
          break;
        case 'stopped':
          this.stalledAt.delete(r.runId);
          if (prev === 'running') out.push({ run: r, kind: 'stopped', prev });
          break;
        case 'stalled': {
          if (prev !== 'running') break;
          const at = this.stalledAt.get(r.runId);
          if (at !== undefined && now - at < this.cooldown && now >= at) break;
          this.stalledAt.set(r.runId, now);
          out.push({ run: r, kind: 'stalled', prev });
          break;
        }
      }
    }
    for (const id of [...this.last.keys()]) {
      if (seen.has(id)) continue;
      this.last.delete(id);
      this.stalledAt.delete(id);
    }
    this.primed = true;
    return out;
  }
}
