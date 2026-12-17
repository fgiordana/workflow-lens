// Activity-bar trees for background tasks (shell commands, Monitors) and Agent-tool agents.
// Both group their items by session when more than one session has any.
import * as vscode from 'vscode';
import type { BackgroundTaskView, SessionView, StandaloneAgentView, TaskStatus } from '../shared/protocol';
import { totalTokens } from '../shared/protocol';
import type { WorkflowStore } from '../data/store';
import { fmtBytes, fmtCostShort, fmtDuration, fmtTokens, plural } from '../shared/format';
import { AGENT_ICON, agentDuration, appendCostTable, escapeMd, icon } from './tree';
import { stopAgentProblem } from '../shared/remote';

export const TASK_ICON: Record<TaskStatus, [string, string?]> = {
  running: ['loading~spin', 'charts.blue'],
  completed: ['pass', 'charts.green'],
  failed: ['error', 'charts.red'],
  killed: ['circle-slash', 'descriptionForeground'],
  stopped: ['debug-stop', 'descriptionForeground'],
  expired: ['watch', 'descriptionForeground'],
  unknown: ['question', 'descriptionForeground'],
};

export const TASK_LABEL: Record<TaskStatus, string> = {
  running: 'running',
  completed: 'completed',
  failed: 'failed',
  killed: 'stopped by Claude',
  stopped: 'session ended',
  expired: 'expired',
  unknown: 'no longer tracked',
};

export const taskTitle = (t: BackgroundTaskView) => t.description || t.command?.split('\n')[0].slice(0, 120) || t.id;
export const sessionTitle = (s: Pick<SessionView, 'title' | 'sessionId'>) => s.title || `Session ${s.sessionId.slice(0, 8)}`;

export type SessionNode = { kind: 'session'; session: SessionView };
export type TaskNode = SessionNode | { kind: 'task'; task: BackgroundTaskView };
export type AgentNode = SessionNode | { kind: 'agent'; agent: StandaloneAgentView };

