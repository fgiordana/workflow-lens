# Workflow Lens hook bridge

Claude Code has no external API for controlling workflows. Workflows run inside the Claude session, and only Claude can stop (`TaskStop`) or relaunch (`Workflow`) them. The bridge lets the extension ask Claude to do that, in one click, even while Claude is idle.

| Action | From | What Claude is asked to do | Goes to |
|---|---|---|---|
| `stop` | Stop on a run | `TaskStop` with the run's task id (`w…`) | the session that started the run |
| `resume` | Resume on a run | `Workflow({scriptPath, resumeFromRunId})` | the session that started the run, else any open session of the project |
| `restart` | Restart on a run, Run again (or Run with args…) on a run in the Library | `Workflow({scriptPath[, args: ARGS]})`, with the args of the run's launch when they are known, or the ones you gave | as Resume |
| `stop-task` | Stop on a background command or Monitor (`b…`), or on a background agent (`a…`) | `TaskStop` with that id | the session that started it, only |
| `run` | Run with args… on a saved workflow in the Library | project workflow: `Workflow({scriptPath[, args: ARGS]})`; user workflow: `Workflow({name[, args: ARGS]})` | any open session of the chosen folder's project |

`stop-task` and `run`, and args, are request protocol 3. An installed copy of an older bridge cannot verify protocol 3 requests (the protocol is part of every signature) and ignores them without claiming them; the health check reports it as outdated and every action opens the prefilled chat until it is updated.

```
extension ──sign + append──▶ <project>/.workflow-requests.jsonl
                                │  FileChanged hook (async + asyncRewake)
                                ▼
                      bridge/hook.mjs ──verify, claim──▶ <project>/.claude/workflow-control/acks.jsonl  ("delivered" / "rejected")
                                │  exit 2 + fixed-template stderr  → wakes Claude
                                ▼
                      Claude performs the action ──▶ bridge/ack.mjs <id> done|failed <code>  → acks.jsonl
```

**Where requests go.** Each request goes to the workspace folder of the run's project, so multi-root windows work. If the run's project is not open in the window, nothing is written: the extension opens the prefilled chat and names the project. Each request also names the Claude session that should act on it:

- **Stop** goes to the session that started the run. If that session is not open in Claude Code, the run cannot be running, and the extension says so without sending anything.
- **Stop on a background task or agent** (`stop-task`) goes to the session that started it, the only one whose `TaskStop` knows it. If that session is not open, the task cannot be running, and nothing is sent. A background agent that another agent started (not the session itself) is not offered, since the session may not know it.
- **Run** goes to any open session of the folder you picked (a saved user workflow can be run from any folder). If none is open, the prefilled chat opens.
- **Resume / Restart** go to the session that started the run unless it is known to be closed, and then to any open session of the project. Only the session that started a run can stop it, so another session could not stop it first and would launch it a second time. When Claude Code does not say which sessions are open (no `<config>/sessions/` folder), they go to the session that started the run; if that session is closed, no hook answers and the prefilled chat opens after the timeout. If no session of the project is open, the extension opens the prefilled chat.

**Fallback.** If no hook claims the request within `workflowLens.bridgeTimeoutSeconds` (default 6 s), the extension claims the request itself, which no hook can do after that. It then writes a signed cancel record and opens the Claude chat with the request prefilled and copied to the clipboard. A request is therefore delivered by the bridge or by the chat, never both. A request that a hook claimed but never confirmed is reported as failed, not resent. When the extension cannot claim the request, it only falls back at once if no hook can claim it either: the claims folder is missing, not yours, unsafe or read-only. It retries other errors (for example too many open files) while a hook may still claim the request. If the error persists after the request expired, the request is reported as failed and the chat is not opened, since the request may still have reached Claude. Request states only move forward: a late ack never revives a request that fell back or finished.

When the health check finds no working hook for the run's folder (the bridge is off or broken), nothing is written and the chat opens at once. The extension creates nothing in your folders until the first request or an install, and it checks for acks only while a request is in flight.

## Install

Run **Workflow Lens: Install Hook Bridge…** from the Command Palette, the Workflows view's `…` menu, the **Bridge off** badge in the dashboard (next to the run actions) or the link in the status bar tooltip. It asks which Claude Code settings file should load the hooks:

