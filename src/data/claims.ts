// One-time claims shared by every VS Code window: the first window to create the claim file for a
// key wins (exclusive creation is atomic), so a notice shown by one window is not shown again by the
// others, even when they all poll right after the same file change. VS Code's global state cannot
// do this: it reaches the other windows asynchronously. Claims expire after a day. No VS Code
// dependency.
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

const CLAIM_TTL_MS = 24 * 3600e3;
const PRUNE_EVERY_MS = 3600e3;
const CLAIM_NAME_RE = /^[0-9a-f]{32}$/;
const prunedAt = new Map<string, number>();

/** The claim file of a key (a hash: keys may hold any text). */
export const claimFile = (dir: string, key: string) => path.join(dir, crypto.createHash('sha256').update(key).digest('hex').slice(0, 32));

/**
 * True for the first caller (in any window) to claim `key` in `dir`; false once it is claimed. When
 * the folder cannot be written, every caller gets true: a notice twice beats none.
 */
export function claimOnce(dir: string, key: string, now = Date.now()): boolean {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    return true;
  }
  pruneClaims(dir, now);
  try {
    fs.closeSync(fs.openSync(claimFile(dir, key), 'wx'));
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'EEXIST';
  }
}

/** Removes expired claims (at most hourly per folder; only claim files, never links or folders). */
export function pruneClaims(dir: string, now = Date.now(), force = false): void {
  const last = prunedAt.get(dir) ?? 0;
  if (!force && now - last < PRUNE_EVERY_MS && now >= last) return;
  prunedAt.set(dir, now);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!CLAIM_NAME_RE.test(name)) continue;
    const f = path.join(dir, name);
    try {
      const st = fs.lstatSync(f);
      if (st.isFile() && now - st.mtimeMs > CLAIM_TTL_MS) fs.unlinkSync(f);
    } catch {
      /* gone already (another window pruned it) */
    }
  }
}
