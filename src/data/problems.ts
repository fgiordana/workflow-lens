// Problems: what went wrong in Claude Code sessions, from transcript records (no VS Code
// dependency). This file classifies records, normalizes error messages into signatures, groups
// occurrences, and derives fix suggestions with deterministic rules. The records themselves are
// found by src/data/healthScan.ts.
//
// Records (internal to Claude Code, parsed defensively; verified on Claude Code 2.1.3xx):
//   user {toolUseResult, toolDenialKind?, message.content:[{type:"tool_result", tool_use_id,
//        is_error:true, content}]}                       a failed or refused tool call
//     toolDenialKind: user-rejected | automode-blocked | automode-unavailable |
//        automode-parsing-error | permission-rule | cancelled | interrupted
//     texts: "The user doesn't want to proceed with this tool use. The tool use was rejected…",
//        "Permission for this action was denied by the Claude Code auto mode classifier. Reason: [X]…",
//        "Permission for this command was denied by a built-in Claude Code safety check…",
//        "<Event>:<Tool> hook error: …" (a PreToolUse hook blocked it),
//        "<tool_use_error>…</tool_use_error>", "Exit code N\n…" (Bash),
//        "<sandbox_violations>…deny network-outbound host:port…</sandbox_violations>"
//   system {subtype:"api_error", error:{status, formatted, connection:{code}}, retryAttempt, maxRetries}
//   assistant {isApiErrorMessage:true, error:"server_error"|…, message.content:[{text:"API Error: …"}]}
//   attachment {type:"hook_success"|"hook_non_blocking_error"|"hook_blocking_error"|
//        "hook_error_during_execution"|"hook_cancelled"|…, hookEvent, hookName, command,
//        exitCode, durationMs, stdout, stderr, timedOut}
//   system {subtype:"stop_hook_summary", hookInfos:[{command, durationMs}], hookErrors,
//        failedHookErrorIndexes, preventedContinuation}
//   attachment {type:"deferred_tools_delta", failedMcpServers:[{name, errorCode, error}], …}
import * as crypto from 'node:crypto';
import type { FixSuggestion, ProblemExample, ProblemGroup, ProblemKind } from '../shared/health';
import { PROBLEM_KINDS, mcpToolPrefixName, splitMcpTool } from '../shared/health';
import { redactText } from './redact';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

/** One occurrence, as the scanner found it (texts already redacted and clipped). */
export interface ProblemEvent {
  kind: ProblemKind;
  cls: string;
  /** The normalized message: part of the signature, and the group's title. */
  norm: string;
  message: string;
  tool?: string;
  /** MCP server part of the tool name (`mcp__<server>__…`), or the server that failed to connect. */
  server?: string;
  input?: string;
  /** The Bash command (for an allow rule), clipped. */
  command?: string;
  /** WebFetch: the URL's host (for a domain rule). */
  domain?: string;
  /** Sandbox network blocks: the host. */
  host?: string;
  /** Sandbox file blocks: the path. */
  path?: string;
  /** Hook problems: the event and the command that ran. */
  hookEvent?: string;
  hookCommand?: string;
  denial?: string;
  at?: number;
  project: string;
  sessionId?: string;
  agentId?: string;
  /** The session's working folder when it happened (the record's cwd). */
  cwd?: string;
  file: string;
  line: number;
  /** The same record seen again (a resumed or forked session copies earlier records) has the same key. */
  key?: string;
  /** exampleId(file, line), computed once when the occurrence is found. */
  id?: string;
}

const MAX_NORM = 160;

// ---------------------------------------------------------------- normalization

