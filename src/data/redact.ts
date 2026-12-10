// Redaction for text the Health section shows: error messages, tool inputs, hook commands and
// output, MCP server commands and URLs. Best effort, on the side of hiding too much: bearer
// tokens, credentials in URLs (userinfo up to the last `@` before the host), query values,
// `key=value` pairs and `key value` pairs whose key names a secret (a quoted value as a whole),
// values after secret-looking flags, `curl -u user:password`, `mysql -p<password>`, `sshpass -p`,
// well-known token shapes, webhook secrets, ids in URL paths and long opaque tokens become
// "[redacted]". Env values and header values are never passed through here: callers show only
// their names.
//
// Every pattern is anchored by a lookbehind or a literal and uses bounded repetition, and the input
// is clipped first, so the work stays linear in the length of the text (no catastrophic
// backtracking on long runs of word characters).

export const REDACTED = '[redacted]';

/** Text longer than this is clipped (at a word boundary) before it is redacted. */
export const MAX_REDACT = 8000;

const NAME_CH = 'A-Za-z0-9_.-';
const SECRET_WORDS = 'token|secret|passw(?:or)?d|passwd|pwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|auth(?:orization)?|credential|session[_-]?id|cookie|signature|bearer';
/** Names that mark a value as secret (in key=value pairs, flags, headers). Bounded on both sides. */
const SECRET_NAME = `(?:[${NAME_CH}]{0,64}(?:${SECRET_WORDS})[${NAME_CH}]{0,64})`;
const SECRET_NAME_RE = new RegExp(`^${SECRET_NAME}$`, 'i');
/** Not inside a longer name: the start of a key or flag. */
const NAME_START = `(?<![${NAME_CH}])`;
/** A value: a double- or single-quoted string as a whole, else a run of non-space characters. */
const QUOTED_VALUE = `"(?:[^"\\\\\\n]|\\\\.){0,500}"|'[^'\\n]{0,500}'`;
const SCHEME = '(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,30}:\\/\\/';

/** The replacement for a value: quotes kept around it. */
const hidden = (value: string) => (value.startsWith('"') ? `"${REDACTED}"` : value.startsWith("'") ? `'${REDACTED}'` : REDACTED);

type Rule = [RegExp, string | ((...m: string[]) => string)];

const RULES: Rule[] = [
  // Authorization: Bearer xyz / Basic xyz / token xyz
  [/\b(Bearer|Basic|Token)(\s+)[A-Za-z0-9._~+/=:-]{6,}/gi, `$1$2${REDACTED}`],
  // scheme://user:password@host, scheme://token@host (the password may contain "@": everything up to the last "@" before the host)
  [new RegExp(`(${SCHEME})[^\\s/'"?#]{1,512}@`, 'gi'), `$1${REDACTED}@`],
  // query strings of URLs (the values can carry tokens)
  [new RegExp(`(${SCHEME}[^\\s?#'"<>]{1,2000})\\?[^\\s#'"<>)]*`, 'gi'), `$1?${REDACTED}`],
  // webhook URLs whose path is the secret
  [/\b(hooks\.slack\.com\/(?:services|workflows|triggers)\/)[^\s'"<>?#)]+/gi, `$1${REDACTED}`],
  [/\b(discord(?:app)?\.com\/api\/webhooks\/)[^\s'"<>?#)]+/gi, `$1${REDACTED}`],
  // key=value / key: value / "key": "value" with a secret-looking key (a quoted value as a whole)
  [new RegExp(`${NAME_START}(["']?)(${SECRET_NAME})\\1(\\s*[=:]\\s*)(?![\\[{])(${QUOTED_VALUE}|[^\\s"',;&}]+)`, 'gi'), (_m, q, name, sep, value) => `${q}${name}${q}${sep}${hidden(value)}`],
  // --token xyz, --api-key=xyz, --password "a b"
  [new RegExp(`${NAME_START}(--?${SECRET_NAME})(=|\\s+)(?!-)(${QUOTED_VALUE}|[^\\s"']+)`, 'gi'), (_m, flag, sep, value) => `${flag}${sep}${hidden(value)}`],
  // aws_secret_access_key wJalr/XUtn… (a secret-named identifier with "_" or "-", then a value with a digit, "/" or "+")
  [
    new RegExp(`${NAME_START}((?=[${NAME_CH}]{0,140}[_-])${SECRET_NAME})([ \\t]+)(?![-=:])(?=[^\\s"']{0,200}[0-9/+])([^\\s"']{8,})`, 'gi'),
    (_m, name, sep) => `${name}${sep}${REDACTED}`,
  ],
  // curl -u user:password, --user=user:password, --proxy-user …
  [/(?<![\w-])(-u|-U|--user|--proxy-user)(\s+|=)("[^"\n]{0,300}"|'[^'\n]{0,300}'|[^\s'"]+)/g, (m, flag, sep, value) => (value.includes(':') ? `${flag}${sep}${hidden(value)}` : m)],
  // mysql -pS3cret (the password attached to -p)
  [/\b(mysql(?:dump|admin|import|show|check|slap|binlog)?|mariadb(?:-dump|-admin)?)\b([^\n|;&]{0,500}?\s)-p(?=[^\s])("[^"\n]{0,300}"|'[^'\n]{0,300}'|[^\s'"]+)/g, (_m, cmd, mid, value) => `${cmd}${mid}-p${hidden(value)}`],
  // sshpass -p secret / -psecret
  [/\b(sshpass\b[^\n|;&]{0,200}?\s-p)(\s*)("[^"\n]{0,300}"|'[^'\n]{0,300}'|[^\s'"]+)/g, (_m, head, sep, value) => `${head}${sep}${hidden(value)}`],
  // well-known token shapes
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}/g, REDACTED],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, REDACTED],
  [/\bgl(?:pat|dt|rt|ptt|cbt|imt|oas|soat|ft|agent)-[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\bnpm_[A-Za-z0-9]{30,}/g, REDACTED],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\bxapp-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{35}/g, REDACTED],
  [/\bya29\.[A-Za-z0-9_-]{20,}/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REDACTED], // JWT
];