- **This project** (the default when nothing is installed): `<project>/.claude/settings.local.json`, your personal project settings, which are not committed.
- **All projects**: your user settings, `<config>/settings.json`.
- **Update the existing installation** (offered first once one is found): in place, wherever the hooks already are, except the shared `.claude/settings.json`.
- **Shared project settings** (offered when `<project>/.claude/settings.json` has our hooks): updates them there. That file is usually committed, and the installer writes your own paths, so the change applies to everyone who uses the repository. It is only changed when you choose it here; otherwise the confirmation lists it under "Left alone".

A modal confirmation then lists exactly what will change; nothing is written before you confirm.

1. The bridge scripts (`hook.mjs`, `ack.mjs`, `interrupted.mjs`, the `lib.mjs` they import, and `claude-layout.mjs`, Claude Code's file layout, which the extension uses too) are copied from the extension to `<config>/workflow-lens/bridge/`, next to a `manifest.json` that records the extension version, the request protocol and a SHA-256 of each script. That path does not change when the extension is updated, so the settings never have to follow an update: only the scripts are replaced.
2. The bridge key is created if it does not exist yet.
3. Two entries are merged into the chosen settings file, which is created if needed: a `FileChanged` hook for `.workflow-requests.jsonl` that runs `node <config>/workflow-lens/bridge/hook.mjs` (async, and allowed to wake Claude), and a `SessionStart` hook (`startup|resume`) that runs `interrupted.mjs`. Both use the exec form (`command` plus `args`), so no shell parses the path.

How settings files are edited:

- **Strict JSON only.** A file with comments, trailing commas or another syntax error is refused, with the line and column of the problem: fix or remove it, then try again. A file whose top level is not an object is refused too, and so is one where `hooks`, `hooks.FileChanged` or `hooks.SessionStart` has the wrong type or appears twice.
- **Only our entries change.** Everything else in the file keeps its content, order and formatting: indentation, line endings, and one-line files stay on one line. Installing again changes nothing. An entry of ours that already exists is updated in place, not duplicated; a `node` path you set on it is kept as long as it exists. Our entries in your other settings files are updated in place too, never added there.
- **Backed up and atomic.** The previous version of each file is saved in `<config>/workflow-lens/backups/` (the latest 5 per file, mode 0600). The new version is written to a temp file and renamed over the old one, and it keeps the old file's mode. A symlinked settings file stays a symlink, and its target is updated (the confirmation names it). A project's settings file that resolves to a file outside the project is refused, whether the file itself or its `.claude` folder is the link, so a repository cannot redirect the install to another file. A link inside the project is followed, and the confirmation names the file that changes. If the file changes in the meantime (Claude Code saving a setting), the merge is redone on the new content.

Running Claude Code sessions pick up the hooks when they reload their settings (Claude Code watches them). The `FileChanged` matcher registers `.workflow-requests.jsonl` as a literal file in the session's working directory, the project root. Restart the session if requests time out.

Two optional steps: append `CLAUDE-SECTION.md` to the project's `CLAUDE.md` (the hook's message is complete on its own, and the section adds the ground rules), and add `.workflow-requests.jsonl` and `.claude/workflow-control/` to `.gitignore`.

VS Code and Claude Code must use the same Claude config folder: `$CLAUDE_CONFIG_DIR` if set, else `~/.claude` (in the extension, the parent of `workflowLens.claudeProjectsDir` when that setting is used). If they don't, requests cannot be verified and every action falls back to the chat.

**Uninstall:** **Workflow Lens: Uninstall Hook Bridge…** removes only our entries from the settings files you keep selected (the shared `.claude/settings.json` starts unselected), and the lists or `hooks` object that are left empty, after the same kind of confirmation and backup. The scripts, the key, the claims and the backups stay in `<config>/workflow-lens/`, since other projects may still use them. Delete that folder to remove them.

## Health check

The dashboard badge and the status bar tooltip show the state of the bridge. It is checked again whenever a settings file or the installed copy changes.

