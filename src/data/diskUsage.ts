// Folder sizes, computed asynchronously: bounded (entries and depth), cancellable (an abort
// signal), reporting progress, never following symbolic links (a link counts as itself). No VS
// Code dependency.
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface SizeResult {
  bytes: number;
  files: number;
  /** The walk stopped at a bound or was cancelled: the size is at least this. */
  partial: boolean;
  /** Newest modification time seen (files and folders), epoch ms. */
  mtime: number;
}

export interface SizeOptions {
  signal?: AbortSignal;
  /** Stop after this many entries (default 500 000). */
  maxEntries?: number;
  maxDepth?: number;
  /** Folders read in parallel (default 8). */
  concurrency?: number;
  /** Called every few hundred entries with the running totals. */
  onProgress?: (r: SizeResult) => void;
}

const LSTAT_BATCH = 64;

/** The size of a file or folder (apparent sizes). Never rejects; a missing path is 0 bytes. */
export async function pathSize(root: string, opts: SizeOptions = {}): Promise<SizeResult> {
  const res: SizeResult = { bytes: 0, files: 0, partial: false, mtime: 0 };
  const maxEntries = opts.maxEntries ?? 500_000;
  const maxDepth = opts.maxDepth ?? 64;
  let entries = 0;
  let st: fs.Stats;
  try {
    st = await fs.promises.lstat(root);
  } catch {
    return res;
  }
  res.mtime = st.mtimeMs;
  if (!st.isDirectory()) {
    res.bytes = st.size;
    res.files = 1;
    return res;
  }
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  let lastReport = 0;
  const stop = () => !!opts.signal?.aborted || entries >= maxEntries;

  const readDir = async (dir: string, depth: number) => {
    let list: fs.Dirent[];
    try {
      list = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (let i = 0; i < list.length && !stop(); i += LSTAT_BATCH) {
      const batch = list.slice(i, i + LSTAT_BATCH);
      entries += batch.length;
      const stats = await Promise.all(batch.map((d) => fs.promises.lstat(path.join(dir, d.name)).catch(() => undefined)));
      batch.forEach((d, k) => {
        const s = stats[k];
        if (!s) return;
        if (s.mtimeMs > res.mtime) res.mtime = s.mtimeMs;
        if (s.isDirectory()) {
          if (depth + 1 > maxDepth) res.partial = true;
          else queue.push({ dir: path.join(dir, d.name), depth: depth + 1 });
        } else {
          res.bytes += s.size;
          res.files++;
        }
      });
    }
    if (opts.onProgress && entries - lastReport >= 500) {
      lastReport = entries;
      opts.onProgress({ ...res });
    }
  };

  const n = Math.max(1, Math.min(32, opts.concurrency ?? 8));
  await new Promise<void>((resolve) => {
    let active = 0;
    const pump = () => {
      while (!stop() && active < n && queue.length) {
        const { dir, depth } = queue.shift()!;
        active++;
        readDir(dir, depth).finally(() => {
          active--;
          pump();
        });
      }
      if (!active) resolve();
    };
    pump();
  });
  if (queue.length || entries >= maxEntries || opts.signal?.aborted) res.partial = true;
  return res;
}
