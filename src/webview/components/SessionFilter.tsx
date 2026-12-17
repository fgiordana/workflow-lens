// The session filter's chip at the top of the Workflows, Agents and Tasks lists ("Session: <title>
// ✕"), and the empty list it can lead to, which says why and offers to clear it.
import type { SessionFilterInfo } from '../sessionFilter';
import { Icon } from './common';

const WHAT = { runs: 'workflow runs', agents: 'agents outside workflows', tasks: 'background tasks' } as const;

export function SessionFilterChip({ f, onClear }: { f: SessionFilterInfo | null | undefined; onClear: () => void }) {
  if (!f) return null;
  return (
    <div class="session-filter">
      <button
        type="button"
        class="chip chip-link filter-chip"
        title={`Only the items of session ${f.id} are listed. Click (or press Esc) to show every session's.`}
        aria-label={`Filtered to session ${f.title}. Clear the filter`}
        onClick={onClear}
      >
        <Icon name="comment-discussion" />
        <span class="ellipsis">Session: {f.title}</span>
        <Icon name="close" />
      </button>
    </div>
  );
}

/** The list is empty because of the session filter: the session has none of these, or is not tracked at all. */
export function SessionFilterEmpty({ f, what, onClear }: { f: SessionFilterInfo; what: keyof typeof WHAT; onClear: () => void }) {
  return (
    <div class="muted pad session-filter-empty">
      <p>
        {f.known
          ? `${f.title} has no ${WHAT[what]} in the tracked history.`
          : `The list is filtered to session ${f.id.slice(0, 8)}, which is not in this workspace's tracked history (it may be older than workflowLens.historyDays, beyond workflowLens.maxSessions, or another project's).`}
      </p>
      <button type="button" class="btn ghost" onClick={onClear}>
        <Icon name="clear-all" /> Clear the session filter
      </button>
    </div>
  );
}
