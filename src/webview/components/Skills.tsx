import type { AgentRef, SkillDefinition, SkillRef, SkillSource, SkillUse, SkillUser } from '../../shared/protocol';
import { SKILL_SOURCES, SKILL_SOURCE_LABEL, sameSkill, shortSkillName, skillForName, skillNames, skillRef as refOf, usageSummary, usedSkillNames } from '../../shared/skills';
import { fmtAgo, fmtCount, fmtTokens, fmtUsd, plural } from '../../shared/format';
import { optionId } from '../a11y';
import { useListbox } from '../hooks';
import { Markdown } from '../markdown';
import { post, type UiState } from '../vscode';
import { Empty, Icon, Stat } from './common';
import { useShowCost } from './Cost';

const GROUP_LABEL: Record<SkillSource, string> = { project: 'Project', user: 'User', plugin: 'Plugins', listed: 'Listed by the last session' };
const SOURCE_HELP: Record<SkillSource, string> = {
  project: 'In this workspace’s .claude/skills/ folder (shared through the repository). Takes precedence over every other source.',
  user: 'In ~/.claude/skills/: available in all your projects.',
  plugin: 'Provided by a Claude Code plugin and named <plugin>:<skill>; managed by Claude Code (read-only).',
  listed:
    'Offered by the latest Claude Code session, but no folder was found here and the name has no plugin prefix: bundled with Claude Code, from managed settings, or a folder removed or renamed since that session loaded it.',
};
const NO_FOLDER_HELP = 'Listed by Claude Code in the latest session, but no folder was found: a managed plugin, or a plugin that is not enabled in the settings read here.';
const MAX_FILES_SHOWN = 200;

const firstLine = (s?: string) => (s ?? '').split('\n').find((l) => l.trim())?.trim() ?? '';
const skillKey = (s: SkillDefinition) => s.id || `${s.source}:${s.name}`;
const uses = (s: SkillDefinition) => (s.usage ? s.usage.claude + s.usage.user + s.usage.auto : 0);
const tokensText = (n: number) => `~${fmtTokens(n)}`;
const usdText = (usd: number, unpriced?: boolean) => (usd > 0 ? `~${fmtUsd(usd)}${unpriced ? '+' : ''}` : unpriced ? 'unpriced' : '–');
const COST_HELP = 'Approximate: the loaded skill body’s characters / 4, at the uncached input price of the model that loaded it (counted once per load; later turns re-read it from the cache).';

export function filterSkills(skills: SkillDefinition[], ui: UiState): SkillDefinition[] {
  const q = ui.search.trim().toLowerCase();
  if (!q) return skills;
  if (q === 'unused') return skills.filter((s) => !s.usage && !s.shadowedBy);
  return skills.filter(
    (s) =>
      skillNames(s).some((n) => n.toLowerCase().includes(q)) ||
      (s.description ?? '').toLowerCase().includes(q) ||
      (s.plugin ?? '').toLowerCase().includes(q) ||
      SKILL_SOURCE_LABEL[s.source].toLowerCase() === q,
  );
}

function Flags({ skill: s }: { skill: SkillDefinition }) {
  return (
    <>
      {s.parseError && (
        <span class="chip tone-warn" title={s.parseError}>
          <Icon name="warning" /> invalid
        </span>
      )}
      {s.shadowedBy && (
        <span class="chip" title={`A ${SKILL_SOURCE_LABEL[s.shadowedBy].toLowerCase()} skill with the same name takes precedence, so this one is not used.`}>
          shadowed by {SKILL_SOURCE_LABEL[s.shadowedBy].toLowerCase()}
        </span>
      )}
      {s.fromListingOnly && (
        <span class="chip" title={s.source === 'listed' ? SOURCE_HELP.listed : NO_FOLDER_HELP}>
          no folder
        </span>
      )}
      {s.notListed && !s.shadowedBy && !s.parseError && (
        <span class="chip" title="The latest session did not list this skill: it was added since, or Claude Code did not load it.">
          not listed
        </span>
      )}
    </>
  );
}

