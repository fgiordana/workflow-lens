# Workflow Lens

A VS Code extension to monitor, inspect and manage Claude Code **workflows**, the multi-agent background runs started by Claude's Workflow tool.

- **Workflows view (activity bar):** runs, then phases, then agents, with live status, elapsed time, progress and estimated cost. Right-click a run for Stop / Resume / Restart, Open script, journal or folder.
- **Status bar:** a live count of running workflows and agents (the tooltip shows the estimated cost of active work), plus notifications when a run completes, fails, stops or goes quiet.
- **Dashboard:**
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
- **Management:** Stop / Resume / Restart through the hook bridge (see `bridge/README.md`), falling back to a prefilled Claude chat.

It reads Claude Code's local files under `~/.claude/projects/<project>/`. Those formats are internal and can change between Claude Code versions; the parser is defensive and degrades gracefully.

## Cost estimates

Costs are **estimates at Anthropic API list prices**, computed from the token usage that Claude Code records for every model response: input, cache reads, 5-minute and 1-hour cache writes, output (thinking included) and web searches. They are not your subscription, invoice or negotiated rates, and Bedrock / Vertex pricing and batch discounts are not modelled. They do account for:

- each response's own model, so an agent that switches models is costed correctly
- Claude Haiku 5.5's higher rates for prompts over 100K tokens
- fast mode (`speed: "fast"`) on the models that offer it
- the 1.1× premium for US-only inference (`inference_geo: "us"`)

A run's cost is the sum of its agents' costs; the main session's own conversation is not included. Built-in prices (USD per million tokens) live in `src/shared/pricing.ts`, with the date they were checked. Tokens from models without a known price are left out and the amount gets a `+` suffix, for example `$1.20+`; add the missing prices with `workflowLens.pricing`:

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
npm test               # node:test: parsers, status inference, pricing, bridge validation
npm run preview:fixture -- <project-dir>  # that project's real runs → preview/fixture.json for preview/index.html
npm run wf -- --project <project-dir>   # terminal view of a project's runs (-w watch, -v actions, --all)
npm run package        # → workflow-lens.vsix
code --install-extension workflow-lens.vsix
```

Visual checks: `preview/index.html` renders the real webview bundle with fixture data and VS Code theme variables. Serve the repo root over HTTP (for example `python3 -m http.server`) and open `/preview/index.html`; query parameters such as `?run=<name>&agent=<label>&itab=tokens&theme=light&cost=off` pick the view.

## Settings

| Setting | Default | |
|---|---|---|
| `workflowLens.showAllProjects` | false | Show runs from every project |
| `workflowLens.stallMinutes` | 10 | Minutes of total silence before a run is flagged as quiet |
| `workflowLens.historyDays` | 7 | Hide finished runs older than this |
| `workflowLens.bridgeTimeoutSeconds` | 6 | How long to wait for the bridge before falling back to the chat |
| `workflowLens.notifications` | true | Toasts on completion, failure, stop or stall |
| `workflowLens.claudeProjectsDir` | `~/.claude/projects` | Override the data location |
| `workflowLens.showCost` | true | Show estimated costs (API list prices) |
| `workflowLens.pricing` | `{}` | Override or add model prices for the estimate, USD per million tokens (see [Cost estimates](#cost-estimates)) |
