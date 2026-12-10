import type { CSSProperties } from 'preact';
import { type AnsiStyle, cssColor } from '../shared/ansi';

/** A style object built only from the parsed numbers and fixed names: the text never reaches it. */
export function styleOf(s?: AnsiStyle): CSSProperties | undefined {
  if (!s) return undefined;
  const o: CSSProperties = {};
  if (s.fg) o.color = cssColor(s.fg);
  if (s.bg) o.backgroundColor = cssColor(s.bg);
  if (s.bold) o.fontWeight = 'bold';
  if (s.dim) o.opacity = 0.65;
  if (s.italic) o.fontStyle = 'italic';
  if (s.underline) o.textDecoration = 'underline';
  return o;
}
