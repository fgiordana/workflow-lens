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
  file: string;
  line: number;
}

const MAX_NORM = 160;

// ---------------------------------------------------------------- normalization

const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s'"`<>)]+/gi;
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
    const p = /(\/[^\s:'"]+(?: [^\s:'"/]+)*\.app)\b/.exec(eperm[0])?.[1] ?? /(\/[^\s:'"]+)/.exec(eperm[0])?.[1];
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

/** Commands that are never suggested as an allow rule (they can destroy data, escalate, reach anywhere or run arbitrary code). */
const DANGEROUS_COMMANDS = new Set([
  'rm', 'rmdir', 'unlink', 'shred', 'srm', 'dd', 'mkfs', 'fdisk', 'diskutil', 'format', 'wipefs', 'truncate', 'mv', 'cp', 'ln', 'tee', 'install', 'patch',
  'sudo', 'su', 'doas', 'chmod', 'chown', 'chgrp', 'chflags', 'kill', 'pkill', 'killall', 'shutdown', 'reboot', 'halt', 'poweroff',
  'launchctl', 'systemctl', 'crontab', 'eval', 'exec', 'xargs', 'env', 'printenv', 'nohup', 'time', 'timeout', 'watch', 'osascript', 'security',
  'bash', 'sh', 'zsh', 'fish', 'dash', 'ksh', 'csh', 'tcsh', 'pwsh', 'powershell', 'cmd', 'source', '.', 'command', 'builtin',
  'ssh', 'scp', 'rsync', 'sftp', 'nc', 'ncat', 'netcat', 'socat', 'telnet', 'curl', 'wget', 'http', 'https', 'find', 'open',
]);
/** Commands that only read: allowed as a whole (`Bash(ls:*)`). Anything else needs a subcommand in its prefix. */
const READ_ONLY = new Set([
  'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'rg', 'pwd', 'cd', 'echo', 'printf', 'which', 'whoami', 'stat', 'file', 'du', 'df',
  'less', 'more', 'diff', 'cmp', 'comm', 'cut', 'tr', 'jq', 'yq', 'basename', 'dirname', 'realpath', 'readlink', 'uname',
  'ps', 'lsof', 'id', 'groups', 'type', 'nproc', 'sw_vers', 'sleep', 'true', 'false', 'test', 'column', 'nl', 'fold', 'od', 'hexdump',
  'xxd', 'strings', 'md5', 'md5sum', 'shasum', 'sha1sum', 'sha256sum', 'cksum', 'paste', 'join', 'seq', 'tac', 'rev',
]);
/** Interpreters: allowed only with the script they run (`node scripts/build.mjs:*`), never bare. */
const INTERPRETERS = /^(?:python[0-9.]*|node|nodejs|deno|bun|ruby|perl|php|lua|java|npx|bunx|pnpx|uvx|uv|pipx|go|cargo|dotnet)$/;
/** Words that make any command too dangerous to allow by prefix. */
const DANGEROUS_WORDS =
  /^(?:delete|destroy|drop|purge|remove|rm|rmi|prune|wipe|reset|clean|kill|terminate|uninstall|unpublish|publish|force|--force|--hard|-rf|-fr|--delete|-delete|-exec|-execdir|-ok|--no-verify|merge|push|rebase|revert|deploy|apply|exec|eval|api|checkout|restore|switch|cp|mv|sync|truncate|overwrite)$/i;
/**
 * Subcommands whose arguments decide what they change (`git branch -D`, `npm install <anything>`,
 * `npm run <any script>`): never the last word of a prefix, only followed by what they act on.
 */
const OPEN_ENDED = /^(?:install|i|ci|add|update|upgrade|branch|tag|remote|config|stash|run|run-script|x|dlx|start|stop|restart|up|down|set|unset|put|edit|create|login|logout|auth|import|load|send|post|secret|secrets|token|keys)$/i;
const MAX_PREFIX_WORDS = 3;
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
 * jobs, subshells, several lines.
 */
