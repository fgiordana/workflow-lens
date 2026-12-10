import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import {
  aggregateProblems,
  bashRules,
  classifierReason,
  classifyApiError,
  classifyToolError,
  commandPrefix,
  exampleId,
  fixFor,
  inputSummary,
  isNarrowRule,
  keyLine,
  normalizeMessage,
  serverResolver,
  signatureOf,
  splitCommand,
  suggestRules,
  type ProblemEvent,
} from '../src/data/problems';
import { REDACTED, plainText, redactArgs, redactText, redactUrl } from '../src/data/redact';
import { HealthScanner, TranscriptState, readTranscript } from '../src/data/healthScan';
import { buildHealthView } from '../src/data/healthView';
import { attachRuns, hookScript, managedHookFiles, matchRun, readHookConfig } from '../src/data/hookConfig';
import { claudeJsonPath, describeServer, mcpHealth, readMcpConfig, readNeedsAuthCache, statusOf } from '../src/data/mcpConfig';
import { addAllowRules, applyRuleEdit, describeRuleEdit, planRuleEdit } from '../src/host/permissionEdit';
import { SettingsError, settingsLocations } from '../src/host/bridgeInstall';
import { clampDays, healthBadgeCount, healthUiOf, mcpToolPrefixName, parseHealthAction, parseHealthViewRequest, problemLabel, splitMcpTool, type HealthView } from '../src/shared/health';

const tmp = (name: string) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `wflens-health-${name}-`)));
const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
const H = 3600e3;

// ---------------------------------------------------------------- normalization and classification

test('normalizeMessage strips paths, numbers, ids, quoted values and URLs', () => {
  const a = normalizeMessage("ls: /Users/me/repo/src/a.ts: No such file or directory (code 2) at 'x' https://host/p?q=1");
  const b = normalizeMessage("ls: /tmp/other/b.ts: No such file or directory (code 17) at 'yy' https://other/z");
  assert.equal(a, b);
  assert.ok(a.includes('<path>') && a.includes('<n>') && a.includes('<q>') && a.includes('<url>'), a);
  assert.equal(normalizeMessage('task 3f2a1b9c-1111-2222-3333-444455556666 failed with toolu_01ABC'), 'task <id> failed with <id>');
  assert.equal(normalizeMessage('commit deadbeef12 missing'), 'commit <id> missing');
  assert.ok(normalizeMessage('x'.repeat(1000)).length <= 160);
  assert.equal(normalizeMessage(undefined as unknown as string), '');
});

test('keyLine picks the exception of a traceback, else the first error-looking line', () => {
  assert.equal(keyLine('Traceback (most recent call last):\n  File "a.py", line 1\nValueError: bad\n'), 'ValueError: bad');
  assert.equal(keyLine('building...\n----\nerror: cannot find module x\nmore'), 'error: cannot find module x');
  assert.equal(keyLine('just text'), 'just text');
  assert.equal(keyLine('\n\n'), '');
});

test('classifyToolError: Claude Code denial markers and toolDenialKind', () => {
  assert.deepEqual(classifyToolError('whatever', 'Bash', 'interrupted').cls, 'interrupted');
  assert.equal(classifyToolError("The user doesn't want to proceed with this tool use. The tool use was rejected", 'Bash', undefined).cls, 'rejected');
  assert.equal(
    classifyToolError("The user doesn't want to proceed with this tool use.\nCorrection to the text above: this call was stopped while running", 'Bash', undefined).cls,
    'interrupted',
  );
  assert.equal(classifyToolError("The user doesn't want to take this action right now", 'Bash', undefined).cls, 'cancelled');
  const c = classifyToolError('Permission for this action was denied by the Claude Code auto mode classifier. Reason: [Destructive or Unwanted Actions] it deletes files.', 'Bash', 'automode-blocked');
  assert.equal(c.kind, 'denied');
  assert.equal(c.cls, 'classifier');
  assert.equal(c.core, '[Destructive or Unwanted Actions]');
  assert.equal(classifierReason('Reason: The command removes data. More text'), 'The command removes data');
  assert.equal(classifyToolError('Permission for this command was denied by a built-in Claude Code safety check', 'Bash', undefined).cls, 'safety check');
  assert.equal(classifyToolError('x', 'Read', 'permission-rule').cls, 'rule');
  assert.equal(classifyToolError('x', 'Bash', 'automode-unavailable').cls, 'classifier unavailable');
  const hook = classifyToolError('PreToolUse:Bash hook error: Blocked by policy: no curl', 'Bash', undefined);
  assert.deepEqual([hook.kind, hook.cls, hook.hookEvent], ['hook', 'blocked', 'PreToolUse']);
  assert.equal(classifyToolError('Error: Tool permission request failed: AbortError', 'Bash', undefined).cls, 'prompt failed');
});

test('classifyToolError: sandbox, tool and MCP errors', () => {
  const net = classifyToolError('curl failed\n<sandbox_violations>\ndeny network-outbound api.example.com:443\n</sandbox_violations>', 'Bash', undefined);
  assert.deepEqual([net.kind, net.cls, net.host], ['sandbox', 'network', 'api.example.com']);
  const fsb = classifyToolError('<sandbox_violations>\ndeny(1) file-write-create /etc/hosts\n</sandbox_violations>', 'Bash', undefined);
  assert.deepEqual([fsb.kind, fsb.cls, fsb.path], ['sandbox', 'filesystem', '/etc/hosts']);
  const eperm = classifyToolError('Exit code 1\nnice(5) failed: operation not permitted', 'Bash', undefined);
  assert.deepEqual([eperm.kind, eperm.cls], ['sandbox', 'not permitted']);
  assert.equal(classifyToolError('failed for /Applications/Google Chrome.app: 1 (Operation not permitted)', 'Bash', undefined).path, '/Applications/Google Chrome.app');
  assert.equal(classifyToolError('Failed to read /Users/me/.x/user.crt: Operation not permitted (os error 1)', 'Bash', undefined).path, '/Users/me/.x/user.crt');
  const exit = classifyToolError('Exit code 2\nls: /nope: No such file or directory', 'Bash', undefined);
  assert.deepEqual([exit.kind, exit.cls, exit.core], ['tool', 'exit 2', 'ls: /nope: No such file or directory']);
  const te = classifyToolError('<tool_use_error>File has not been read yet</tool_use_error>', 'Edit', undefined);
  assert.deepEqual([te.kind, te.cls], ['tool', 'tool error']);
  const mcp = classifyToolError('Error executing query: 500 INTERNAL', 'mcp__srv__q', undefined);
  assert.deepEqual([mcp.kind, mcp.cls], ['mcp', 'error']);
  assert.equal(classifyToolError('', undefined, undefined).cls, 'error');
});