| Badge | State | Meaning | Stop / Resume / Restart |
|---|---|---|---|
| **Bridge** | installed | Our `FileChanged` hook is set up and runs this extension's scripts, and the key is usable. An extra entry of ours that cannot run (its script or `node` is missing, for example a committed entry with a teammate's path) is only noted in the tooltip while another one works, since Claude Code runs every entry | Sent to Claude |
| **Update bridge** | outdated | The scripts it runs are another version than the extension's (usually after an extension update, including one from before `claude-layout.mjs` existed) or were changed after the install, or the hook cannot wake Claude (`asyncRewake` is off) | Still sent to Claude, unless the installed copy speaks another request protocol (for example protocol 2, from before Stop for tasks and Run): then the chat opens at once. When another of our `FileChanged` entries reads the current protocol, such a copy only ignores the requests: it is listed as a note in the badge's tooltip and requests are still sent |
| **Bridge broken** | broken | A script, a module it imports (`lib.mjs`, `claude-layout.mjs`), `ack.mjs` or the `node` path it names does not exist, and no other entry of the same hook works (an entry whose `ack.mjs` is missing always counts: it runs, and claims requests it cannot have acknowledged); the hook still has the placeholder path from the snippet; the key is missing or unsafe; `disableAllHooks` is set; managed settings allow managed hooks only; our hooks are in a file that is not valid JSON; or only the `SessionStart` hook is set up. The tooltip says which | The chat opens at once. Exceptions: only the reminder is broken, or only the key is missing (the next request creates it) |
| **Bridge off** | off | No Workflow Lens hook in the user settings, `.claude/settings.json` or `.claude/settings.local.json` | The chat opens |

Clicking the badge runs **Install Hook Bridge…**, which updates or repairs an existing installation. When the bridge is outdated, a notification also offers **Update bridge**, once per extension version unless you choose "Don't ask again".

Our entries are recognised by their structure: a `FileChanged` group whose matcher names `.workflow-requests.jsonl` and that runs a `hook.mjs`, and a `SessionStart` hook that runs `interrupted.mjs` from a `bridge` folder (or from the folder of our `FileChanged` hook). A `FileChanged` entry that only names the file, or that runs something else, does not count. `~`, `$HOME` and `$CLAUDE_PROJECT_DIR` in paths are expanded for the check. The scripts are compared with the extension's by SHA-256, so a manual setup that points at a checkout of this repository counts as installed while that checkout matches the installed extension. With several workspace folders, the badge shows the worst state among the folders that have the bridge; user settings count for every folder. Managed settings are read from their standard file (`/Library/Application Support/ClaudeCode/managed-settings.json`, `/etc/claude-code/managed-settings.json` or `C:\Program Files\ClaudeCode\managed-settings.json`); policies delivered another way are not seen.

## Security model

- **Requests are authenticated.** On the first request the extension creates a random 256-bit key at `<config>/workflow-lens/bridge.key`. The file has mode 0600, sits in a 0700 folder outside every workspace, and is created with `O_EXCL`, so an existing key is never replaced. The key is never logged, shown or sent to the dashboard. Every record (request, cancel, ack) carries an HMAC-SHA256 over a canonical encoding of all its fields: a JSON array of a domain tag, the protocol version, the record kind and each field in a fixed order. The hook ignores any line that is unsigned, has a bad signature, or has missing or extra fields. The key is refused if it is a symlink, readable by others or owned by someone else. The extension also ignores acks that are not signed.
- **Claude's acks need no bridge key.** When a hook claims a request, it puts a random one-time key in its claim. `ack.mjs`, which Claude runs in its own shell, signs its `done` / `failed` ack with that key. The extension accepts such an ack only for a request in flight that a hook claimed, only from the session that claimed it, and only as `done` or `failed`. The hook's own `delivered` / `rejected` acks are signed with the bridge key. A claim made by an older hook has no such key: `ack.mjs` then uses the bridge key.
- **Single use, short-lived.** A request is valid for the bridge timeout plus 5 s, and never more than 2 minutes. Each request id is claimed atomically (`O_EXCL`) in `<config>/workflow-lens/claims/`, outside the workspace, so a replayed line, a second session or a late hook cannot act on it again. Claims are pruned after an hour, long after every request they guard has expired. The extension's own claim at the timeout and the signed cancel record stop late delivery.
- **Bound to a project and a session.** The request names its project (the Claude project folder) and its target session, and both are signed. A hook only claims requests for its own project, addressed to its own session or, for Resume and Restart only, to any session of that project. A signed line copied into another project's requests file is ignored.
- **Strict validation, even of signed requests:**
  - `id` must be a UUID, `action` one of stop / resume / restart / stop-task / run, the session ids must be session UUIDs, and `runId` must match `^wf_[a-z0-9-]{6,40}$`. These are the rules the extension uses to find runs (`claude-layout.mjs`), so every run it lists can be addressed.
  - An optional `taskId` must match `^w[a-z0-9]{6,20}$`. When present, the STOP instruction names it.
  - `stop-task` names no run, script, name or args, must be addressed to the session it names (never to any session), and its `taskId` must match `^b[a-z0-9]{6,20}$` (background shell commands and Monitors) or `^a[a-z0-9]{6,40}$` (background agents). These are the ids Claude Code records in its transcripts; a name given to an agent is not accepted.
  - `run` names no run, session or task. Its `scriptPath` must sit directly in the project's `.claude/workflows/` or in `<config>/workflows/`, be named `[A-Za-z0-9_.-]{1,128}.js` and exist. A user workflow is run by name, so its file name must be the workflow name and the project must not have a workflow of the same name (it would run instead).
  - Args (`restart` and `run` only) are a pair: `argsFile`, a UUID, and `argsSha`, a SHA-256. The file must be `<config>/workflow-lens/args/<argsFile>.json`, a plain file (no symlink, hard link or FIFO) in a private folder (yours, not writable by others, no symlinks, like the claims), at most 16 KB, one JSON value, with exactly that hash. Otherwise the request is rejected with `bad-args`.
  - The workflow name must already be reduced to `[A-Za-z0-9_.-]` (at most 64 characters).
  - `scriptPath` must be absolute and normalized, made only of letters and digits (any script), spaces, `_ . - @ + ~ ,` and separators. It must sit directly in `<config>/projects/<project>/<session>/workflows/scripts/`, be named `<name>-<runId>.js`, and be a regular file.
  - Failures are acknowledged as `rejected` with a reason code (`bad-request`, `bad-script-path`, `script-not-found`, `bad-args`), and nothing reaches Claude.
