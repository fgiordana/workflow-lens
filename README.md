# Workflow Lens

A VS Code extension to monitor, inspect and manage Claude Code **workflows**, the multi-agent background runs started by Claude's Workflow tool, together with the **background tasks** and **agents** Claude runs outside workflows.

- **Workflows view (activity bar):** runs, then phases, then agents, with live status, elapsed time, progress and estimated cost. Right-click a run for Stop / Resume / Restart, Open script, journal or folder.
- **Background Tasks view:** shell commands Claude started with `run_in_background` and Monitor watches, with status, exit code, elapsed time and the agent that started them. Click one to open it in the dashboard; the inline button opens its output file.
- **Agents view:** agents Claude started with the Agent tool that are not part of a workflow (background, foreground and forked), with their type, status, duration and estimated cost. Agents they started in turn are nested under them. Click one to inspect it; the inline button opens its transcript.
- **Status bar:** a live count of running workflows, agents and background tasks (the tooltip lists the ones outside workflows and the estimated cost of active work), plus notifications when a run completes, fails, stops or goes quiet. Each view's badge shows how many of its items are running.
- **Dashboard**, with a Workflows / Tasks / Agents switcher:
  - a filterable run list
  - a run header with stats (elapsed, agents, tool calls, output and total tokens, estimated cost)
  - an agent timeline grouped by phase, with live bars, cached-agent markers and a cost per agent
  - logs and the final result (markdown or JSON)
- **Agent inspector:**
  - a live activity feed, with tool calls expandable to their input and output
  - the prompt
  - the output, or the latest message while the agent is still working
  - files changed (click to open)
  - images the agent looked at, such as shader renders, as thumbnails
  - a token and cost breakdown, per category and per model
- **Background task panel:** the command, status and exit code, the agent or session that started it, the latest Monitor event, and a live tail of its output (ANSI colours and terminal redraws stripped), with Open output and Copy command buttons.
- **Sessions overview** (Agents and Tasks sections, when nothing is selected): each recent session with its workflow, agent and task counts, what is active, and the estimated cost of the main conversation and of the session in total.
- **Management:** Stop / Resume / Restart through the hook bridge (see `bridge/README.md`), falling back to a prefilled Claude chat.

### Where the data comes from

It reads Claude Code's local files:

- session transcripts and their `subagents/` folders under `~/.claude/projects/<project>/`, for runs, agents and background tasks;
- `~/.claude/sessions/<pid>.json`, only to learn which sessions are still open (session id, process id and status). A file whose process id now belongs to another user (a reused pid after a crash or reboot) only counts if it was written since the last boot and in the last 24 hours;
- a task's output file, at the path recorded in the transcript, when you open that task. Only a regular file named `<session>/tasks/<task>.output` is read, symbolic links are not followed, and only the last `workflowLens.taskOutputTailKB` are shown;

`~/.claude` stands for Claude Code's config folder: `$CLAUDE_CONFIG_DIR` when that is set, else `~/.claude`; `workflowLens.claudeProjectsDir` moves it (its parent folder is used).

The extension writes nothing under `~/.claude`.

Those formats are internal and can change between Claude Code versions; the parser is defensive and degrades gracefully. Large transcripts are read progressively (at most 16 MB per refresh), so a session with a long history can take a few seconds to fill in after the extension starts. A transcript that cannot be read (permissions, a lock) is retried at the normal poll interval and does not keep the extension busy. Sessions follow the same project scope (`showAllProjects`) and history window (`historyDays`) as runs; the most recent `maxSessions` of them are tracked, open sessions first.

### Task and agent status

Claude Code does not record every outcome, so some statuses are inferred.

| Background task | Meaning |
|---|---|
| Running | The session is still open and the task has not reported back |
| Completed / Failed | Claude was told the outcome. A shell command that completed with a non-zero exit code counts as failed |
| Killed | Claude Code reported it killed, or Claude stopped it (TaskStop or KillShell) and the stop succeeded |
| Stopped | Claude Code reported it stopped, or it was left behind when its session ended |
| Expired | A Monitor whose timeout has passed |
| Unknown | The session has ended and no outcome was recorded |

An agent outside a workflow is **Done** or **Failed** when it reported back, its metadata says it finished, or Claude received its result; **Stopped** when it was interrupted. Without any of those, it takes the outcome of the agent that started it if that one has ended. Otherwise it is **Running** while its session is open and it has been active in the last 6 hours, and **Stopped** after that. Agents started inside a workflow belong to that run; when the run itself is not tracked (older than `historyDays`), they are left out with it rather than listed as agents outside workflows.

