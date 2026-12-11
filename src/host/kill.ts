// "Kill process…" on a background shell command: ends the processes that write its output file,
// without Claude Code, so it also works when the session that started it is closed or the hook
// bridge is off. How they are found, which processes are never signalled and the flow (list,
// confirm, look up again before each signal) are in src/data/taskProcess.ts; this file resolves
// the task from the store (never a path from the webview or a tree node) and talks to the user.
import * as vscode from 'vscode';
import type { BackgroundTaskView, TaskRef } from '../shared/protocol';
import { noteText } from '../shared/code';
import { killTaskProblem, taskLabel } from '../shared/remote';
import type { WorkflowStore } from '../data/store';
import { commandLines, killTaskProcesses, lookupTaskWriters, realOutputFile, type KillOutcome, type LookupContext } from '../data/taskProcess';
import { parseTaskRef } from './panel';
import type { TaskNode } from './tasks';

const plural = (n: number, one: string, many = `${one}es`) => `${n} ${n === 1 ? one : many}`;
const pids = (xs: readonly number[]) => `PID ${xs.join(', ')}`;

/** The notification for a finished flow (null: nothing to say). */
function report(label: string, o: KillOutcome): { warn: boolean; text: string } | null {
  switch (o.kind) {
    case 'cancelled':
      return null;
    case 'refused':
      return { warn: true, text: `cannot kill the processes of ${label}: ${o.reason}.` };
    case 'already-ended':
      return { warn: false, text: `the processes of the ${label} had already ended.` };
    case 'done': {
      const parts = [`ended ${plural(o.ended.length, 'process')} of the ${label}`];
      if (o.lingering.length) parts.push(`${plural(o.lingering.length, 'process')} no longer ${o.lingering.length === 1 ? 'writes' : 'write'} its output but still ${o.lingering.length === 1 ? 'exists' : 'exist'} (${pids(o.lingering)})`);
      if (o.left.length) parts.push(`${plural(o.left.length, 'process')} still running (${pids(o.left)})${o.sigkill === 'not-sent' ? `: SIGKILL was not sent, ${o.note ?? 'the lookup failed'}` : ''}`);
      if (o.failed.length) parts.push(`could not signal ${o.failed.map((f) => `PID ${f.pid} (${f.error})`).join(', ')}`);
      return { warn: o.left.length > 0 || o.failed.length > 0 || o.lingering.length > 0, text: `${parts.join('; ')}.` };
    }
  }
}

export function registerKillCommands(ctx: vscode.ExtensionContext, store: WorkflowStore, configDir: () => string) {
  const busy = new Set<string>();
  const refOf = (arg: unknown): TaskRef | undefined => {
    if (!arg || typeof arg !== 'object') return undefined;
    const n = arg as TaskNode;
    if ('kind' in n) return n.kind === 'task' ? { sessionId: n.task.sessionId, taskId: n.task.id } : undefined;
    return parseTaskRef(arg);
  };
  const notify = (r: { warn: boolean; text: string } | null) => {
    if (!r) return;
    const text = noteText(`Workflow Lens: ${r.text}`, 1500);
    void (r.warn ? vscode.window.showWarningMessage(text) : vscode.window.showInformationMessage(text));
  };

  const kill = async (ref: TaskRef): Promise<void> => {
    const t = store.getTask(ref.sessionId, ref.taskId);
    const label = t ? taskLabel(t) : `task ${ref.taskId}`;
    const refuse = (reason: string) => notify(report(label, { kind: 'refused', reason }));
    const problem = killTaskProblem(t);
    if (problem || !t) return refuse(problem);
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    if (uid === undefined) return refuse('this is not supported on this platform');
    const validated = store.taskOutputPath(ref.sessionId, ref.taskId);
    if (!validated) return refuse('its output file is not known or is not a plain file');
    const target = realOutputFile(validated, ref.sessionId, ref.taskId, uid);
    if ('error' in target) return refuse(target.error);
    const lctx: LookupContext = { configDir: configDir(), uid, selfPid: process.pid, selfPpid: process.ppid };
    const outcome = await killTaskProcesses(label, t.status === 'running', {
      lookup: async () => vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Workflow Lens: looking for the task’s processes…' }, () => lookupTaskWriters(target, lctx)),
      commands: (p) => commandLines(p),
      confirm: async (message, detail, button) => (await vscode.window.showWarningMessage(noteText(message, 400), { modal: true, detail }, button)) === button,
      text: noteText,
    });
    notify(report(label, outcome));
  };

  ctx.subscriptions.push(
    vscode.commands.registerCommand('workflowLens.killTask', async (arg?: unknown) => {
      let ref = refOf(arg);
      if (!ref) {
        const order = (t: BackgroundTaskView) => (t.status === 'running' ? 0 : 1);
        const tasks = store
          .getSnapshot()
          .tasks.filter((t) => !killTaskProblem(t))
          .sort((a, b) => order(a) - order(b));
        if (!tasks.length) return void vscode.window.showInformationMessage('Workflow Lens: no background shell command with an output file to kill.');
        const pick = await vscode.window.showQuickPick(
          tasks.map((t) => ({ label: noteText(t.description || t.command?.split('\n')[0] || t.id, 120), description: `${t.status} · ${t.id}`, ref: { sessionId: t.sessionId, taskId: t.id } })),
          { title: 'Kill the processes of a background command', placeHolder: 'A background shell command (its processes are listed before anything is sent)' },
        );
        if (!pick) return;
        ref = pick.ref;
      }
      const key = `${ref.sessionId}/${ref.taskId}`;
      if (busy.has(key)) return void vscode.window.showInformationMessage('Workflow Lens: that task’s processes are already being ended.');
      busy.add(key);
      try {
        await kill(ref);
      } finally {
        busy.delete(key);
      }
    }),
  );
}
