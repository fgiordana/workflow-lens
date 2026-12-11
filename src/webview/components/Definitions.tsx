import type { AgentDefinition, AgentRef, DefRef, DefSource, StandaloneAgentView } from '../../shared/protocol';
import { DEF_COLORS, DEF_SOURCES, DEF_SOURCE_LABEL, agentsOfType, defRef as refOf, sameDef } from '../../shared/definitions';
import { fmtAgo, fmtCost, fmtCount, fmtDuration, plural } from '../../shared/format';
import { sumCosts } from '../../shared/pricing';
import { optionId } from '../a11y';
import { useListbox } from '../hooks';
import { Markdown } from '../markdown';
import { post, type UiState } from '../vscode';
import { AGENT_STATUS, Dot, Empty, Icon, Stat } from './common';
import { CostBadge, CostTable, costTitle, useShowCost } from './Cost';

const GROUP_LABEL: Record<DefSource, string> = { project: 'Project', user: 'User', plugin: 'Plugins', builtin: 'Built-in', listed: 'Listed by the last session' };
const SOURCE_HELP: Record<DefSource, string> = {
  project: 'In this workspace’s .claude/agents/ folder (shared through the repository). Takes precedence over every other source.',
  user: 'In ~/.claude/agents/: available in all your projects.',
  plugin: 'Provided by an enabled Claude Code plugin; managed by Claude Code (read-only).',
  builtin: 'Built into Claude Code (read-only).',
  listed:
    'Offered by the latest Claude Code session, but no definition file was found and the name has no plugin prefix: a file removed or renamed since that session loaded it, or an agent from managed settings, the --agents flag or the SDK.',
};
const NO_FILE_HELP = 'Listed by Claude Code in the latest session, but no definition file was found (a managed plugin, or a plugin file removed since).';

const shortName = (d: AgentDefinition) => (d.plugin && d.name.startsWith(`${d.plugin}:`) ? d.name.slice(d.plugin.length + 1) : d.name);
const firstLine = (s?: string) => (s ?? '').split('\n').find((l) => l.trim())?.trim() ?? '';
const defKey = (d: AgentDefinition) => d.id || `${d.source}:${d.name}`;

export function filterDefs(defs: AgentDefinition[], ui: UiState): AgentDefinition[] {
  const q = ui.search.trim().toLowerCase();
  if (!q) return defs;
  return defs.filter(
    (d) =>
      d.name.toLowerCase().includes(q) ||
      (d.description ?? '').toLowerCase().includes(q) ||
      (d.model ?? '').toLowerCase().includes(q) ||
      (d.plugin ?? '').toLowerCase().includes(q) ||
      DEF_SOURCE_LABEL[d.source].toLowerCase() === q,
  );
}

function ColorDot({ def }: { def: AgentDefinition }) {
  const c = def.color ? DEF_COLORS[def.color] : undefined;
  return <Dot class={c ? '' : 'tone-muted'} style={c ? { color: c.css } : undefined} title={def.color ? `color: ${def.color}` : undefined} decorative />;
}

function Flags({ def: d }: { def: AgentDefinition }) {
  return (
    <>
      {d.parseError && (
        <span class="chip tone-warn" title={d.parseError}>
          <Icon name="warning" /> invalid
        </span>
      )}
      {d.shadowedBy && (
        <span class="chip" title={`A ${DEF_SOURCE_LABEL[d.shadowedBy].toLowerCase()} subagent with the same name takes precedence, so this one is not used.`}>
          shadowed by {DEF_SOURCE_LABEL[d.shadowedBy].toLowerCase()}
        </span>
      )}
      {d.fromListingOnly && (
        <span class="chip" title={d.source === 'listed' ? SOURCE_HELP.listed : NO_FILE_HELP}>
          no file
        </span>
      )}
    </>
  );
}

// ---------------------------------------------------------------- sidebar list

