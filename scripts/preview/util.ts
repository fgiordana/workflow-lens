// Helpers for the preview fixture: deterministic ids, times relative to "now", tokens and costs.
// Everything the fixture builds is invented; these only make it look like the real thing.
import type { CostEstimate, TokenUsage } from '../../src/shared/protocol';
import { totalTokens } from '../../src/shared/protocol';
import { DEFAULT_PRICES, messageCost, sumParts } from '../../src/shared/pricing';

/** Deterministic lowercase hex of any length from a seed (FNV-1a, chained). */
export function hex(seed: string, len: number): string {
  let out = '';
  let h = 2166136261 >>> 0;
  for (let i = 0; out.length < len; i++) {
    for (const ch of `${seed}#${i}`) {
      h ^= ch.charCodeAt(0);
      h = Math.imul(h, 16777619) >>> 0;
    }
    out += h.toString(16).padStart(8, '0');
  }
  return out.slice(0, len);
}

/** A session id (UUID v4 shape). */
export function uuid(seed: string): string {
  const h = hex(`uuid:${seed}`, 32);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;

/** Times relative to the fixture's "now". */
export function clock(now: number) {
  return {
    now,
    s: (n: number) => now - n * 1000,
    m: (n: number) => now - n * MIN,
    h: (n: number) => now - n * HOUR,
    d: (n: number) => now - n * DAY,
  };
}
export type Clock = ReturnType<typeof clock>;

export const tok = (input: number, cacheRead: number, cacheWrite: number, output: number, thinking = 0): TokenUsage => ({ input, cacheRead, cacheWrite, output, thinking });

/** The estimate the data layer would compute for these tokens of one model (unpriced models count as unpriced tokens). */
export function costOf(model: string, t: TokenUsage): CostEstimate {
  const { parts, priced } = messageCost({ model, input: t.input, cacheRead: t.cacheRead, cacheWrite5m: t.cacheWrite, cacheWrite1h: 0, output: t.output, thinking: t.thinking, webSearches: 0 }, DEFAULT_PRICES);
  const usd = priced ? sumParts(parts) : 0;
  return { usd, parts, unpricedTokens: priced ? 0 : totalTokens(t), byModel: [{ model, usd: priced ? usd : undefined, tokens: { ...t } }] };
}

/** A workspace folder and its Claude project folder name. */
export interface Project {
  cwd: string;
  slug: string;
  label: string;
}
export const project = (cwd: string): Project => ({ cwd, slug: cwd.replace(/[^A-Za-z0-9]/g, '-'), label: cwd.split('/').pop()! });

export const HOME = '/Users/dev';
export const CONFIG_DIR = `${HOME}/.claude`;
export const PROJECTS_DIR = `${CONFIG_DIR}/projects`;
/** The preview's workspace: two folders. */
export const API = project(`${HOME}/projects/atlas-api`);
export const WEB = project(`${HOME}/projects/atlas-web`);
/** Projects outside the workspace (All projects views). */
export const BILLING = project(`${HOME}/projects/billing-service`);
export const TIDY = project(`${HOME}/oss/tidy-md`);
