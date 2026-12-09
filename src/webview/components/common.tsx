import type { AgentStatus, RunStatus } from '../../shared/protocol';

export const RUN_STATUS: Record<RunStatus, { label: string; icon: string; tone: string }> = {
  running: { label: 'Running', icon: 'sync~spin', tone: 'run' },
  stalled: { label: 'Quiet', icon: 'warning', tone: 'warn' },
  completed: { label: 'Completed', icon: 'pass-filled', tone: 'ok' },
  stopped: { label: 'Stopped', icon: 'debug-stop', tone: 'muted' },
  failed: { label: 'Failed', icon: 'error', tone: 'err' },
  unknown: { label: 'Inactive', icon: 'circle-slash', tone: 'muted' },
};

export const AGENT_STATUS: Record<AgentStatus, { label: string; icon: string; tone: string }> = {
  queued: { label: 'Queued', icon: 'circle-large-outline', tone: 'muted' },
  running: { label: 'Running', icon: 'loading~spin', tone: 'run' },
  done: { label: 'Done', icon: 'check', tone: 'ok' },
  cached: { label: 'Cached', icon: 'history', tone: 'ok' },
  failed: { label: 'Failed', icon: 'error', tone: 'err' },
  stopped: { label: 'Interrupted', icon: 'circle-slash', tone: 'muted' },
};

export function Icon({ name, class: cls, title }: { name: string; class?: string; title?: string }) {
  const [id, mod] = name.split('~');
  return <i class={`codicon codicon-${id}${mod ? ` codicon-modifier-${mod}` : ''} ${cls ?? ''}`} title={title} aria-hidden={title ? undefined : 'true'} />;
}

export function StatusPill({ status }: { status: RunStatus }) {
  const s = RUN_STATUS[status];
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