export function DefinitionList(props: { defs: AgentDefinition[]; loaded: boolean; ui: UiState; onUi: (p: Partial<UiState>) => void; onSelect: (r: DefRef) => void }) {
  const { defs, ui } = props;
  const shown = filterDefs(defs, ui);
  // Keyboard order is the visual order (grouped by source).
  const groups = DEF_SOURCES.map((src) => ({ src, list: shown.filter((d) => d.source === src) })).filter((g) => g.list.length);
  const ordered = groups.flatMap((g) => g.list);
  const activeDef = ordered.find((d) => sameDef(d, ui.def));
  const listbox = useListbox({
    prefix: 'def',
    label: 'Subagents',
    keys: ordered.map(defKey),
    active: activeDef ? defKey(activeDef) : undefined,
    onSelect: (i) => props.onSelect(refOf(ordered[i])),
  });
  return (
    <>
      <div class="defs-tools">
        <button class="btn primary" onClick={() => post({ type: 'defAction', action: 'new' })} title="Create a project or user subagent">
          <Icon name="add" /> New subagent
        </button>
        <button class="icon-btn" title="Rescan definition files and plugins" aria-label="Rescan definition files and plugins" onClick={() => post({ type: 'defAction', action: 'refresh' })}>
          <Icon name="refresh" />
        </button>
      </div>
      <label class="search">
        <Icon name="search" />
        <input placeholder="Filter subagents" aria-label="Filter subagents" value={ui.search} onInput={(e) => props.onUi({ search: (e.target as HTMLInputElement).value })} />
      </label>
      {ordered.length ? (
        <div class="run-list" {...listbox}>
          {groups.map(({ src, list }) => (
            <div key={src} role="group" aria-labelledby={`def-group-${src}`}>
              <div class="group-head" id={`def-group-${src}`} role="presentation" title={SOURCE_HELP[src]}>
                <span class="ellipsis">{GROUP_LABEL[src]}</span>
                <span class="grow" />
                <span class="count-plain">{fmtCount(list.length)}</span>
              </div>
              {list.map((d) => (
                <DefCard key={defKey(d)} def={d} selected={d === activeDef} onClick={() => props.onSelect(refOf(d))} />
              ))}
            </div>
          ))}
        </div>
      ) : (
        <div class="run-list">
          <div class="muted pad">{defs.length ? 'No subagents match.' : props.loaded ? 'No subagents found.' : 'Loading…'}</div>
        </div>
      )}
    </>
  );
}