const URL_RE = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,30}:\/\/[^\s'"`<>)]{1,2000}/gi;
const QUOTED_RE = /"(?:[^"\\\n]|\\.){0,300}"|'(?:[^'\\\n]|\\.){0,300}'|`[^`\n]{0,300}`|“[^”\n]{0,300}”/g;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const TOOL_ID_RE = /\b(?:toolu|srvtoolu|msg|req|call)_[A-Za-z0-9]+/g;
const PATH_RE = /(?:~|\.{1,2})?(?:\/[^\s/:'"`(),;<>[\]{}]+)+\/?|\b[A-Za-z]:\\[^\s'"`]+/g;
const HEX_ID_RE = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,}\b/gi;
const NUM_RE = /\b\d+(?:[.,:]\d+)*\b/g;

/**
 * The part of an error message that identifies it: URLs, quoted values, ids, paths, hex ids and
 * numbers become placeholders, whitespace collapses, and the result is clipped.
 */
export function normalizeMessage(text: string): string {
  if (typeof text !== 'string') return '';
  return text
    .slice(0, 4000)
    .replace(URL_RE, '<url>')
    .replace(QUOTED_RE, '<q>')
    .replace(UUID_RE, '<id>')
    .replace(TOOL_ID_RE, '<id>')
    .replace(PATH_RE, '<path>')
    .replace(HEX_ID_RE, '<id>')
    .replace(NUM_RE, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NORM);
}

/** The line of a tool's error output that says what went wrong (the exception of a traceback, else the first meaningful line). */
export function keyLine(text: string): string {
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^[-=~*#_]{3,}$/.test(l));
  if (!lines.length) return '';
  if (lines.some((l) => l.startsWith('Traceback (most recent call last)'))) {
    for (let i = lines.length - 1; i >= 0; i--) if (/^[A-Za-z_][\w.]*(Error|Exception|Exit|Interrupt|Warning)\b/.test(lines[i]) || /^\w+Error:/.test(lines[i])) return lines[i];
    return lines[lines.length - 1];
  }
  const err = lines.find((l) => /\b(error|failed|fatal|denied|not found|cannot|can't|unable|invalid|no such)\b/i.test(l));
  return err ?? lines[0];
}

// ---------------------------------------------------------------- classification

export interface Classified {
  kind: ProblemKind;
  cls: string;
  /** The text the signature is made from (before normalization). */
  core: string;
  host?: string;
  path?: string;
  hookEvent?: string;
}

const REJECTED = "The user doesn't want to proceed with this tool use";
const INTERRUPTED = 'this call was stopped while running';
const CANCELLED = "The user doesn't want to take this action right now";
const CLASSIFIER = 'denied by the Claude Code auto mode classifier';
const SAFETY = 'denied by a built-in Claude Code safety check';

/** The `Reason:` of an auto mode denial: "[Destructive or Unwanted Actions]" or its first sentence. */
export function classifierReason(text: string): string {
  const m = /Reason:\s*(\[[^\]\n]{1,120}\]|[^.\n]{1,160})/.exec(text);
  return m ? m[1].trim() : '';
}

/** Hosts in a sandbox violation report (`deny network-outbound host:port`). */
export function sandboxHosts(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/deny(?:\(\d+\))? network-outbound\s+(\S+?):(\d+)(?=\s|$|<)/g)) out.add(m[1].replace(/^\[|\]$/g, ''));
  return [...out];
}

/** The first file path a sandbox report denies (`deny file-write-create /path`). */
export function sandboxPath(text: string): { op: string; path: string } | undefined {
  const m = /deny(?:\(\d+\))?\s+(file-[a-z*-]+)\s+(\S+)/.exec(text);
  return m ? { op: m[1], path: m[2] } : undefined;
}

/** Classifies a tool result marked is_error (denials, sandbox blocks, hook blocks, tool and MCP errors). */
export function classifyToolError(text: string, tool: string | undefined, denial: string | undefined): Classified {
  const t = typeof text === 'string' ? text : '';
  const head = t.slice(0, 4000);
  const hookBlock = /^(?:Error:\s*)?([A-Za-z]+):([^\s]+) hook error:\s*([\s\S]*)/.exec(head);
  // Claude Code's own denial markers first (toolDenialKind, then the fixed texts it writes).
  if (denial === 'interrupted' || (head.includes(REJECTED) && head.includes(INTERRUPTED))) return { kind: 'denied', cls: 'interrupted', core: 'Stopped while running' };
  if (denial === 'cancelled' || head.includes(CANCELLED)) return { kind: 'denied', cls: 'cancelled', core: 'Cancelled before it ran' };
  if (denial === 'user-rejected' || head.includes(REJECTED)) return { kind: 'denied', cls: 'rejected', core: 'Rejected at the permission prompt' };
  if (denial === 'automode-blocked' || head.includes(CLASSIFIER)) return { kind: 'denied', cls: 'classifier', core: classifierReason(head) || 'Auto mode classifier' };
  if (denial === 'automode-unavailable' || denial === 'automode-parsing-error') return { kind: 'denied', cls: 'classifier unavailable', core: denial };
  if (hookBlock) return { kind: 'hook', cls: 'blocked', core: keyLine(hookBlock[3]) || 'hook error', hookEvent: hookBlock[1] };
  if (head.includes(SAFETY)) return { kind: 'denied', cls: 'safety check', core: 'Built-in safety check' };
  if (/^(?:Error:\s*)?Tool permission request failed/.test(head)) return { kind: 'denied', cls: 'prompt failed', core: keyLine(head) };
  const rule = /Permission to use (\S+)[^\n]*? has been denied/.exec(head);
  if (denial === 'permission-rule' || rule) return { kind: 'denied', cls: 'rule', core: keyLine(head.replace(/^Error:\s*/, '')) };
  // Sandbox: an explicit violation report, the proxy's allowlist refusal, or the OS refusing.
  if (t.includes('<sandbox_violations>') || /blocked-by-allowlist|Connection blocked by network allowlist/i.test(t)) {
    const hosts = sandboxHosts(t);
    if (hosts.length) return { kind: 'sandbox', cls: 'network', core: `network ${hosts[0]}`, host: hosts[0] };
    const p = sandboxPath(t);
    if (p) return { kind: 'sandbox', cls: 'filesystem', core: `${p.op} ${p.path}`, path: p.path };
    const host = /blocked-by-allowlist[^\n]*?\b([a-z0-9-]+(?:\.[a-z0-9-]+)+)/i.exec(t)?.[1];
    return { kind: 'sandbox', cls: 'network', core: host ? `network ${host}` : 'network blocked', host };
  }
  const eperm = /^.*\b(?:operation not permitted|EPERM)\b.*$/im.exec(head);
  if (eperm) {
    // An app bundle path may contain spaces ("/Applications/Google Chrome.app"); other paths end at a space.
    const where = eperm[0].slice(0, 600);
    const p = /(\/[^\s:'"]+(?: [^\s:'"/]+)*\.app)\b/.exec(where)?.[1] ?? /(\/[^\s:'"]+)/.exec(where)?.[1];
    return { kind: 'sandbox', cls: 'not permitted', core: eperm[0].trim().slice(0, 300), path: p };
  }
  const mcp = splitMcpTool(tool);
  const inner = /<tool_use_error>([\s\S]*?)(?:<\/tool_use_error>|$)/.exec(head)?.[1];
  if (inner !== undefined) return { kind: mcp ? 'mcp' : 'tool', cls: 'tool error', core: keyLine(inner) };
  const exit = /^(?:Error:\s*)?Exit code (\d+)\b\s*([\s\S]*)/.exec(head);
  if (exit) return { kind: 'tool', cls: `exit ${exit[1]}`, core: keyLine(exit[2]) || `exit ${exit[1]}` };
  return { kind: mcp ? 'mcp' : 'tool', cls: 'error', core: keyLine(head.replace(/^Error:\s*/, '')) || 'error' };
}

/** An API error record (a retry) or a final API error message. */
export function classifyApiError(o: Json): Classified {
  if (o?.isApiErrorMessage) {
    const text = textOf(o.message?.content);
    const status = /API Error:\s*(\d{3})\b/.exec(text)?.[1];
    const code = /\(([A-Z][A-Z_]{3,})\)/.exec(text)?.[1];
    const what = typeof o.error === 'string' && o.error ? o.error : 'error';
    return { kind: 'api', cls: `failed${status ? ` ${status}` : code ? ` ${code}` : ''}`, core: `${what}: ${keyLine(text.replace(/^API Error:\s*/, ''))}` };
  }
  const e = o?.error && typeof o.error === 'object' ? o.error : {};
  const code = typeof e.connection?.code === 'string' ? e.connection.code : undefined;
  const status = typeof e.status === 'number' ? String(e.status) : undefined;
  const msg = typeof e.formatted === 'string' ? e.formatted : typeof e.message === 'string' ? e.message : '';
  return { kind: 'api', cls: `retry${status ? ` ${status}` : code ? ` ${code}` : ''}`, core: keyLine(msg) || 'API request failed' };
}

/** Plain text of message content: a string, or the text parts of a block list. */
export function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const b of content.slice(0, 50)) {
    if (typeof b === 'string') parts.push(b);
    else if (b && typeof b === 'object' && typeof (b as Json).text === 'string') parts.push((b as Json).text);
  }
  return parts.join('\n');
}