function sessionItem(s: SessionView, idPrefix: string, count: number, expanded: boolean, showCost: boolean, noun: string): vscode.TreeItem {
  const item = new vscode.TreeItem(sessionTitle(s), expanded ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
  item.id = `${idPrefix}:${s.sessionId}`;
  item.iconPath = s.live ? new vscode.ThemeIcon('pulse', new vscode.ThemeColor('charts.green')) : new vscode.ThemeIcon('history');
  item.description = [s.live ? 'live' : '', `${count} ${noun}${count === 1 ? '' : 's'}`, showCost ? fmtCostShort(s.totalCost) : '', s.loading ? 'loading…' : ''].filter(Boolean).join(' · ');
  const md = new vscode.MarkdownString(undefined, true);
  md.appendMarkdown(`**${escapeMd(sessionTitle(s))}**${s.live ? ' — live' : ''}\n\n`);
  md.appendMarkdown(`Session \`${s.sessionId}\` · ${escapeMd(s.project)}\n\n${plural(s.runIds.length, 'workflow run')} · ${plural(s.agentCount, 'agent')} · ${plural(s.taskCount, 'background task')}`);
  if (showCost) {
    appendCostTable(md, s.totalCost);
    md.appendMarkdown(`\n\nMain conversation: ${fmtCostShort(s.mainCost) || '–'}${s.loading ? ' (still reading the transcript)' : ''}`);
  }
  item.tooltip = md;
  item.contextValue = 'session';
  return item;
}

function groupBySession<T extends { sessionId: string }>(store: WorkflowStore, items: T[], count: (s: SessionView) => number): SessionNode[] | null {
  const sessions = store.getSnapshot().sessions.filter((s) => count(s) > 0);
  if (sessions.length <= 1) return null;
  const ids = new Set(items.map((i) => i.sessionId));
  return sessions.filter((s) => ids.has(s.sessionId)).map((session) => ({ kind: 'session', session }));
}

export class TasksTree implements vscode.TreeDataProvider<TaskNode> {
  private readonly emitter = new vscode.EventEmitter<TaskNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  constructor(
    private readonly store: WorkflowStore,
    private readonly showCost: () => boolean = () => true,
  ) {}

  refresh() {
    this.emitter.fire(undefined);
  }

  getChildren(node?: TaskNode): TaskNode[] {
    const tasks = this.store.getSnapshot().tasks;
    if (!node) return groupBySession(this.store, tasks, (s) => s.taskCount) ?? tasks.map((task) => ({ kind: 'task', task }));
    if (node.kind === 'session') return tasks.filter((t) => t.sessionId === node.session.sessionId).map((task) => ({ kind: 'task', task }));
    return [];
  }

  getTreeItem(node: TaskNode): vscode.TreeItem {
    if (node.kind === 'session') {
      const tasks = this.store.getSnapshot().tasks.filter((t) => t.sessionId === node.session.sessionId);
      return sessionItem(node.session, 'tasks-session', tasks.length, tasks.some((t) => t.status === 'running'), this.showCost(), 'task');
    }
    const t = node.task;
    const item = new vscode.TreeItem(taskTitle(t), vscode.TreeItemCollapsibleState.None);
    item.id = `task:${t.sessionId}:${t.id}`;
    item.iconPath = icon(TASK_ICON[t.status]);
    const end = t.endedAt ?? (t.status === 'running' ? Date.now() : t.lastActivity);
    const elapsed = t.startedAt && end ? fmtDuration(end - t.startedAt) : '';
    item.description = [
      t.kind === 'monitor' ? 'monitor' : '',
      t.status === 'running' ? '' : TASK_LABEL[t.status],
      t.exitCode !== undefined ? `exit ${t.exitCode}` : '',
      elapsed,
      t.events ? `${t.events} event${t.events === 1 ? '' : 's'}` : '',
      t.ownerLabel ? `by ${t.ownerLabel}` : '',
    ]
      .filter(Boolean)
      .join(' · ');
    const md = new vscode.MarkdownString(undefined, true);
    md.appendMarkdown(`**${escapeMd(taskTitle(t))}** — ${TASK_LABEL[t.status]}${t.exitCode !== undefined ? ` (exit ${t.exitCode})` : ''}\n\n`);
    if (t.command) md.appendCodeblock(t.command.length > 1500 ? `${t.command.slice(0, 1500)}…` : t.command, 'sh');
    if (t.summary) md.appendMarkdown(`\n${escapeMd(t.summary)}\n\n`);
    if (t.lastEvent) md.appendMarkdown(`Last event: ${escapeMd(t.lastEvent.slice(0, 300))}\n\n`);
    md.appendMarkdown(`Task \`${t.id}\`${t.outputSize !== undefined ? ` · output ${fmtBytes(t.outputSize)}` : ''}${t.ownerLabel ? ` · launched by ${escapeMd(t.ownerLabel)}` : ''}`);
    item.tooltip = md;
    // task:<running|done>:<kind>; menus match it with regular expressions (Kill process… is only for shell commands).
    item.contextValue = `task:${t.status === 'running' ? 'running' : 'done'}:${t.kind}`;
    item.command = { command: 'workflowLens.showTask', title: 'Show', arguments: [node] };
    return item;
  }
}

export class AgentsTree implements vscode.TreeDataProvider<AgentNode> {
  private readonly emitter = new vscode.EventEmitter<AgentNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  constructor(
    private readonly store: WorkflowStore,
    private readonly showCost: () => boolean = () => true,
  ) {}

  refresh() {
    this.emitter.fire(undefined);
  }

  getChildren(node?: AgentNode): AgentNode[] {
    const agents = this.store.getSnapshot().agents;
    if (!node) return groupBySession(this.store, agents, (s) => s.agentCount) ?? agents.map((agent) => ({ kind: 'agent', agent }));
    if (node.kind === 'session') return agents.filter((a) => a.sessionId === node.session.sessionId).map((agent) => ({ kind: 'agent', agent }));
    return (node.agent.children ?? []).map((agent) => ({ kind: 'agent', agent }));
  }

  getTreeItem(node: AgentNode): vscode.TreeItem {
    const showCost = this.showCost();
    if (node.kind === 'session') {
      const agents = this.store.getSnapshot().agents.filter((a) => a.sessionId === node.session.sessionId);
      return sessionItem(node.session, 'agents-session', agents.length, agents.some((a) => a.status === 'running'), showCost, 'agent');
    }
    const a = node.agent;
    const kids = a.children?.length ?? 0;
    const item = new vscode.TreeItem(a.label, kids ? (a.status === 'running' ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed) : vscode.TreeItemCollapsibleState.None);
    item.id = `session-agent:${a.sessionId}:${a.agentId}`;
    item.iconPath = icon(AGENT_ICON[a.status]);
    item.description = [a.agentType, a.background ? 'background' : '', a.status, agentDuration(a, Date.now()), showCost ? fmtCostShort(a.cost) : ''].filter(Boolean).join(' · ');
    const md = new vscode.MarkdownString(undefined, true);
    md.appendMarkdown(`**${escapeMd(a.label)}** — ${a.status}\n\n`);
    md.appendMarkdown(`${escapeMd(a.agentType)}${a.builtInType ? ' (built-in)' : ''}${a.fork ? ' · fork' : ''} · ${a.background ? 'background' : 'foreground'} · \`${a.agentId}\`\n\n`);
    if (a.lastAction) md.appendMarkdown(`Last: ${escapeMd(a.lastAction)}\n\n`);
    md.appendMarkdown(`${a.toolCalls} tool calls · ${fmtTokens(totalTokens(a.tokens))} tokens (${fmtTokens(a.tokens.output)} out)${a.model ? ` · ${escapeMd(a.model)}` : ''}`);
    if (showCost) appendCostTable(md, a.cost);
    item.tooltip = md;
    // agent:standalone[:running]; menus match it with regular expressions (Stop only for a background agent that can be stopped).
    item.contextValue = stopAgentProblem(a) ? 'agent:standalone' : 'agent:standalone:running';
    item.command = { command: 'workflowLens.showAgent', title: 'Show', arguments: [node] };
    return item;
  }
}
