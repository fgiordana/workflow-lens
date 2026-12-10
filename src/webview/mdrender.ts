// Markdown to HTML for the webview, kept free of the DOM so it can be unit tested in node.
// Transcript text is untrusted and is mostly prompts and model output, which use XML-style tags
// (<context>, Promise<void>) as plain text. Raw HTML is therefore never passed through: HTML
// tokens render as escaped text, so tags show verbatim. The caller still sanitizes the result
// (DOMPurify) as defense in depth.
import { Marked, type Tokens } from 'marked';

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ESC[c]);

/** Markdown text as HTML text: like escapeHtml, but an entity written in the text (`&amp;`, `&#60;`) stays an entity. */
const escapeText = (s: string) => s.replace(/[<>"']|&(?!(?:#\d{1,7}|#[Xx][a-fA-F0-9]{1,6}|\w+);)/g, (c) => ESC[c]);

/** decodeURI that never throws: a malformed escape (`100%.ts`) keeps the text as is. */
export function safeDecodeURI(s: string): string {
  try {
    return decodeURI(s);
  } catch {
    return s;
  }
}

/**
 * The absolute local path a markdown link points at (`/abs/path`, `file:///abs/path`), without
 * its `#fragment`, or undefined for anything else (web links, relative paths, other schemes).
 * The host validates the path again before opening it.
 */
export function fileHrefPath(href: string): string | undefined {
  let h = (href ?? '').trim();
  if (/^file:\/\//i.test(h)) h = h.replace(/^file:\/\/(?:localhost)?/i, '');
  if (!h.startsWith('/') || h.startsWith('//')) return undefined;
  const p = safeDecodeURI(h.split('#')[0]);
  return p.length > 1 && !p.includes('\0') ? p : undefined;
}

// A tag inside raw HTML text, for subtle styling of the escaped text (comments: see escapeRawHtml).
const TAG_RE = /<\/?[A-Za-z][\w:.-]*(?:\s[^<>]*)?\/?>/y;

/**
 * Raw HTML as escaped text, with each tag and comment wrapped in a span (muted in the
 * stylesheet). Linear time: a comment's end is looked up once, and after a '<!--' without one no
 * later '<!--' is looked up again (none of them can have one), so text full of unclosed comments
 * is not rescanned to its end for each of them.
 */
export function escapeRawHtml(text: string): string {
  let out = '';
  let last = 0;
  let commentsEnd = true;
  for (let i = text.indexOf('<'); i >= 0; i = text.indexOf('<', i)) {
    let end = -1;
    if (commentsEnd && text.startsWith('<!--', i)) {
      const close = text.indexOf('-->', i + 4);
      if (close < 0) commentsEnd = false;
      else end = close + 3;
    }
    if (end < 0) {
      TAG_RE.lastIndex = i;
      const m = TAG_RE.exec(text);
      if (m) end = i + m[0].length;
    }
    if (end < 0) {
      i++;
      continue;
    }
    out += escapeHtml(text.slice(last, i)) + `<span class="md-tag">${escapeHtml(text.slice(i, end))}</span>`;
    last = i = end;
  }
  return out + escapeHtml(text.slice(last));
}

const md = new Marked({
  gfm: true,
  breaks: false,
  renderer: {
    html({ text, block }: Tokens.HTML | Tokens.Tag) {
      // Block HTML (prompt sections like <context>) keeps its line breaks (white-space: pre-wrap
      // on .md-html) and dims its tags; inline tags (Promise<void>) are plain text.
      return block ? `<p class="md-html">${escapeRawHtml(text.replace(/\s+$/, ''))}</p>\n` : escapeHtml(text);
    },
    text(token: Tokens.Text | Tokens.Escape) {
      if ('tokens' in token && token.tokens) return this.parser.parseInline(token.tokens);
      // After an inline <pre>, <code>, <kbd> or <script> tag, marked flags the text that follows
      // as raw HTML ("escaped") and passes it through, so `x<y` would start a tag and swallow the
      // rest of the paragraph. Those tags are text here, so that text is escaped like any other.
      return escapeText(token.text);
    },
    link({ href, title, tokens }: Tokens.Link) {
      const inner = this.parser.parseInline(tokens);
      const file = fileHrefPath(href);
      if (file) {
        let enc: string | undefined;
        try {
          enc = encodeURI(file);
        } catch {
          enc = undefined; // lone surrogate: keep the link inert
        }
        if (enc) return `<a href="${escapeHtml(enc)}" data-path="${escapeHtml(file)}" class="md-file" title="${escapeHtml(`Open ${file}`)}">${inner}</a>`;
      }
      // Web and other links are not opened from the dashboard: plain text, target in the tooltip.
      const tip = title ? `${title}\n${href}` : href;
      return `<span class="md-link" title="${escapeHtml(tip)}">${inner}</span>`;
    },
    image({ href, text }: Tokens.Image) {
      // Remote images are blocked by the CSP and <img> is forbidden: show the alt text instead.
      return `<span class="md-link md-img" title="${escapeHtml(`Image: ${href}`)}">${escapeHtml(text || 'image')}</span>`;
    },
  },
});

/** Markdown to (unsanitized) HTML in which raw HTML is escaped text and only local file links remain links. */
export function renderMarkdown(text: string): string {
  try {
    return md.parse(text ?? '', { async: false }) as string;
  } catch {
    return `<p class="md-html">${escapeHtml(text ?? '')}</p>`;
  }
}
