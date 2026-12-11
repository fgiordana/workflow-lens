// Pull request chips on runs, sessions and agents: `#<number>` coloured by the PR's state when the
// host has looked it up (the Code section's status cache). The chips on screen are reported to
// the host (`chipPrs`), which looks their status up only when workflowLens.pullRequests.liveStatus
// is on, with the same cache and limits as the Pull requests tab. A click asks the host to open
// the PR; it only opens URLs it found in the transcripts itself.
import { useEffect, useRef } from 'preact/hooks';
import type { PrStatus } from '../../shared/code';
import { parsePrUrl, prStateLabel } from '../../shared/code';
import { post } from '../vscode';
import { PR_ICON, useCodeStore } from './Code';
import { Icon } from './common';

// ---------------------------------------------------------------- the chips on screen

const onScreen = new Map<Element, string>();
const observed = new Map<Element, string>();
let io: IntersectionObserver | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let lastSent: string | undefined; // undefined until the first report, so a new webview always tells the host

function flush() {
  timer = undefined;
  const urls = [...new Set(onScreen.values())].slice(0, 200);
  const key = urls.join('\n');
  if (key === lastSent) return;
  lastSent = key;
  post({ type: 'code', action: 'chipPrs', urls });
}

const schedule = () => {
  if (timer === undefined) timer = setTimeout(flush, 300);
};

function observe(el: Element, url: string) {
  observed.set(el, url);
  if (typeof IntersectionObserver === 'undefined') {
    onScreen.set(el, url);
    schedule();
    return;
  }
  io ??= new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        const u = observed.get(e.target);
        if (u && e.isIntersecting) onScreen.set(e.target, u);
        else onScreen.delete(e.target);
      }
      schedule();
    },
    { rootMargin: '120px 0px' },
  );
  io.observe(el);
}

function unobserve(el: Element) {
  observed.delete(el);
  io?.unobserve(el);
  if (onScreen.delete(el)) schedule();
}

// ---------------------------------------------------------------- the chips

/** The PR's state as one of PR_ICON's keys (Draft for an open draft), when known. */
const stateKey = (s?: PrStatus) => (s?.state ? (s.state === 'OPEN' && s.isDraft ? 'DRAFT' : s.state) : undefined);

export function PrChips({ urls, max = 4, label = 'Pull requests' }: { urls?: string[]; max?: number; label?: string }) {
  const { statuses } = useCodeStore();
  if (!urls?.length) return null;
  const shown = urls.slice(0, max);
  return (
    <span class="pr-chips" role="group" aria-label={label}>
      {shown.map((u) => (
        <PrChip key={u} url={u} status={statuses[u]} />
      ))}
      {urls.length > shown.length && (
        <span class="muted small" title={urls.slice(max).join('\n')}>
          +{urls.length - shown.length}
        </span>
      )}
    </span>
  );
}

function PrChip({ url, status }: { url: string; status?: PrStatus }) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    observe(el, url);
    return () => unobserve(el);
  }, [url]);
  const p = parsePrUrl(url);
  if (!p) return null;
  const st = stateKey(status);
  const [icon, tone] = st ? PR_ICON[st] : ['git-pull-request', ''];
  const state = st ? prStateLabel(status!) : '';
  const title = [`${p.repo}#${p.number}${p.host !== 'github.com' ? ` (${p.host})` : ''}`, status?.title, state, 'Click to open the pull request'].filter(Boolean).join('\n');
  return (
    <button
      ref={ref}
      type="button"
      class={`chip chip-link pr-chip ${tone}`}
      title={title}
      aria-label={`Pull request ${p.repo} number ${p.number}${state ? `, ${state}` : ''}: open it`}
      onClick={(e) => {
        e.stopPropagation();
        post({ type: 'code', action: 'openPr', url: p.url });
      }}
      onKeyDown={(e) => {
        // A chip inside a clickable row or card: Enter and Space are the chip's.
        if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
      }}
    >
      <Icon name={icon} />#{p.number}
    </button>
  );
}
