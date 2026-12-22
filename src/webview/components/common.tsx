import type { CSSProperties } from 'preact';
import type { AgentStatus, RunStatus, TaskStatus } from '../../shared/protocol';
import type { RunLabel } from '../../shared/format';

export const RUN_STATUS: Record<RunStatus, { label: string; icon: string; tone: string }> = {
  running: { label: 'Running', icon: 'sync~spin', tone: 'run' },
  stalled: { label: 'Quiet', icon: 'warning', tone: 'warn' },
  completed: { label: 'Completed', icon: 'pass-filled', tone: 'ok' },
  stopped: { label: 'Stopped', icon: 'debug-stop', tone: 'muted' },
  failed: { label: 'Failed', icon: 'error', tone: 'err' },
  unknown: { label: 'Inactive', icon: 'circle-slash', tone: 'muted' },
};

/** RUN_STATUS plus the labels of runLabel(): saved progress waiting for Resume, a Pause in progress. */
export const RUN_LABEL: Record<RunLabel, { label: string; icon: string; tone: string }> = {
  ...RUN_STATUS,
  paused: { label: 'Paused', icon: 'debug-pause', tone: 'warn' },
  pausing: { label: 'Pausing…', icon: 'loading~spin', tone: 'run' },
};

export const AGENT_STATUS: Record<AgentStatus, { label: string; icon: string; tone: string }> = {
  queued: { label: 'Queued', icon: 'circle-large-outline', tone: 'muted' },
  running: { label: 'Running', icon: 'loading~spin', tone: 'run' },
  done: { label: 'Done', icon: 'check', tone: 'ok' },
  cached: { label: 'Cached', icon: 'history', tone: 'ok' },
  failed: { label: 'Failed', icon: 'error', tone: 'err' },
  stopped: { label: 'Interrupted', icon: 'circle-slash', tone: 'muted' },
};

export const TASK_STATUS: Record<TaskStatus, { label: string; icon: string; tone: string; title: string }> = {
  running: { label: 'Running', icon: 'loading~spin', tone: 'run', title: 'Still running' },
  completed: { label: 'Completed', icon: 'pass-filled', tone: 'ok', title: 'Finished with exit code 0' },
  failed: { label: 'Failed', icon: 'error', tone: 'err', title: 'Finished with a non-zero exit code' },
  killed: { label: 'Stopped', icon: 'circle-slash', tone: 'muted', title: 'Stopped (TaskStop, or from the UI)' },
  stopped: { label: 'Session ended', icon: 'debug-stop', tone: 'muted', title: "Didn't finish before its Claude Code session ended" },
  expired: { label: 'Expired', icon: 'watch', tone: 'muted', title: 'The Monitor reached its timeout' },
  unknown: { label: 'Not tracked', icon: 'question', tone: 'muted', title: 'The session is no longer running and no completion was recorded' },
};

export function TaskPill({ status }: { status: TaskStatus }) {
  const s = TASK_STATUS[status];
  return (
    <span class={`pill tone-${s.tone}`} title={s.title}>
      <Icon name={s.icon} />
      {s.label}
    </span>
  );
}

/** A codicon. With a `title` it is a labelled image (status icons); without, it is decorative. */
export function Icon({ name, class: cls, title }: { name: string; class?: string; title?: string }) {
  const [id, mod] = name.split('~');
  const c = `codicon codicon-${id}${mod ? ` codicon-modifier-${mod}` : ''} ${cls ?? ''}`;
  return title ? <i class={c} title={title} role="img" aria-label={title} /> : <i class={c} aria-hidden="true" />;
}

/**
 * A status dot with its `title` as tooltip. It is announced as an image with that label, unless
 * `decorative` (the same status is already in nearby text) or untitled.
 */
export function Dot({ class: cls, title, decorative, style }: { class?: string; title?: string; decorative?: boolean; style?: CSSProperties }) {
  const c = `dot ${cls ?? ''}`;
  return title && !decorative ? <span class={c} style={style} title={title} role="img" aria-label={title} /> : <span class={c} style={style} title={title} aria-hidden="true" />;
}

export function StatusPill({ status }: { status: RunLabel }) {
  const s = RUN_LABEL[status];
  return (
    <span class={`pill tone-${s.tone}`}>
      <Icon name={s.icon} />
      {s.label}
    </span>
  );
}

export function AgentIcon({ status }: { status: AgentStatus }) {
  const s = AGENT_STATUS[status];
  return <Icon name={s.icon} class={`tone-${s.tone}`} title={s.label} />;
}

const TOOL_ICONS: Record<string, string> = {
  Bash: 'terminal',
  Read: 'file',
  Write: 'new-file',
  Edit: 'edit',
  NotebookEdit: 'notebook',
  Grep: 'search',
  Glob: 'files',
  WebFetch: 'globe',
  WebSearch: 'search-fuzzy',
  StructuredOutput: 'json',
  Agent: 'organization',
  ToolSearch: 'tools',
  Skill: 'mortar-board',
};
export const toolIcon = (tool?: string) => (tool && TOOL_ICONS[tool]) || 'symbol-method';

export function Stat({ label, value, sub, title }: { label: string; value: string; sub?: string; title?: string }) {
  return (
    <div class="stat" title={title}>
      <div class="stat-value">{value}</div>
      <div class="stat-label">
        {label}
        {sub && <span class="stat-sub"> · {sub}</span>}
      </div>
    </div>
  );
}

export function Empty({ icon, title, children }: { icon: string; title: string; children?: preact.ComponentChildren }) {
  return (
    <div class="empty">
      <Icon name={icon} class="empty-icon" />
      <div class="empty-title">{title}</div>
      {children && <div class="empty-body">{children}</div>}
    </div>
  );
}