test('classifyApiError: retries and final API errors', () => {
  const r = classifyApiError({ type: 'system', subtype: 'api_error', error: { status: 529, message: 'Overloaded' }, retryAttempt: 1 });
  assert.deepEqual([r.kind, r.cls, r.core], ['api', 'retry 529', 'Overloaded']);
  const n = classifyApiError({ error: { connection: { code: 'ENOTFOUND' }, message: 'getaddrinfo ENOTFOUND api.anthropic.com' } });
  assert.equal(n.cls, 'retry ENOTFOUND');
  const f = classifyApiError({ isApiErrorMessage: true, error: 'server_error', message: { content: [{ type: 'text', text: 'API Error: 500 {"type":"error"}' }] } });
  assert.equal(f.cls, 'failed 500');
  assert.ok(f.core.startsWith('server_error: '));
});

test('inputSummary picks the field that says what the tool was asked to do', () => {
  assert.equal(inputSummary('Bash', { command: 'git   status\n--short' }), 'git status --short');
  assert.equal(inputSummary('Read', { file_path: '/a/b.ts' }), '/a/b.ts');
  assert.equal(inputSummary('Grep', { pattern: 'foo', path: 'src' }), 'foo in src');
  assert.equal(inputSummary('mcp__x__y', { q: 1 }), '{"q":1}');
  assert.equal(inputSummary('Bash', null), undefined);
  assert.ok(inputSummary('Bash', { command: 'x'.repeat(1000) })!.length <= 301);
});

// ---------------------------------------------------------------- allow rules

test('commandPrefix: read-only commands alone, others with a subcommand, interpreters with their script', () => {
  const p = (s: string) => {
    const r = commandPrefix(s);
    return 'prefix' in r ? r.prefix : undefined;
  };
  assert.equal(p('ls -la src'), 'ls');
  assert.equal(p('git status --short'), 'git status');
  assert.equal(p('git log --oneline -5'), 'git log');
  assert.equal(p('npm run build'), 'npm run build');
  assert.equal(p('gh pr view 12'), 'gh pr view');
  assert.equal(p('node scripts/build.mjs --watch'), 'node scripts/build.mjs');
  assert.equal(p('python3 -I tool.py arg'), 'python3 -I tool.py');
  assert.equal(p('npx tsc --noEmit'), 'npx tsc');
  assert.equal(p('cargo test --all'), 'cargo test');
  // Never: destructive, broad, arbitrary code, open-ended subcommands.
  for (const bad of [
    'rm -rf build',
    'sudo ls',
    'curl https://x',
    'find . -delete',
    'bash -c "ls"',
    'git push origin main',
    'git reset --hard',
    'git checkout main',
    'git branch --show-current',
    'npm install',
    'npm run',
    'docker compose up -d',
    'kubectl delete pod x',
    'aws s3 cp a s3://b',
    'make',
    'node',
    'node -e "1"',
    'python3 -c "print(1)"',
    'npx',
    'go run main.go',
    'FOO=1 npm test',
    './x/../y run',
    'sort -o out.txt in.txt',
    'terraform apply',
    'xargs rm',
    'mytool sk-abcdefghijklmnopqrstuvwx',
  ]) {
    assert.equal(p(bad), undefined, bad);
  }
});

test('splitCommand / bashRules: compound commands get one rule each; unsafe syntax gets none', () => {
  assert.deepEqual(splitCommand('cd src && npm test 2>&1 | head -5'), ['cd src', 'npm test', 'head -5']);
  assert.deepEqual(splitCommand("echo 'a && b'"), ["echo 'a && b'"]);
  for (const bad of ['echo $(whoami)', 'echo `id`', 'ls > out.txt', 'sleep 1 &', '(cd x; ls)', 'echo "$HOME"', 'ls\nrm x', 'echo ${X}']) assert.equal(splitCommand(bad), undefined, bad);
  assert.deepEqual(bashRules('cd src && npm test 2>&1 | head -5'), { rules: ['Bash(cd:*)', 'Bash(npm test:*)', 'Bash(head:*)'] });
  assert.deepEqual(bashRules('git status && git status'), { rules: ['Bash(git status:*)'] });
  assert.ok('reason' in bashRules('git status && rm -rf x'));
  assert.ok('reason' in bashRules('a b && c d && e f && g h && i j'));
  assert.ok('reason' in bashRules(undefined));
});

test('suggestRules and isNarrowRule: only narrow rules, re-validated before writing', () => {
  assert.deepEqual(suggestRules('mcp__srv__do_it', {}), { rules: ['mcp__srv__do_it'] });
  assert.deepEqual(suggestRules('WebFetch', { domain: 'docs.example.com' }), { rules: ['WebFetch(domain:docs.example.com)'] });
  assert.ok('reason' in suggestRules('WebFetch', {}));
  assert.ok('reason' in suggestRules('Write', {}));
  assert.ok('reason' in suggestRules(undefined, {}));
  for (const ok of ['Bash(git status:*)', 'Bash(ls:*)', 'Bash(npm run build:*)', 'mcp__a__b', 'WebFetch(domain:x.org)', 'WebSearch']) assert.ok(isNarrowRule(ok), ok);
  for (const bad of ['Bash', 'Bash(*)', 'Bash(:*)', 'Bash(rm:*)', 'Bash(git:*)', 'Bash(npm install:*)', 'Bash(git status)', 'Read(**)', 'Write', 'mcp__a', 'WebFetch(domain:*)', 'WebFetch', 'Bash(git status:*)\n']) {
    assert.equal(isNarrowRule(bad), false, bad);
  }
});

const ev = (p: Partial<ProblemEvent>): ProblemEvent => ({ kind: 'tool', cls: 'exit 1', norm: 'boom', message: 'boom', project: '-p', file: '/f.jsonl', line: 1, at: Date.now() - H, ...p });

test('fixFor: allow rules for classifier and user denials only; sandbox, hook, MCP and API advice', () => {
  const den = fixFor(ev({ kind: 'denied', cls: 'classifier', tool: 'Bash', command: 'git status' }));
  assert.deepEqual(den.fix, { kind: 'allowRule', rules: ['Bash(git status:*)'], tool: 'Bash' });
  const no = fixFor(ev({ kind: 'denied', cls: 'classifier', tool: 'Bash', command: 'rm -rf /' }));
  assert.equal(no.fix, undefined);
  assert.match(no.noFix!, /rm/);
  assert.equal(fixFor(ev({ kind: 'denied', cls: 'cancelled', tool: 'Bash', command: 'git status' })).fix, undefined);
  assert.equal(fixFor(ev({ kind: 'denied', cls: 'rejected', tool: 'Bash', command: 'git status' })).fix?.kind, 'hint');
  assert.equal(fixFor(ev({ kind: 'denied', cls: 'classifier unavailable', tool: 'WebSearch' })).fix?.kind, 'allowRule');
  assert.equal(fixFor(ev({ kind: 'denied', cls: 'safety check', tool: 'Bash' })).fix?.kind, 'hint');
  assert.equal(fixFor(ev({ kind: 'denied', cls: 'rule', tool: 'Bash', command: 'git status' })).fix?.kind, 'hint');
  assert.deepEqual(fixFor(ev({ kind: 'sandbox', cls: 'network', host: 'a.io' })).fix, { kind: 'sandboxNetwork', host: 'a.io' });
  assert.deepEqual(fixFor(ev({ kind: 'sandbox', cls: 'not permitted', path: '/x' })).fix, { kind: 'sandboxFs', path: '/x' });
  assert.deepEqual(fixFor(ev({ kind: 'hook', cls: 'exit 1', hookEvent: 'PreToolUse' })).fix, { kind: 'hook', event: 'PreToolUse' });
  assert.deepEqual(fixFor(ev({ kind: 'mcp', cls: 'error', server: 's' })).fix, { kind: 'mcp', server: 's' });
  assert.equal(fixFor(ev({ kind: 'api', cls: 'retry ENOTFOUND' })).fix?.kind, 'hint');
  assert.equal(fixFor(ev({ kind: 'tool' })).fix, undefined);
});

