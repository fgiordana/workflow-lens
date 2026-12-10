// Management requests (stop / resume / restart). Workflows can only be controlled from
// inside the Claude Code session, so requests travel through a hook bridge:
//   extension appends to <workspace>/.workflow-requests.jsonl
//   -> FileChanged hook (async + asyncRewake) validates it, writes a "delivered" ack and
//      wakes Claude with a fixed-template instruction
//   -> Claude performs the action and runs bridge/ack.mjs (done/failed)
// If no "delivered" ack arrives in time, we fall back to opening the Claude chat with
// the instruction prefilled.
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { BridgeInfo, ControlAction, ControlRequestState, RunView } from '../shared/protocol';
import { JsonlTail } from '../data/jsonl';

export const REQUESTS_FILE = '.workflow-requests.jsonl';
const WORKFLOW_TASK_RE = /^w[a-z0-9]{6,20}$/;
export const ACKS_FILE = path.join('.claude', 'workflow-control', 'acks.jsonl');

export class ControlClient implements vscode.Disposable {
  readonly states = new Map<string, ControlRequestState>();
  private acks: JsonlTail;
  private timers = new Map<string, NodeJS.Timeout>();
  private watcher?: fs.FSWatcher;
  private poll?: NodeJS.Timeout;
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;

  constructor(private readonly root: string) {
    this.acks = new JsonlTail(path.join(root, ACKS_FILE));
    this.acks.readNew(); // skip history
    const dir = path.dirname(path.join(root, ACKS_FILE));
    try {
      fs.mkdirSync(dir, { recursive: true });
      this.watcher = fs.watch(dir, () => this.readAcks());
      this.watcher.on('error', () => {});
    } catch {
      /* polling fallback below */
    }
    this.poll = setInterval(() => this.readAcks(), 2000);
  }

  dispose() {
    this.watcher?.close();
    if (this.poll) clearInterval(this.poll);
    this.timers.forEach((t) => clearTimeout(t));
    this.emitter.dispose();
  }

  list(): ControlRequestState[] {
    return [...this.states.values()].sort((a, b) => b.requestedAt - a.requestedAt).slice(0, 20);
  }

  bridgeInfo(): BridgeInfo {
    for (const f of ['.claude/settings.local.json', '.claude/settings.json']) {
      try {
        const txt = fs.readFileSync(path.join(this.root, f), 'utf8');
        if (txt.includes('FileChanged') && txt.includes(REQUESTS_FILE)) return { installed: true, detail: f };
      } catch {
        /* missing */
      }
    }
    return { installed: false, detail: 'No FileChanged hook for .workflow-requests.jsonl in .claude/settings(.local).json' };
  }

  async send(run: RunView, action: ControlAction): Promise<void> {
    const id = crypto.randomUUID();
    const now = Date.now();
    const state: ControlRequestState = { id, runId: run.runId, action, workflowName: run.name, state: 'queued', requestedAt: now, updatedAt: now };
    this.states.set(id, state);
    this.emitter.fire();

    const bridge = this.bridgeInfo();
    if (!bridge.installed) {
      await this.fallback(state, run, 'Hook bridge not installed');
      return;
    }
    const req = {
      v: 1,
      id,
      action,
      runId: run.runId,
      workflowName: run.name,
      scriptPath: run.scriptPath ?? '',
      sessionId: run.sessionId,
      ...(run.taskId && WORKFLOW_TASK_RE.test(run.taskId) ? { taskId: run.taskId } : {}),
      requestedAt: new Date(now).toISOString(),
    };
    try {
      fs.appendFileSync(path.join(this.root, REQUESTS_FILE), JSON.stringify(req) + '\n');
    } catch (e) {
      await this.fallback(state, run, `Could not write request: ${(e as Error).message}`);
      return;
    }
    const secs = vscode.workspace.getConfiguration('workflowLens').get<number>('bridgeTimeoutSeconds', 6);
    this.timers.set(
      id,
      setTimeout(() => {
        const s = this.states.get(id);
        if (s && s.state === 'queued') void this.fallback(s, run, `No response from the hook bridge after ${secs}s`);
      }, secs * 1000),
    );
  }

