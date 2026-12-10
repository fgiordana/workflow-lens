// Comparing two runs: "Compare with…" (pick the other run: the same workflow first) opens the
// comparison in the dashboard; "Diff results" and "Diff logs" open VS Code's diff editor on
// read-only virtual documents (pretty JSON of the runs' results and logs, from the store).
import * as vscode from 'vscode';
import type { RunView } from '../shared/protocol';
import { compareCandidates, outputDocument } from '../shared/compare';
import { RUN_ID_RE, type WorkflowStore } from '../data/store';
import { fmtDuration } from '../shared/format';

export const RUN_DOC_SCHEME = 'workflow-lens-run';
const DOC_RE = /^\/(wf_[a-z0-9-]{6,40})\/(result|logs)\.jsonc$/;

/** The virtual document of a run's result or logs. */
export const runDocUri = (runId: string, what: 'result' | 'logs') => vscode.Uri.from({ scheme: RUN_DOC_SCHEME, path: `/${runId}/${what}.jsonc` });

class RunDocuments implements vscode.TextDocumentContentProvider {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;
  constructor(private readonly store: WorkflowStore) {}

  provideTextDocumentContent(uri: vscode.Uri): string {
    const m = DOC_RE.exec(uri.path);
    if (!m || !RUN_ID_RE.test(m[1])) return '// Not a workflow run document.\n';
    return outputDocument(m[2] as 'result' | 'logs', this.store.getRunOutput(m[1]));
  }

  /** Open documents are refreshed when the runs change (a run finishing writes its result). */
  refresh() {
    for (const d of vscode.workspace.textDocuments) if (d.uri.scheme === RUN_DOC_SCHEME) this.emitter.fire(d.uri);
  }

  dispose() {
    this.emitter.dispose();
  }
}

/**
 * Registers the virtual documents and the commands. `show(a, b)` opens the comparison in the
 * dashboard.
 */
export function registerCompareCommands(ctx: vscode.ExtensionContext, store: WorkflowStore, show: (runIds: [string, string]) => void) {
  const docs = new RunDocuments(store);
  let refreshTimer: NodeJS.Timeout | undefined;
  const onChange = () => {
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      docs.refresh();
    }, 1000);
  };
  store.on('change', onChange);
  const runOf = (arg: unknown): RunView | undefined => {
    if (typeof arg === 'string') return RUN_ID_RE.test(arg) ? store.getRun(arg) : undefined;
    if (!arg || typeof arg !== 'object') return undefined;
    const o = arg as { kind?: unknown; run?: { runId?: unknown }; runId?: unknown };
    const id = o.kind === 'run' && o.run ? o.run.runId : o.runId;
    return typeof id === 'string' && RUN_ID_RE.test(id) ? store.getRun(id) : undefined;
  };
  const pick = async (title: string, runs: Array<{ run: RunView; same: boolean }>) => {
    const p = await vscode.window.showQuickPick(
      runs.map(({ run, same }) => ({
        label: run.name,
        description: `${run.status} · ${run.startedAt ? new Date(run.startedAt).toLocaleString() : run.runId}`,
        detail: [same ? 'same workflow' : '', run.startedAt && run.endedAt ? fmtDuration(run.endedAt - run.startedAt) : '', run.runId].filter(Boolean).join(' · '),
        run,
      })),
      { title, placeHolder: 'The run to compare with', matchOnDescription: true, matchOnDetail: true },
    );
    return p?.run;
  };

  ctx.subscriptions.push(
    docs,
    { dispose: () => (store.off('change', onChange), refreshTimer && clearTimeout(refreshTimer)) },
    vscode.workspace.registerTextDocumentContentProvider(RUN_DOC_SCHEME, docs),
    vscode.commands.registerCommand('workflowLens.compareRuns', async (arg?: unknown, other?: unknown) => {
      let a = runOf(arg);
      if (!a) a = await pick('Compare runs: the first run', store.getRuns().map((run) => ({ run, same: false })));
      if (!a) return;
      const b = runOf(other) ?? (await pick(`Compare "${a.name}" (${a.runId}) with…`, compareCandidates(a, store.getRuns())));
      if (!b || b.runId === a.runId) return;
      show([a.runId, b.runId]);
    }),
    vscode.commands.registerCommand('workflowLens.diffRuns', (a?: unknown, b?: unknown, what?: unknown) => {
      const ra = runOf(a);
      const rb = runOf(b);
      if (!ra || !rb || (what !== 'result' && what !== 'logs')) return;
      void vscode.commands.executeCommand('vscode.diff', runDocUri(ra.runId, what), runDocUri(rb.runId, what), `${what === 'result' ? 'Result' : 'Logs'}: ${ra.name} (${ra.runId}) ↔ ${rb.name} (${rb.runId})`, { preview: true });
    }),
  );
}