test('aggregateProblems groups by signature, counts sessions, bounds examples and filters by time', () => {
  const now = Date.now();
  const events = [
    ev({ norm: 'ls: <path>: No such file', sessionId: 's1', line: 1, at: now - 2 * H }),
    ev({ norm: 'ls: <path>: No such file', sessionId: 's2', line: 2, at: now - 30 * H }),
    ev({ norm: 'ls: <path>: No such file', sessionId: 's2', line: 3, at: now - 1 * H }),
    ev({ norm: 'other', sessionId: 's1', line: 4, at: now - 3 * H }),
    ev({ norm: 'old', line: 5, at: now - 400 * H }),
    ev({ norm: 'undated', line: 6, at: undefined }),
    ev({ kind: 'denied', cls: 'classifier', tool: 'Bash', command: 'git status', norm: 'x', line: 7 }),
    ev({ kind: 'denied', cls: 'classifier', tool: 'Bash', command: 'git diff', norm: 'x', line: 8 }),
  ];
  const a = aggregateProblems(events, { since: now - 100 * H, now, maxExamples: 2 });
  assert.equal(a.totals.occurrences, 6);
  assert.equal(a.totals.groups, 4, 'different allow rules make different groups');
  assert.equal(a.totals.sessions, 2);
  assert.equal(a.totals.last24h, 5);
  const ls = a.groups.find((g) => g.title.startsWith('ls'))!;
  assert.equal(ls.count, 3);
  assert.equal(ls.sessions, 2);
  assert.equal(ls.examples.length, 2);
  assert.equal(ls.examples[0].line, 3, 'newest first');
  assert.equal(ls.firstAt, now - 30 * H);
  assert.equal(ls.lastAt, now - H);
  assert.equal(ls.examples[0].id, exampleId('/f.jsonl', 3));
  assert.equal(a.members.get(ls.id)!.length, 3);
  assert.equal(signatureOf(events[0]), signatureOf(events[1]));
  assert.ok(/^g[0-9a-f]{12}$/.test(ls.id));
  // The same input gives the same ids.
  assert.equal(aggregateProblems(events, { since: now - 100 * H, now }).groups.find((g) => g.title.startsWith('ls'))!.id, ls.id);
  // MCP servers resolve to their configured names.
  const m = aggregateProblems([ev({ kind: 'mcp', cls: 'error', server: 'plugin_p_s', tool: 'mcp__plugin_p_s__t' })], { since: 0, now, serverName: serverResolver(['plugin:p:s']) });
  assert.equal(m.groups[0].server, 'plugin:p:s');
  assert.deepEqual(m.groups[0].fix, { kind: 'mcp', server: 'plugin:p:s' });
  assert.equal(problemLabel(m.groups[0]), 'plugin:p:s · error');
  // Bounded number of groups.
  const many = Array.from({ length: 50 }, (_, i) => ev({ norm: `n${i}`, line: i }));
  assert.equal(aggregateProblems(many, { since: 0, now, maxGroups: 10 }).groups.length, 10);
});

// ---------------------------------------------------------------- redaction

test('redaction hides tokens, credentials, query values and secret flags', () => {
  const t = redactText('curl -H "Authorization: Bearer abcdef123456" https://u:pw@h.io/x?token=1 --api-key=KEY123 password=hunter2 sk-abcdefghijklmnopqrstuv ghp_abcdefghijklmnopqrstuvwxyz0123');
  for (const secret of ['abcdef123456', 'pw@', 'token=1', 'KEY123', 'hunter2', 'sk-abc', 'ghp_']) assert.ok(!t.includes(secret), `${secret} in ${t}`);
  assert.ok(t.includes(REDACTED));
  assert.equal(redactText('commit 0123456789abcdef0123456789abcdef01234567 ok'), 'commit 0123456789abcdef0123456789abcdef01234567 ok');
  assert.equal(redactText('id 3f2a1b9c-1111-2222-3333-444455556666'), 'id 3f2a1b9c-1111-2222-3333-444455556666');
  assert.ok(redactText('key A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7').includes(REDACTED));
  assert.equal(redactUrl('https://user:pw@mcp.example.com/v1/A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7/sse?key=1#f'), `https://${REDACTED}@mcp.example.com/v1/${REDACTED}/sse?${REDACTED}`);
  assert.equal(redactUrl('http://localhost:3000/mcp'), 'http://localhost:3000/mcp');
  assert.deepEqual(redactArgs(['-y', 'pkg', '--token', 'T1', '-H', 'X-Key: V', '--password=P', 'https://h/x?a=b']), ['-y', 'pkg', '--token', REDACTED, '-H', `X-Key: ${REDACTED}`, `--password=${REDACTED}`, `https://h/x?${REDACTED}`]);
  assert.equal(redactText(undefined as unknown as string), '');
});

test('plainText keeps notification text from forming command links', () => {
  assert.equal(plainText('[Run](command:workbench.action.terminal.new) now'), 'Run(command:workbench.action.terminal.new) now');
  assert.equal(plainText('a\nb\u0000c\u2028d'), 'a b c d');
  assert.equal(plainText('x'.repeat(10), 4), 'xxxx…');
  assert.equal(plainText(undefined), '');
});

// ---------------------------------------------------------------- transcript scanning

const SID = '0a1b2c3d-1111-2222-3333-444455556666';
const line = (o: unknown) => `${JSON.stringify(o)}\n`;
const use = (id: string, name: string, input: unknown, ago = H) => line({ type: 'assistant', timestamp: iso(ago), message: { content: [{ type: 'tool_use', id, name, input }] } });
const result = (id: string, text: string, extra: Record<string, unknown> = {}, ago = H) =>
  line({ type: 'user', timestamp: iso(ago), ...extra, message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: text }] } });

