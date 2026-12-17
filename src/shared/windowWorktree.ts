// The linked git worktree this VS Code window has open (not the main checkout), as the dashboard's
// sidebar header and the status bar tooltip show it.

export interface WindowWorktreeView {
  /** The workspace folder. */
  folder: string;
  /** The worktree's top folder and its name. */
  path: string;
  name: string;
  branch?: string;
  /** Detached: the commit (first 12 characters). */
  head?: string;
}

/** "worktree: <name> · <branch>" (or the detached commit). */
export function windowWorktreeLabel(w: WindowWorktreeView): string {
  return `worktree: ${w.name}${w.branch ? ` · ${w.branch}` : w.head ? ` · detached ${w.head.slice(0, 8)}` : ''}`;
}