  private readAcks() {
    let changed = false;
    for (const a of this.acks.readNew().entries as Array<{ id?: string; status?: string; note?: string }>) {
      const s = a && typeof a.id === 'string' ? this.states.get(a.id) : undefined;
      if (!s) continue;
      const status = String(a.status ?? '');
      if (!['delivered', 'done', 'failed', 'rejected'].includes(status)) continue;
      // Never move backwards (e.g. a late "delivered" after "done").
      if (s.state === 'done' || s.state === 'failed') continue;
      s.state = status === 'rejected' ? 'failed' : (status as ControlRequestState['state']);
      s.note = typeof a.note === 'string' ? a.note.slice(0, 300) : s.note;
      s.updatedAt = Date.now();
      changed = true;
      if (s.state !== 'queued') {
        const t = this.timers.get(s.id);
        if (t) clearTimeout(t);
      }
      if (s.state === 'done') void vscode.window.showInformationMessage(`Workflow Lens: ${verb(s.action)} "${s.workflowName}" done${s.note ? ` — ${s.note}` : ''}`);
      if (s.state === 'failed') void vscode.window.showWarningMessage(`Workflow Lens: ${verb(s.action)} "${s.workflowName}" failed${s.note ? ` — ${s.note}` : ''}`);
    }
    if (changed) this.emitter.fire();
  }

  private async fallback(state: ControlRequestState, run: RunView, reason: string) {
    state.state = 'fallback';
    state.note = reason;
    state.updatedAt = Date.now();
    this.emitter.fire();
    const prompt = fallbackPrompt(run, state.action);
    await vscode.env.clipboard.writeText(prompt);
    const opened = await openClaudeChat(prompt);
    void vscode.window.showInformationMessage(
      `Workflow Lens: ${reason}. ${opened ? 'Opened the Claude chat with the request prefilled — press Enter to send it.' : 'The request was copied to the clipboard — paste it into the Claude chat.'}`,
    );
  }
}

const verb = (a: ControlAction) => (a === 'stop' ? 'Stop' : a === 'resume' ? 'Resume' : 'Restart');

export function fallbackPrompt(run: RunView, action: ControlAction): string {
  const id = `"${run.name}" (run ${run.runId})`;
  const script = run.scriptPath ? JSON.stringify(run.scriptPath) : '<script path unknown>';
  switch (action) {
    case 'stop':
      return run.taskId && WORKFLOW_TASK_RE.test(run.taskId)
        ? `Workflow Lens request: stop the workflow ${id} with TaskStop, task_id "${run.taskId}".`
        : `Workflow Lens request: stop the workflow ${id} with TaskStop, using the task ID you launched it with.`;
    case 'resume':
      return `Workflow Lens request: resume the workflow ${id}: Workflow({scriptPath: ${script}, resumeFromRunId: "${run.runId}"}). Stop it first if it is still running.`;
    case 'restart':
      return `Workflow Lens request: restart the workflow ${id} from scratch: Workflow({scriptPath: ${script}}). Stop the current run first if it is still running.`;
  }
}

async function openClaudeChat(prompt: string): Promise<boolean> {
  const cmds = await vscode.commands.getCommands(true);
  if (cmds.includes('claude-vscode.sidebar.open')) {
    try {
      await vscode.commands.executeCommand('claude-vscode.sidebar.open', { prompt });
      return true;
    } catch {
      /* try URI handler */
    }
  }
  try {
    return await vscode.env.openExternal(vscode.Uri.parse(`${vscode.env.uriScheme}://anthropic.claude-code/open?prompt=${encodeURIComponent(prompt)}`));
  } catch {
    return false;
  }
}
