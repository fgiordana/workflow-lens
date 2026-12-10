# Workflow Lens

A VS Code extension to monitor, inspect and manage Claude Code **workflows**, the multi-agent background runs started by Claude's Workflow tool, together with the **background tasks** and **agents** Claude runs outside workflows, and the **subagents** (agent definitions) and **skills** available to it.

- **Workflows view (activity bar):** runs, then phases, then agents, with live status, elapsed time, progress and estimated cost. Right-click a run for Stop / Resume / Restart, Open script, journal or folder.
- **Background Tasks view:** shell commands Claude started with `run_in_background` and Monitor watches, with status, exit code, elapsed time and the agent that started them. Click one to open it in the dashboard; the inline button opens its output file.
- **Agents view:** agents Claude started with the Agent tool that are not part of a workflow (background, foreground and forked), with their type, status, duration and estimated cost. Agents they started in turn are nested under them. Click one to inspect it; the inline button opens its transcript.
- **Subagents view:** every agent type Claude can delegate to: project (`.claude/agents/`), user (`~/.claude/agents/`), enabled plugins, and the built-ins. Each shows its model, its tools, which definition wins when names collide, and how often that type ran recently and what it cost. Use **+** to create a project or user subagent, the pencil to edit one (plugin files open read-only), and the bin to delete one (moved to the trash).
- **Skills view:** every skill Claude can load: project (`.claude/skills/`), user (`~/.claude/skills/`), enabled plugins, and the ones the last session listed without a folder here. Each shows which skill wins when names collide, how often it was loaded recently (by Claude or by you), and the approximate tokens and cost of loading it; unused skills say so. Use **+** to create a project or user skill, the pencil to edit its `SKILL.md` (plugin skills open read-only), and the bin to delete one (the whole folder goes to the trash).
- **Status bar:** a live count of running workflows, agents and background tasks (the tooltip lists the ones outside workflows and the estimated cost of active work), plus notifications when a run completes, fails, stops or goes quiet (once per change; a run that keeps going quiet and waking up is reported at most every 30 minutes; a run that is still being read is not reported, so loading or reloading older runs shows no notifications). Statuses that change with time alone, such as a run going quiet, update within a few seconds. Each view's badge shows how many of its items are running.
- **Dashboard**, with a Workflows / Tasks / Agents / Subagents / Skills switcher. Drag the sidebar's right edge to resize it (or focus it and use Left / Right, Shift for bigger steps, Home / End); double-click resets it. The width is remembered. When the sidebar is narrow, the tabs you are not on show only their icon:
  - a filterable run list
  - a run header with stats (elapsed, agents, tool calls, output and total tokens, estimated cost)
  - an agent timeline grouped by phase, with live bars, cached-agent markers and a cost per agent
  - logs and the final result (markdown or JSON)