// ---------------------------------------------------------------- tool input summaries

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** What a tool call was asked to do, in one line (the caller redacts it). */
export function inputSummary(tool: string | undefined, input: unknown, max = 300): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const i = input as Json;
  const pick = (...keys: string[]) => keys.map((k) => i[k]).find((v) => typeof v === 'string' && v) as string | undefined;
  let s: string | undefined;
  if (tool === 'Bash' || tool === 'Monitor') s = pick('command');
  else if (tool === 'WebFetch') s = pick('url');
  else if (tool === 'WebSearch') s = pick('query');
  else if (tool === 'Grep' || tool === 'Glob') s = [pick('pattern'), pick('path')].filter(Boolean).join(' in ');
  else if (tool === 'Agent' || tool === 'Task') s = [pick('subagent_type'), pick('description')].filter(Boolean).join(': ');
  else if (tool === 'Skill') s = pick('skill');
  else s = pick('file_path', 'notebook_path', 'path', 'command', 'url');
  if (!s) {
    try {
      s = JSON.stringify(input);
    } catch {
      return undefined;
    }
  }
  return clip(s.replace(/\s+/g, ' ').trim(), max);
}

// ---------------------------------------------------------------- allow rules
//
// Two tiers. A rule the extension writes itself ("Add allow rule…") must be on a short allowlist:
// a Bash prefix of a bare command that only reads and prints whatever its arguments, an MCP tool
// whose name says it only reads, a WebFetch domain, or WebSearch. Any other rule that can be
// written narrowly is only shown, to copy, with a warning saying what it would allow. Before
// anything is written, isAllowlistedRule checks the allowlist on its own (it does not go through
// the derivation below).

/**
 * Bash prefixes added with one click (`Bash(<prefix>:*)`). A prefix rule allows any arguments, so
 * each of these only reads and prints, whatever follows it. Left out on purpose: `git diff`, `git
 * log` and `git show` (`--output=<file>` writes a file), `git grep` (`-O<command>` runs a command),
 * `rg` (`--pre`), `sort` and `uniq` (output files), `xxd` (`-r`), `yq` (`-i`), `file` (`-C`),
 * `less` (`-o`, shell escapes), `find` (`-exec`, `-delete`), `echo` (used to write files), and npm,
 * yarn or make targets (they run project code, and npm reads config flags such as
 * `--script-shell` anywhere on the line). Path-qualified commands (`./ls`) never match.
 */
export const ONE_CLICK_BASH: ReadonlySet<string> = new Set([
  'ls', 'pwd', 'cd', 'cat', 'head', 'tail', 'wc', 'grep', 'jq', 'du', 'df', 'stat', 'which', 'whoami', 'uname',
  'basename', 'dirname', 'realpath', 'cut', 'tr', 'shasum',
  'git status', 'git ls-files', 'git rev-parse', 'git blame',
]);

