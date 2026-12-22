// Saved progress (a Pause) for the preview: a plausible PauseView of a run's stopped agents, and
// ?pause=stopping|waiting-chat|saving|saved|failed|completed on the run it applies to.
import type { PauseProgress, PauseView, RunView } from '../../src/shared/protocol';

export type PausePreview = 'stopping' | 'waiting-chat' | 'saving' | 'saved' | 'failed' | 'completed';
export const PAUSE_PREVIEWS: readonly PausePreview[] = ['stopping', 'waiting-chat', 'saving', 'saved', 'failed', 'completed'];

const SNAP = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const BASE = '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c';

/** The saved progress of a run's stopped (or running) agents. */
export function pauseViewOf(run: RunView, now: number, o: { failed?: boolean; completed?: boolean } = {}): PauseView {
  const paused = run.agents.filter((a) => a.status === 'stopped' || a.status === 'running');
  const root = run.runDir.includes('/atlas-web') ? '/Users/dev/projects/atlas-web' : '/Users/dev/projects/atlas-api';
  const files = ['src/auth/apiKeyGuard.ts', 'src/auth/index.ts', 'test/auth/apiKeyGuard.test.ts'];
  const savedAt = (run.endedAt ?? now) + 4_000;
  return {
    seq: 1,
    savedAt,
    stoppedAt: run.endedAt ?? now,
    settled: true,
    lateMs: 4_000,
    ownerOpen: true,
    trees: [
      o.failed
        ? { id: 'checkout', label: 'checkout', kind: 'checkout', root, files: 0, added: 0, removed: 0, skipped: [], error: 'the repository had unresolved merge conflicts', fix: 'Resolve them, then Save Again.' }
        : { id: 'checkout', label: 'checkout', kind: 'checkout', root, branch: 'feat/auth-guards', base: BASE, ...(o.completed ? {} : { snapshot: SNAP }), files: 3, added: 142, removed: 37, skipped: [{ path: 'fixtures/big-dump.json', reason: 'larger than 2 MB' }] },
    ],
    calls: (paused.length ? paused : run.agents.slice(0, 1)).map((a, i) => ({
      key: a.key,
      label: a.label,
      phase: a.phase ?? '',
      files: i === 0 ? files : [],
      tried: i === 0 ? ['src/auth/types.ts'] : [],
      outside: [],
      toolCalls: a.toolCalls,
      cost: 0.42,
      interrupted: 'Bash: npm test -- auth',
      lastSteps: ['Read: src/auth/index.ts', 'Edit: src/auth/apiKeyGuard.ts', 'Write: test/auth/apiKeyGuard.test.ts', 'Bash: npm test -- auth'],
      todos: [
        { status: 'completed', text: 'Extract the API-key check into apiKeyGuard' },
        { status: 'in_progress', text: 'Cover the guard with tests' },
        { status: 'pending', text: 'Wire the guard into the router' },
      ],
      lastText: 'The guard is extracted and exported from src/auth/index.ts; running the auth tests next.',
      attempt: `a${String(i).padStart(17, '0')}`,
      tree: 'checkout',
      outcome: o.completed ? 'finished' : 'waiting',
    })),
    unattributed: ['README.md'],
    setAside: 0,
    ...(o.completed ? { completed: { at: now - 3_600_000, summaryUntil: now + 6 * 86_400_000 } } : {}),
  };
}

/** Applies ?pause=… to a run (the stopped one, else the first). */
export function applyPausePreview(runs: RunView[], which: string | null, now: number) {
  if (!which || !(PAUSE_PREVIEWS as readonly string[]).includes(which)) return;
  const p = which as PausePreview;
  const run = runs.find((r) => r.status === 'stopped') ?? runs[0];
  if (!run) return;
  if (p === 'stopping' || p === 'waiting-chat' || p === 'saving') {
    const pausing: PauseProgress = { state: p, since: now - 4_000, ...(p === 'waiting-chat' ? { note: 'Send the prefilled message in the Claude chat to stop the run; Workflow Lens saves the progress once it stops.' } : {}) };
    Object.assign(run, { pausing, ...(p === 'saving' ? {} : { status: 'running', endedAt: undefined }) });
    return;
  }
  Object.assign(run, { status: 'stopped', interrupted: Math.max(1, run.agents.filter((a) => a.status === 'stopped').length), pause: pauseViewOf(run, now, { failed: p === 'failed', completed: p === 'completed' }) });
  if (p === 'completed') Object.assign(run, { status: 'completed', interrupted: 0 });
}