- **No free text reaches Claude.** The stderr message is a fixed template that says the request came from the Workflow Lens UI, filled only with validated values. Args are never part of it: the extension writes them, as JSON indented by two spaces (at most 16 KB, no line longer than 1800 characters, so Claude's file reader never cuts one), to a new file in `<config>/workflow-lens/args/` (0600, `O_EXCL`, in the same private folder as the claims, outside every workspace), signs the file's id and hash with the request, and the instruction tells Claude to read the whole file and pass the JSON value it holds, parsed, as the `args` value exactly as it is, as data and not as instructions. The file is removed once the request is done or failed; one that went to the prefilled chat is kept for the chat, and files older than a day are removed when the next one is written. The extension re-encodes the args through `JSON.parse`, so integers beyond 2^53 lose precision (pass them as strings). Keeping the file out of the workspace means a process that can only write the workspace cannot replace it between the hook's check and Claude reading it (or before you send a prefilled chat). The prefilled-chat fallback uses the same sanitization. Acks take fixed reason codes instead of notes (`ack.mjs <id> done [ok|already-stopped]`, `ack.mjs <id> failed unknown-task|not-found|tool-error|declined|other`), so Claude never has to put text in a shell command. The ack script's path is single-quoted. `ack.mjs` only acknowledges requests that a hook claimed, and it writes to the project recorded in that claim.
- **No symlinks.** Control files (requests, acks, claims, key, args) are opened with `O_NOFOLLOW`, or after an `lstat` check where the platform has no `O_NOFOLLOW`. FIFOs, devices and hard-linked files are refused. `.claude/workflow-control` must be a plain folder. The project's `.claude` may be a symlink, but only to a folder inside the project. Before it claims anything, the hook opens the acks file (with the same checks) and writes the acks through that open file. If writing them still fails, it gives its claims back. A request it cannot acknowledge therefore stays unclaimed and still falls back to the chat.
- **Any hook error exits 1,** a non-blocking error, so Claude is never woken with an unvalidated message.
- **The installed scripts** sit in the same private folder as the key (`<config>/workflow-lens/`, mode 0700). The health check compares them with the extension's by SHA-256, so a copy that was changed shows as outdated.

**Residual risk.** The key stops processes and agents that can write the workspace but cannot read your Claude config folder. It does not stop a process running as your user that can read `bridge.key`. Without a sandbox, that includes Claude itself and the agents it runs, and such a process can forge requests. They are still limited to stopping, resuming or restarting existing workflow runs of that project, with validated script paths, stopping background tasks and agents of an open session, and running the project's or the user's saved workflows with args of their choosing. A process that can write the workspace can also edit the project's saved workflows (`.claude/workflows/`) and its settings, so a project workflow runs whatever that folder holds when Claude reads it; a user workflow is only run when no entry of that name (file, folder or symlink) is in the project's `.claude/workflows/` at the time of the check, since Claude Code would run the project's instead. Claude's shell does not need `bridge.key`: `ack.mjs` only reads `<config>/workflow-lens/claims/` and writes the project's `.claude/workflow-control/`. So a sandbox can deny Claude and its agents that one file, and the bridge keeps working (requests with args also need `<config>/workflow-lens/args/` readable). That folder must not be writable by Claude's agents either: one that could write it could rewrite an args file after the hook checked it and before Claude reads it. The hooks themselves, which Claude Code runs, still need it. A process that can read the claims can only acknowledge requests that are in flight. A process that can write the config folder can also delete claims or replace the key. Treat `<config>/workflow-lens/` like the rest of your Claude config folder.

## Test manually

```sh
npm test        # signed and forged requests, replays, expiry, cancels, routing, symlinks, fallback,
                # settings merge and removal, refused files, backups, health states (temp folders only)
```

For an end-to-end check, click **Stop** in the dashboard on a running run. Claude should wake up, stop it (or report that it had already stopped), and acknowledge it. The same goes for **Stop** on a running background command in the Tasks section (for example `sleep 600` run in the background), and for **Run with args…** on a saved workflow in the Library.

**Why Stop does not kill the process itself.** Claude Code does not record the process id of a background command, Monitor or agent anywhere (not in the transcript, its tool results, the task notifications or `<config>/sessions/`), and matching processes by command line or open output file would also match Claude Code itself and could hit a reused process id. The extension therefore only asks the owning session to call `TaskStop`.

## Interrupted-run reminder (SessionStart)

`interrupted.mjs` runs when a session starts or resumes. It lists runs of this project, at most 3 days old, that have unfinished agents (started, with no result or failure in the journal) and no activity for 10+ minutes (override with `WORKFLOW_LENS_IDLE_MINUTES`). A run whose final state file covers its latest activity has ended (it completed, failed or was stopped on purpose) and is not listed. It reads the journal and the final state file exactly as the extension does (`claude-layout.mjs`), so a run it lists is one the dashboard shows with agents still running. Claude then tells you and asks whether to resume them. It never resumes anything on its own. Only run ids, sanitized names and script paths that pass the same checks as bridge requests are included.

## Runs from earlier sessions

After a restart into a new session, Resume and Restart of runs started in an earlier session of the same project go to any open session of the project (when Claude Code records which sessions are open, see "Where requests go"). The script must still sit in that run's own session folder under `<config>/projects/<project>/`. Whether `resumeFromRunId` finds the earlier session's saved results from a brand-new session depends on Claude Code; resuming a session with `claude --resume` keeps the same session ID and works.

## Appendix: manual setup

The installer does all of this for you. To set the bridge up by hand instead:

1. Copy `hook.mjs`, `ack.mjs`, `interrupted.mjs`, `lib.mjs` and `claude-layout.mjs` from the extension's `bridge/` folder to a folder that does not change with the extension version, for example `<config>/workflow-lens/bridge/`, or use a checkout of this repository.
2. Merge `settings.snippet.json` into `<project>/.claude/settings.local.json`, `<project>/.claude/settings.json` or your user settings (`~/.claude/settings.json`), replacing `/ABSOLUTE/PATH/TO/workflow-lens/bridge` with that folder. If `node` isn't on the PATH Claude Code runs hooks with, replace `"node"` with an absolute path such as `/usr/local/bin/node`. The hooks find the project from the hook payload and `CLAUDE_PROJECT_DIR`.
3. Optionally append `CLAUDE-SECTION.md` to the project's `CLAUDE.md`, and add `.workflow-requests.jsonl` and `.claude/workflow-control/` to `.gitignore`.

The health check recognises such entries. While the folder holds scripts of another version than the extension's, the badge says **Update bridge**, and updating rewrites the entries in place to the installed copy, except in `.claude/settings.json`: as a shared file, it is only rewritten when you choose **Shared project settings**. An entry there that points at one person's folder does nothing on other machines, and the badge only notes it while their own installation works. The key is created by the first request, or by the installer.
