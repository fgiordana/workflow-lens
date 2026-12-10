import type { JSX } from 'preact';
import { useEffect, useMemo, useRef } from 'preact/hooks';
import { type AnsiText, segmentLine } from '../../shared/ansi';
import { styleOf } from '../ansiStyle';

const BLOCK_LINES = 400;

/**
 * Terminal output with its colours, as text nodes and spans (everything is escaped by the
 * renderer; nothing is ever inserted as HTML). Lines are grouped in blocks the browser can skip
 * while they are off screen. Search matches are wrapped in <mark data-m="n">; the active one gets
 * the class `cur` and is scrolled to.
 */
export function AnsiView(props: { text: AnsiText; matches: number[]; matchLen: number; active: number; wrap: boolean; label: string; onScroll?: () => void; onWheel?: (e: WheelEvent) => void; containerRef?: preact.RefObject<HTMLPreElement | null> }) {
  const { text, matches, matchLen, active } = props;
  const blocks = useMemo(() => {
    const out: JSX.Element[] = [];
    let offset = 0;
    let from = 0;
    for (let b = 0; b < text.lines.length; b += BLOCK_LINES) {
      const children: Array<JSX.Element | string> = [];
      const end = Math.min(text.lines.length, b + BLOCK_LINES);
      for (let i = b; i < end; i++) {
        const { segments, next } = segmentLine(text.lines[i], offset, matches, matchLen, from);
        from = next;
        for (const s of segments) {
          const st = styleOf(s.style);
          if (s.match !== undefined) children.push(<mark class="ansi-match" data-m={s.match} style={st}>{s.text}</mark>);
          else if (st) children.push(<span style={st}>{s.text}</span>);
          else children.push(s.text);
        }
        children.push('\n');
        offset += text.lines[i].reduce((n, r) => n + r.text.length, 0) + 1;
      }
      out.push(<div class="ansi-block">{children}</div>);
    }
    return out;
  }, [text, matches, matchLen]);
  const local = useRef<HTMLPreElement>(null);
  const ref = props.containerRef ?? local;
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    root.querySelectorAll('mark.cur').forEach((m) => m.classList.remove('cur'));
    if (active < 0 || !matches.length) return;
    const marks = root.querySelectorAll(`mark[data-m="${active}"]`);
    marks.forEach((m) => m.classList.add('cur'));
    marks[0]?.scrollIntoView({ block: 'center', inline: 'nearest' });
  }, [active, blocks]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <pre class={`output ansi ${props.wrap ? 'wrap' : ''}`} ref={ref} tabIndex={0} aria-label={props.label} onScroll={props.onScroll} onWheel={props.onWheel}>
      {blocks}
    </pre>
  );
}