A background command is recognised from the structured result of a `Bash` call (`backgroundTaskId`), or, for a call made with `run_in_background` whose result has no structured part, from Claude Code's launch message at the start of the result. Tool output that merely quotes that message (a `grep` over transcripts, an agent's report) is never taken for a launch.

## Cost estimates

Costs are **estimates at Anthropic API list prices**, computed from the token usage that Claude Code records for every model response: input, cache reads, 5-minute and 1-hour cache writes, output (thinking included) and web searches. They are not your subscription, invoice or negotiated rates, and Bedrock / Vertex pricing and batch discounts are not modelled. They do account for:

- each response's own model, so an agent that switches models is costed correctly
- Claude Haiku 5.5's higher rates for prompts over 100K tokens
- fast mode (`speed: "fast"`) on the models that offer it
- the 1.1× premium for US-only inference (`inference_geo: "us"`)

A run's cost is the sum of its agents' costs, including agents they started; the main session's own conversation is not included. Each agent outside a workflow shows its own cost, and agents it started show theirs. A session's total, in the Sessions overview, is its main conversation plus every workflow run and agent it started, each counted once. Built-in prices (USD per million tokens) live in `src/shared/pricing.ts`, with the date they were checked. Tokens from models without a known price are left out and the amount gets a `+` suffix, for example `$1.20+`; add the missing prices with `workflowLens.pricing`:

```jsonc
"workflowLens.pricing": {
  "claude-opus-5-5": { "output": 22 },                          // the other rates keep their defaults
  "my-gateway-model": { "input": 3, "output": 15, "cacheRead": 0.3 }, // cache writes derive from input
  "claude-haiku-4-5": null                                        // treat as unpriced
}
```

Fields are `input`, `output`, `cacheRead`, `cacheWrite5m` and `cacheWrite1h`. A model without built-in prices needs `input` and `output`. Cache rates you leave out derive from `input` (0.1× read, 1.25× 5-minute write, 2× 1-hour write) when the entry sets `input`, and otherwise keep their defaults. Invalid entries are ignored with a warning. Model ids are matched exactly after removing provider decorations (`[1m]`, `us.anthropic.`, `@date`, `-YYYYMMDD`, `-v1:0`). Set `workflowLens.showCost` to false to hide every cost figure.

## Develop

```sh
npm install
npm run build          # dist/extension.js + dist/webview.js
npm run watch
npm test               # node:test: parsers, status inference, background tasks, pricing, bridge validation
npm run preview:fixture -- <project-dir>  # that project's real runs → preview/fixture.json for preview/index.html
npm run wf -- --project <project-dir>   # terminal view of a project's runs (-w watch, -v actions, --all)
npm run package        # → workflow-lens.vsix
code --install-extension workflow-lens.vsix
```

Visual checks: `preview/index.html` renders the real webview bundle with fixture data and VS Code theme variables. Serve the repo root over HTTP (for example `python3 -m http.server`) and open `/preview/index.html`; query parameters such as `?run=<name>&agent=<label>&itab=tokens&theme=light&cost=off` pick the view. `?section=tasks` or `?section=agents` opens the Tasks or Agents section on the Sessions overview, and `?task=<id or description>` or `?sagent=<agent id or label>` selects a background task or an agent outside a workflow.

## Settings

| Setting | Default | |
|---|---|---|
| `workflowLens.showAllProjects` | false | Show runs from every project |
| `workflowLens.stallMinutes` | 10 | Minutes of total silence before a run is flagged as quiet |
| `workflowLens.historyDays` | 7 | Hide finished runs older than this |
| `workflowLens.maxSessions` | 40 | How many recent sessions to track for background tasks, agents outside workflows and session costs |
| `workflowLens.taskOutputTailKB` | 64 | How much of the end of a task's output file the dashboard shows, in KB |
| `workflowLens.bridgeTimeoutSeconds` | 6 | How long to wait for the bridge before falling back to the chat |
| `workflowLens.notifications` | true | Toasts on completion, failure, stop or stall |
| `workflowLens.claudeProjectsDir` | `$CLAUDE_CONFIG_DIR/projects`, else `~/.claude/projects` | Override the data location; its parent is used as the Claude config folder (open sessions). User or remote settings only: a workspace's `.vscode/settings.json` cannot set it |
| `workflowLens.showCost` | true | Show estimated costs (API list prices) |
| `workflowLens.pricing` | `{}` | Override or add model prices for the estimate, USD per million tokens (see [Cost estimates](#cost-estimates)) |