/** Verbs that start the name of an MCP tool that only reads. */
const MCP_READ_VERBS = new Set(['get', 'list', 'search', 'read', 'fetch', 'view', 'describe', 'query']);
/** Words that mean an MCP tool may change something, run something or hand out a secret, anywhere in its name. */
const MCP_RISKY_WORDS = new Set([
  'delete', 'del', 'remove', 'rm', 'destroy', 'drop', 'purge', 'wipe', 'erase', 'truncate', 'clear', 'reset', 'revert', 'rollback', 'undo',
  'run', 'exec', 'execute', 'eval', 'command', 'cmd', 'shell', 'bash', 'script', 'invoke', 'call', 'trigger',
  'write', 'create', 'update', 'upsert', 'insert', 'put', 'post', 'patch', 'set', 'modify', 'edit', 'change', 'replace', 'rename', 'move', 'copy', 'append', 'add',
  'push', 'merge', 'commit', 'publish', 'deploy', 'apply', 'release', 'install', 'uninstall', 'upload', 'import', 'send', 'share', 'transfer',
  'approve', 'reject', 'submit', 'cancel', 'close', 'start', 'stop', 'restart', 'kill', 'terminate', 'archive', 'restore', 'sync', 'grant', 'revoke',
  'mutate', 'mutation', 'sql', 'login', 'logout', 'auth', 'authorize', 'token', 'tokens', 'secret', 'secrets', 'password', 'passwords', 'credential', 'credentials', 'key', 'keys',
]);

/** Commands never suggested at all (they delete or overwrite data, escalate, reach any host, or run other programs). */
const DANGEROUS_COMMANDS = new Set([
  'rm', 'rmdir', 'unlink', 'shred', 'srm', 'dd', 'mkfs', 'fdisk', 'diskutil', 'format', 'wipefs', 'truncate', 'mv', 'cp', 'ln', 'tee', 'install', 'patch', 'rimraf',
  'sudo', 'su', 'doas', 'chmod', 'chown', 'chgrp', 'chflags', 'kill', 'pkill', 'killall', 'shutdown', 'reboot', 'halt', 'poweroff',
  'launchctl', 'systemctl', 'crontab', 'eval', 'exec', 'xargs', 'env', 'printenv', 'nohup', 'time', 'timeout', 'watch', 'osascript', 'security',
  'nice', 'ionice', 'renice', 'caffeinate', 'stdbuf', 'unbuffer', 'chronic', 'script', 'strace', 'ltrace', 'dtruss', 'sandbox-exec', 'arch', 'chroot',
  'flock', 'setsid', 'taskset', 'nsenter', 'unshare', 'fakeroot', 'busybox', 'parallel', 'entr',
  'bash', 'sh', 'zsh', 'fish', 'dash', 'ksh', 'csh', 'tcsh', 'pwsh', 'powershell', 'cmd', 'source', '.', 'command', 'builtin',
  'ssh', 'scp', 'rsync', 'sftp', 'nc', 'ncat', 'netcat', 'socat', 'telnet', 'curl', 'wget', 'http', 'https', 'find', 'open',
]);
/** Commands that only read, suggested alone (`Bash(ls:*)`) when written as a bare name. Anything else needs a subcommand in its prefix. */
const READ_ONLY = new Set([
  ...[...ONE_CLICK_BASH].filter((p) => !p.includes(' ')),
  'egrep', 'fgrep', 'diff', 'cmp', 'comm', 'od', 'hexdump', 'strings', 'nl', 'column', 'fold', 'paste', 'join', 'seq', 'tac', 'rev',
  'cksum', 'md5', 'md5sum', 'sha1sum', 'sha256sum', 'ps', 'lsof', 'id', 'groups', 'type', 'nproc', 'sw_vers', 'sleep', 'true', 'false', 'test', 'printf',
]);
/** Interpreters: suggested only with the script they run (`node scripts/build.mjs:*`), never bare. */
const INTERPRETERS = /^(?:python[0-9.]*|node|nodejs|deno|bun|ruby|perl|php|lua|java|npx|bunx|pnpx|uvx|uv|pipx|go|cargo|dotnet)$/;
const PACKAGE_RUNNERS = new Set(['npx', 'bunx', 'pnpx', 'uvx', 'pipx']);
/** Words that run another program or any code (shells, interpreters, `exec`, `x`, `foreach`, …): never anywhere in a prefix. */
const RUNS_CODE =
  /^(?:python[0-9.]*|pypy[0-9.]*|node|nodejs|deno|bun|ruby|irb|perl|php|lua|luajit|java|jshell|groovy|scala|kotlin|swift|rscript|osascript|tsx|ts-node|esno|babel-node|npx|bunx|pnpx|uvx|pipx|bash|sh|zsh|fish|dash|ksh|csh|tcsh|pwsh|powershell|cmd|exec|x|dlx|foreach|eval|shell|repl|console|env|xargs|nice|nohup|time|timeout|sudo|command|builtin|source)$/i;
/** Options that make any command too dangerous to suggest. */
const DANGEROUS_FLAGS = new Set(['-rf', '-fr', '--no-verify', '-delete', '-exec', '-execdir', '-ok', '-okdir']);
/**
 * Parts of words (split on `-`, `_`, `.`, `:`, `=` and `/`) that make a command too dangerous to
 * suggest: `terminate-instances`, `delete-bucket`, `update-ref`, `--force-with-lease`, `flushall`.
 */
const DANGEROUS_PARTS = new Set([
  'delete', 'destroy', 'drop', 'purge', 'remove', 'rm', 'rmi', 'rmdir', 'prune', 'wipe', 'erase', 'reset', 'clean', 'clear', 'kill', 'terminate',
  'uninstall', 'unpublish', 'publish', 'force', 'hard', 'merge', 'push', 'rebase', 'revert', 'rollback', 'rollout', 'undo', 'deploy', 'apply',
  'exec', 'eval', 'api', 'checkout', 'restore', 'switch', 'sync', 'truncate', 'overwrite', 'flushall', 'flushdb', 'expire', 'patch', 'update',
  'create', 'put', 'set', 'edit', 'replace', 'write', 'upload', 'send', 'post', 'mutate', 'grant', 'revoke', 'scale', 'version', 'rimraf', 'shred',
  'mount', 'unmount', 'umount', 'attach', 'detach', 'import', 'cp', 'mv', 'move', 'rename',
]);
/**
 * Subcommands whose arguments decide what they change (`git branch -D`, `npm install <anything>`,
 * `npm run <any script>`): never the last word of a prefix, only followed by what they act on.
 */