export function splitCommand(command: string): string[] | undefined {
  if (!command || command.length > 2000 || /[\n\r]/.test(command.trim())) return undefined;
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

/**
 * The rule prefix of one simple command, or why there is none. Read-only commands get the command
 * alone (`ls`); interpreters need the script they run (`node scripts/build.mjs`); anything else
 * needs at least one subcommand (`npm run build`, `git status`), never the bare command.
 */
export function commandPrefix(segment: string): { prefix: string } | { reason: string } {
  const words = shellWords(segment);
  if (!words || !words.length) return { reason: 'the command could not be parsed' };
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) return { reason: 'it starts with environment variable assignments' };
  const cmd = words[0];
  const base = cmd.split('/').pop() ?? cmd;
  if (DANGEROUS_COMMANDS.has(base)) return { reason: `\`${base}\` can delete or overwrite data, change permissions, reach any host or run arbitrary commands` };
  if (words.some((w) => DANGEROUS_WORDS.test(w))) return { reason: 'it includes a destructive, publishing or arbitrary-code option' };
  if (!/^(?:\.{0,2}\/)?[A-Za-z0-9_.@/+-]+$/.test(cmd) || cmd.includes('..')) return { reason: 'the command name has special characters' };
  if (READ_ONLY.has(base)) return { prefix: cmd };
  const prefix = [cmd];
  if (INTERPRETERS.test(base)) {
    let i = 1;
    // Flags before the script are kept as written (`python3 -I tool.py`).
    while (i < words.length && /^-[A-Za-z]$/.test(words[i]) && prefix.length < 3) prefix.push(words[i++]);
    const next = words[i];
    if (base === 'npx' || base === 'bunx' || base === 'pnpx' || base === 'uvx' || base === 'pipx') {
      if (!next || !PLAIN_WORD.test(next)) return { reason: `\`${base}\` without a package name would allow any package` };
    } else if (base === 'go' || base === 'cargo' || base === 'dotnet' || base === 'uv') {
      if (!next || !/^(?:test|build|vet|fmt|check|clippy|doc|tree|list|lint|lock|version)$/.test(next)) return { reason: `only build, test and read-only subcommands of \`${base}\` are suggested` };
    } else if (!next || !SCRIPT_WORD.test(next)) return { reason: `\`${base}\` without a script file would allow any code` };
    prefix.push(next);
    return { prefix: prefix.join(' ') };
  }
  for (let i = 1; i < words.length && prefix.length < MAX_PREFIX_WORDS; i++) {
    if (!SUBCOMMAND_WORD.test(words[i])) break;
    prefix.push(words[i]);
  }
  if (prefix.length < 2) return { reason: `\`${base}\` alone would allow all of its subcommands, and no subcommand was found` };
  const last = prefix[prefix.length - 1];
  if (redactText(prefix.join(' ')) !== prefix.join(' ')) return { reason: 'it looks like it contains a secret' };
  if (OPEN_ENDED.test(last)) return { reason: `\`${prefix.join(' ')}\` would allow it with any arguments, and those decide what it changes` };
  return { prefix: prefix.join(' ') };
}

/** Allow rules for a denied Bash command: one `Bash(<prefix>:*)` per simple command, or why none. */
export function bashRules(command: string | undefined): { rules: string[] } | { reason: string } {
  if (!command || !command.trim()) return { reason: 'the command is not known' };
  const parts = splitCommand(command.trim());
  if (!parts) return { reason: 'it uses substitutions, redirections, background jobs or several lines: write a rule by hand' };
  if (parts.length > 4) return { reason: 'it chains too many commands: write rules by hand' };
  const rules: string[] = [];
  for (const p of parts) {
    const r = commandPrefix(p);
    if ('reason' in r) return { reason: parts.length > 1 ? `one of its commands is not suggested: ${r.reason}` : r.reason };
    const rule = `Bash(${r.prefix}:*)`;
    if (!rules.includes(rule)) rules.push(rule);
  }
  return { rules };
}

/** A domain WebFetch may reach: lowercase host names only. */
const DOMAIN_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
/** MCP tool names as rules: the exact tool (never the whole server). */
const MCP_RULE_RE = /^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_.-]+$/;

