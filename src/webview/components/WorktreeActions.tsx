// Links from the dashboard to the worktree explorer: "Changes" (the Worktree changes view on that
// worktree) and the "Show in Explorer" / "Hide from Explorer" toggle, for the Worktrees tab, the
// sessions working in a worktree and the workflow runs whose agents use one. The worktrees come
// from the host's own git listing (`worktreeLinks` in the state); requests carry only their ids.
import { createContext } from 'preact';
import { useContext } from 'preact/hooks';
import type { WorktreeLink } from '../../shared/worktreeLens';
import { worktreeTitle } from '../../shared/worktreeLens';
import { post } from '../vscode';
import { Icon } from './common';

export const WorktreeLinks = createContext<WorktreeLink[]>([]);
export const useWorktreeLinks = () => useContext(WorktreeLinks);

const MAX_RUN_WORKTREES = 6;

/** The Changes button and the Explorer toggle of one worktree (nothing when the host does not list it, or its folder is gone). */
export function WorktreeActions({ id, compact }: { id?: string; compact?: boolean }) {
  const links = useWorktreeLinks();
  const w = id ? links.find((x) => x.id === id) : undefined;
  if (!w || w.prunable) return null;
  const name = worktreeTitle(w);
  const cls = compact ? 'icon-btn' : 'btn ghost';
  const label = (text: string) => (compact ? null : <span class="btn-label">{text}</span>);
  return (
    <span class="wt-actions" role="group" aria-label={`Worktree ${name}`}>
      <button type="button" class={cls} title={`Show the changes of ${name} in the Worktree Changes view`} aria-label={compact ? `Changes of ${name}` : undefined} onClick={(e) => (e.stopPropagation(), post({ type: 'worktreeLens', action: 'changes', id: w.id }))}>
        <Icon name="diff" /> {label('Changes')}
      </button>
      {w.explorer === 'user' ? (
        <button type="button" class={cls} title={`${name} is a folder of this window: reveal it in the Explorer`} aria-label={compact ? `Reveal ${name} in the Explorer` : undefined} aria-pressed={true} onClick={(e) => (e.stopPropagation(), post({ type: 'worktreeLens', action: 'show', id: w.id }))}>
          <Icon name="files" /> {label('In Explorer')}
        </button>
      ) : (
        <button
          type="button"
          class={cls}
          aria-pressed={w.explorer === 'added'}
          title={w.explorer === 'added' ? `Remove ${name} from this window's Explorer (the folder itself stays)` : `Add ${name} to this window's Explorer as a workspace folder (with git's decorations and Source Control)`}
          aria-label={compact ? (w.explorer === 'added' ? `Hide ${name} from the Explorer` : `Show ${name} in the Explorer`) : undefined}
          onClick={(e) => (e.stopPropagation(), post({ type: 'worktreeLens', action: w.explorer === 'added' ? 'hide' : 'show', id: w.id }))}
        >
          <Icon name={w.explorer === 'added' ? 'eye-closed' : 'files'} /> {label(w.explorer === 'added' ? 'Hide from Explorer' : 'Show in Explorer')}
        </button>
      )}
    </span>
  );
}

/** The worktrees a workflow run's agents use (folders named after the run), each with its actions. */
export function RunWorktrees({ runId }: { runId: string }) {
  const links = useWorktreeLinks();
  const list = links.filter((w) => w.runId === runId && !w.prunable);
  if (!list.length) return null;
  return (
    <span class="run-worktrees" aria-label="Worktrees the run's agents use">
      <span class="muted">{list.length === 1 ? 'worktree' : 'worktrees'}</span>
      {list.slice(0, MAX_RUN_WORKTREES).map((w) => (
        <span class="wt-link" key={w.id}>
          <span class="chip wt-chip" title={w.path}>
            <Icon name="worktree" /> {worktreeTitle(w)}
          </span>
          <WorktreeActions id={w.id} compact />
        </span>
      ))}
      {list.length > MAX_RUN_WORKTREES && <span class="muted">+{list.length - MAX_RUN_WORKTREES} more (Code › Worktrees)</span>}
    </span>
  );
}