// ---------------------------------------------------------------- sidebar list

export function SkillList(props: { skills: SkillDefinition[]; loaded: boolean; ui: UiState; onUi: (p: Partial<UiState>) => void; onSelect: (r: SkillRef) => void }) {
  const { skills, ui } = props;
  const shown = filterSkills(skills, ui);
  // Keyboard order is the visual order (grouped by source).
  const groups = SKILL_SOURCES.map((src) => ({ src, list: shown.filter((s) => s.source === src) })).filter((g) => g.list.length);
  const ordered = groups.flatMap((g) => g.list);
  const active = ordered.find((s) => sameSkill(s, ui.skill));
  const listbox = useListbox({
    prefix: 'skill',
    label: 'Skills',
    keys: ordered.map(skillKey),
    active: active ? skillKey(active) : undefined,
    onSelect: (i) => props.onSelect(refOf(ordered[i])),
  });
  return (
    <>
      <div class="defs-tools">
        <button class="btn primary" onClick={() => post({ type: 'skillAction', action: 'new' })} title="Create a project or user skill">
          <Icon name="add" /> New skill
        </button>
        <button class="icon-btn" title="Rescan skill folders and plugins" aria-label="Rescan skill folders and plugins" onClick={() => post({ type: 'skillAction', action: 'refresh' })}>
          <Icon name="refresh" />
        </button>
      </div>
      <label class="search">
        <Icon name="search" />
        <input
          placeholder="Filter skills (or “unused”)"
          aria-label="Filter skills; type unused for the skills no session used"
          value={ui.search}
          onInput={(e) => props.onUi({ search: (e.target as HTMLInputElement).value })}
        />
      </label>
      {ordered.length ? (
        <div class="run-list" {...listbox}>
          {groups.map(({ src, list }) => (
            <div key={src} role="group" aria-labelledby={`skill-group-${src}`}>
              <div class="group-head" id={`skill-group-${src}`} role="presentation" title={SOURCE_HELP[src]}>
                <span class="ellipsis">{GROUP_LABEL[src]}</span>
                <span class="grow" />
                <span class="count-plain">{fmtCount(list.length)}</span>
              </div>
              {list.map((s) => (
                <SkillCard key={skillKey(s)} skill={s} selected={s === active} onClick={() => props.onSelect(refOf(s))} />
              ))}
            </div>
          ))}
        </div>
      ) : (
        <div class="run-list">
          <div class="muted pad">{skills.length ? 'No skills match.' : props.loaded ? 'No skills found yet.' : 'Loading…'}</div>
        </div>
      )}
    </>
  );
}

