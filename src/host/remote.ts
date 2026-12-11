// Stop a running background shell command, Monitor or agent from VS Code: the hook bridge asks
// the session that started it to call TaskStop with its id (only that session can stop it). The
// target is resolved again from the store (never taken from the webview or a tree node as is): it
// must still be running and have an id TaskStop takes. Ending a background command's processes
// directly, without Claude Code, is "Kill process…" (kill.ts).
import * as vscode from 'vscode';
import type { AgentRef, TaskRef } from '../shared/protocol';
import { STOPPABLE_AGENT_RE, plainNotice, stopAgentProblem, stopTaskProblem, taskLabel } from '../shared/remote';
import type { WorkflowStore } from '../data/store';
import { parseAgentRef } from '../data/store';
import type { ControlClient } from './control';
import { parseTaskRef } from './panel';
import type { AgentNode, TaskNode } from './tasks';

const clip = (s: string, n = 80) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function registerRemoteCommands(ctx: vscode.ExtensionContext, store: WorkflowStore, control: ControlClient) {
  const taskRefOf = (arg: unknown): TaskRef | undefined => {
    if (!arg || typeof arg !== 'object') return undefined;
    const n = arg as TaskNode;
    if ('kind' in n) return n.kind === 'task' ? { sessionId: n.task.sessionId, taskId: n.task.id } : undefined;
    return parseTaskRef(arg);
  };
  const agentRefOf = (arg: unknown): AgentRef | undefined => {
    if (!arg || typeof arg !== 'object') return undefined;
    const n = arg as AgentNode;
    if ('kind' in n) return n.kind === 'agent' ? { scope: 'session', sessionId: n.agent.sessionId, agentId: n.agent.agentId } : undefined;
    return parseAgentRef(arg);
  };
  const refuse = (what: string, why: string) => void vscode.window.showWarningMessage(plainNotice(`Workflow Lens: cannot stop ${what}: ${why}.`));

  ctx.subscriptions.push(
    vscode.commands.registerCommand('workflowLens.stopTask', async (arg?: unknown) => {
      let ref = taskRefOf(arg);
      if (!ref) {
        const running = store.getSnapshot().tasks.filter((t) => !stopTaskProblem(t));
        if (!running.length) return void vscode.window.showInformationMessage('Workflow Lens: no running background command or Monitor to stop.');
        const pick = await vscode.window.showQuickPick(
          running.map((t) => ({ label: t.description || t.command?.split('\n')[0] || t.id, description: `${t.kind} · ${t.id}`, ref: { sessionId: t.sessionId, taskId: t.id } })),
          { title: 'Stop a background task', placeHolder: 'A running background command or Monitor' },
        );
        if (!pick) return;
        ref = pick.ref;
      }
      const t = store.getTask(ref.sessionId, ref.taskId);
      const problem = stopTaskProblem(t);
      if (problem || !t) return refuse('the task', problem);
      const label = taskLabel(t);
      const ok = await vscode.window.showWarningMessage(
        plainNotice(`Stop the ${label}?`),
        {
          modal: true,
          detail: `The Claude Code session that started it (${t.sessionId.slice(0, 8)}) is asked to call TaskStop with task_id "${t.id}" (through the hook bridge, or the prefilled chat). Its process is ended; its output so far is kept.`,
        },
        'Stop',
      );
      if (ok !== 'Stop') return;
      await control.stopTask({ project: t.project, sessionId: t.sessionId, taskId: t.id, label });
    }),
    vscode.commands.registerCommand('workflowLens.stopAgent', async (arg?: unknown) => {
      let ref = agentRefOf(arg);
      if (!ref) {
        const running = store.getSnapshot().agents.filter((a) => !stopAgentProblem(a));
        if (!running.length) return void vscode.window.showInformationMessage('Workflow Lens: no running background agent to stop.');
        const pick = await vscode.window.showQuickPick(
          running.map((a) => ({ label: a.label, description: `${a.agentType} · ${a.agentId}`, ref: { scope: 'session' as const, sessionId: a.sessionId, agentId: a.agentId } })),
          { title: 'Stop a background agent', placeHolder: 'A running background agent' },
        );
        if (!pick) return;
        ref = pick.ref;
      }
      if (ref.scope !== 'session') return refuse('the agent', 'only background agents started with the Agent tool can be stopped this way (stop workflow agents by stopping their run)');
      const a = store.getSessionAgent(ref.sessionId, ref.agentId);
      const problem = stopAgentProblem(a);
      if (problem || !a) return refuse('the agent', problem);
      const label = `background agent "${clip(a.label)}" (${a.agentId})`;
      // Started by another agent of the session: the session's main conversation can still stop it (see stopAgentProblem).
      const parent = a.parentAgentId && STOPPABLE_AGENT_RE.test(a.parentAgentId) ? a.parentAgentId : undefined;
      const parentLabel = parent ? store.getSessionAgent(a.sessionId, parent)?.label : undefined;
      const by = parent ? `Another agent of the session started it (${parentLabel ? `"${clip(parentLabel, 60)}", ` : ''}${parent}). The session` : 'The Claude Code session that started it';
      const ok = await vscode.window.showWarningMessage(
        plainNotice(`Stop the ${label}?`),
        {
          modal: true,
          detail: plainNotice(`${by} (${a.sessionId.slice(0, 8)}) is asked to call TaskStop with task_id "${a.agentId}" (through the hook bridge, or the prefilled chat). The agent is interrupted; its transcript so far is kept.`),
        },
        'Stop',
      );
      if (ok !== 'Stop') return;
      await control.stopTask({ project: a.project, sessionId: a.sessionId, taskId: a.agentId, label, ...(parent ? { startedBy: parent } : {}) });
    }),
  );
}
