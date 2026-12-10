# Workflow Lens hook bridge

Claude Code has no external API for controlling workflows. Workflows run inside the Claude session, and only Claude can stop (`TaskStop`) or relaunch (`Workflow`) them. The bridge lets the extension ask Claude to do that, in one click, even while Claude is idle.

```
extension ──append──▶ <project>/.workflow-requests.jsonl
                         │  FileChanged hook (async + asyncRewake)
                         ▼
               bridge/hook.mjs ──validate──▶ .claude/workflow-control/acks.jsonl  ("delivered" / "rejected")
                         │  exit 2 + fixed-template stderr  → wakes Claude
                         ▼
               Claude performs the action ──▶ bridge/ack.mjs <id> done|failed  → acks.jsonl
```

If no `delivered` ack arrives within `workflowLens.bridgeTimeoutSeconds` (default 6 s), the extension falls back to opening the Claude chat with the request prefilled and copied to the clipboard.

## Install

1. Merge `settings.snippet.json` into `<project>/.claude/settings.json`, or `settings.local.json` to keep it out of git, replacing `/ABSOLUTE/PATH/TO/workflow-lens` with where this repo lives (the hooks run the scripts from here; they find the project from the hook payload and `CLAUDE_PROJECT_DIR`). If `node` isn't on the PATH Claude Code runs hooks with, replace `"node"` with an absolute path such as `/usr/local/bin/node`.
2. Append `CLAUDE-SECTION.md` to the project's `CLAUDE.md` (replace `<workflow-lens>` with the same path), so Claude knows how to handle requests.
3. Add `.workflow-requests.jsonl` and `.claude/workflow-control/` to `.gitignore`.

The `FileChanged` matcher registers `.workflow-requests.jsonl` as a literal file in the session's working directory, the project root. It works in sessions that were already running when the hook was added, as long as Claude Code reloads its settings (it watches them). Restart the session if requests time out.

Uninstall: remove the `FileChanged` entry. The extension detects that the bridge is gone and shows "Bridge off".

## Security model

- **Same OS user only.** Only processes that can write the project folder can send requests.
- **Requests can only stop, resume or restart a workflow run of this project.** `sessionId` names the session that started the run, which may be an earlier session (see [Runs from earlier sessions](#runs-from-earlier-sessions)); it does not have to equal the hook's `session_id`. When several sessions of the project are live, the first to claim a request handles it and the others ignore it.
- **Strict validation:**
  - `id` must be a UUID, `action` one of the enum values, and `runId` must match `^wf_[a-z0-9-]{6,40}$`.
  - The request must be under 10 minutes old.
  - An optional `taskId`, the run's background task id, must match `^w[a-z0-9]{6,20}$`, otherwise it is dropped. When present, the STOP instruction names it.
  - `scriptPath` must be absolute and normalized, use only safe characters, sit directly inside `~/.claude/projects/<project>/<session>/workflows/scripts/`, end with `-<runId>.js`, and exist.
- **No free text reaches Claude.** The stderr message is a fixed template filled only with validated values and a workflow name reduced to `[A-Za-z0-9_.-]`, at most 64 characters.
- **Each request is delivered at most once.** A per-session state file records processed IDs.
- **Any hook error exits 1,** a non-blocking error, so Claude is never woken with an unvalidated message.

## Test manually

```sh
npm test        # simulated hook payloads: valid, stale, foreign paths, injection, other session…
```

For an end-to-end check, click **Stop** in the dashboard on a run that is already stopped. Claude should wake up, report that the run is already stopped, and acknowledge it.

## Interrupted-run reminder (SessionStart)

`interrupted.mjs` runs when a session starts or resumes. It lists runs of this project that have unfinished agents and no activity for 10+ minutes (override with `WORKFLOW_LENS_IDLE_MINUTES`), and not ones you stopped on purpose. Claude then tells you and asks whether to resume them. It never resumes anything on its own.

## Runs from earlier sessions

After a restart into a new session, requests for runs started in an earlier session of the same project are accepted. The script must still sit in that run's own session folder under `~/.claude/projects/<project>/`. When several sessions are live, a request is claimed atomically (`.claude/workflow-control/claims/<id>`) so only one acts. Whether `resumeFromRunId` finds the earlier session's saved results from a brand-new session depends on Claude Code; resuming a session with `claude --resume` keeps the same session ID and works.