function fixture() {
  const projects = tmp('scan');
  const file = path.join(projects, '-w-proj', `${SID}.jsonl`);
  const lines = [
    line({ type: 'user', timestamp: iso(2 * H), message: { content: 'hello' } }),
    use('toolu_1', 'Bash', { command: 'git status --short' }),
    result('toolu_1', 'Permission for this action was denied by the Claude Code auto mode classifier. Reason: [Scope]', { toolDenialKind: 'automode-blocked' }),
    line({ type: 'api-request-blob', data: { content: [{ type: 'tool_result', is_error: true, content: 'not a real error' }] } }),
    line({ type: 'system', subtype: 'api_error', timestamp: iso(H), error: { status: 503, message: 'Service Unavailable' }, retryAttempt: 1, maxRetries: 10 }),
    line({ type: 'attachment', timestamp: iso(H), attachment: { type: 'hook_success', hookName: 'PreToolUse:Bash', hookEvent: 'PreToolUse', command: '/x/check.sh --token abc123secret', exitCode: 1, stderr: 'policy says no', durationMs: 12 } }),
    line({ type: 'attachment', timestamp: iso(H), attachment: { type: 'hook_cancelled', hookName: 'Stop', hookEvent: 'Stop', command: 'slow.sh', timedOut: true, timeoutMs: 60000, durationMs: 60001 } }),
    line({ type: 'system', subtype: 'stop_hook_summary', timestamp: iso(H), hookCount: 1, hookInfos: [{ command: 'notify.sh', durationMs: 30 }], hookErrors: [], failedHookErrorIndexes: [] }),
    line({
      type: 'attachment',
      timestamp: iso(H),
      cwd: '/w/proj',
      attachment: { type: 'deferred_tools_delta', addedNames: ['mcp__srv__a', 'mcp__srv__b', 'Read'], failedMcpServers: [{ name: 'plugin:p:bad', errorCode: '409', error: 'dialing http://h/x?token=abc failed' }], needsAuthMcpServers: ['gdrive'] },
    }),
    line({ type: 'attachment', timestamp: iso(H), cwd: '/w/proj', attachment: { type: 'mcp_instructions_delta', addedNames: ['srv'] } }),
    use('toolu_2', 'mcp__srv__a', { q: 'x' }),
    result('toolu_2', 'Error executing query: 500 INTERNAL'),
  ];
  write(file, lines.join(''));
  return { projects, file, lines };
}

test('readTranscript finds problems, hook runs and MCP records, with line numbers and tool inputs', () => {
  const { file } = fixture();
  const t = new TranscriptState(file, { project: '-w-proj', sessionId: SID });
  assert.equal(readTranscript(t, { left: 1e9 }), true);
  assert.ok(t.done);
  assert.equal(t.lines, 12);
  const kinds = t.problems.map((p) => `${p.kind}:${p.cls}:${p.line}`);
  assert.deepEqual(kinds, ['denied:classifier:3', 'api:retry 503:5', 'hook:exit 1:6', 'hook:timeout:7', 'mcp:connection failed:9', 'mcp:error:12']);
  const den = t.problems[0];
  assert.equal(den.tool, 'Bash');
  assert.equal(den.command, 'git status --short');
  assert.equal(den.input, 'git status --short');
  assert.equal(den.denial, 'automode-blocked');
  assert.deepEqual(fixFor(den).fix, { kind: 'allowRule', rules: ['Bash(git status:*)'], tool: 'Bash' });
  const hook = t.problems[2];
  assert.equal(hook.hookCommand, '/x/check.sh --token abc123secret', 'kept for matching (never sent to the webview)');
  assert.ok(!hook.input!.includes('abc123secret'), 'the shown input is redacted');
  assert.ok(!t.problems[4].message.includes('token=abc'));
  assert.equal(t.problems[4].server, 'plugin:p:bad');
  assert.equal(t.problems[5].server, 'srv');
  // Hook runs: the failing attachment, the timeout and the stop summary's hook.
  assert.deepEqual(
    t.hookRuns.map((r) => `${r.event}:${r.status}:${r.line}`),
    ['PreToolUse:failed:6', 'Stop:timeout:7', 'Stop:ok:8'],
  );
  assert.equal(t.hookRuns[0].output, 'policy says no');
  // MCP: the tools offered, the failure, the instructions, and one call.
  assert.equal(t.mcp.length, 2);
  assert.deepEqual(t.mcp[0].added, ['mcp__srv__a', 'mcp__srv__b']);
  assert.deepEqual(t.mcp[0].needsAuth, ['gdrive']);
  assert.deepEqual(t.mcp[1].instructions, ['srv']);
  assert.equal(t.calls.length, 1);
  assert.equal(t.calls[0].tool, 'mcp__srv__a');
});

test('readTranscript is incremental: appends, partial lines, budgets, truncation', () => {
  const { file } = fixture();
  const t = new TranscriptState(file, { project: '-w-proj', sessionId: SID });
  // A small budget reads a slice at a time and still finds everything once.
  let rounds = 0;
  while (!t.done && rounds++ < 1000) readTranscript(t, { left: 100 });
  assert.equal(t.problems.length, 6);
  assert.equal(readTranscript(t, { left: 1e9 }), false, 'nothing new');
  // An appended partial line waits for its newline.
  const more = result('toolu_1', 'Exit code 1\nfatal: boom').trimEnd();
  fs.appendFileSync(file, more.slice(0, 40));
  readTranscript(t, { left: 1e9 });
  assert.equal(t.problems.length, 6);
  fs.appendFileSync(file, `${more.slice(40)}\n`);
  readTranscript(t, { left: 1e9 });
  assert.equal(t.problems.length, 7);
  assert.equal(t.problems[6].line, 13);
  assert.equal(t.problems[6].cls, 'exit 1');
  // Rewritten smaller: read again from the start.
  fs.writeFileSync(file, result('toolu_9', 'Exit code 3\nx'));
  readTranscript(t, { left: 1e9 });
  assert.equal(t.problems.length, 1);
  assert.equal(t.problems[0].line, 1);
  assert.equal(t.problems[0].tool, undefined, 'the call is not in the new content');
});

test('HealthScanner lists transcripts in scope (main and subagents), newest first, and reports progress', () => {
  const { projects, file } = fixture();
  const agent = path.join(projects, '-w-proj', SID, 'subagents', 'agent-a1b2c3.jsonl');
  write(agent, result('toolu_x', 'Exit code 1\nnope'));
  write(path.join(projects, '-other', `${'1'.repeat(8)}-1111-2222-3333-444455556666.jsonl`), result('toolu_y', 'Exit code 1\nelsewhere'));
  const old = path.join(projects, '-w-proj', '2a1b2c3d-1111-2222-3333-444455556666.jsonl');
  write(old, result('toolu_z', 'Exit code 1\nold'));
  const past = (Date.now() - 30 * 24 * H) / 1000;
  fs.utimesSync(old, past, past);
  const s = new HealthScanner({ projectsDir: projects, projects: ['-w-proj'], days: 7 });
  assert.equal(s.loading, false, 'nothing listed yet');
  s.step(1e9);
  const files = s.transcripts().map((t) => t.file);
  assert.deepEqual(files.sort(), [agent, file].sort());
  assert.equal(s.transcript(agent)!.meta.agentId, 'a1b2c3');
  assert.equal(s.loading, false);
  const p = s.progress();
  assert.equal(p.files, 2);
  assert.equal(p.bytesDone, p.bytesTotal);
  const gen = s.generation;
  s.step(1e9);
  assert.equal(s.generation, gen, 'no new data: same generation');
  // Every project.
  s.setScope({ projects: null });
  s.step(1e9);
  assert.equal(s.transcripts().length, 3);
  // A small budget leaves work for the next steps.
  const s2 = new HealthScanner({ projectsDir: projects, projects: null, days: 7 });
  s2.step(10);
  assert.equal(s2.loading, true);
});

