// Keyboard, list, scroll-follow and inspector-state helpers for the webview. No DOM or Preact
// imports, so they can be unit tested in node with plain objects.

type KeyLike = Pick<KeyboardEvent, 'key' | 'target' | 'currentTarget' | 'preventDefault'> & { repeat?: boolean };

/**
 * onKeyDown for an element with role="button": Enter and Space activate it (Space without
 * scrolling the page). Keys typed in a nested control (a button inside the row) are left alone.
 */
export function onActivateKey(handler: () => void) {
  return (e: KeyLike) => {
    if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return;
    if (e.target && e.currentTarget && e.target !== e.currentTarget) return;
    e.preventDefault();
    if (!e.repeat) handler();
  };
}

/** Props that make a non-button element an operable button. Prefer a real <button> where the markup allows. */
export function buttonProps(handler: () => void) {
  return { role: 'button', tabIndex: 0, onClick: handler, onKeyDown: onActivateKey(handler) } as const;
}

const PAGE = 10;

/**
 * The option a listbox key moves to, or undefined when the key is not a navigation key.
 * `current` is -1 when nothing is selected.
 */
export function listNavIndex(key: string, current: number, length: number): number | undefined {
  if (length <= 0) return undefined;
  const clamp = (i: number) => Math.max(0, Math.min(length - 1, i));
  switch (key) {
    case 'ArrowDown':
      return current < 0 ? 0 : clamp(current + 1);
    case 'ArrowUp':
      return current < 0 ? 0 : clamp(current - 1);
    case 'PageDown':
      return clamp((current < 0 ? 0 : current) + PAGE);
    case 'PageUp':
      return clamp((current < 0 ? 0 : current) - PAGE);
    case 'Home':
      return 0;
    case 'End':
      return length - 1;
    default:
      return undefined;
  }
}

/** The tab a (horizontal) tablist key moves to (wrapping), or undefined when the key is not a tab navigation key. */
export function tabNavIndex(key: string, current: number, length: number): number | undefined {
  if (length <= 0) return undefined;
  const at = current < 0 ? 0 : current;
  switch (key) {
    case 'ArrowRight':
      return (at + 1) % length;
    case 'ArrowLeft':
      return (at - 1 + length) % length;
    case 'Home':
      return 0;
    case 'End':
      return length - 1;
    default:
      return undefined;
  }
}

/** A DOM id for a list option, injective over keys (characters outside [A-Za-z0-9_-] are escaped). */
export const optionId = (prefix: string, key: string) =>
  `${prefix}-${key.replace(/[^A-Za-z0-9_-]/g, (c) => `.${c.codePointAt(0)!.toString(16)}.`)}`;

/** Stable, unique render keys for items with ids (a repeated id gets a `#n` suffix). */
export function uniqueKeys(items: ReadonlyArray<{ id: string }>): string[] {
  const seen = new Map<string, number>();
  return items.map(({ id }) => {
    const n = seen.get(id) ?? 0;
    seen.set(id, n + 1);
    return n ? `${id}#${n}` : id;
  });
}

/**
 * What the activity feed follows: it changes with every new event even once the window of
 * recent events is full (its length then stays the same), and when the last tool call completes.
 */
export function activitySignal(d: { activity: ReadonlyArray<{ id: string; pending?: boolean; output?: string }>; activityTotal: number }, showThinking: boolean): string {
  const last = d.activity[d.activity.length - 1];
  return `${d.activityTotal}:${last?.id ?? ''}:${last?.pending ? 1 : 0}:${last?.output?.length ?? 0}:${showThinking ? 1 : 0}`;
}

/** True when a scroll container shows its last pixel (within `slack` px). */
export const isAtBottom = (el: { scrollTop: number; scrollHeight: number; clientHeight: number }, slack = 8) =>
  el.scrollHeight - el.scrollTop - el.clientHeight <= slack;

export interface FollowState {
  follow: boolean;
  /** Following stopped because the user scrolled up (it resumes when they scroll back down). */
  pausedByScroll: boolean;
}

/**
 * Auto-follow after a scroll event: scrolling away from the bottom stops following; scrolling
 * back to the bottom resumes it, unless the user turned following off with the checkbox.
 */
export function followAfterScroll(s: FollowState, atBottom: boolean): FollowState {
  if (s.follow && !atBottom) return { follow: false, pausedByScroll: true };
  if (!s.follow && s.pausedByScroll && atBottom) return { follow: true, pausedByScroll: false };
  return s;
}

/**
 * What the inspector shows: the detail when one arrived for the wanted agent, "not found" when
 * the host answered without one or did not answer within `timeoutMs`, else a spinner.
 */
export function inspectorPhase(reply: { detail: unknown } | null, waitedMs: number, timeoutMs = 8000): 'ready' | 'missing' | 'loading' {
  if (reply) return reply.detail ? 'ready' : 'missing';
  return waitedMs >= timeoutMs ? 'missing' : 'loading';
}

// ---------------------------------------------------------------- resizable sidebar

export const SIDEBAR_MIN = 200;
export const SIDEBAR_MAX = 640;
/** Width always left for the main area, so a wide sidebar can't squeeze the dashboard away. */
export const MAIN_MIN = 360;

/** Clamps a sidebar width (px) to [SIDEBAR_MIN, min(SIDEBAR_MAX, viewport - MAIN_MIN)], rounded. */
export function clampSidebarWidth(width: number, viewport: number): number {
  const max = Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, viewport - MAIN_MIN));
  if (!Number.isFinite(width)) return width > 0 ? max : SIDEBAR_MIN;
  return Math.round(Math.min(max, Math.max(SIDEBAR_MIN, width)));
}

/** New width for a key on the sidebar separator (arrows: 16 px, Shift: 64 px; Home/End: limits), or null for other keys. */
export function sidebarKeyWidth(key: string, shift: boolean, current: number, viewport: number): number | null {
  const step = shift ? 64 : 16;
  switch (key) {
    case 'ArrowLeft':
      return clampSidebarWidth(current - step, viewport);
    case 'ArrowRight':
      return clampSidebarWidth(current + step, viewport);
    case 'Home':
      return clampSidebarWidth(SIDEBAR_MIN, viewport);
    case 'End':
      return clampSidebarWidth(Infinity, viewport);
    default:
      return null;
  }
}
