// Bounds the strings and JSON values the store keeps in memory (prompts, results, logs): what
// is cut is replaced by a visible marker, so a clipped value never passes for the whole one.
// No VS Code dependency.

/** `s` cut to `n` characters, followed by a marker saying how much was cut. */
export function clipText(s: string, n: number): string {
  if (s.length <= n) return s;
  let keep = Math.max(0, Math.floor(n));
  const c = s.charCodeAt(keep - 1);
  if (keep > 0 && c >= 0xd800 && c <= 0xdbff) keep--; // do not split a surrogate pair
  return `${s.slice(0, keep)}\n… (${s.length - keep} more chars, truncated)`;
}

export interface Clipped {
  value: unknown;
  /** Something was cut (the value carries markers where). */
  truncated: boolean;
}

const MAX_DEPTH = 32;

/** Characters of string content in `v` (keys included), counted until it exceeds `limit`. */
function sizeOver(v: unknown, limit: number): boolean {
  let n = 0;
  const stack: Array<{ v: unknown; d: number }> = [{ v, d: 0 }];
  while (stack.length) {
    const { v: x, d } = stack.pop()!;
    if (typeof x === 'string') n += x.length;
    else if (x && typeof x === 'object') {
      if (d >= MAX_DEPTH) return true;
      if (Array.isArray(x)) {
        n += x.length;
        for (const y of x) stack.push({ v: y, d: d + 1 });
      } else {
        for (const [k, y] of Object.entries(x)) {
          n += k.length + 1;
          stack.push({ v: y, d: d + 1 });
        }
      }
    } else n += 4;
    if (n > limit) return true;
  }
  return false;
}

/**
 * A JSON value that holds about `maxChars` characters at most: returned as it is when it fits;
 * otherwise a copy where long strings end with a marker, arrays and objects that run past the
 * budget end with a marker entry ("… (N more items)" / key "…"), and nesting deeper than 32
 * levels is replaced by a marker.
 */
export function clipValue(v: unknown, maxChars: number): Clipped {
  if (!sizeOver(v, maxChars)) return { value: v, truncated: false };
  const budget = { left: Math.max(0, maxChars) };
  let truncated = false;
  const copy = (x: unknown, d: number): unknown => {
    if (typeof x === 'string') {
      if (x.length <= budget.left) {
        budget.left -= x.length;
        return x;
      }
      truncated = true;
      const out = clipText(x, budget.left);
      budget.left = 0;
      return out;
    }
    if (!x || typeof x !== 'object') {
      budget.left -= 4;
      return x;
    }
    if (d >= MAX_DEPTH) {
      truncated = true;
      return '… (nested too deep, truncated)';
    }
    if (Array.isArray(x)) {
      const out: unknown[] = [];
      for (let i = 0; i < x.length; i++) {
        if (budget.left <= 0) {
          truncated = true;
          out.push(`… (${x.length - i} more items, truncated)`);
          break;
        }
        budget.left -= 1;
        out.push(copy(x[i], d + 1));
      }
      return out;
    }
    const out: Record<string, unknown> = {};
    const entries = Object.entries(x);
    for (let i = 0; i < entries.length; i++) {
      if (budget.left <= 0) {
        truncated = true;
        out['…'] = `(${entries.length - i} more keys, truncated)`;
        break;
      }
      const [k, y] = entries[i];
      budget.left -= k.length + 1;
      out[k] = copy(y, d + 1);
    }
    return out;
  };
  const value = copy(v, 0);
  return { value, truncated };
}
