# Workflow Lens

A VS Code extension to monitor, inspect and manage Claude Code **workflows**, the multi-agent background runs started by Claude's Workflow tool.

- **Workflows view (activity bar):** runs, then phases, then agents, with live status, elapsed time and progress. Right-click a run for Stop / Resume / Restart, Open script, journal or folder.
- **Status bar:** a live count of running workflows and agents, plus notifications when a run completes, fails, stops or goes quiet.
- **Dashboard:**
  - a filterable run list
  - a run header with stats (elapsed, agents, tool calls, output and total tokens)
  - an agent timeline grouped by phase, with live bars and cached-agent markers
  - logs and the final result (markdown or JSON)
- **Agent inspector:**
  - a live activity feed, with tool calls expandable to their input and output
  - the prompt
  - the output, or the latest message while the agent is still working
  - files changed (click to open)
  - images the agent looked at, such as shader renders, as thumbnails
  - a token breakdown
- **Management:** Stop / Resume / Restart through the hook bridge (see `bridge/README.md`), falling back to a prefilled Claude chat.

It reads Claude Code's local files under `~/.claude/projects/<project>/`. Those formats are internal and can change between Claude Code versions; the parser is defensive and degrades gracefully.

## Develop

```sh
npm install
npm run build          # dist/extension.js + dist/webview.js
npm run watch
npm test               # node:test: parsers, status inference, bridge validation
npm run preview:fixture -- <project-dir>  # that project's real runs → preview/fixture.json for preview/index.html
npm run wf -- --project <project-dir>   # terminal view of a project's runs (-w watch, -v actions, --all)
npm run package        # → workflow-lens.vsix
code --install-extension workflow-lens.vsix
```

Visual checks: `preview/index.html` renders the real webview bundle with fixture data and VS Code theme variables. Serve the repo root over HTTP (for example `python3 -m http.server`) and open `/preview/index.html`; query parameters such as `?run=<name>&agent=<label>&itab=output&theme=light` pick the view.

## Settings

| Setting | Default | |
|---|---|---|
| `workflowLens.showAllProjects` | false | Show runs from every project |
| `workflowLens.stallMinutes` | 30 | Minutes of total silence before a run is flagged as quiet |
| `workflowLens.historyDays` | 7 | Hide finished runs older than this |
| `workflowLens.bridgeTimeoutSeconds` | 6 | How long to wait for the bridge before falling back to the chat |
| `workflowLens.notifications` | true | Toasts on completion, failure, stop or stall |
| `workflowLens.claudeProjectsDir` | `~/.claude/projects` | Override the data location |