// ---------------------------------------------------------------- hooks

const HOOK_SETTINGS = `{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          { "type": "command", "command": "/x/check.sh --token abc123secret", "timeout": 5 }
        ]
      }
    ],
    "Stop": [
      { "hooks": [ { "type": "command", "command": "node", "args": ["/b/hook.mjs", "--api-key", "SECRET1"], "async": true } ] }
    ],
    "Notification": [
      { "hooks": [ { "type": "http", "url": "https://u:p@hooks.example.com/x?sig=1", "headers": { "Authorization": "Bearer zzz" } } ] }
    ]
  }
}
`;

test('readHookConfig: every source, with line numbers, redacted commands and header names only', () => {
  const config = tmp('hooks-config');
  const ws = tmp('hooks-ws');
  write(path.join(config, 'settings.json'), HOOK_SETTINGS);
  write(path.join(ws, '.claude', 'settings.json'), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo hi' }] }] } }, null, 2));
  write(path.join(ws, '.claude', 'settings.local.json'), '{ // not strict JSON\n "hooks": {} }');
  // An enabled plugin with hooks/hooks.json.
  const plugin = path.join(config, 'plugins', 'cache', 'mkt', 'tools', '1.0.0');
  write(path.join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'tools' }));
  write(path.join(plugin, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { PostToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: '${CLAUDE_PLUGIN_ROOT}/fmt.sh' }] }] } }));
  const settings = JSON.parse(HOOK_SETTINGS);
  write(path.join(config, 'settings.json'), JSON.stringify({ ...settings, enabledPlugins: { 'tools@mkt': true } }, null, 2));
  const managed = path.join(config, 'managed', 'managed-settings.json');
  write(path.join(config, 'managed', 'managed-settings.d', '10-extra.json'), JSON.stringify({ allowManagedHooksOnly: true }));
  assert.deepEqual(managedHookFiles([managed]), [managed, path.join(config, 'managed', 'managed-settings.d', '10-extra.json')]);

  const cfg = readHookConfig({ configDir: config, folders: [ws], workspaceRoot: ws, managedFiles: [managed], home: config });
  const v = cfg.view;
  assert.equal(v.managedOnly, true);
  assert.deepEqual(
    v.sources.map((s) => [s.source, s.exists, s.hooks, !!s.error]),
    [
      ['managed', false, 0, false],
      ['managed', true, 0, false],
      ['user', true, 3, false],
      ['project', true, 1, false],
      ['local', true, 0, true],
      ['plugin', true, 1, false],
    ],
  );
  const pre = v.hooks.find((h) => h.event === 'PreToolUse')!;
  assert.equal(pre.matcher, 'Bash');
  assert.equal(pre.timeout, 5);
  assert.equal(pre.source, 'user');
  assert.ok(pre.command!.includes(REDACTED) && !pre.command!.includes('abc123secret'));
  const userLines = fs.readFileSync(path.join(config, 'settings.json'), 'utf8').split('\n');
  let open = userLines.findIndex((l) => l.includes('/x/check.sh'));
  while (open > 0 && userLines[open].trim() !== '{') open--;
  assert.equal(pre.line, open + 1, 'the line where the hook object starts');
  const stop = v.hooks.find((h) => h.event === 'Stop')!;
  assert.deepEqual([stop.command, stop.args, stop.async], ['node', ['/b/hook.mjs', '--api-key', REDACTED], true]);
  const http = v.hooks.find((h) => h.event === 'Notification')!;
  assert.equal(http.url, `https://${REDACTED}@hooks.example.com/x?${REDACTED}`);
  assert.deepEqual(http.headerNames, ['Authorization']);
  const plug = v.hooks.find((h) => h.source === 'plugin')!;
  assert.deepEqual([plug.plugin, plug.event, plug.matcher], ['tools', 'PostToolUse', 'Edit']);
  const shown = JSON.stringify(v);
  for (const secret of ['abc123secret', 'SECRET1', 'zzz', 'u:p@', 'sig=1']) assert.ok(!shown.includes(secret), secret);
  // Ids are stable across reads.
  assert.deepEqual(readHookConfig({ configDir: config, folders: [ws], workspaceRoot: ws, managedFiles: [managed], home: config }).view.hooks.map((h) => h.id), v.hooks.map((h) => h.id));

  // Runs match by event and command (exec form: the command and its arguments; Stop ~ SubagentStop).
  assert.equal(matchRun({ event: 'PreToolUse', command: '/x/check.sh --token abc123secret' }, cfg.raw), pre.id);
  assert.equal(matchRun({ event: 'SubagentStop', command: 'node /b/hook.mjs --api-key SECRET1' }, cfg.raw), stop.id);
  assert.equal(matchRun({ event: 'PostToolUse', command: '/x/check.sh --token abc123secret' }, cfg.raw), undefined, 'another event');
  assert.equal(matchRun({ event: 'PreToolUse', command: undefined }, cfg.raw), undefined);
  const now = Date.now();
  const run = (p: Partial<Parameters<typeof matchRun>[0]> & { status?: 'ok' | 'failed'; at?: number; durationMs?: number; line?: number }) => ({
    event: 'PreToolUse',
    command: '/x/check.sh --token abc123secret',
    status: 'ok' as const,
    at: now - H,
    project: '-w',
    file: '/t.jsonl',
    line: 1,
    ...p,
  });
  const r = attachRuns(
    cfg,
    [run({ durationMs: 10 }), run({ status: 'failed', durationMs: 30, line: 2 }), run({ command: 'mystery.sh --password=hunter2', event: 'Stop', line: 3 }), run({ at: now - 1000 * H, line: 4 })],
    now - 100 * H,
  );
  const preRuns = r.hooks.find((h) => h.id === pre.id)!.runs!;
  assert.deepEqual([preRuns.count, preRuns.failures, preRuns.avgMs, preRuns.maxMs, preRuns.recent.length], [2, 1, 20, 30, 2]);
  assert.equal(r.unmatched.length, 1);
  assert.equal(r.unmatched[0].event, 'Stop');
  assert.ok(!r.unmatched[0].command.includes('hunter2'));
  assert.ok(/^u[0-9a-f]{12}$/.test(r.unmatched[0].key));
});

test('readHookConfig: disableAllHooks and a missing configuration', () => {
  const config = tmp('hooks-off');
  write(path.join(config, 'settings.json'), JSON.stringify({ disableAllHooks: true }));
  const cfg = readHookConfig({ configDir: config, folders: [], managedFiles: [], home: config });
  assert.equal(cfg.view.disabledBy, '~/settings.json');
  assert.equal(cfg.view.hooks.length, 0);
  const empty = readHookConfig({ configDir: path.join(config, 'none'), folders: [], managedFiles: [], home: config });
  assert.deepEqual(empty.view.sources.map((s) => s.exists), [false]);
});

// ---------------------------------------------------------------- MCP

test('claudeJsonPath follows Claude Code: ~/.claude.json, or inside a custom config folder', () => {
  assert.equal(claudeJsonPath('/h/.claude', '/h'), '/h/.claude.json');
  assert.equal(claudeJsonPath('/custom/cfg', '/h'), '/custom/cfg/.claude.json');
});