- **Agent inspector:**
  - a live activity feed, with tool calls expandable to their input and output; a skill Claude loaded is its own entry (*Skill loaded: name*, its arguments and the approximate size of what it loaded)
  - the skills the agent loaded, each a link to the skill in the Skills section (the timeline rows, the Agents list and the run header show them too)
  - the prompt
  - the output, or the latest message while the agent is still working
  - files changed (click to open)
  - images the agent looked at, such as shader renders, as thumbnails
  - a token and cost breakdown, per category and per model
  - a **Requests** tab: one row per API call (time, model, effort and thinking, input / cache read / cache write / output tokens, estimated cost, time taken, stop reason, `querySource`, flags such as *cache miss* or *max_tokens*), with a summary (calls, tokens, cost, cache hit rate, models). Expand a call for its settings (betas, max tokens, context-management edits, cache breakpoints), the messages it **added** to the previous call (tool results, user text, the previous response), its system prompt and tool definitions when the transcript has them, and the full response (text, thinking, tool calls with their input). See [API requests](#api-requests-the-requests-tab).
- **Background task panel:** the command, status and exit code, and a **Details** list: which agent launched it (a link to that agent's activity, or the main conversation), the tool call (Bash or Monitor, with its id), the working directory recorded with that call, and its timing. The stats show the output size and its growth rate, and when the file was last written; a running task whose output has been silent for a minute is flagged *quiet*. Then:
  - **Output:** a live tail (ANSI colours and terminal redraws stripped). **Full output** loads more than the tail, 256 KB further back with each **Load earlier**, up to 8 MB (a note says when that cap is reached and how to read the rest); it renders the colours (SGR only: 16, 256 and truecolor foreground and background, bold, dim, italic, underline; everything else is dropped, and the text is always escaped, never inserted as HTML), searches the loaded text (case-insensitive, Enter / Shift+Enter for next / previous, match count), has a **wrap lines** toggle, and **Copy output** copies the plain text.
  - **Follow in terminal** (also **Workflow Lens: Follow Task Output in Terminal**, in a task's context menu and the command palette) opens a read-only VS Code terminal that streams the output file as it grows, with its colours. It starts with the last 64 KB (or from the beginning, with **Follow from start**), follows a file that is truncated or replaced, and stops when the task has ended and the file stops growing. Input is ignored; Ctrl+C or closing the terminal ends it. Only colour sequences reach the terminal: cursor movement, titles, hyperlinks and clipboard writes in the output are dropped. The file is the validated output file (opened without following symbolic links); nothing is run in a shell.
  - **Monitor events:** the events Claude was notified about, with their time, oldest first (the newest 200 are kept; a note says how many older ones were dropped). The text is shown as text.
  - Open output and Copy command.
- **Subagents section:** a table of all definitions, and for each one its description, tools, other frontmatter settings, system prompt, usage, estimated cost by model and the recent agents of that type. It has New, Edit and Delete buttons. Click an agent's type in the inspector to jump to its definition.
- **Skills section:** a table of all skills, and for each one its description, source, other frontmatter keys, the `SKILL.md` body, the files in its folder (names only, the first 200), how often Claude and you loaded it and when last, the approximate tokens and cost of those loads, and which sessions, workflow agents and agents used it (click one to open it). It has New, Edit, Reveal folder and Delete buttons. Type `unused` in the filter to list the skills nobody loaded.
- **Sessions overview** (Agents and Tasks sections, when nothing is selected): each recent session with its workflow, agent and task counts, what is active, and the estimated cost of the main conversation and of the session in total.
- **Text display:** prompts, outputs and results render as markdown, but HTML in them is shown as text, so XML-style prompt tags (`<context>`) and types such as `Promise<void>` appear as written. Links to absolute file paths open the file when it is in the workspace or is one the agent touched; web and other links are plain text, with the address in their tooltip.
- **Keyboard and screen readers:** the sidebar lists move with the arrow keys, Home / End and Page Up / Down, and keep the selected item in view; tab strips move with Left / Right; timeline rows, activity entries, prompt sections, JSON nodes, files and images are buttons (Enter or Space) that announce whether they are expanded or selected; Esc closes the inspector or the current selection. Status dots and icons have text labels. The activity feed and task output follow new lines until you scroll up (or clear **follow**), and follow again once you scroll back to the end; an expanded activity entry stays open as older entries scroll out of the window. An agent whose details cannot be loaded shows "Agent not found" instead of a spinner (at once when there is no such agent, otherwise after 8 seconds without an answer).
- **Management:** Stop / Resume / Restart through the hook bridge: signed requests go to the run's own project folder; Stop to the Claude session that started the run, Resume and Restart to that session or, when it is known to be closed, to any open session of the project. Without a working bridge, or when no hook answers in time, the request opens in a prefilled Claude chat instead. Stop of a run whose session is closed is refused, since that run cannot be running.
- **Hook bridge setup:** **Workflow Lens: Install Hook Bridge…** (also behind the dashboard's bridge badge and the status bar tooltip) copies the bridge scripts to `~/.claude/workflow-lens/bridge/` and adds its two hooks to this project's `.claude/settings.local.json` or to your user settings, after a confirmation that lists every change. Settings files are edited in place, with a backup; files that are not valid JSON are refused. The shared `.claude/settings.json` is only changed when you choose it. The badge shows whether the bridge is installed, outdated (Update bridge), broken (with the reason) or off, and notes an extra entry that cannot run while another one works. **Uninstall Hook Bridge…** removes only its entries. See `bridge/README.md`.

### Where the data comes from

It reads Claude Code's local files:

- session transcripts and their `subagents/` folders under `~/.claude/projects/<project>/`, for runs, agents and background tasks;
- `~/.claude/sessions/<pid>.json`, only to learn which sessions are still open (session id, process id and status). A file whose process id now belongs to another user (a reused pid after a crash or reboot) only counts if it was written since the last boot and in the last 24 hours;
- a task's output file, at the path recorded in the transcript, when you open that task. Only a regular file named `<session>/tasks/<task>.output` is read, symbolic links are not followed, and the tail shows only the last `workflowLens.taskOutputTailKB` (Full output pages further back, to 8 MB; Follow in terminal streams it);
- subagent definitions: `<workspace>/.claude/agents/**/*.md`, `~/.claude/agents/*.md`, and the `agents/` folder of each plugin enabled in `enabledPlugins` (user `settings.json`, then the project's `.claude/settings.json` and `.claude/settings.local.json`). Plugins are located through `~/.claude/plugins/installed_plugins.json`, the plugin cache or the marketplace checkout. All of these are only read;
- skills: `<workspace>/.claude/skills/<name>/SKILL.md`, `~/.claude/skills/<name>/SKILL.md`, and the `skills/` folder (plus the `skills` paths of its `plugin.json`) of each enabled plugin, found the same way. Only `SKILL.md` is read; the other files of a skill folder are listed by name, without following symbolic links. All of these are only read.

`~/.claude` stands for Claude Code's config folder: `$CLAUDE_CONFIG_DIR` when that is set, else `~/.claude`; `workflowLens.claudeProjectsDir` moves it (its parent folder is used).

The extension writes nothing under `~/.claude` except in two cases. The hook bridge uses `~/.claude/workflow-lens/` (its key and claims from the first Stop / Resume / Restart; the installed scripts and settings backups when you install it), and installing or uninstalling it for all projects edits your user `settings.json` after a confirmation. And it writes when you ask it to create or delete a user subagent or a user skill. Creating a subagent writes one new file; creating a skill makes one new folder with a `SKILL.md` in it (neither ever overwrites). Deleting a subagent moves its file to the trash, after a confirmation and a check that it is a regular `.md` file inside the agents folder; deleting a skill moves its whole folder to the trash, after the checks in [Skills](#skills). If the trash is not available, nothing is deleted.

Those formats are internal and can change between Claude Code versions; the parser is defensive and degrades gracefully. What the extension knows about them (the folders and file names, the project folder name, the run, session and agent ids, and how a run's journal reads) is defined once, in `bridge/claude-layout.mjs`, which the hook bridge and `npm run wf` use too, so all three find the same runs and agree on them. Folders under a project that are not named like a session id (such as `memory/`) are not sessions. Workflow scripts are never run: their `meta` literal is read by a small tokenizer that takes linear time on any input.

Everything is read progressively, so the extension never blocks VS Code for long: each slice reads at most 8 MB, shared by the journals, final files and transcripts (journals and final files first, then the most recently written transcripts), and the next slice follows a few milliseconds later. On a 1.3 GB project, slices take about 40–60 ms and everything is in after about 2 seconds; a run or session still being read shows *loading…* and its totals are partial until then. A run also shows it while the transcripts of agents its workflow agents started are being read. The views update as soon as loading ends. Claude Code's copies of the API requests in the transcripts, about half of their size, are skipped. Prompts, results and logs are kept up to 1–2 million characters each, and anything longer is cut with a "truncated" marker. A transcript that cannot be read (permissions, a lock) is retried at the normal poll interval and does not keep the extension busy. Sessions follow the same project scope (`showAllProjects`) and history window (`historyDays`) as runs; the most recent `maxSessions` of them are tracked, open sessions first.

### API requests (the Requests tab)

Claude Code's transcripts hold a copy of each API request, which the extension skips for speed (the `api-request-blob` copies are about half of a long transcript). They are read **only while an agent's Requests tab is open**: the host reads that agent's transcript on demand (the last 128 MB of it, in 8 MB steps, a few milliseconds apart), keeps the newest 400 calls (the list pages 25 at a time, newest first, with **Show older**; a note says when older calls are only in the summary or when the file was read from its middle), and drops everything when you leave the tab. Nothing is added to the normal refresh path. A transcript read costs roughly what reading it costs once (about 1.4 GB of agent transcripts took 2 seconds in total on the author's machine).

What the records contain, as far as the extension can tell (an internal format that may change between Claude Code versions):

- `api-request`: the call's settings (model, betas, max tokens, thinking, context management, effort), where cache breakpoints were placed, a `shapeHash`, and the **message list as a delta**: the first `keep` messages of the previous request's list (or of the request named by `base`) plus a `tail` of hashes for the messages it added. The full message list is therefore not stored per call.
- `api-request-blob`: the body of a tail message the transcript has no other record of (injected context, system reminders, a typed prompt), written once. The other tail messages are the previous response and the tool results that answered it; they are the ordinary assistant and user records of the transcript, and are matched to the tail in order. The hash scheme is not known, so the match is by order and tool-call ids, and **only when the counts agree**: otherwise the message is shown as unresolved, with the reason, rather than guessed. (Over 11,000 calls of real transcripts, tool results matched the right tool calls every time; the only unresolved ones were calls made after the history was rewritten, which re-send old messages whose bodies are not stored again.)
- `api-request-shape`: the **system prompt and tool definitions**, once per distinct shape. Calls show them through their `shapeHash` (a fold in the call's details); when that record is not in the part of the transcript read, the view says so.
- Responses are the assistant records (`requestRef` names their request): usage, model, stop reason, content. A response is the records that share one message id; its time is from the request to the last of them. A call without any response record (aborted, retried) says so. Cost per call uses the same prices and per-message pricing as the agent totals.

Everything shown comes from the transcript, so it is untrusted text: it is rendered as markdown with HTML shown as text, or as plain preformatted text, and long strings are cut with a marker.

### Task and agent status

Claude Code does not record every outcome, so some statuses are inferred.

A workflow run is **Completed**, **Failed** or **Stopped** when Claude Code's final state file describes its latest launch. Otherwise it is **Running** while any of its agents (or the agents they started) has been active within `stallMinutes`, **Quiet** (stalled) after that, and **Unknown** after 6 hours of silence. While the session running the workflow is open, an agent waiting on a tool may stay silent longer without the run being flagged: up to the command's declared timeout for `Bash` (2 minutes when it sets none, at most 10), indefinitely for a `run_in_background` launch whose result is late, and as long as a child agent it started is itself active.

A run can be launched several times: a Resume (after a Stop, a failure or a crash) runs the script again, replays the results it already has (**Cached**) and runs the other agents again. Launches are recognised from the launch records in the session transcripts, the final state file, the journal's `launched` lines, and pauses in the agents' activity (an agent that starts after the whole run was silent for 5 minutes, or that re-runs an agent which never finished after 1 minute of silence). The run's elapsed time counts from its latest launch. An agent that ran more than once (it failed or died, and a later launch ran it again) is costed for every attempt. Agents an earlier launch left unfinished, failed or stopped, and that the latest launch did not run again (because their prompt changed, or it has not reached them yet), are kept apart as superseded: they are not counted in the run's progress, but their tokens and cost are in its totals.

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

### Subagents

Claude Code loads subagents from several places. When two have the same name, the first of **project > user > plugin > built-in** wins, and so does the first file within one folder. The others are marked *shadowed* and are not used. Plugin subagents are named `<plugin>:<name>`.

The built-in types, and the agent types of managed plugins that have no files on disk, come from the agent listing Claude Code recorded in the workspace's most recent session. A type that the listing names but that has no file is marked *no file*: with a plugin prefix (or listed as a built-in plugin type) it is shown under Plugins; without one it goes to **Listed by the last session**: a file removed or renamed after that session loaded it, or an agent from managed settings, the `--agents` flag or the SDK. A subagent you delete from the extension is not brought back by that stale listing. Without a session, a default list of built-ins is shown.

A definition is flagged *invalid* when its frontmatter cannot be read or lacks `name` or `description`; Claude Code may skip such a file. The frontmatter reader handles the YAML that definitions use: scalars, quoted and block strings, lists and comments. Nested settings such as `hooks` are shown as "(nested settings)". **Usage** counts the agents of each type, outside workflows or nested under workflow agents, in the tracked sessions (`historyDays`, `maxSessions`), and sums their estimated cost.

**New subagent** asks for the scope, a name (lowercase letters, digits and hyphens), a one-line description, which Claude reads to decide when to delegate, and a model (`inherit`, `sonnet`, `opus` or `haiku`). It then opens a template where you write the system prompt. It warns when the new name shadows, or would be shadowed by, another definition. Running Claude Code sessions usually pick up new and deleted definitions on their own; otherwise they do in the next session. **Delete** always acts on the file of the row you clicked, even when several files share a name, and the confirmation shows that file's full path.

### Skills

A skill is a folder with a `SKILL.md`: markdown with YAML frontmatter (`name`, `description` and optional keys such as `allowed-tools` or `argument-hint`), and any scripts, references or templates next to it. Claude Code loads skills from **project** (`.claude/skills/`), **user** (`~/.claude/skills/`) and **plugin** folders; when two have the same name, the first of **project > user > plugin** wins and the others are marked *shadowed*. Plugin skills are named `<plugin>:<name>`, so they only collide with each other. A skill's name is its folder name; a frontmatter `name` that differs is shown next to it and matches too.

The skills Claude Code offered come from the `skill_listing` records of the workspace's most recent session (a new listing replaces the old one, later ones add skills). A listed skill without a folder here is shown under its plugin when it has a plugin prefix (a managed plugin, or one not enabled in the settings read here), and otherwise under **Listed by the last session**: skills bundled with Claude Code, from managed settings, or a folder removed or renamed since. A skill folder that the listing does not name is marked *not listed*. A skill is flagged *invalid* when its `SKILL.md` has no readable frontmatter or no `description` (Claude reads the description to decide when to load it).

**Usage** is read from the transcripts the extension already tracks (`historyDays`, `maxSessions`): the main conversations, the agents outside workflows and the workflow agents (and the agents they started). Claude loading a skill is a `Skill` tool call; you loading one is a `/name` command (built-in commands such as `/model` look the same, so only names of known skills count); a skill Claude Code attaches to your prompt by itself counts as *with your prompt*. Failed `Skill` calls are counted apart. The size of what each load put into the context is approximated as its characters / 4 (labelled `~`), and its cost at the uncached input price of the model that loaded it, counted once per load (later turns read it from the cache). Usage goes to the skill that wins its name, never to a shadowed one.

**New skill** asks for the scope, a name (lowercase letters, digits and hyphens: one folder name, never a path) and a one-line description. It creates `<scope>/skills/<name>/SKILL.md` from a template (the folder is created exclusively, so an existing folder of that name is refused and nothing is overwritten), opens it, and warns when the new name shadows, or would be shadowed by, another skill. **Edit** opens `SKILL.md`; plugin skills open read-only, and skills without a folder here cannot be opened, revealed or deleted. **Delete** looks the skill up again by its id, refuses a folder that is a symbolic link or whose `SKILL.md` is one, and checks that the folder's real path is directly inside the real skills folder of its scope. The confirmation shows the full folder path and how many files it holds; the whole folder then goes to the trash (symbolic links inside it are moved as links, their targets are not touched), and if the trash is not available nothing is deleted.

## Cost estimates

Costs are **estimates at Anthropic API list prices**, computed from the token usage that Claude Code records for every model response: input, cache reads, 5-minute and 1-hour cache writes, output (thinking included) and web searches. They are not your subscription, invoice or negotiated rates, and Bedrock / Vertex pricing and batch discounts are not modelled. They do account for:

- each response's own model, so an agent that switches models is costed correctly
- Claude Haiku 5.5's higher rates for prompts over 100K tokens
- fast mode (`speed: "fast"`) on the models that offer it
- the 1.1× premium for US-only inference (`inference_geo: "us"`)

A run's cost is everything it spent, in every launch: each agent's attempts (an agent re-run after a failure or by a resume counts every time it ran), the superseded agents of earlier launches, and the agents they started; the main session's own conversation is not included. Each agent outside a workflow shows its own cost, and agents it started show theirs. A session's total, in the Sessions overview, is its main conversation plus every workflow run and agent it started, each counted once. Built-in prices (USD per million tokens) live in `src/shared/pricing.ts`, with the date they were checked. Tokens from models without a known price are left out and the amount gets a `+` suffix, for example `$1.20+`; add the missing prices with `workflowLens.pricing`:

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
npm test               # node:test: ANSI rendering, output paging, terminal following, Monitor events, API requests, parsers, script meta, progressive loading, status inference, background tasks, pricing, subagent definitions, skills, bridge validation, bridge installer, the shared layout, npm run wf, package.json and message consistency
npm run preview:fixture -- <project-dir>  # that project's real runs → preview/fixture.json for preview/index.html
npm run wf -- --project <project-dir>   # terminal view of a project's runs, with the extension's statuses and costs (-w watch, -v actions, --all, --days <n>, --stall <min>, <filter>)
npm run package        # → workflow-lens.vsix
code --install-extension workflow-lens.vsix
```

Visual checks: `preview/index.html` renders the real webview bundle with fixture data and VS Code theme variables. Serve the repo root over HTTP (for example `python3 -m http.server`) and open `/preview/index.html`; query parameters such as `?run=<name>&agent=<label>&itab=tokens&theme=light&cost=off` pick the view, and `&bridge=off|outdated|broken` the bridge badge. `?section=tasks` or `?section=agents` opens the Tasks or Agents section on the Sessions overview, and `?task=<id or description>` or `?sagent=<agent id or label>` selects a background task or an agent outside a workflow. `?section=defs` opens the Subagents table and `?def=<name>` selects a subagent; `?section=skills` opens the Skills table and `?skill=<name>` selects a skill.

Terminal view: `npm run wf` (or `node <workflow-lens>/scripts/wf.mjs` from a project folder) runs the extension's own data layer, so each run's status, launches, attempts and estimated cost are the ones the dashboard shows; completed, failed and stopped runs are settled by Claude Code's final state file. It lists the runs of the folder given with `--project` (default: the folder it is run from) that were active in the last 24 hours; `--all` or `--days <n>` include older ones, and a `<filter>` on the name or run id looks at any age. The Claude config folder is `$CLAUDE_CONFIG_DIR`, else `~/.claude`. With `--watch` it reads only what was appended since the last refresh and redraws when something changes.

## Settings

| Setting | Default | |
|---|---|---|
| `workflowLens.showAllProjects` | false | Show runs from every project |
| `workflowLens.stallMinutes` | 10 | Minutes of total silence before a run is flagged as quiet (longer while an agent waits on a slow command, see [Task and agent status](#task-and-agent-status)) |
| `workflowLens.historyDays` | 7 | Hide runs and sessions with no activity for this many days; they are also dropped from memory as they age past it in a long-lived window (open sessions stay) |
| `workflowLens.maxSessions` | 40 | How many recent sessions to track for background tasks, agents outside workflows and session costs |
| `workflowLens.taskOutputTailKB` | 64 | How much of the end of a task's output file the dashboard shows, in KB |
| `workflowLens.bridgeTimeoutSeconds` | 6 | How long to wait for the bridge before falling back to the chat (2–60). Requests expire 5 s after this |
| `workflowLens.notifications` | true | Toasts on completion, failure, stop or stall |
| `workflowLens.claudeProjectsDir` | `$CLAUDE_CONFIG_DIR/projects`, else `~/.claude/projects` | Override the data location; its parent is used as the Claude config folder (user subagents and skills, open sessions, plugins). User or remote settings only: a workspace's `.vscode/settings.json` cannot set it |
| `workflowLens.showCost` | true | Show estimated costs (API list prices) |
| `workflowLens.pricing` | `{}` | Override or add model prices for the estimate, USD per million tokens (see [Cost estimates](#cost-estimates)) |

Changing a setting never re-reads what is already loaded unless it has to: `pricing` re-prices in place, `stallMinutes` recomputes the statuses, `historyDays` and `maxSessions` read only the runs and sessions they newly include (and drop the others), and `notifications`, `showCost`, `taskOutputTailKB` and the bridge settings only refresh the views. Only `claudeProjectsDir` and `showAllProjects` reload from disk.