const OPEN_ENDED = /^(?:install|i|ci|add|update|upgrade|branch|tag|remote|config|stash|run|run-script|x|dlx|start|stop|restart|up|down|set|unset|put|edit|create|login|logout|auth|import|load|send|post|secret|secrets|token|keys)$/i;
const MAX_PREFIX_WORDS = 3;
/** Commands longer than this get no rule (a clipped command would give a rule for a cut word). */
export const MAX_RULE_COMMAND = 2000;
/** Redirections that only silence or merge output (`2>&1`, `>/dev/null`): ignored. */
const QUIET_REDIRECT_RE = /(^|\s)(?:\d?>&\d|&>\s*\/dev\/null|\d?>\s*\/dev\/null)(?=\s|$)/g;

/** Splits a shell word list, honoring quotes; undefined for anything the rule syntax cannot express safely. */
export function shellWords(s: string): string[] | undefined {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | '' = '';
  let has = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) quote = '';
      else if (c === '\\' && quote === '"' && i + 1 < s.length) cur += s[++i];
      else cur += c;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      has = true;
    } else if (c === '\\' && i + 1 < s.length) {
      cur += s[++i];
      has = true;
    } else if (/\s/.test(c)) {
      if (has || cur) out.push(cur);
      cur = '';
      has = false;
    } else {
      cur += c;
      has = true;
    }
  }
  if (quote) return undefined;
  if (has || cur) out.push(cur);
  return out;
}

/**
 * Splits a command line into simple commands on `&&`, `||`, `;` and `|` (outside quotes), after
 * dropping redirections that only silence output. undefined when it uses anything else a prefix
 * rule cannot cover safely: substitutions, variables in quotes, other redirections, background
 * jobs, subshells, several lines, or more than MAX_RULE_COMMAND characters.
 */
export function splitCommand(command: string): string[] | undefined {
  if (!command || command.length > MAX_RULE_COMMAND || /[\n\r]/.test(command.trim())) return undefined;
  const cmd = command.replace(QUIET_REDIRECT_RE, '$1');
  const parts: string[] = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    const next = cmd[i + 1];
    if (quote) {
      if (c === quote) quote = '';
      else if (quote === '"' && (c === '$' || c === '`')) return undefined;
      else if (quote === '"' && c === '\\') {
        cur += c + (next ?? '');
        i++;
        continue;
      }
      cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      cur += c;
      continue;
    }
    if (c === '\\') {
      cur += c + (next ?? '');
      i++;
      continue;
    }
    if (c === '`' || c === '<' || c === '>' || c === '(' || c === ')') return undefined;
    if (c === '$' && (next === '(' || next === '{')) return undefined;
    if (c === '{' && !cur.trim()) return undefined;
    if ((c === '&' && next === '&') || (c === '|' && next === '|')) {
      parts.push(cur);
      cur = '';
      i++;
      continue;
    }
    if (c === '&') return undefined; // a background job
    if (c === ';' || c === '|') {
      parts.push(cur);
      cur = '';
      continue;
    }
    cur += c;
  }
  if (quote) return undefined;
  parts.push(cur);
  const out = parts.map((p) => p.trim());
  return out.some((p) => !p) ? undefined : out;
}

const PLAIN_WORD = /^[A-Za-z0-9][A-Za-z0-9_.:@+-]*$/;
const SUBCOMMAND_WORD = /^[A-Za-z][A-Za-z0-9_-]*$/;
const SCRIPT_WORD = /^(?:\.{0,2}\/)?[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)*\.(?:py|js|mjs|cjs|ts|mts|rb|pl|php|lua|sh)$/;

/** The allowlisted prefix a simple command starts with (`ls`, `git status`), if any: bare command names only. */
export function oneClickPrefix(segment: string): string | undefined {
  const words = shellWords(segment);
  if (!words?.length) return undefined;
  if (ONE_CLICK_BASH.has(words[0])) return words[0];
  if (words.length > 1 && ONE_CLICK_BASH.has(`${words[0]} ${words[1]}`)) return `${words[0]} ${words[1]}`;
  return undefined;
}

const dangerousWord = (w: string) => {
  const l = w.toLowerCase();
  return DANGEROUS_FLAGS.has(l) || l.split(/[-_.:=/]+/).some((p) => DANGEROUS_PARTS.has(p));
};

/**
 * The rule prefix of one simple command for a rule to copy (not on the one-click list), or why
 * there is none. Read-only commands get the command alone (`diff`); interpreters need the script
 * they run (`node scripts/build.mjs`); anything else needs at least one subcommand (`npm run
 * build`, `gh pr view`), never the bare command. Commands that can destroy data, escalate, reach
 * any host or run other code get none, and neither do destructive words anywhere in the command.
 */
