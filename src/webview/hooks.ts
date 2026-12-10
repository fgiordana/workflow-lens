import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { type FollowState, followAfterScroll, isAtBottom, listNavIndex, optionId, tabNavIndex } from './a11y';

/**
 * Keeps a scroll container pinned to its end while `signal` changes (pass a value that changes
 * with every new item, not a capped length). Scrolling up stops following; scrolling back to the
 * end resumes it, unless it was switched off with `setFollow(false)`.
 */
export function useFollow<T extends HTMLElement>(signal: unknown) {
  const ref = useRef<T>(null);
  const [state, setState] = useState<FollowState>({ follow: true, pausedByScroll: false });
  // Layout effect: the jump happens before paint, so no scroll event sees the intermediate position.
  useLayoutEffect(() => {
    const el = ref.current;
    if (state.follow && el) el.scrollTop = el.scrollHeight;
  }, [signal, state.follow]);
  const onScroll = () => {
    const el = ref.current;
    if (el) setState((s) => followAfterScroll(s, isAtBottom(el)));
  };
  // Wheel up stops following at once (smooth scrolling reports the move only gradually).
  const onWheel = (e: WheelEvent) => {
    const el = ref.current;
    if (e.deltaY < 0 && el && el.scrollTop > 0) setState((s) => (s.follow ? { follow: false, pausedByScroll: true } : s));
  };
  const setFollow = (follow: boolean) => setState({ follow, pausedByScroll: false });
  return { ref, follow: state.follow, setFollow, onScroll, onWheel };
}

/**
 * Props for a single-select listbox whose selection follows the keyboard: arrows, Page Up/Down,
 * Home and End select another option; the active option is exposed with aria-activedescendant
 * (options must use `id={optionId(prefix, key)}`) and scrolled into view.
 */
export function useListbox(opts: { prefix: string; label: string; keys: string[]; active: string | undefined; onSelect: (index: number) => void }) {
  const index = opts.active === undefined ? -1 : opts.keys.indexOf(opts.active);
  const activeId = index >= 0 ? optionId(opts.prefix, opts.keys[index]) : undefined;
  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' });
  }, [activeId]);
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const next = listNavIndex(e.key, index, opts.keys.length);
    if (next === undefined) return;
    e.preventDefault();
    if (next !== index) opts.onSelect(next);
  };
  return { role: 'listbox', tabIndex: 0, 'aria-label': opts.label, 'aria-activedescendant': activeId, onKeyDown } as const;
}

/**
 * onKeyDown for a role="tablist" of buttons: arrow keys, Home and End move to another tab and
 * select it (the tabs stay in the Tab order too).
 */
export function onTablistKey(e: KeyboardEvent) {
  if (e.altKey || e.ctrlKey || e.metaKey) return;
  const list = e.currentTarget as HTMLElement | null;
  if (!list) return;
  const tabs = Array.from(list.querySelectorAll<HTMLElement>('[role="tab"]:not([disabled])'));
  const next = tabNavIndex(e.key, tabs.indexOf(document.activeElement as HTMLElement), tabs.length);
  if (next === undefined) return;
  e.preventDefault();
  tabs[next].focus();
  tabs[next].click();
}