function SkillCard({ skill: s, selected, onClick }: { skill: SkillDefinition; selected: boolean; onClick: () => void }) {
  const u = s.usage;
  const n = uses(s);
  return (
    <div
      id={optionId('skill', skillKey(s))}
      class={`run-card ${selected ? 'selected' : ''} ${s.shadowedBy ? 'dim' : ''}`}
      onClick={onClick}
      role="option"
      aria-selected={selected}
      title={firstLine(s.description) || s.name}
    >
      <div class="run-card-top">
        <Icon name="mortar-board" class={u ? 'tone-accent' : 'muted'} />
        <span class="run-card-name">{s.source === 'plugin' ? shortSkillName(s.name) : s.name}</span>
        <span class="run-card-time" title={u ? `Used ${usageSummary(u)} in recent sessions` : 'Not used in the tracked sessions'}>
          {u ? `${n}×` : s.shadowedBy ? '' : 'unused'}
        </span>
      </div>
      <div class="run-card-meta">
        {s.plugin && <span class="ellipsis">{s.plugin}</span>}
        {s.parseError && <span class="tone-warn">invalid</span>}
        {s.shadowedBy && <span>shadowed</span>}
        {s.fromListingOnly && <span>no folder</span>}
        {!s.plugin && !s.parseError && !s.shadowedBy && <span class="ellipsis">{firstLine(s.description)}</span>}
        {u?.lastAt && <span title="Last used">{fmtAgo(Date.now() - u.lastAt)}</span>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- overview table

export function SkillsOverview({ skills, loaded, projectScope, onSelect }: { skills: SkillDefinition[]; loaded: boolean; projectScope: boolean; onSelect: (r: SkillRef) => void }) {
  const showCost = useShowCost();
  const count = (src: SkillSource) => skills.filter((s) => s.source === src).length;
  const effective = skills.filter((s) => !s.shadowedBy);
  const used = effective.filter((s) => s.usage);
  const tokens = used.reduce((n, s) => n + s.usage!.tokens, 0);
  const usd = used.reduce((n, s) => n + s.usage!.usd, 0);
  const unpriced = used.some((s) => s.usage!.unpriced);
  return (
    <section class="run">
      <header class="run-header">
        <div class="run-title-row">
          <h1>Skills</h1>
        </div>
        <p class="run-desc">
          Folders with a SKILL.md that Claude loads when a task calls for them, or when you type /name. When names collide, a project skill wins over a user one, then plugins
          (whose skills are named plugin:skill).
          {!projectScope && ' Open a folder to create project skills.'}
        </p>
        <div class="stats">
          {projectScope && <Stat label="Project" value={fmtCount(count('project'))} title={SOURCE_HELP.project} />}
          <Stat label="User" value={fmtCount(count('user'))} title={SOURCE_HELP.user} />
          <Stat label="Plugin" value={fmtCount(count('plugin'))} title={SOURCE_HELP.plugin} />
          {count('listed') > 0 && <Stat label="Listed only" value={fmtCount(count('listed'))} title={SOURCE_HELP.listed} />}
          <Stat label="Used recently" value={fmtCount(used.length)} sub={plural(used.reduce((n, s) => n + uses(s), 0), 'load')} title="Skills loaded in the tracked sessions" />
          <Stat label="Unused" value={fmtCount(effective.length - used.length)} title="Offered skills no tracked session loaded (filter the list with “unused”)" />
          {tokens > 0 && <Stat label="Loaded" value={tokensText(tokens)} sub="tokens" title={COST_HELP} />}
          {showCost && tokens > 0 && <Stat label="Est. cost" value={usdText(usd, unpriced)} title={COST_HELP} />}
        </div>
        <div class="actions">
          <button class="btn primary" onClick={() => post({ type: 'skillAction', action: 'new' })}>
            <Icon name="add" /> New skill
          </button>
          <button class="btn ghost" onClick={() => post({ type: 'skillAction', action: 'refresh' })}>
            <Icon name="refresh" /> <span class="btn-label">Rescan</span>
          </button>
        </div>
      </header>
      <div class="tab-body">
        {!skills.length && !loaded ? (
          <Empty icon="loading~spin" title="Loading skills…" />
        ) : !skills.length ? (
          <Empty icon="mortar-board" title="No skills found">
            Create one with New skill: it becomes a folder with a SKILL.md in .claude/skills/ (project) or ~/.claude/skills/ (user).
          </Empty>
        ) : (
          <table class="token-table defs-table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Source</th>
                <th class="num">Used</th>
                <th>Last used</th>
                <th class="num">Tokens</th>
                {showCost && <th class="num">Est. cost</th>}
                <th>Description</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {skills.map((s) => (
                <tr class={s.shadowedBy ? 'dim' : ''} onClick={() => onSelect(refOf(s))} title={s.display ?? s.name}>
                  <td class="ellipsis">
                    <button
                      type="button"
                      class="row-link"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelect(refOf(s));
                      }}
                    >
                      {s.name}
                    </button>
                  </td>
                  <td>
                    <span class="chip">{SKILL_SOURCE_LABEL[s.source]}</span> <Flags skill={s} />
                  </td>
                  <td class="num" title={s.usage ? usageSummary(s.usage) : undefined}>
                    {s.usage ? uses(s) : <span class="muted">{s.shadowedBy ? '–' : 'unused'}</span>}
                  </td>
                  <td>{s.usage?.lastAt ? fmtAgo(Date.now() - s.usage.lastAt) : <span class="muted">–</span>}</td>
                  <td class="num" title={COST_HELP}>
                    {s.usage?.tokens ? tokensText(s.usage.tokens) : <span class="muted">–</span>}
                  </td>
                  {showCost && (
                    <td class="num" title={COST_HELP}>
                      {s.usage?.tokens ? usdText(s.usage.usd, s.usage.unpriced) : <span class="muted">–</span>}
                    </td>
                  )}
                  <td class="ellipsis muted desc-cell">{firstLine(s.description)}</td>
                  <td class="row-actions">
                    <SkillActions skill={s} compact />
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

/** Open / Reveal / Delete for one skill: icon buttons in table rows, labelled buttons in the panel. */
function SkillActions({ skill: s, compact }: { skill: SkillDefinition; compact?: boolean }) {
  const act = (action: 'open' | 'reveal' | 'delete') => (e: Event) => {
    e.stopPropagation();
    post({ type: 'skillAction', action, ...refOf(s) });
  };
  const readOnly = s.source === 'plugin';
  if (compact) {
    return (
      <>
        {s.path && (
          <button class="icon-btn" title={readOnly ? 'Open SKILL.md (read-only)' : 'Open SKILL.md'} aria-label={`Open ${s.name}${readOnly ? ' (read-only)' : ''}`} onClick={act('open')}>
            <Icon name="go-to-file" />
          </button>
        )}
        {s.dir && (
          <button class="icon-btn" title="Reveal the skill folder" aria-label={`Reveal the folder of ${s.name}`} onClick={act('reveal')}>
            <Icon name="folder-opened" />
          </button>
        )}
        {s.editable && s.dir && (
          <button class="icon-btn danger" title="Delete (moves the folder to the trash, after confirmation)" aria-label={`Delete ${s.name}`} onClick={act('delete')}>
            <Icon name="trash" />
          </button>
        )}
      </>
    );
  }
  return (
    <>
      {s.path && (
        <button class="btn" onClick={act('open')}>
          <Icon name={s.editable ? 'edit' : 'go-to-file'} /> {s.editable ? 'Edit SKILL.md' : 'Open (read-only)'}
        </button>
      )}
      {s.dir && (
        <button class="btn ghost" onClick={act('reveal')}>
          <Icon name="folder-opened" /> <span class="btn-label">Reveal folder</span>
        </button>
      )}
      {s.editable && s.dir && (
        <button class="btn danger" onClick={act('delete')} title="Moves the whole folder to the trash, after confirmation">
          <Icon name="trash" /> Delete
        </button>
      )}
      <button class="btn ghost" onClick={() => post({ type: 'copy', text: `/${s.name}` })}>
        <Icon name="copy" /> <span class="btn-label">Copy /{s.name}</span>
      </button>
    </>
  );
}

// ---------------------------------------------------------------- detail panel

const USER_ICON: Record<SkillUser['kind'], string> = { session: 'comment-discussion', run: 'type-hierarchy', agent: 'person' };

export function SkillPanel(props: {
  skill: SkillDefinition;
  skills: SkillDefinition[];
  now: number;
  onSelect: (r: SkillRef) => void;
  onRun: (runId: string, agentKey?: string) => void;
  onAgent: (ref: AgentRef) => void;
  onBack: () => void;
}) {
  const { skill: s, now } = props;
  const u = s.usage;
  const showCost = useShowCost();
  const winner = s.shadowedBy ? props.skills.find((x) => x.name === s.name && !x.shadowedBy) : undefined;
  const shadowed = props.skills.filter((x) => x.name === s.name && x.shadowedBy && x !== s && !s.shadowedBy);
  const open = (who: SkillUser) => {
    if (who.kind === 'run' && who.runId) props.onRun(who.runId, who.agentKey);
    else if (who.kind === 'agent' && who.agentId) props.onAgent({ scope: 'session', sessionId: who.sessionId, agentId: who.agentId });
  };
  return (
    <section class="run">
      <header class="run-header">
        <div class="run-title-row">
          <Icon name="mortar-board" class="tone-accent" />
          <h1>{s.name}</h1>
          <span class="chip" title={SOURCE_HELP[s.source]}>
            {SKILL_SOURCE_LABEL[s.source]}
            {s.plugin ? ` · ${s.plugin}` : ''}
          </span>
          {s.title && (
            <span class="chip mono" title="The name in its frontmatter (Claude Code uses the folder name)">
              name: {s.title}
            </span>
          )}
          <Flags skill={s} />
        </div>
        {s.description && <p class="run-desc def-desc">{s.description}</p>}
        <div class="run-ids">
          <button class="link mono" title="Copy the name" onClick={() => post({ type: 'copy', text: s.name })}>
            <Icon name="copy" /> {s.name}
          </button>
          {s.path && (
            <button class="link mono ellipsis" title={s.path} onClick={() => post({ type: 'skillAction', action: 'open', ...refOf(s) })}>
              <Icon name="go-to-file" /> {s.display ? `${s.display}/SKILL.md` : s.path}
            </button>
          )}
          <button class="link" onClick={props.onBack}>
            <Icon name="list-flat" /> All skills
          </button>
        </div>
        {s.parseError && (
          <div class="banner tone-warn">
            <Icon name="warning" />
            <span>{s.parseError}</span>
          </div>
        )}
        {winner && (
          <div class="banner">
            <Icon name="circle-slash" />
            <span>
              Not used: the {SKILL_SOURCE_LABEL[winner.source].toLowerCase()} skill with the same name takes precedence.{' '}
              <button class="link" onClick={() => props.onSelect(refOf(winner))}>
                Show it
              </button>
            </span>
          </div>
        )}
        {shadowed.length > 0 && (
          <div class="banner">
            <Icon name="layers" />
            <span>Overrides {shadowed.map((x) => `the ${SKILL_SOURCE_LABEL[x.source].toLowerCase()} skill`).join(' and ')} with the same name.</span>
          </div>
        )}
        {s.fromListingOnly && (
          <div class="banner">
            <Icon name="info" />
            <span>{s.source === 'listed' ? SOURCE_HELP.listed : NO_FOLDER_HELP}</span>
          </div>
        )}
        <div class="stats">
          <Stat label="By Claude" value={u ? `${u.claude}×` : '–'} sub={u?.failed ? `${u.failed} failed` : undefined} title="Skill tool calls in the tracked sessions" />
          <Stat label="By you" value={u ? `${u.user}×` : '–'} sub={u?.auto ? `+${u.auto} with your prompt` : undefined} title="Times you typed /name (and times Claude Code attached it to your prompt)" />
          <Stat label="Last used" value={u?.lastAt ? fmtAgo(now - u.lastAt) : s.shadowedBy ? '–' : 'unused'} />
          <Stat label="Loaded" value={u?.tokens ? tokensText(u.tokens) : '–'} sub={u?.tokens ? 'tokens' : undefined} title={COST_HELP} />
          {showCost && <Stat label="Est. cost" value={u?.tokens ? usdText(u.usd, u.unpriced) : '–'} title={COST_HELP} />}
        </div>
        <div class="actions">
          <SkillActions skill={s} />
        </div>
      </header>
      <div class="tab-body def-body">
        {s.settings && s.settings.length > 0 && (
          <>
            <div class="act-label">Frontmatter</div>
            <table class="token-table settings-table">
              <tbody>
                {s.settings.map(([k, v]) => (
                  <tr>
                    <td class="mono">{k}</td>
                    <td class="mono">{v}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
        <div class="act-label">Used by</div>
        {u && u.users.length ? (
          <ul class="file-list def-agents" aria-label="Sessions, runs and agents that loaded the skill">
            {u.users.map((who) => {
              const linked = (who.kind === 'run' && !!who.runId) || (who.kind === 'agent' && !!who.agentId);
              const body = (
                <>
                  <Icon name={USER_ICON[who.kind]} class="muted" />
                  <span class="ellipsis grow">
                    {who.label}
                    {who.context && <span class="muted"> · {who.context}</span>}
                  </span>
                  <span class="muted num">{fmtCount(who.count)}×</span>
                  <span class="muted num">{who.lastAt ? fmtAgo(now - who.lastAt) : ''}</span>
                </>
              );
              return (
                <li key={`${who.kind}:${who.sessionId}:${who.runId ?? ''}:${who.agentKey ?? who.agentId ?? ''}`}>
                  {linked ? (
                    <button type="button" class="row-btn" onClick={() => open(who)} title={who.kind === 'run' ? 'Show this agent in its workflow run' : 'Inspect this agent'}>
                      {body}
                    </button>
                  ) : (
                    <div class="row-btn static" title={`Session ${who.sessionId}`}>
                      {body}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          <p class="muted">{s.shadowedBy ? 'Shadowed: Claude loads the skill that takes precedence instead.' : 'Unused: no tracked session loaded this skill (see the historyDays and maxSessions settings).'}</p>
        )}
        {s.dir && (
          <>
            <div class="act-label">Folder</div>
            {s.files && s.files.length ? (
              <ul class="file-list skill-files" aria-label="Files in the skill folder">
                <li class="mono">SKILL.md</li>
                {s.files.slice(0, MAX_FILES_SHOWN).map((f) => (
                  <li key={f} class="mono ellipsis" title={f}>
                    {f}
                  </li>
                ))}
                {(s.filesTruncated || (s.fileCount ?? 0) > Math.min(s.files.length, MAX_FILES_SHOWN)) && (
                  <li class="muted">… {s.fileCount !== undefined ? `${plural(s.fileCount, 'file')} in all` : 'more files'}: reveal the folder to see them.</li>
                )}
              </ul>
            ) : (
              <p class="muted">Only SKILL.md.</p>
            )}
          </>
        )}
        <div class="act-label">SKILL.md</div>
        {s.body ? (
          <div class="def-prompt">
            <Markdown text={s.body} />
            {s.bodyLength && s.bodyLength > s.body.length && <p class="muted">… {s.bodyLength - s.body.length} more characters: open SKILL.md to read it all.</p>}
          </div>
        ) : (
          <p class="muted">
            {s.path ? 'SKILL.md has no body: the skill gives Claude no instructions.' : 'There is no folder here to read the skill from: Claude Code keeps it elsewhere.'}
          </p>
        )}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- chips on agents and runs

/**
 * The skills an agent (or a run's agents) loaded, as small chips: links to the skill in the Skills
 * section when `onSkill` is given and the skill is known, plain text otherwise.
 */
export function SkillChips({ uses, skills, onSkill, max = 4 }: { uses: readonly SkillUse[] | undefined; skills?: SkillDefinition[]; onSkill?: (r: SkillRef) => void; max?: number }) {
  const names = usedSkillNames(uses);
  if (!names.length) return null;
  const shown = names.slice(0, max);
  return (
    <span class="skill-chips">
      {shown.map((n) => {
        const s = onSkill && skills ? skillForName(skills, n) : undefined;
        const label = shortSkillName(n);
        return s ? (
          <button
            type="button"
            key={n}
            class="chip chip-link skill-chip"
            title={`Skill ${n}: show it in the Skills section`}
            aria-label={`Skill ${n}: show it`}
            onClick={(e) => {
              e.stopPropagation();
              onSkill!(refOf(s));
            }}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <Icon name="mortar-board" /> {label}
          </button>
        ) : (
          <span key={n} class="chip skill-chip" title={`Loaded the skill ${n}`}>
            <Icon name="mortar-board" /> {label}
          </span>
        );
      })}
      {names.length > shown.length && (
        <span class="chip skill-chip" title={names.slice(max).join(', ')}>
          +{names.length - shown.length}
        </span>
      )}
    </span>
  );
}

/** The skill behind a name, for links from agents to the Skills section. */
export function skillRefFor(skills: SkillDefinition[], name: string | undefined): SkillRef | undefined {
  const s = skillForName(skills, name);
  return s ? refOf(s) : undefined;
}