test('readMcpConfig: user, local, project and plugin servers, redacted, nothing else from ~/.claude.json', () => {
  const home = tmp('mcp-home');
  const config = path.join(home, '.claude');
  const ws = path.join(home, 'ws');
  const claudeJson = path.join(home, '.claude.json');
  write(
    claudeJson,
    JSON.stringify(
      {
        numStartups: 5,
        oauthAccount: { emailAddress: 'someone@example.com' },
        mcpServers: {
          alpha: { type: 'http', url: 'https://mcp.example.com/v1/A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7?key=K1', headers: { 'X-Api-Key': 'H1' } },
          beta: { command: 'npx', args: ['-y', 'pkg', '--token', 'T1'], env: { API_KEY: 'E1' } },
        },
        projects: { '/w/p': { allowedTools: ['Bash'], history: ['private prompt'], mcpServers: { gamma: { type: 'sse', url: 'https://g.example.com/sse' } } } },
      },
      null,
      2,
    ),
  );
  write(path.join(ws, '.mcp.json'), JSON.stringify({ mcpServers: { delta: { command: 'python3', args: ['server.py'] } } }));
  const plugin = path.join(config, 'plugins', 'cache', 'mkt', 'tools', '1.0.0');
  write(path.join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'tools' }));
  write(path.join(plugin, '.mcp.json'), JSON.stringify({ mcpServers: { search: { type: 'http', url: 'https://s.example.com/mcp' } } }));
  write(path.join(config, 'settings.json'), JSON.stringify({ enabledPlugins: { 'tools@mkt': true } }));
  const r = readMcpConfig({ configDir: config, folders: [ws], workspaceRoot: ws, managedFiles: [path.join(home, 'managed-mcp.json')], claudeJson, home });
  const by = new Map(r.entries.map((e) => [e.name, e]));
  assert.deepEqual([...by.keys()].sort(), ['alpha', 'beta', 'delta', 'gamma', 'plugin:tools:search']);
  assert.deepEqual([by.get('alpha')!.type, by.get('alpha')!.target, by.get('alpha')!.headerNames], ['http', `https://mcp.example.com/v1/${REDACTED}?${REDACTED}`, ['X-Api-Key']]);
  assert.deepEqual([by.get('beta')!.type, by.get('beta')!.target, by.get('beta')!.envNames], ['stdio', `npx -y pkg --token ${REDACTED}`, ['API_KEY']]);
  assert.deepEqual([by.get('gamma')!.ref.scope, by.get('gamma')!.ref.project], ['local', '/w/p']);
  assert.equal(by.get('delta')!.ref.scope, 'project');
  assert.equal(by.get('plugin:tools:search')!.ref.scope, 'plugin');
  const alphaLine = fs.readFileSync(claudeJson, 'utf8').split('\n').findIndex((l) => l.includes('"alpha"')) + 1;
  assert.equal(by.get('alpha')!.ref.line, alphaLine);
  const shown = JSON.stringify(r);
  for (const secret of ['someone@example.com', 'K1', 'H1', 'T1', 'E1', 'private prompt', 'numStartups']) assert.ok(!shown.includes(secret), secret);
  // ~/.claude.json is read again only when it changed.
  const again = readMcpConfig({ configDir: config, folders: [ws], workspaceRoot: ws, managedFiles: [], claudeJson, home }, { claudeJson: { key: r.claudeJsonKey, value: { ...r.claudeJson, user: [] } } });
  assert.ok(!again.entries.some((e) => e.name === 'alpha'), 'the cached value was used');
  assert.equal(describeServer('nope').type, '?');
  assert.equal(describeServer({ url: 'https://x.io/mcp' }).type, 'http');
});

test('mcpHealth: status, tools, calls, errors, sign-in needs and projects per server', () => {
  const now = Date.now();
  const entries = [
    { name: 'srv', type: 'http', target: 'https://s', ref: { scope: 'user' as const, file: '/c.json', display: '~/.claude.json' } },
    { name: 'gdrive', type: 'http', ref: { scope: 'user' as const, file: '/c.json', display: '~/.claude.json' } },
    { name: 'idle', type: 'stdio', ref: { scope: 'project' as const, file: '/w/.mcp.json', display: '.mcp.json' } },
  ];
  const rec = (p: Record<string, unknown>) => ({ project: '-w', sessionId: SID, file: '/t.jsonl', line: 1, at: now - H, cwd: '/w', ...p });
  const servers = mcpHealth({
    entries,
    records: [
      rec({ added: ['mcp__srv__a', 'mcp__srv__b', 'mcp__plugin_p_bad__t'], line: 1 }),
      rec({ removed: ['mcp__srv__b'], line: 2 }),
      rec({ failed: [{ name: 'plugin:p:bad', code: '409', error: 'nope' }], needsAuth: ['gdrive'], line: 3 }),
      rec({ added: ['mcp__srv__old'], at: now - 1000 * H, line: 4 }),
    ],
    calls: [
      { tool: 'mcp__srv__a', at: now - H, project: '-w' },
      { tool: 'mcp__srv__a', at: now - H, project: '-w' },
      { tool: 'mcp__srv__a', at: now - 1000 * H, project: '-w' },
    ],
    problems: [ev({ kind: 'mcp', cls: 'error', tool: 'mcp__srv__a', server: 'srv' })],
    needsAuthCache: new Map([['idle', now - 2 * H]]),
    since: now - 100 * H,
  });
  const by = new Map(servers.map((s) => [s.name, s]));
  const srv = by.get('srv')!;
  assert.deepEqual([srv.status, srv.tools, srv.calls, srv.callErrors, srv.configured, srv.lastConnectedSession], ['connected', 1, 2, 1, true, SID]);
  assert.deepEqual(srv.projects, ['/w']);
  const bad = by.get('plugin:p:bad')!;
  assert.deepEqual([bad.status, bad.configured, bad.lastError?.code, bad.lastError?.message], ['failed', false, '409', 'nope']);
  assert.ok(!by.has('plugin_p_bad'), 'tool names resolve to the server name the transcript gave');
  assert.equal(by.get('gdrive')!.status, 'needs-auth');
  assert.deepEqual(by.get('idle')!.needsAuth?.from, 'cache');
  assert.equal(servers[0].status, 'failed', 'failures first');
  assert.equal(statusOf(undefined, undefined, undefined, undefined), 'unknown');
  assert.equal(statusOf(10, 10), 'failed', 'a failure wins a tie');
  assert.equal(statusOf(20, 10), 'connected', 'connected again later');
});

test('readNeedsAuthCache reads names and times only', () => {
  const config = tmp('auth');
  write(path.join(config, 'mcp-needs-auth-cache.json'), JSON.stringify({ a: { timestamp: 5 }, b: {}, c: 'x' }));
  assert.deepEqual([...readNeedsAuthCache(config)], [['a', 5], ['b', undefined], ['c', undefined]]);
  assert.equal(readNeedsAuthCache(path.join(config, 'none')).size, 0);
});

// ---------------------------------------------------------------- allow rule edits