export function commandPrefix(segment: string): { prefix: string } | { reason: string } {
  const words = shellWords(segment);
  if (!words || !words.length) return { reason: 'the command could not be parsed' };
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) return { reason: 'it starts with environment variable assignments' };
  const cmd = words[0];
  const base = cmd.split('/').pop() ?? cmd;
  if (DANGEROUS_COMMANDS.has(base)) return { reason: `\`${base}\` can delete or overwrite data, change permissions, reach any host or run other programs` };
  if (words.some(dangerousWord)) return { reason: 'it includes a destructive, publishing or arbitrary-code word' };
  if (!/^(?:\.{0,2}\/)?[A-Za-z0-9_.@/+-]+$/.test(cmd) || cmd.includes('..')) return { reason: 'the command name has special characters' };
  if (READ_ONLY.has(cmd)) return { prefix: cmd };
  const prefix = [cmd];
  if (INTERPRETERS.test(base)) {
    let i = 1;
    // Flags before the script are kept as written (`python3 -I tool.py`).
    while (i < words.length && /^-[A-Za-z]$/.test(words[i]) && prefix.length < 3) prefix.push(words[i++]);
    const next = words[i];
    if (PACKAGE_RUNNERS.has(base)) {
      if (prefix.length > 1) return { reason: `\`${base}\` options before the package are not suggested` };
      if (!next || !PLAIN_WORD.test(next)) return { reason: `\`${base}\` without a package name would allow any package` };
      if (RUNS_CODE.test(next.replace(/@.*$/, ''))) return { reason: `\`${base} ${next}\` would run any code` };
    } else if (base === 'go' || base === 'cargo' || base === 'dotnet' || base === 'uv') {
      if (!next || !/^(?:test|build|vet|fmt|check|clippy|doc|tree|list|lint|lock)$/.test(next)) return { reason: `only build, test and read-only subcommands of \`${base}\` are suggested` };
    } else if (!next || !SCRIPT_WORD.test(next)) return { reason: `\`${base}\` without a script file would allow any code` };
    prefix.push(next);
    return { prefix: prefix.join(' ') };
  }
  for (let i = 1; i < words.length && prefix.length < MAX_PREFIX_WORDS; i++) {
    if (!SUBCOMMAND_WORD.test(words[i])) break;
    prefix.push(words[i]);
  }
  if (prefix.length < 2) return { reason: `\`${base}\` alone would allow all of its subcommands, and no subcommand was found` };
  const runner = prefix.slice(1).find((w) => RUNS_CODE.test(w));
  if (runner) return { reason: `\`${prefix.join(' ')}\` runs other programs or code (\`${runner}\`)` };
  const last = prefix[prefix.length - 1];
  if (redactText(prefix.join(' ')) !== prefix.join(' ')) return { reason: 'it looks like it contains a secret' };
  if (OPEN_ENDED.test(last)) return { reason: `\`${prefix.join(' ')}\` would allow it with any arguments, and those decide what it changes` };
  return { prefix: prefix.join(' ') };
}

/** A rule suggestion: one-click (on the allowlist), to copy only (with what it would allow), or none and why. */
export type RuleSuggestion = { rules: string[]; oneClick: true } | { rules: string[]; oneClick: false; warning: string } | { reason: string };

const code = (s: string) => `\`${s}\``;
const andList = (xs: string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

/** Allow rules for a denied Bash command: one `Bash(<prefix>:*)` per simple command, or why none. */
export function bashRules(command: string | undefined): RuleSuggestion {
  if (!command || !command.trim()) return { reason: 'the command is not known' };
  if (command.length > MAX_RULE_COMMAND) return { reason: 'the command is too long to suggest a rule for' };
  const parts = splitCommand(command.trim());
  if (!parts) return { reason: 'it uses substitutions, redirections, background jobs or several lines: write a rule by hand' };
  if (parts.length > 4) return { reason: 'it chains too many commands: write rules by hand' };
  const rules: string[] = [];
  const unlisted: string[] = [];
  for (const p of parts) {
    let prefix = oneClickPrefix(p);
    if (!prefix) {
      const r = commandPrefix(p);
      if ('reason' in r) return { reason: parts.length > 1 ? `one of its commands is not suggested: ${r.reason}` : r.reason };
      prefix = r.prefix;
      if (!unlisted.includes(prefix)) unlisted.push(prefix);
    }
    const rule = `Bash(${prefix}:*)`;
    if (!rules.includes(rule)) rules.push(rule);
  }
  if (!unlisted.length) return { rules, oneClick: true };
  return {
    rules,
    oneClick: false,
    warning: `This would let Claude Code run ${andList(unlisted.map(code))} with any arguments without asking. ${unlisted.length === 1 ? 'It is' : 'They are'} not on the short list of read-only commands the extension adds with one click: check what ${unlisted.length === 1 ? 'it' : 'they'} can change or run, then add the rule yourself if you want it`,
  };
}

/** A domain WebFetch may reach: lowercase host names only. */
const DOMAIN_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
/** MCP tool names as rules: the exact tool (never the whole server). */
const MCP_RULE_RE = /^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_.-]+$/;

/** The words of an MCP tool's own name (after `mcp__<server>__`), split on `_`, `-`, `.` and camelCase, lowercased. */
export function mcpToolWords(name: string): string[] {
  const tool = splitMcpTool(name)?.tool ?? '';
  return tool
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[\s_.-]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
}

/** An MCP tool whose name says it only reads: it starts with a read verb and has no risky word anywhere. */
export function isReadOnlyMcpTool(name: string): boolean {
  if (typeof name !== 'string' || !MCP_RULE_RE.test(name)) return false;
  const words = mcpToolWords(name);
  return words.length > 0 && MCP_READ_VERBS.has(words[0]) && !words.some((w) => MCP_RISKY_WORDS.has(w));
}

