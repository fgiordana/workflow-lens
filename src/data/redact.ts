// Redaction for text the Health section shows: error messages, tool inputs, hook commands and
// output, MCP server commands and URLs. Best effort, on the side of hiding too much: bearer
// tokens, credentials in URLs, query values, `key=value` pairs whose key names a secret, values
// after secret-looking flags, and long opaque tokens become "[redacted]". Env values and header
// values are never passed through here: callers show only their names.

export const REDACTED = '[redacted]';

/** Names that mark a value as secret (in key=value pairs, flags, headers). */
const SECRET_NAME = '(?:[A-Za-z0-9_.-]*(?:token|secret|passw(?:or)?d|passwd|pwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|auth(?:orization)?|credential|session[_-]?id|cookie|signature|bearer)[A-Za-z0-9_.-]*)';
const SECRET_NAME_RE = new RegExp(`^${SECRET_NAME}$`, 'i');

const RULES: Array<[RegExp, string]> = [
  // Authorization: Bearer xyz / Basic xyz / token xyz
  [/\b(Bearer|Basic|Token)(\s+)[A-Za-z0-9._~+/=:-]{6,}/gi, `$1$2${REDACTED}`],
  // scheme://user:password@host
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:'"]+:[^\s/@'"]+@/gi, `$1${REDACTED}@`],
  // query strings of URLs (the values can carry tokens)
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s?#'"<>]+)\?[^\s#'"<>)]*/gi, `$1?${REDACTED}`],
  // key=value / key: value / "key": "value" with a secret-looking key
  [new RegExp(`(["']?)(${SECRET_NAME})\\1(\\s*[=:]\\s*)(["']?)[^\\s"',;&}]+`, 'gi'), `$1$2$1$3$4${REDACTED}`],
  // --token xyz, --api-key=xyz, -p xyz (password flags)
  [new RegExp(`(--?${SECRET_NAME})(=|\\s+)(?!-)[^\\s"']+`, 'gi'), `$1$2${REDACTED}`],
  // well-known token shapes
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, REDACTED],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\bAKIA[0-9A-Z]{16}\b/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REDACTED], // JWT
];

/** Long opaque strings (letters and digits mixed, 32+ characters, no path separators). */
const LONG_TOKEN_RE = /(?<![A-Za-z0-9_+=-])(?=[A-Za-z0-9_+=-]*[0-9])(?=[A-Za-z0-9_+=-]*[A-Za-z])[A-Za-z0-9_+=-]{32,}(?![A-Za-z0-9_+=-])/g;
/** UUIDs and git-style hex ids are not secrets in practice and help reading errors: kept. */
const KEEP_RE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{40}|[0-9a-f]{64})$/i;

/** Redacts secrets in free text (see the file comment). Never throws. */
export function redactText(s: string): string {
  if (typeof s !== 'string' || !s) return '';
  let out = s;
  for (const [re, rep] of RULES) out = out.replace(re, rep);
  return out.replace(LONG_TOKEN_RE, (m) => (KEEP_RE.test(m) ? m : REDACTED));
}

/** A URL without credentials, query values or fragment; path segments that look like tokens are redacted. */
export function redactUrl(u: string): string {
  if (typeof u !== 'string' || !u) return '';
  try {
    const url = new URL(u);
    const auth = url.username || url.password ? `${REDACTED}@` : '';
    const q = url.search ? `?${REDACTED}` : '';
    const segs = url.pathname.split('/').map((p) => redactText(decodeURIComponentSafe(p)) === decodeURIComponentSafe(p) ? p : REDACTED);
    return `${url.protocol}//${auth}${url.host}${segs.join('/')}${q}`;
  } catch {
    return redactText(u);
  }
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * Text from transcripts or files made safe for a VS Code notification, whose message renders
 * `[label](command:…)` as a clickable link: control characters become spaces and square brackets
 * are dropped (no link can form without them), and the result is clipped.
 */
export function plainText(s: unknown, max = 400): string {
  const t = (typeof s === 'string' ? s : String(s ?? ''))
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
    .replace(/[[\]]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/** True when a flag or key name names a secret (`--token`, `API_KEY`, `password`). */
export const isSecretName = (name: string) => SECRET_NAME_RE.test(name.replace(/^-+/, ''));

/**
 * Command arguments for display: a value after a secret-looking flag (`--token x`), header
 * values (`-H "Authorization: …"`) and anything redactText would hide are replaced.
 */
export function redactArgs(args: readonly unknown[]): string[] {
  const out: string[] = [];
  let hideNext = false;
  for (const raw of args.slice(0, 200)) {
    const a = typeof raw === 'string' ? raw : String(raw);
    if (hideNext) {
      out.push(/^-H$|^--header$/.test(out[out.length - 1] ?? '') ? redactHeader(a) : REDACTED);
      hideNext = false;
      continue;
    }
    if (/^(-H|--header)$/.test(a)) {
      out.push(a);
      hideNext = true;
      continue;
    }
    if (/^--?[A-Za-z0-9_.-]+$/.test(a) && isSecretName(a)) {
      out.push(a);
      hideNext = true;
      continue;
    }
    out.push(/^[a-z][a-z0-9+.-]*:\/\//i.test(a) ? redactUrl(a) : redactText(a));
  }
  return out;
}

/** "Name: value" -> "Name: [redacted]". */
function redactHeader(h: string): string {
  const i = h.indexOf(':');
  return i > 0 ? `${h.slice(0, i)}: ${REDACTED}` : REDACTED;
}