test('addAllowRules: new file, missing keys, appends, already present, conflicts', () => {
  const n = addAllowRules(null, ['Bash(git status:*)']);
  assert.deepEqual(JSON.parse(n.text), { permissions: { allow: ['Bash(git status:*)'] } });
  assert.deepEqual(n.added, ['Bash(git status:*)']);
  const base = '{\n  "model": "opus",\n  "env": { "A": "1" }\n}\n';
  const a = addAllowRules(base, ['Bash(git status:*)']);
  assert.deepEqual(JSON.parse(a.text), { model: 'opus', env: { A: '1' }, permissions: { allow: ['Bash(git status:*)'] } });
  assert.ok(a.text.startsWith('{\n  "model": "opus",\n  "env": { "A": "1" }'), 'the rest of the file is untouched');
  const withAllow = '{\n  "permissions": {\n    "allow": ["Bash(ls:*)"],\n    "deny": ["Bash(npm test:*)"]\n  }\n}\n';
  const b = addAllowRules(withAllow, ['Bash(git status:*)', 'Bash(ls:*)', 'Bash(npm test:*)']);
  assert.deepEqual(b.added, ['Bash(git status:*)', 'Bash(npm test:*)']);
  assert.deepEqual(b.present, ['Bash(ls:*)']);
  assert.deepEqual(b.conflicts, ['Bash(npm test:*)']);
  assert.deepEqual(JSON.parse(b.text).permissions.allow, ['Bash(ls:*)', 'Bash(git status:*)', 'Bash(npm test:*)']);
  assert.deepEqual(b.allowAfter, ['Bash(ls:*)', 'Bash(git status:*)', 'Bash(npm test:*)']);
  const same = addAllowRules(withAllow, ['Bash(ls:*)']);
  assert.deepEqual([same.added, same.text], [[], withAllow]);
  const noAllow = addAllowRules('{"permissions":{"deny":[]}}', ['WebSearch']);
  assert.deepEqual(JSON.parse(noAllow.text), { permissions: { deny: [], allow: ['WebSearch'] } });
  const mixed = addAllowRules('{"permissions": {"allow": [1, "Bash(ls:*)"]}}', ['WebSearch']);
  assert.deepEqual(JSON.parse(mixed.text).permissions.allow, [1, 'Bash(ls:*)', 'WebSearch']);
  const bom = addAllowRules('\uFEFF{}', ['WebSearch']);
  assert.ok(bom.text.startsWith('\uFEFF'));
  assert.deepEqual(JSON.parse(bom.text.slice(1)), { permissions: { allow: ['WebSearch'] } });
});

test('addAllowRules refuses what it cannot edit safely', () => {
  const refuse = (raw: string | null, rules = ['WebSearch']) => assert.throws(() => addAllowRules(raw, rules), SettingsError, String(raw));
  refuse('{ // comment\n}');
  refuse('{"a": 1,}');
  refuse('[]');
  refuse('"x"');
  refuse('{"permissions": [], "x": 1}');
  refuse('{"permissions": {"allow": "Bash"}}');
  refuse('{"permissions": {}, "permissions": {}}');
  refuse('{"permissions": {"allow": [], "allow": []}}');
  refuse('{}', []);
  refuse('{}', ['Bash(rm:*)']);
  refuse('{}', ['Bash(*)']);
  refuse('{}', ['Read(**)']);
});

test('planRuleEdit / applyRuleEdit: writes with a backup, refuses changed files and links out of the project', () => {
  const config = tmp('edit-config');
  const ws = tmp('edit-ws');
  const loc = settingsLocations(config, ws).find((l) => l.scope === 'local')!;
  const plan = planRuleEdit(loc, ['Bash(git status:*)']);
  assert.equal(plan.exists, false);
  assert.match(describeRuleEdit(loc, plan.edit, plan.exists), /New file: .*settings\.local\.json[\s\S]*\+ "Bash\(git status:\*\)"/);
  assert.deepEqual(applyRuleEdit(plan, config), { backup: undefined });
  assert.deepEqual(JSON.parse(fs.readFileSync(loc.file, 'utf8')), { permissions: { allow: ['Bash(git status:*)'] } });

  // An existing file: backed up first, then edited.
  const before = fs.readFileSync(loc.file, 'utf8');
  const plan2 = planRuleEdit(loc, ['Bash(npm test:*)']);
  const r = applyRuleEdit(plan2, config);
  assert.ok(r.backup && r.backup.startsWith(path.join(config, 'workflow-lens', 'backups')));
  assert.equal(fs.readFileSync(r.backup!, 'utf8'), before);
  assert.deepEqual(JSON.parse(fs.readFileSync(loc.file, 'utf8')).permissions.allow, ['Bash(git status:*)', 'Bash(npm test:*)']);

  // Changed after planning: nothing written.
  const plan3 = planRuleEdit(loc, ['WebSearch']);
  fs.writeFileSync(loc.file, '{"permissions": {"allow": []}}');
  assert.throws(() => applyRuleEdit(plan3, config), SettingsError);
  assert.equal(fs.readFileSync(loc.file, 'utf8'), '{"permissions": {"allow": []}}');

  // Not strict JSON: refused at planning.
  fs.writeFileSync(loc.file, '{ /* c */ }');
  assert.throws(() => planRuleEdit(loc, ['WebSearch']), SettingsError);

  // A project file that links outside the project: refused.
  const outside = path.join(tmp('edit-outside'), 'evil.json');
  fs.writeFileSync(outside, '{}');
  fs.rmSync(loc.file);
  fs.symlinkSync(outside, loc.file);
  assert.throws(() => planRuleEdit(loc, ['WebSearch']), SettingsError);
  assert.equal(fs.readFileSync(outside, 'utf8'), '{}');

  // User settings are edited in the config folder.
  const user = settingsLocations(config).find((l) => l.scope === 'user')!;
  applyRuleEdit(planRuleEdit(user, ['WebSearch']), config);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(config, 'settings.json'), 'utf8')), { permissions: { allow: ['WebSearch'] } });
});

// ---------------------------------------------------------------- messages and UI state