/** The allow rule(s) for a denied tool call: one-click, to copy, or why none is offered. */
export function suggestRules(tool: string | undefined, e: { command?: string; domain?: string }): RuleSuggestion {
  if (!tool) return { reason: 'the tool is not known' };
  if (tool === 'Bash') return bashRules(e.command);
  if (MCP_RULE_RE.test(tool)) {
    if (isReadOnlyMcpTool(tool)) return { rules: [tool], oneClick: true };
    return {
      rules: [tool],
      oneClick: false,
      warning: `This would let Claude Code call ${code(tool)} with any arguments without asking. Its name does not say it only reads, so the extension does not add it with one click: check what the tool can change, then add the rule yourself if you want it`,
    };
  }
  if (tool === 'WebFetch') return e.domain && DOMAIN_RE.test(e.domain) ? { rules: [`WebFetch(domain:${e.domain})`], oneClick: true } : { reason: 'the URL has no host name' };
  if (tool === 'WebSearch') return { rules: ['WebSearch'], oneClick: true };
  return { reason: `rules for ${tool} depend on paths or arguments: write one by hand` };
}

/**
 * Rules the extension may write: on the one-click allowlist, checked here on its own (exact
 * allowlisted Bash prefixes, read-only MCP tools, a WebFetch domain, WebSearch). Nothing else.
 */
export function isAllowlistedRule(rule: string): boolean {
  if (typeof rule !== 'string' || rule.length > 300 || /[\u0000-\u001f\u007f]/.test(rule)) return false;
  if (rule === 'WebSearch') return true;
  if (MCP_RULE_RE.test(rule)) return isReadOnlyMcpTool(rule);
  const web = /^WebFetch\(domain:([^)]+)\)$/.exec(rule);
  if (web) return DOMAIN_RE.test(web[1]);
  const bash = /^Bash\(([^():*]+):\*\)$/.exec(rule);
  return !!bash && ONE_CLICK_BASH.has(bash[1]);
}

// ---------------------------------------------------------------- grouping

/** Denials worth an allow rule: the auto mode classifier said no (or could not decide). Not you, safety checks, deny rules, hooks, cancels. */
const RULE_FOR = new Set(['classifier', 'classifier unavailable']);
/** Claude Code's own record of an auto mode denial (toolDenialKind). A tool's output can quote the denial text; it cannot set this. */
const AUTO_MODE_DENIALS = new Set(['automode-blocked', 'automode-unavailable']);

export function fixFor(e: ProblemEvent): { fix?: FixSuggestion; noFix?: string } {
  if (e.kind === 'denied') {
    if (e.cls === 'safety check') return { fix: { kind: 'hint', text: 'Claude Code’s built-in safety check stopped this command; allow rules do not override it. Run it yourself if it is what you want.' } };
    if (e.cls === 'rejected') return { fix: { kind: 'hint', text: 'Rejected at the permission prompt, so no allow rule is suggested. If it should run without asking, add a rule with /permissions in Claude Code.' } };
    if (e.cls === 'rule') return { fix: { kind: 'hint', text: 'A deny rule in a settings file (or managed settings) blocks this call; deny rules win over allow rules. Change the rule there if it is too broad.' } };
    if (!RULE_FOR.has(e.cls)) return {};
    if (!e.denial || !AUTO_MODE_DENIALS.has(e.denial)) return { noFix: 'Claude Code did not record this call as stopped by auto mode, so no rule is suggested' };
    const r = suggestRules(e.tool, e);
    if ('reason' in r) return { noFix: r.reason };
    return r.oneClick ? { fix: { kind: 'allowRule', rules: r.rules, tool: e.tool! } } : { fix: { kind: 'copyRule', rules: r.rules, tool: e.tool!, warning: r.warning } };
  }
  if (e.kind === 'sandbox') {
    if (e.cls === 'network' && e.host) return { fix: { kind: 'sandboxNetwork', host: e.host } };
    return { fix: { kind: 'sandboxFs', path: e.path } };
  }
  if (e.kind === 'hook') return { fix: { kind: 'hook', event: e.hookEvent } };
  if (e.kind === 'mcp' && e.server) return { fix: { kind: 'mcp', server: e.server } };
  if (e.kind === 'api') {
    if (/ENOTFOUND|ECONNREFUSED|ConnectionIdle|ETIMEDOUT|StreamTruncated/.test(e.cls + e.message)) return { fix: { kind: 'hint', text: 'Claude Code could not reach the API: check the network, VPN, proxy or gateway. Claude Code retries by itself.' } };
    if (/\b(401|403)\b|authentication/i.test(e.cls + e.message)) return { fix: { kind: 'hint', text: 'The API refused the credentials: sign in again (/login) or check the API key or gateway token.' } };
    if (/\b(429|529)\b|overloaded|rate.?limit/i.test(e.cls + e.message)) return { fix: { kind: 'hint', text: 'Rate limited or overloaded: Claude Code waits and retries.' } };
    if (/\b5\d\d\b/.test(e.cls)) return { fix: { kind: 'hint', text: 'A server or gateway error: usually temporary.' } };
  }
  return {};
}

/** Signatures, computed once per occurrence (occurrences do not change once found). */
const SIGNATURES = new WeakMap<ProblemEvent, string>();