/** The allow rule(s) for a denied tool call, or why none is offered. */
export function suggestRules(tool: string | undefined, e: { command?: string; domain?: string }): { rules: string[] } | { reason: string } {
  if (!tool) return { reason: 'the tool is not known' };
  if (tool === 'Bash') return bashRules(e.command);
  if (MCP_RULE_RE.test(tool)) return { rules: [tool] };
  if (tool === 'WebFetch') return e.domain && DOMAIN_RE.test(e.domain) ? { rules: [`WebFetch(domain:${e.domain})`] } : { reason: 'the URL has no host name' };
  if (tool === 'WebSearch') return { rules: ['WebSearch'] };
  return { reason: `rules for ${tool} depend on paths or arguments: write one by hand` };
}

/** Rule strings the extension writes: what suggestRules produces, nothing broader. */
export function isNarrowRule(rule: string): boolean {
  if (typeof rule !== 'string' || rule.length > 300 || /[\u0000-\u001f]/.test(rule)) return false;
  if (rule === 'WebSearch' || MCP_RULE_RE.test(rule)) return true;
  const web = /^WebFetch\(domain:([^)]+)\)$/.exec(rule);
  if (web) return DOMAIN_RE.test(web[1]);
  const bash = /^Bash\((.+):\*\)$/.exec(rule);
  if (!bash) return false;
  const r = commandPrefix(bash[1]);
  return 'prefix' in r && r.prefix === bash[1];
}

// ---------------------------------------------------------------- grouping

/** Denials worth an allow rule: the auto mode classifier said no (or could not decide). Not you, safety checks, deny rules, hooks, cancels. */
const RULE_FOR = new Set(['classifier', 'classifier unavailable']);

export function fixFor(e: ProblemEvent): { fix?: FixSuggestion; noFix?: string } {
  if (e.kind === 'denied') {
    if (e.cls === 'safety check') return { fix: { kind: 'hint', text: 'Claude Code’s built-in safety check stopped this command; allow rules do not override it. Run it yourself if it is what you want.' } };
    if (e.cls === 'rejected') return { fix: { kind: 'hint', text: 'Rejected at the permission prompt, so no allow rule is suggested. If it should run without asking, add a rule with /permissions in Claude Code.' } };
    if (e.cls === 'rule') return { fix: { kind: 'hint', text: 'A deny rule in a settings file (or managed settings) blocks this call; deny rules win over allow rules. Change the rule there if it is too broad.' } };
    if (!RULE_FOR.has(e.cls)) return {};
    const r = suggestRules(e.tool, e);
    return 'rules' in r ? { fix: { kind: 'allowRule', rules: r.rules, tool: e.tool! } } : { noFix: r.reason };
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

/** The grouping key of an occurrence: kind, tool, class, normalized message, and the fix it gets. */
export function signatureOf(e: ProblemEvent): string {
  const f = fixFor(e);
  const fixKey = f.fix?.kind === 'allowRule' ? f.fix.rules.join(' ') : f.fix?.kind === 'sandboxNetwork' ? f.fix.host : '';
  const tool = e.kind === 'mcp' ? (e.server ?? e.tool ?? '') : e.kind === 'sandbox' || e.kind === 'api' ? '' : (e.tool ?? '');
  return [e.kind, tool, e.cls, e.norm, fixKey].join('\u0001');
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
  return { id: exampleId(e.file, e.line), at: e.at, sessionId: e.sessionId, project: e.project, agentId: e.agentId, input: e.input, message: e.message, line: e.line };
}

/** The configured server name for an MCP tool prefix: an exact prefix match first, then the normalized form. */
export function serverResolver(names: Iterable<string>): (prefix: string) => string | undefined {
  const byPrefix = new Map<string, string>();
  for (const n of names) if (!byPrefix.has(mcpToolPrefixName(n))) byPrefix.set(mcpToolPrefixName(n), n);
  return (prefix) => byPrefix.get(prefix) ?? byPrefix.get(mcpToolPrefixName(prefix));
}