test('parseHealthAction / parseHealthViewRequest validate untrusted webview messages', () => {
  assert.deepEqual(parseHealthAction({ type: 'healthAction', action: 'openExample', id: 'eabcdef012345' }), { action: 'openExample', id: 'eabcdef012345' });
  assert.deepEqual(parseHealthAction({ action: 'allowRule', group: 'gabcdef012345', rules: ['Bash(*)'] }), { action: 'allowRule', group: 'gabcdef012345' }, 'extra fields are dropped');
  assert.deepEqual(parseHealthAction({ action: 'openMcpSource', id: 'mabcdef012345', index: 2 }), { action: 'openMcpSource', id: 'mabcdef012345', index: 2 });
  assert.deepEqual(parseHealthAction({ action: 'openSettings', scope: 'local' }), { action: 'openSettings', scope: 'local' });
  assert.deepEqual(parseHealthAction({ action: 'openDocs', doc: 'sandbox' }), { action: 'openDocs', doc: 'sandbox' });
  assert.deepEqual(parseHealthAction({ action: 'refresh' }), { action: 'refresh' });
  assert.deepEqual(parseHealthAction({ action: 'openHookScript', id: 'habcdef012345' }), { action: 'openHookScript', id: 'habcdef012345' });
  for (const bad of [
    null,
    'x',
    { action: 'openExample', id: '../../etc/passwd' },
    { action: 'openExample', id: 'E123' },
    { action: 'openHook' },
    { action: 'openMcpSource', id: 'mabcdef012345', index: -1 },
    { action: 'openMcpSource', id: 'mabcdef012345', index: 1.5 },
    { action: 'openSettings', scope: 'managed' },
    { action: 'openDocs', doc: 'https://evil.example' },
    { action: 'openDocs', doc: 'toString' },
    { action: 'openFile', path: '/etc/passwd' },
  ]) {
    assert.equal(parseHealthAction(bad), undefined, JSON.stringify(bad));
  }
  assert.deepEqual(parseHealthViewRequest({ visible: true, days: 30, allProjects: true }), { visible: true, days: 30, allProjects: true });
  assert.deepEqual(parseHealthViewRequest({ visible: true, days: 1e9, allProjects: 'yes' }), { visible: true, days: 90, allProjects: false });
  assert.deepEqual(parseHealthViewRequest({ visible: false }), { visible: false, days: 7, allProjects: false });
  assert.equal(parseHealthViewRequest({ days: 7 }), undefined);
  assert.equal(clampDays(-3), 1);
  assert.equal(clampDays(NaN), 7);
});

test('healthUiOf repairs persisted UI state; small helpers', () => {
  assert.deepEqual(healthUiOf(undefined), { tab: 'problems', days: 7, all: false });
  assert.deepEqual(healthUiOf({ tab: 'mcp', days: 30, all: true, problem: 'gabcdef012345', hook: '<script>', server: 5 }), { tab: 'mcp', days: 30, all: true, problem: 'gabcdef012345', hook: null, server: null });
  assert.equal(healthUiOf({ tab: 'nope' }).tab, 'problems');
  assert.deepEqual(splitMcpTool('mcp__plugin_a_b__do_it'), { server: 'plugin_a_b', tool: 'do_it' });
  assert.equal(splitMcpTool('Bash'), undefined);
  assert.equal(splitMcpTool('mcp__x'), undefined);
  assert.equal(mcpToolPrefixName('plugin:cbpf-portal:cbpf-portal'), 'plugin_cbpf-portal_cbpf-portal');
  assert.equal(healthBadgeCount(null), 0);
  assert.equal(healthBadgeCount({ totals: { last24h: 4 } } as HealthView), 4);
});

test('buildHealthView joins transcripts and configuration: hook fixes open the hook, MCP servers by scope', () => {
  const { projects } = fixture();
  const config = tmp('view-config');
  const ws = tmp('view-ws');
  write(path.join(config, 'settings.json'), HOOK_SETTINGS);
  const hookConfig = readHookConfig({ configDir: config, folders: [ws], workspaceRoot: ws, managedFiles: [], home: config });
  const scanner = new HealthScanner({ projectsDir: projects, projects: ['-w-proj'], days: 7 });
  scanner.step(1e9);
  const ref = (scope: 'user' | 'local', project?: string) => ({ scope, file: '/h/.claude.json', display: '~/.claude.json', project });
  const mcpEntries = [
    { name: 'srv', type: 'http', ref: ref('user') },
    { name: 'mine', type: 'http', ref: ref('local', ws) },
    { name: 'theirs', type: 'http', ref: ref('local', '/elsewhere') },
  ];
  const input = { scanner, days: 7, allProjects: false, hookConfig, mcpEntries, mcpSources: [], needsAuth: new Map(), workspace: true, folders: [ws] };
  const { view, agg } = buildHealthView(input);
  assert.equal(view.totals.occurrences, 6);
  assert.equal(view.progress.loading, false);
  const pre = view.hooks.hooks.find((h) => h.event === 'PreToolUse')!;
  const hookGroup = view.problems.find((g) => g.kind === 'hook' && g.cls === 'exit 1')!;
  assert.deepEqual(hookGroup.fix, { kind: 'hook', event: 'PreToolUse', hookId: pre.id });
  assert.equal(pre.runs?.failures, 1);
  assert.ok(view.hooks.unmatched.some((u) => u.command === 'notify.sh'));
  assert.ok(agg.members.get(hookGroup.id)!.length === 1);
  const names = view.mcp.servers.map((s) => s.name).sort();
  assert.deepEqual(names, ['gdrive', 'mine', 'plugin:p:bad', 'srv']);
  assert.ok(buildHealthView({ ...input, allProjects: true }).view.mcp.servers.some((s) => s.name === 'theirs'));
  // Nothing secret reaches the view.
  const shown = JSON.stringify(view);
  for (const secret of ['abc123secret', 'token=abc']) assert.ok(!shown.includes(secret), secret);
});

test('readTranscript stays linear on huge lines full of tool calls (request copies are skipped)', () => {
  const projects = tmp('huge');
  const file = path.join(projects, '-p', `${SID}.jsonl`);
  const blocks = Array.from({ length: 20000 }, (_, i) => ({ type: 'tool_use', id: `toolu_${i}`, name: 'Bash', input: { command: 'ls' } }));
  write(file, line({ type: 'api-request-blob', data: { messages: [{ content: blocks }], is_error: true } }) + result('toolu_5', 'Exit code 1\nreal error'));
  const t = new TranscriptState(file, { project: '-p', sessionId: SID });
  const t0 = Date.now();
  readTranscript(t, { left: 1e9 });
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
  assert.equal(t.problems.length, 1);
  assert.equal(t.problems[0].line, 2);
  assert.equal(t.problems[0].tool, undefined, 'calls inside request copies are not indexed');
  assert.equal(t.uses.size, 0);
});

test('hookScript finds the script file a hook runs (never a binary, never through PATH)', () => {
  const dir = tmp('script');
  const sh = path.join(dir, 'check.sh');
  const noext = path.join(dir, 'tool');
  const bin = path.join(dir, 'bin');
  write(sh, 'echo hi\n');
  write(noext, '#!/bin/sh\necho hi\n');
  write(bin, '\u0000\u0001binary');
  const env = { home: dir, projectDir: dir, pluginRoot: dir };
  assert.equal(hookScript(`${sh} --x`, undefined, env), sh);
  assert.equal(hookScript('bash "$CLAUDE_PROJECT_DIR/check.sh"', undefined, env), sh);
  assert.equal(hookScript('${CLAUDE_PLUGIN_ROOT}/tool arg', undefined, env), noext);
  assert.equal(hookScript('~/check.sh', undefined, env), sh);
  assert.equal(hookScript('node', [sh], env), sh);
  assert.equal(hookScript(`if [ -x x ]; then exec '${bin}' --flag; fi`, undefined, env), undefined, 'a binary is not a script');
  assert.equal(hookScript('check.sh', undefined, env), undefined, 'relative names are not looked up');
  assert.equal(hookScript('$OTHER/check.sh', undefined, env), undefined);
  assert.equal(hookScript(undefined, undefined, env), undefined);
});
