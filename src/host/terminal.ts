// "Follow in terminal": a read-only pseudoterminal that streams a background task's output file.
// The file is the validated one (WorkflowStore.taskOutputPath) and is opened without following
// symbolic links on every poll (see data/follow.ts); nothing is run in a shell. The terminal
// accepts no input except Ctrl+C, which closes it. Colours (SGR) are kept; every other escape
// sequence in the output is dropped, so a task's output cannot move the cursor, set the title or
// write to the clipboard.
import * as vscode from 'vscode';
import type { TaskRef } from '../shared/protocol';
import type { WorkflowStore } from '../data/store';
import { FOLLOW_TAIL_BYTES, FollowSession } from '../data/follow';

const POLL_MS = 500;

class TaskOutputPty implements vscode.Pseudoterminal {
  private readonly writeEmitter = new vscode.EventEmitter<string>();
  private readonly closeEmitter = new vscode.EventEmitter<number | void>();
  readonly onDidWrite = this.writeEmitter.event;
  readonly onDidClose = this.closeEmitter.event;
  private timer?: NodeJS.Timeout;
  private readonly session: FollowSession;
  private stopped = false;

  constructor(
    private readonly store: WorkflowStore,
    private readonly ref: TaskRef,
    file: string,
    private readonly fromStart: boolean,
    private readonly title: string,
  ) {
    this.session = new FollowSession(file, { fromStart, tailBytes: FOLLOW_TAIL_BYTES });
  }

  open(): void {
    const where = this.fromStart ? 'from the beginning' : `the last ${FOLLOW_TAIL_BYTES / 1024} KB, then following`;
    this.writeEmitter.fire(`\x1b[2m── Workflow Lens: ${this.title} (${where}; read-only, Ctrl+C closes) ──\x1b[0m\r\n`);
    this.schedule(0);
  }

  /** Called by VS Code when the terminal is closed. */
  close(): void {
    this.stop();
  }

  /** Read-only: input is ignored, except Ctrl+C (ETX), which closes the terminal. */
  handleInput(data: string): void {
    if (data.includes('\x03')) {
      this.stop();
      this.closeEmitter.fire(0);
    }
  }

  private stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(ms: number) {
    if (!this.stopped) this.timer = setTimeout(() => this.tick(), ms);
  }

  private tick() {
    if (this.stopped) return;
    const running = this.store.getTask(this.ref.sessionId, this.ref.taskId)?.status === 'running';
    const r = this.session.tick(running);
    if (r.text) this.writeEmitter.fire(r.text);
    if (!r.done) this.schedule(r.more ? 0 : POLL_MS); // done: the terminal stays open to read, nothing more is polled
  }
}

/** Opens the terminal for a task whose output file is `file` (already validated). */
export function followTaskOutput(store: WorkflowStore, ref: TaskRef, file: string, fromStart: boolean): vscode.Terminal {
  const t = store.getTask(ref.sessionId, ref.taskId);
  const name = (t?.description || t?.command?.split('\n')[0] || ref.taskId).replace(/\s+/g, ' ').slice(0, 40);
  const title = `Task ${name}`;
  const terminal = vscode.window.createTerminal({ name: title, pty: new TaskOutputPty(store, ref, file, fromStart, title), iconPath: new vscode.ThemeIcon('output') });
  terminal.show(true);
  return terminal;
}
