import * as vscode from 'vscode';
import type { AgentStatus, AgentSummary, CostEstimate, RunStatus, RunView } from '../shared/protocol';
import { totalTokens } from '../shared/protocol';
import type { WorkflowStore } from '../data/store';
import { sumCosts } from '../shared/pricing';
import { fmtCost, fmtCostShort, fmtDuration, fmtTokens } from '../shared/format';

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

  constructor(
    private readonly store: WorkflowStore,
    private readonly showCost: () => boolean = () => true,
  ) {}

  refresh() {
    this.emitter.fire(undefined);
  }

  getChildren(node?: Node): Node[] {
    if (!node) return this.store.getSnapshot().runs.map((run) => ({ kind: 'run', run }));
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
    const showCost = this.showCost();
    if (node.kind === 'run') {
      const r = node.run;
      const item = new vscode.TreeItem(r.name, r.status === 'running' || r.status === 'stalled' ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
      item.id = `run:${r.runId}`;
      item.iconPath = icon(RUN_ICON[r.status]);
      const elapsed = r.startedAt ? fmtDuration((r.endedAt ?? now) - r.startedAt) : '';
      item.description = [r.status, `${r.totals.agentsDone}/${r.totals.agentsTotal}`, elapsed, showCost ? fmtCostShort(r.totals.cost) : ''].filter(Boolean).join(' · ');
      const active = r.status === 'running' || r.status === 'stalled';
      item.contextValue = active ? 'run:active' : 'run:inactive';
      const md = new vscode.MarkdownString(undefined, true);
      md.appendMarkdown(`**${escapeMd(r.name)}** — ${r.status}\n\n`);
      if (r.description) md.appendMarkdown(`${escapeMd(r.description)}\n\n`);
      md.appendMarkdown(`Run \`${r.runId}\` · agents ${r.totals.agentsDone}/${r.totals.agentsTotal} · ${r.totals.toolCalls} tool calls · ${fmtTokens(totalTokens(r.totals.tokens))} tokens (${fmtTokens(r.totals.tokens.output)} out)`);
      if (showCost) appendCostTable(md, r.totals.cost);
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
      item.description = [`${done}/${agents.length}`, showCost ? fmtCostShort(sumCosts(agents.map((a) => a.cost))) : ''].filter(Boolean).join(' · ');
      item.contextValue = 'phase';
      return item;
    }
    const a = node.agent;
    const item = new vscode.TreeItem(a.label, vscode.TreeItemCollapsibleState.None);
    item.id = `agent:${node.run.runId}:${a.key}`;
    item.iconPath = icon(AGENT_ICON[a.status]);
    const dur = a.startedAt ? fmtDuration((a.endedAt ?? (a.status === 'running' ? now : a.lastActivity ?? now)) - a.startedAt) : '';
    item.description = [a.status === 'cached' ? 'cached' : a.status, dur, a.toolCalls ? `${a.toolCalls} tools` : '', showCost ? fmtCostShort(a.cost) : ''].filter(Boolean).join(' · ');
    const md = new vscode.MarkdownString(
      `**${escapeMd(a.label)}** — ${a.status}\n\n${a.lastAction ? `Last: ${escapeMd(a.lastAction)}\n\n` : ''}${fmtTokens(a.tokens.output)} output tokens · ${a.model ?? ''}`,
    );
    if (showCost) appendCostTable(md, a.cost);
    item.tooltip = md;
    item.contextValue = 'agent';
    item.command = { command: 'workflowLens.showRun', title: 'Show', arguments: [node] };
    return item;
  }
}

/** Appends an "estimated cost by model" table to a tooltip. */
export function appendCostTable(md: vscode.MarkdownString, cost: CostEstimate | undefined) {
  if (!cost || (!cost.byModel.length && cost.usd <= 0)) return;
  md.appendMarkdown(`\n\n**Est. cost ${fmtCost(cost)}** (API list prices)\n\n| Model | Tokens | Est. cost |\n|:--|--:|--:|\n`);
  for (const m of cost.byModel) {
    md.appendMarkdown(`| ${escapeMd(m.model)} | ${fmtTokens(totalTokens(m.tokens))} | ${m.usd === undefined ? 'no price' : fmtCost({ usd: m.usd, unpricedTokens: 0 })} |\n`);
  }
  if (cost.parts.webSearch > 0) md.appendMarkdown(`| web search | | ${fmtCost({ usd: cost.parts.webSearch, unpricedTokens: 0 })} |\n`);
  if (cost.unpricedTokens > 0) md.appendMarkdown(`\n${fmtTokens(cost.unpricedTokens)} tokens from models without a known price are not included (set workflowLens.pricing).`);
}

const escapeMd = (s: string) => s.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&');