/** The grouping key of an occurrence: kind, tool, class, normalized message, and the fix it gets. */
export function signatureOf(e: ProblemEvent): string {
  const known = SIGNATURES.get(e);
  if (known !== undefined) return known;
  const f = fixFor(e);
  const fixKey = f.fix?.kind === 'allowRule' || f.fix?.kind === 'copyRule' ? `${f.fix.kind}:${f.fix.rules.join(' ')}` : f.fix?.kind === 'sandboxNetwork' ? f.fix.host : '';
  const tool = e.kind === 'mcp' ? (e.server ?? e.tool ?? '') : e.kind === 'sandbox' || e.kind === 'api' ? '' : (e.tool ?? '');
  const sig = [e.kind, tool, e.cls, e.norm, fixKey].join('\u0001');
  SIGNATURES.set(e, sig);
  return sig;
}

export const shortHash = (s: string, n = 12) => crypto.createHash('sha1').update(s).digest('hex').slice(0, n);
/** The id of an occurrence (opaque to the webview). */
export const exampleId = (file: string, line: number) => `e${shortHash(`${file}\u0000${line}`)}`;
export const groupId = (sig: string) => `g${shortHash(sig)}`;

export interface AggregateOptions {
  since: number;
  now: number;
  maxGroups?: number;
  maxExamples?: number;
  /** Maps an MCP tool prefix (`plugin_x_y`) to the configured server name. */
  serverName?: (prefix: string) => string | undefined;
}

export interface Aggregated {
  groups: ProblemGroup[];
  totals: { occurrences: number; groups: number; sessions: number; last24h: number };
  /** Group id -> the occurrences behind it (newest first, bounded), for host actions. */
  members: Map<string, ProblemEvent[]>;
}

/** Groups occurrences since `since` by signature: most recently seen first. */
export function aggregateProblems(events: Iterable<ProblemEvent>, o: AggregateOptions): Aggregated {
  const maxGroups = o.maxGroups ?? 300;
  const maxExamples = o.maxExamples ?? 5;
  const groups = new Map<string, { g: ProblemGroup; sessions: Set<string>; projects: Set<string>; events: ProblemEvent[] }>();
  const allSessions = new Set<string>();
  let occurrences = 0;
  let last24h = 0;
  for (const e of events) {
    if (e.at !== undefined && e.at < o.since) continue;
    if (e.at === undefined && o.since > 0) continue;
    occurrences++;
    if (e.at !== undefined && e.at >= o.now - 86400e3) last24h++;
    const sig = signatureOf(e);
    let entry = groups.get(sig);
    if (!entry) {
      const f = fixFor(e);
      const server = e.server ? (o.serverName?.(e.server) ?? e.server) : undefined;
      const fix = f.fix?.kind === 'mcp' && server ? { kind: 'mcp' as const, server } : f.fix;
      entry = {
        g: { id: groupId(sig), kind: e.kind, cls: e.cls, tool: e.tool, server, title: e.norm || e.cls, count: 0, sessions: 0, projects: [], examples: [], fix, noFix: f.noFix },
        sessions: new Set(),
        projects: new Set(),
        events: [],
      };
      groups.set(sig, entry);
    }
    const g = entry.g;
    g.count++;
    if (e.at !== undefined) {
      if (g.firstAt === undefined || e.at < g.firstAt) g.firstAt = e.at;
      if (g.lastAt === undefined || e.at > g.lastAt) g.lastAt = e.at;
    }
    if (e.sessionId) {
      entry.sessions.add(e.sessionId);
      allSessions.add(e.sessionId);
    }
    entry.projects.add(e.project);
    entry.events.push(e);
  }
  const members = new Map<string, ProblemEvent[]>();
  const out: ProblemGroup[] = [];
  for (const { g, sessions, projects, events: evs } of groups.values()) {
    g.sessions = sessions.size;
    g.projects = [...projects].sort();
    evs.sort((a, b) => (b.at ?? 0) - (a.at ?? 0) || b.line - a.line);
    const kept = evs.slice(0, Math.max(maxExamples, 20));
    members.set(g.id, kept);
    g.examples = kept.slice(0, maxExamples).map(toExample);
    out.push(g);
  }
  const rank = (k: ProblemKind) => PROBLEM_KINDS.indexOf(k);
  out.sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0) || rank(a.kind) - rank(b.kind) || b.count - a.count);
  return { groups: out.slice(0, maxGroups), totals: { occurrences, groups: out.length, sessions: allSessions.size, last24h }, members };
}

export function toExample(e: ProblemEvent): ProblemExample {
  return { id: e.id ?? exampleId(e.file, e.line), at: e.at, sessionId: e.sessionId, project: e.project, agentId: e.agentId, input: e.input, message: e.message, line: e.line };
}

/**
 * Drops records already seen under the same key: a resumed or forked session copies earlier
 * records into its own transcript, and a subagent's tool calls also appear in its parent's
 * progress records.
 */
export function uniqueByKey<T extends { key?: string }>(items: Iterable<T>): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const x of items) {
    if (x.key !== undefined) {
      if (seen.has(x.key)) continue;
      seen.add(x.key);
    }
    out.push(x);
  }
  return out;
}

/** The configured server name for an MCP tool prefix: an exact prefix match first, then the normalized form. */
export function serverResolver(names: Iterable<string>): (prefix: string) => string | undefined {
  const byPrefix = new Map<string, string>();
  for (const n of names) if (!byPrefix.has(mcpToolPrefixName(n))) byPrefix.set(mcpToolPrefixName(n), n);
  return (prefix) => byPrefix.get(prefix) ?? byPrefix.get(mcpToolPrefixName(prefix));
}
