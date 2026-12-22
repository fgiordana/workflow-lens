import * as vscode from 'vscode';
import type { AgentStatus, AgentSummary, CostEstimate, RunStatus, RunView } from '../shared/protocol';
import { NESTED_KEY_PREFIX, totalTokens } from '../shared/protocol';
import type { WorkflowStore } from '../data/store';
import { sumCosts } from '../shared/pricing';
import { fmtCost, fmtCostShort, fmtDuration, fmtTokens, isPaused, plural, recentlyInterrupted } from '../shared/format';

const RUN_ICON: Record<RunStatus, [string, string?]> = {
  running: ['sync~spin', 'charts.blue'],
  stalled: ['warning', 'charts.yellow'],
  completed: ['pass-filled', 'charts.green'],
  stopped: ['debug-stop', 'descriptionForeground'],
  failed: ['error', 'charts.red'],
  unknown: ['question', 'descriptionForeground'],
};
export const AGENT_ICON: Record<AgentStatus, [string, string?]> = {
  queued: ['circle-large-outline', 'descriptionForeground'],
  running: ['loading~spin', 'charts.blue'],
  done: ['check', 'charts.green'],
  cached: ['history', 'charts.green'],
  failed: ['error', 'charts.red'],
  stopped: ['circle-slash', 'descriptionForeground'],
};
export const icon = ([id, color]: [string, string?]) => new vscode.ThemeIcon(id, color ? new vscode.ThemeColor(color) : undefined);

/** `nested`: an agent spawned by a workflow agent (addressed by session; see NESTED_KEY_PREFIX). */
export type Node =
  | { kind: 'run'; run: RunView }
  | { kind: 'phase'; run: RunView; phase: string }
  | { kind: 'agent'; run: RunView; agent: AgentSummary; nested?: boolean };

/** The dashboard key of an agent node (journal key, or '@<agentId>' for a nested agent). */
export const agentNodeKey = (n: Extract<Node, { kind: 'agent' }>) => (n.nested ? `${NESTED_KEY_PREFIX}${n.agent.agentId}` : n.agent.key);

/** Duration label of an agent: until its end, or until now while it runs. */
export function agentDuration(a: AgentSummary, now: number): string {
  return a.startedAt ? fmtDuration((a.endedAt ?? (a.status === 'running' ? now : a.lastActivity ?? now)) - a.startedAt) : '';
}

export class RunsTree implements vscode.TreeDataProvider<Node> {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  constructor(
    private readonly store: WorkflowStore,
    private readonly showCost: () => boolean = () => true,
    /** Adds a run's saved progress and a Pause in progress (PauseController.decorate). */
    private readonly decorate: (r: RunView) => RunView = (r) => r,
  ) {}

  refresh() {
    this.emitter.fire(undefined);
  }

  getChildren(node?: Node): Node[] {
    if (!node) return this.store.getSnapshot().runs.map((run) => ({ kind: 'run', run: this.decorate(run) }));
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
    return (node.agent.children ?? []).map((agent) => ({ kind: 'agent', run: node.run, agent, nested: true }));
  }

  getTreeItem(node: Node): vscode.TreeItem {
    const now = Date.now();
    const showCost = this.showCost();
    if (node.kind === 'run') {
      const r = node.run;
      const item = new vscode.TreeItem(r.name, r.status === 'running' || r.status === 'stalled' ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
      item.id = `run:${r.runId}`;
      const paused = isPaused(r);
      const label = r.pausing ? 'pausing…' : paused ? 'paused' : r.status;
      item.iconPath = r.pausing ? icon(['loading~spin', 'charts.blue']) : paused ? icon(['debug-pause', 'charts.yellow']) : icon(RUN_ICON[r.status]);
      const elapsed = r.startedAt ? fmtDuration((r.endedAt ?? now) - r.startedAt) : '';
      item.description = [label, `${r.totals.agentsDone}/${r.totals.agentsTotal}`, elapsed, showCost ? fmtCostShort(r.totals.cost) : '', r.loading ? 'loading…' : ''].filter(Boolean).join(' · ');
      // A stalled run whose session is closed cannot be running: it is managed like a stopped one.
      const active = (r.status === 'running' || r.status === 'stalled') && !r.ownerClosed;
      // run:active | run:active:pausing (a Pause is stopping it) | run:pausing (stopped, the Pause is
      // saving: no Resume, Restart or Save Progress yet) | run:inactive:paused (saved progress) |
      // run:inactive:interrupted (recent agents to save) | run:inactive (also: saved progress Resume
      // already used, with agents interrupted again since: Save Progress is offered)
      const recent = recentlyInterrupted(r);
      item.contextValue = r.pausing
        ? active
          ? 'run:active:pausing'
          : 'run:pausing'
        : active
          ? 'run:active'
          : paused || (r.pause && !r.pause.completed && !r.interrupted)
            ? 'run:inactive:paused'
            : recent || (r.interrupted && r.pause && !r.pause.completed)
              ? 'run:inactive:interrupted'
              : 'run:inactive';
      const md = new vscode.MarkdownString(undefined, true);
      md.appendMarkdown(`**${escapeMd(r.name)}** — ${label}\n\n`);
      if (paused && r.pause) {
        const files = r.pause.trees.reduce((n, t) => n + t.files, 0);
        md.appendMarkdown(`Saved progress (pause #${r.pause.seq}): ${plural(r.pause.calls.length, 'interrupted agent')}, ${plural(files, 'changed file')}. On Resume, Claude Code continues each interrupted agent where it stopped.${r.pause.setAside ? ` ${plural(r.pause.setAside, 'file')} set aside.` : ''}\n\n`);
      } else if (!active && r.interrupted && !r.pause) {
        md.appendMarkdown(`${plural(r.interrupted, 'agent was', 'agents were')} interrupted: their edits are still in your files, unsaved${r.ownerClosed ? ' (the session that ran it is closed)' : ''}. Save Progress keeps them in a private snapshot.\n\n`);
      }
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
    const kids = a.children?.length ?? 0;
    const item = new vscode.TreeItem(a.label, kids ? (a.status === 'running' ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed) : vscode.TreeItemCollapsibleState.None);
    item.id = `agent:${node.run.runId}:${agentNodeKey(node)}`;
    item.iconPath = icon(AGENT_ICON[a.status]);
    const dur = agentDuration(a, now);
    item.description = [a.status === 'cached' ? 'cached' : a.status, dur, a.toolCalls ? plural(a.toolCalls, 'tool') : '', kids ? `${kids} sub-agent${kids > 1 ? 's' : ''}` : '', showCost ? fmtCostShort(a.cost) : '']
      .filter(Boolean)
      .join(' · ');
    const md = new vscode.MarkdownString(
      `**${escapeMd(a.label)}** — ${a.status}\n\n${a.lastAction ? `Last: ${escapeMd(a.lastAction)}\n\n` : ''}${fmtTokens(a.tokens.output)} output tokens · ${escapeMd(a.model ?? '')}`,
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

export const escapeMd = (s: string) => s.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&');