function DefCard({ def: d, selected, onClick }: { def: AgentDefinition; selected: boolean; onClick: () => void }) {
  const u = d.usage;
  return (
    <div
      id={optionId('def', defKey(d))}
      class={`run-card ${selected ? 'selected' : ''} ${d.shadowedBy ? 'dim' : ''}`}
      onClick={onClick}
      role="option"
      aria-selected={selected}
      title={firstLine(d.description) || d.name}
    >
      <div class="run-card-top">
        <ColorDot def={d} />
        <span class="run-card-name">{shortName(d)}</span>
        {u && <span class="run-card-time" title={`Used ${fmtCount(u.count)}× in recent sessions`}>{u.running ? `${fmtCount(u.running)} running` : `${fmtCount(u.count)}×`}</span>}
      </div>
      <div class="run-card-meta">
        {d.plugin && <span class="ellipsis">{d.plugin}</span>}
        {d.model && <span>{d.model}</span>}
        {d.parseError && <span class="tone-warn">invalid</span>}
        {d.shadowedBy && <span>shadowed</span>}
        {d.fromListingOnly && <span>no file</span>}
        {!d.plugin && !d.model && !d.parseError && !d.shadowedBy && <span class="ellipsis">{firstLine(d.description)}</span>}
        {u && <CostBadge cost={u.cost} />}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- overview table

export function DefinitionsOverview({ defs, loaded, projectScope, onSelect }: { defs: AgentDefinition[]; loaded: boolean; projectScope: boolean; onSelect: (r: DefRef) => void }) {
  const showCost = useShowCost();
  const count = (s: DefSource) => defs.filter((d) => d.source === s).length;
  const used = defs.filter((d) => d.usage);
  const total = sumCosts(used.map((d) => d.usage!.cost));
  return (
    <section class="run">
      <header class="run-header">
        <div class="run-title-row">
          <h1>Subagents</h1>
        </div>
        <p class="run-desc">
          The agent types Claude can delegate to with the Agent tool. When names collide, a project subagent wins over a user one, then plugins, then the built-ins.
          {!projectScope && ' Open a folder to create project subagents.'}
        </p>
        <div class="stats">
          {projectScope && <Stat label="Project" value={fmtCount(count('project'))} title={SOURCE_HELP.project} />}
          <Stat label="User" value={fmtCount(count('user'))} title={SOURCE_HELP.user} />
          <Stat label="Plugin" value={fmtCount(count('plugin'))} title={SOURCE_HELP.plugin} />
          <Stat label="Built-in" value={fmtCount(count('builtin'))} title={SOURCE_HELP.builtin} />
          {count('listed') > 0 && <Stat label="Listed only" value={fmtCount(count('listed'))} title={SOURCE_HELP.listed} />}
          <Stat label="Used recently" value={fmtCount(used.length)} sub={plural(used.reduce((n, d) => n + d.usage!.count, 0), 'agent')} title="Agent types that ran in the tracked sessions" />
          {showCost && <Stat label="Est. cost" value={fmtCost(total)} title={costTitle(total)} />}
        </div>
        <div class="actions">
          <button class="btn primary" onClick={() => post({ type: 'defAction', action: 'new' })}>
            <Icon name="add" /> New subagent
          </button>
          <button class="btn ghost" onClick={() => post({ type: 'defAction', action: 'refresh' })}>
            <Icon name="refresh" /> <span class="btn-label">Rescan</span>
          </button>
        </div>
      </header>
      <div class="tab-body">
        {!defs.length && !loaded ? (
          <Empty icon="loading~spin" title="Loading subagents…" />
        ) : !defs.length ? (
          <Empty icon="hubot" title="No subagents found">
            Create one with New subagent: it becomes a Markdown file in .claude/agents/ (project) or ~/.claude/agents/ (user).
          </Empty>
        ) : (
          <table class="token-table defs-table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Source</th>
                <th>Model</th>
                <th>Tools</th>
                <th class="num">Used</th>
                {showCost && <th class="num">Est. cost</th>}
                <th>Description</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {defs.map((d) => (
                <tr class={d.shadowedBy ? 'dim' : ''} onClick={() => onSelect(refOf(d))} title={d.display ?? d.name}>
                  <td class="ellipsis">
                    <ColorDot def={d} />{' '}
                    <button
                      type="button"
                      class="row-link"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelect(refOf(d));
                      }}
                    >
                      {d.name}
                    </button>
                  </td>
                  <td>
                    <span class="chip">{DEF_SOURCE_LABEL[d.source]}</span> <Flags def={d} />
                  </td>
                  <td class="mono">{d.model ?? <span class="muted">{d.source === 'builtin' ? '' : 'inherit'}</span>}</td>
                  <td class="ellipsis" title={toolsText(d)}>
                    {toolsText(d)}
                  </td>
                  <td class="num">{d.usage ? d.usage.count : <span class="muted">–</span>}</td>
                  {showCost && (
                    <td class="num" title={costTitle(d.usage?.cost)}>
                      {d.usage ? fmtCost(d.usage.cost) : <span class="muted">–</span>}
                    </td>
                  )}
                  <td class="ellipsis muted desc-cell">{firstLine(d.description)}</td>
                  <td class="row-actions">
                    {d.path && (
                      <button
                        class="icon-btn"
                        title={d.source === 'plugin' ? 'Open (read-only)' : 'Open the definition file'}
                        aria-label={`Open ${d.name}${d.source === 'plugin' ? ' (read-only)' : ''}`}
                        onClick={(e) => (e.stopPropagation(), post({ type: 'defAction', action: 'open', ...refOf(d) }))}>
                        <Icon name="go-to-file" />
                      </button>
                    )}
                    {d.editable && d.path && (
                      <button class="icon-btn danger" title="Delete (moves the file to the trash, after confirmation)" aria-label={`Delete ${d.name}`} onClick={(e) => (e.stopPropagation(), post({ type: 'defAction', action: 'delete', ...refOf(d) }))}>
                        <Icon name="trash" />
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}

const toolsText = (d: AgentDefinition) =>
  d.tools ? d.tools.join(', ') : d.disallowedTools?.length ? `All except ${d.disallowedTools.join(', ')}` : d.source === 'builtin' && !d.description ? '' : 'All';

// ---------------------------------------------------------------- detail panel

export function DefinitionPanel(props: {
  def: AgentDefinition;
  defs: AgentDefinition[];
  agents: StandaloneAgentView[];
  now: number;
  onSelect: (r: DefRef) => void;
  onAgent: (ref: AgentRef) => void;
  onBack: () => void;
}) {
  const { def: d, now } = props;
  const u = d.usage;
  const showCost = useShowCost();
  const winner = d.shadowedBy ? props.defs.find((x) => x.name === d.name && !x.shadowedBy) : undefined;
  const shadowed = props.defs.filter((x) => x.name === d.name && x.shadowedBy && x !== d && !d.shadowedBy);
  // A shadowed definition is not the one that ran.
  const recent = d.shadowedBy
    ? []
    : agentsOfType(props.agents, [], d.name)
        .sort((a, b) => (b.lastActivity ?? b.startedAt ?? 0) - (a.lastActivity ?? a.startedAt ?? 0))
        .slice(0, 20);
  return (
    <section class="run">
      <header class="run-header">
        <div class="run-title-row">
          <ColorDot def={d} />
          <h1>{d.name}</h1>
          <span class="chip" title={SOURCE_HELP[d.source]}>
            {DEF_SOURCE_LABEL[d.source]}
            {d.plugin ? ` · ${d.plugin}` : ''}
          </span>
          {d.model && <span class="chip mono">{d.model}</span>}
          <Flags def={d} />
        </div>
        {d.description && <p class="run-desc def-desc">{d.description}</p>}
        <div class="run-ids">
          <button class="link mono" title="Copy the name" onClick={() => post({ type: 'copy', text: d.name })}>
            <Icon name="copy" /> {d.name}
          </button>
          {d.path && (
            <button class="link mono ellipsis" title={d.path} onClick={() => post({ type: 'defAction', action: 'open', ...refOf(d) })}>
              <Icon name="go-to-file" /> {d.display ?? d.path}
            </button>
          )}
          <button class="link" onClick={props.onBack}>
            <Icon name="list-flat" /> All subagents
          </button>
        </div>
        {d.parseError && (
          <div class="banner tone-warn">
            <Icon name="warning" />
            <span>{d.parseError}</span>
          </div>
        )}
        {winner && (
          <div class="banner">
            <Icon name="circle-slash" />
            <span>
              Not used: the {DEF_SOURCE_LABEL[winner.source].toLowerCase()} subagent with the same name takes precedence.{' '}
              <button class="link" onClick={() => props.onSelect(refOf(winner))}>
                Show it
              </button>
            </span>
          </div>
        )}
        {shadowed.length > 0 && (
          <div class="banner">
            <Icon name="layers" />
            <span>
              Overrides {shadowed.map((s) => `the ${DEF_SOURCE_LABEL[s.source].toLowerCase()} definition`).join(' and ')} with the same name.
            </span>
          </div>
        )}
        {d.fromListingOnly && (
          <div class="banner">
            <Icon name="info" />
            <span>
              {d.source === 'listed'
                ? 'Claude Code offered this agent type in the latest session, but no definition file was found: its file was removed or renamed after that session loaded it, or it comes from managed settings, the --agents flag or the SDK.'
                : 'Claude Code listed this agent type in the latest session, but no definition file was found: it comes from a managed plugin, or its file was removed since.'}
            </span>
          </div>
        )}
        <div class="stats">
          <Stat label="Used" value={u ? `${fmtCount(u.count)}×` : '–'} sub={u?.running ? `${fmtCount(u.running)} running` : undefined} title="Agents of this type in the tracked sessions" />
          <Stat label="Last used" value={u?.lastAt ? fmtAgo(now - u.lastAt) : '–'} />
          {showCost && <Stat label="Est. cost" value={u ? fmtCost(u.cost) : '–'} title={costTitle(u?.cost)} />}
          <Stat label="Model" value={d.model ?? (d.source === 'builtin' ? '–' : 'inherit')} />
        </div>
        <div class="actions">
          {d.path && (
            <button class="btn" onClick={() => post({ type: 'defAction', action: 'open', ...refOf(d) })}>
              <Icon name={d.editable ? 'edit' : 'go-to-file'} /> {d.editable ? 'Edit' : 'Open (read-only)'}
            </button>
          )}
          {d.editable && d.path && (
            <button class="btn danger" onClick={() => post({ type: 'defAction', action: 'delete', ...refOf(d) })} title="Moves the file to the trash, after confirmation">
              <Icon name="trash" /> Delete
            </button>
          )}
          <button class="btn ghost" onClick={() => post({ type: 'copy', text: d.name })}>
            <Icon name="copy" /> <span class="btn-label">Copy name</span>
          </button>
        </div>
      </header>
      <div class="tab-body def-body">
        <div class="act-label">Tools</div>
        <div class="chips">
          {d.tools ? d.tools.map((t) => <span class="chip mono">{t}</span>) : <span class="muted">All tools of the main conversation</span>}
        </div>
        {d.disallowedTools && d.disallowedTools.length > 0 && (
          <>
            <div class="act-label">Not allowed</div>
            <div class="chips">
              {d.disallowedTools.map((t) => (
                <span class="chip mono">{t}</span>
              ))}
            </div>
          </>
        )}
        {d.settings && d.settings.length > 0 && (
          <>
            <div class="act-label">Other settings</div>
            <table class="token-table settings-table">
              <tbody>
                {d.settings.map(([k, v]) => (
                  <tr>
                    <td class="mono">{k}</td>
                    <td class="mono">{v}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
        {u && showCost && (
          <>
            <div class="act-label">Estimated cost by model</div>
            <CostTable cost={u.cost} />
          </>
        )}
        {recent.length > 0 && (
          <>
            <div class="act-label">Recent agents outside workflows</div>
            <ul class="file-list def-agents">
              {recent.map((a) => {
                const end = a.endedAt ?? (a.status === 'running' ? now : a.lastActivity);
                return (
                  <li key={`${a.sessionId}/${a.agentId}`}>
                    <button type="button" class="row-btn" onClick={() => props.onAgent({ scope: 'session', sessionId: a.sessionId, agentId: a.agentId })} title={`${a.label} · ${a.agentId}`}>
                      <Dot class={`tone-${AGENT_STATUS[a.status].tone} ${a.status === 'running' ? 'pulse' : ''}`} decorative />
                      <span class="ellipsis grow">{a.label}</span>
                      <span class="muted">{AGENT_STATUS[a.status].label}</span>
                      <span class="muted num">{a.startedAt && end ? fmtDuration(end - a.startedAt) : ''}</span>
                      <CostBadge cost={a.cost} />
                    </button>
                  </li>
                );
              })}
            </ul>
          </>
        )}
        <div class="act-label">System prompt</div>
        {d.prompt ? (
          <div class="def-prompt">
            <Markdown text={d.prompt} />
            {d.promptLength && d.promptLength > d.prompt.length && <p class="muted">… {d.promptLength - d.prompt.length} more characters: open the file to read it all.</p>}
          </div>
        ) : (
          <p class="muted">
            {d.path ? 'The file has no body: the subagent gets no system prompt of its own.' : d.source === 'listed' ? 'There is no definition file to read the system prompt from.' : 'Built-in and managed subagents keep their system prompt inside Claude Code.'}
          </p>
        )}
      </div>
    </section>
  );
}

/** The definition behind an agent type, for links from agents to their definition. */
export function defForType(defs: AgentDefinition[], type: string | undefined): DefRef | undefined {
  if (!type) return undefined;
  const d = defs.find((x) => x.name === type && !x.shadowedBy) ?? defs.find((x) => x.name === type);
  return d ? refOf(d) : undefined;
}