/** Long opaque strings (letters and digits mixed, 32+ characters, no path separators). */
const LONG_TOKEN_RE = /(?<![A-Za-z0-9_+=-])(?=[A-Za-z0-9_+=-]*[0-9])(?=[A-Za-z0-9_+=-]*[A-Za-z])[A-Za-z0-9_+=-]{32,}(?![A-Za-z0-9_+=-])/g;
/** UUIDs and git-style hex ids are not secrets in free text and help reading errors: kept, except in URLs. */
const KEEP_RE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{40}|[0-9a-f]{64})$/i;
/** A UUID or a long hex string (as a URL path segment these are often the credential: `https://mcp.example.net/<uuid>/sse`). */
const ID_SEGMENT_RE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32,})$/i;

/** Whether text[offset] is inside a URL: the non-space run before it contains "://" (looked for within 2,000 characters). */
function inUrl(text: string, offset: number): boolean {
  const from = Math.max(0, offset - 2000);
  const before = text.slice(from, offset);
  const space = Math.max(before.lastIndexOf(' '), before.lastIndexOf('\n'), before.lastIndexOf('\t'));
  return before.slice(space + 1).includes('://');
}

/** Clips text to `max` characters without leaving half a word (half a token could slip through). */
function clipWords(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max).replace(/\S{1,200}$/, '')}…`;
}

/** Redacts secrets in free text (see the file comment); text over `max` characters is clipped first. Never throws. */
export function redactText(s: string, max = MAX_REDACT): string {
  if (typeof s !== 'string' || !s) return '';
  let out = clipWords(s, max);
  for (const [re, rep] of RULES) out = out.replace(re, rep as string);
  return out.replace(LONG_TOKEN_RE, (m: string, offset: number, text: string) => (KEEP_RE.test(m) && !inUrl(text, offset) ? m : REDACTED));
}

/** A URL without credentials, query values or fragment; path segments that look like tokens or ids are redacted. */
export function redactUrl(u: string): string {
  if (typeof u !== 'string' || !u) return '';
  try {
    const url = new URL(u);
    const auth = url.username || url.password ? `${REDACTED}@` : '';
    const q = url.search ? `?${REDACTED}` : '';
    const segs = url.pathname.split('/').map((p) => {
      const d = decodeURIComponentSafe(p);
      return ID_SEGMENT_RE.test(d) || redactText(d) !== d ? REDACTED : p;
    });
    // A second pass catches what only shows in the whole URL (webhook paths).
    return redactText(`${url.protocol}//${auth}${url.host}${segs.join('/')}${q}`);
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

/** Flags whose next argument is hidden even though their name does not say secret: user:password, passwords, keys. */
const HIDE_NEXT_RE = /^(?:-u|-U|-p|--user|--proxy-user|--key|--pass)$/;
const MYSQL_RE = /^(?:mysql(?:dump|admin|import|show|check|slap|binlog)?|mariadb(?:-dump|-admin)?)$/;

/**
 * Command arguments for display: the value after a secret-looking flag (`--token x`) or after
 * `-u`, `-p`, `--user`, `--key`, `--pass`, header values (`-H "Authorization: …"`), a password
 * attached to `-p` when the command is a MySQL client, and anything redactText would hide are
 * replaced. `command` is the program the arguments are for, when known.
 */
export function redactArgs(args: readonly unknown[], command?: string): string[] {
  const out: string[] = [];
  const mysql = typeof command === 'string' && MYSQL_RE.test(command.split('/').pop() ?? '');
  let hideNext = false;
  for (const raw of args.slice(0, 200)) {
    const a = typeof raw === 'string' ? raw : String(raw);
    if (hideNext) {
      out.push(/^-H$|^--header$/.test(out[out.length - 1] ?? '') ? redactHeader(a) : REDACTED);
      hideNext = false;
      continue;
    }
    if (/^(-H|--header)$/.test(a) || HIDE_NEXT_RE.test(a) || (/^--?[A-Za-z0-9_.-]+$/.test(a) && isSecretName(a))) {
      out.push(a);
      hideNext = true;
      continue;
    }
    if (mysql && /^-p.+/.test(a)) {
      out.push(`-p${REDACTED}`);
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
