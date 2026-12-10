import type { CostEstimate } from './protocol';

export function fmtDuration(ms: number): string {
  if (!isFinite(ms) || ms < 0) return '';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${String(m % 60).padStart(2, '0')}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export function fmtTokens(n: number): string {
  if (!isFinite(n)) return '–';
  if (n < 1000) return String(n);
  if (n < 1e6) return `${(n / 1e3).toFixed(n < 1e4 ? 1 : 0)}k`;
  return `${(n / 1e6).toFixed(n < 1e7 ? 2 : 1)}M`;
}

export function fmtAgo(ms: number): string {
  if (!isFinite(ms)) return '';
  if (ms < 5000) return 'just now';
  return `${fmtDuration(ms).split(' ')[0]} ago`;
}

export function fmtClock(t?: number): string {
  if (!t) return '';
  const d = new Date(t);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

/** USD amount: <$0.01, $0.42, $12.3, $123, $1.2k, $3.4M. */
export function fmtUsd(usd: number): string {
  if (!isFinite(usd) || usd <= 0) return '$0';
  if (usd < 0.01) return '<$0.01';
  if (usd < 9.995) return `$${usd.toFixed(2)}`;
  if (usd < 99.95) return `$${usd.toFixed(1)}`;
  if (usd < 999.5) return `$${usd.toFixed(0)}`;
  if (usd < 999_950) return `$${(usd / 1e3).toFixed(1)}k`;
  return `$${(usd / 1e6).toFixed(1)}M`;
}

/**
 * A cost estimate for display: '–' when nothing is priced, a '+' suffix when some tokens come
 * from models without a known price (the amount is then a lower bound).
 */
export function fmtCost(c: Pick<CostEstimate, 'usd' | 'unpricedTokens'> | undefined | null): string {
  if (!c || !isFinite(c.usd) || c.usd <= 0) return '–';
  return `${fmtUsd(c.usd)}${c.unpricedTokens > 0 ? '+' : ''}`;
}

/** Short form for tree items and badges: "~$0.42", "<$0.01", or '' when nothing is priced. */
export function fmtCostShort(c: Pick<CostEstimate, 'usd' | 'unpricedTokens'> | undefined | null): string {
  const s = fmtCost(c);
  if (s === '–') return '';
  return s.startsWith('<') ? s : `~${s}`;
}

/** Byte size: 512 B, 3.4 KB, 12 MB. */
export function fmtBytes(n: number): string {
  if (!isFinite(n) || n < 0) return '–';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}
