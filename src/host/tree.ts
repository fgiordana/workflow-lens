import * as vscode from 'vscode';
import type { AgentStatus, AgentSummary, RunStatus, RunView } from '../shared/protocol';
import { totalTokens } from '../shared/protocol';
import type { WorkflowStore } from '../data/store';
import { fmtDuration, fmtTokens } from '../shared/format';

const RUN_ICON: Record<RunStatus, [string, string?]> = {
  running: ['sync~spin', 'charts.blue'],
  stalled: ['warning', 'charts.yellow'],
  completed: ['pass-filled', 'charts.green'],
  stopped: ['debug-stop', 'descriptionForeground'],
  failed: ['error', 'charts.red'],
  unknown: ['question', 'descriptionForeground'],
};
const AGENT_ICON: Record<AgentStatus, [string, string?]> = {
  queued: ['circle-large-outline', 'descriptionForeground'],
  running: ['loading~spin', 'charts.blue'],
  done: ['check', 'charts.green'],
  cached: ['history', 'charts.green'],
  failed: ['error', 'charts.red'],
  stopped: ['circle-slash', 'descriptionForeground'],
};
const icon = ([id, color]: [string, string?]) => new vscode.ThemeIcon(id, color ? new vscode.ThemeColor(color) : undefined);

export type Node =
  | { kind: 'run'; run: RunView }
  | { kind: 'phase'; run: RunView; phase: string }
  | { kind: 'agent'; run: RunView; agent: AgentSummary };

export class RunsTree implements vscode.TreeDataProvider<Node> {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  constructor(private readonly store: WorkflowStore) {}

  refresh() {
    this.emitter.fire(undefined);
  }

  getChildren(node?: Node): Node[] {
    if (!node) return this.store.getRuns().map((run) => ({ kind: 'run', run }));
    if (node.kind === 'run') {
      const phases = node.run.phases.map((p) => p.title).filter((t) => node.run.agents.some((a) => a.phase === t));
      const loose = node.run.agents.filter((a) => !a.phase || !phases.includes(a.phase));
      if (phases.length <= 1 && !loose.length) return node.run.agents.map((agent) => ({ kind: 'agent', run: node.run, agent }));
      return [
        ...phases.map((phase) => ({ kind: 'phase' as const, run: node.run, phase })),
        ...loose.map((agent) => ({ kind: 'agent' as const, run: node.run, agent })),
      ];
    }
    if (node.kind === 'phase') return node.run.agents.filter((a) => a.phase === node.phase).map((agent) => ({ kind: 'agent', run: node.run, agent }));
    return [];
  }

  getTreeItem(node: Node): vscode.TreeItem {
    const now = Date.now();
    if (node.kind === 'run') {
      const r = node.run;
      const item = new vscode.TreeItem(r.name, r.status === 'running' || r.status === 'stalled' ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
      item.id = `run:${r.runId}`;
      item.iconPath = icon(RUN_ICON[r.status]);
      const elapsed = r.startedAt ? fmtDuration((r.endedAt ?? now) - r.startedAt) : '';
      item.description = [r.status, `${r.totals.agentsDone}/${r.totals.agentsTotal}`, elapsed].filter(Boolean).join(' · ');
      const active = r.status === 'running' || r.status === 'stalled';
      item.contextValue = active ? 'run:active' : 'run:inactive';
      const md = new vscode.MarkdownString(undefined, true);
      md.appendMarkdown(`**${escapeMd(r.name)}** — ${r.status}\n\n`);
      if (r.description) md.appendMarkdown(`${escapeMd(r.description)}\n\n`);
      md.appendMarkdown(`Run \`${r.runId}\` · agents ${r.totals.agentsDone}/${r.totals.agentsTotal} · ${r.totals.toolCalls} tool calls · ${fmtTokens(totalTokens(r.totals.tokens))} tokens (${fmtTokens(r.totals.tokens.output)} out)`);
      item.tooltip = md;
      item.command = { command: 'workflowLens.showRun', title: 'Show', arguments: [node] };
      return item;
    }
    if (node.kind === 'phase') {
      const agents = node.run.agents.filter((a) => a.phase === node.phase);
      const done = agents.filter((a) => a.status === 'done' || a.status === 'cached').length;
      const running = agents.some((a) => a.status === 'running');
      const item = new vscode.TreeItem(node.phase, running ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
      item.id = `phase:${node.run.runId}:${node.phase}`;
      item.iconPath = new vscode.ThemeIcon(running ? 'debug-stackframe-active' : done === agents.length ? 'pass' : 'symbol-namespace');
      item.description = `${done}/${agents.length}`;
      item.contextValue = 'phase';
      return item;
    }
    const a = node.agent;
    const item = new vscode.TreeItem(a.label, vscode.TreeItemCollapsibleState.None);
    item.id = `agent:${node.run.runId}:${a.key}`;
    item.iconPath = icon(AGENT_ICON[a.status]);
    const dur = a.startedAt ? fmtDuration((a.endedAt ?? (a.status === 'running' ? now : a.lastActivity ?? now)) - a.startedAt) : '';
    item.description = [a.status === 'cached' ? 'cached' : a.status, dur, a.toolCalls ? `${a.toolCalls} tools` : ''].filter(Boolean).join(' · ');
    item.tooltip = new vscode.MarkdownString(
      `**${escapeMd(a.label)}** — ${a.status}\n\n${a.lastAction ? `Last: ${escapeMd(a.lastAction)}\n\n` : ''}${fmtTokens(a.tokens.output)} output tokens · ${a.model ?? ''}`,
    );
    item.contextValue = 'agent';
    item.command = { command: 'workflowLens.showRun', title: 'Show', arguments: [node] };
    return item;
  }
}

const escapeMd = (s: string) => s.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&');
