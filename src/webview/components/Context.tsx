// The Context section (block 3): the instruction and memory files Claude Code applies to a
// workspace folder (Memory tab), and the settings it would use there (Settings tab). The host
// computes only the open tab, and only while the section is shown; this module keeps the last
// view it sent. File content is rendered through the Markdown renderer only; env values are
// hidden until revealed one by one, and the revealed values are never put in the saved UI state.
import { useEffect, useState } from 'preact/hooks';
import type { HostToWebview, WebviewToHost } from '../../shared/protocol';
import type {
  ContextFile,
  ContextFileContent,
  ContextKind,
  ContextLoad,
  ContextMemoryView,
  ContextScope,
  ContextTab,
  ContextView,
  SettingEntry,
  SettingsGroup,
  SettingsSourceView,
  SettingsView,
  SettingValue,
} from '../../shared/context';
import { SETTINGS_GROUPS, SETTINGS_GROUP_ICON, SETTINGS_GROUP_LABEL, SETTINGS_SCOPE_LABEL, fmtChars } from '../../shared/context';
import { fmtAgo, fmtBytes, fmtCount, fmtTokens, plural } from '../../shared/format';
import { optionId } from '../a11y';
import { onTablistKey, useListbox } from '../hooks';
import { Markdown } from '../markdown';
import { post, type UiState } from '../vscode';
import { Empty, Icon, Stat } from './common';

// ---------------------------------------------------------------- store (messages from the host)

interface Store {
  view: ContextView | null;
  file: ContextFileContent | null;
  /** Revealed env values by `source\0key`: the value, null (the host has no such value) or undefined (asked for). Absent: hidden. */
  env: EnvValues;
}
let store: Store = { view: null, file: null, env: new Map() };
type EnvValues = Map<string, string | null | undefined>;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((f) => f());

/** The last contextView this webview sent while the section is shown (null: not shown). */
let shown: Extract<WebviewToHost, { type: 'contextView' }> | null = null;
let answered = false;

window.addEventListener('message', (e: MessageEvent<HostToWebview>) => {
  const m = e.data;
  if (!m || typeof m !== 'object') return;
  if (m.type === 'state' && !answered) {
    // The host's first answer after 'ready': on a reload the section's first contextView went out
    // before 'ready' (child effects run first) and the host forgot it, so it is sent again.
    answered = true;
    if (shown) post(shown);
  } else if (m.type === 'context' && m.view && typeof m.view === 'object') {
    // New data: revealed env values may be stale, so they are hidden again.
    store = { view: m.view, file: store.file && m.view.memory?.files.some((f) => f.id === store.file!.id) ? store.file : null, env: new Map() };
    notify();
  } else if (m.type === 'contextFile' && typeof m.id === 'string') {
    store = { ...store, file: m.content ?? { id: m.id, text: '', truncated: false, error: 'The file could not be found any more.' } };
    notify();
  } else if (m.type === 'contextEnvValue' && typeof m.source === 'string' && typeof m.key === 'string') {
    const k = envKey(m.source, m.key);
    if (!store.env.has(k)) return; // hidden again meanwhile
    const env = new Map(store.env);
    env.set(k, typeof m.value === 'string' ? m.value : null);
    store = { ...store, env };
    notify();
  }
});

function useStore(): Store {
  const [, setN] = useState(0);
  useEffect(() => {
    const f = () => setN((n) => n + 1);
    listeners.add(f);
    return () => {
      listeners.delete(f);
    };
  }, []);
  return store;
}

const envKey = (source: string, key: string) => `${source}\0${key}`;

function forgetEnv() {
  if (!store.env.size) return;
  store = { ...store, env: new Map() };
  notify();
}

// ---------------------------------------------------------------- UI state

export interface ContextUi {
  folder?: string | null;
  tab?: ContextTab;
  /** Memory tab: the selected file id. */
  file?: string | null;
  /** Settings tab: the group shown (null: all). */
  group?: SettingsGroup | null;
}

const ctxUi = (ui: UiState): Required<ContextUi> => {
  const c = (ui.context ?? {}) as ContextUi;
  return {
    folder: typeof c.folder === 'string' ? c.folder : null,
    tab: c.tab === 'settings' ? 'settings' : 'memory',
    file: typeof c.file === 'string' ? c.file : null,
    group: c.group && (SETTINGS_GROUPS as readonly string[]).includes(c.group) ? c.group : null,
  };
};

type OnUi = (p: Partial<UiState>) => void;
const setCtx = (ui: UiState, onUi: OnUi, p: Partial<ContextUi>) => onUi({ context: { ...ctxUi(ui), ...p } });

// ---------------------------------------------------------------- labels

const SCOPES: ContextScope[] = ['managed', 'user', 'project', 'local', 'memory'];
const SCOPE_LABEL: Record<ContextScope, string> = { managed: 'Managed', user: 'User', project: 'Project', local: 'Local', memory: 'Auto memory' };
const SCOPE_HELP: Record<ContextScope, string> = {
  managed: 'Set by your organization (managed policy): applies to every user of this machine; read-only here.',
  user: 'In your Claude config folder (~/.claude): applies in every project.',
  project: 'In the folder, its parent folders or its subfolders: usually committed and shared with your team.',
  local: 'CLAUDE.local.md: your personal instructions for this project, usually not committed.',
  memory: 'Notes Claude keeps for this project (auto memory): MEMORY.md, the index, loads every session; Claude reads each memory when it is relevant.',
};
const KIND_LABEL: Record<ContextKind, string> = {
  'claude-md': 'CLAUDE.md',
  'agents-md': 'AGENTS.md',
  rule: 'Rule',
  import: 'Import',
  'memory-index': 'Memory index',
  memory: 'Memory',
  'managed-setting': 'claudeMd setting',
};
const KIND_ICON: Record<ContextKind, string> = {
  'claude-md': 'book',
  'agents-md': 'book',
  rule: 'law',
  import: 'references',
  'memory-index': 'list-unordered',
  memory: 'lightbulb',
  'managed-setting': 'organization',
};
const LOAD_LABEL: Record<ContextLoad, string> = { startup: 'at startup', demand: 'on demand', off: 'not loaded' };
const LOAD_HELP: Record<ContextLoad, string> = {
  startup: 'In the context of every new session in this folder.',
  demand: 'Loaded only when Claude works with matching files (nested CLAUDE.md, rules with paths) or recalls the memory.',
  off: 'Not loaded (see the note).',
};
const TOKENS_HELP = 'An estimate: characters / 4 (not a tokenizer).';

const baseName = (p: string) => p.split(/[\\/]/).pop() || p;
const fileTitle = (f: ContextFile) => (f.kind === 'memory' ? (f.memory?.name ?? baseName(f.path)) : f.kind === 'managed-setting' ? 'claudeMd (managed settings)' : f.display);
const tokensText = (n: number) => `~${fmtTokens(n)}`;

function LoadChip({ load, note }: { load: ContextLoad; note?: string }) {
  return (
    <span class={`chip ctx-load ctx-load-${load}`} title={note ? `${LOAD_HELP[load]} ${note}` : LOAD_HELP[load]}>
      {LOAD_LABEL[load]}
    </span>
  );
}

function SessionChip({ f }: { f: ContextFile }) {
  if (f.session === 'loaded') {
    return (
      <span class="chip" title="The latest Claude Code session in this folder lists this file among the instructions it loaded.">
        <Icon name="check" /> in last session
      </span>
    );
  }
  if (f.session === 'absent' && f.load === 'startup') {
    return (
      <span class="chip tone-warn" title="The latest session's instructions do not list this file: it was added since, or Claude Code did not load it.">
        <Icon name="warning" /> not in last session
      </span>
    );
  }
  return null;
}

function FileFlags({ f }: { f: ContextFile }) {
  return (
    <>
      {f.error && (
        <span class="chip tone-warn" title={f.error}>
          <Icon name="warning" /> unreadable
        </span>
      )}
      {f.external && (
        <span class="chip" title="Outside the workspace folder: Claude Code asks once per project before it loads external imports.">
          external
        </span>
      )}
      {f.memory && !f.memory.inIndex && (
        <span class="chip tone-warn" title="MEMORY.md has no line pointing to this memory.">
          <Icon name="warning" /> not indexed
        </span>
      )}
      {f.memory && f.memory.type && !f.memory.typeValid && (
        <span class="chip tone-warn" title="The type should be one of user, feedback, project, reference.">
          <Icon name="warning" /> type {f.memory.type}
        </span>
      )}
      {f.kind === 'memory-index' && f.load === 'startup' && <IndexFlag />}
    </>
  );
}

function IndexFlag() {
  const m = store.view?.memory?.memoryIndex;
  if (!m) return null;
  const missing = m.entries.filter((e) => e.missing).length;
  return (
    <>
      {missing > 0 && (
        <span class="chip tone-warn" title="Lines of MEMORY.md that point to a file that does not exist.">
          <Icon name="warning" /> {missing} broken
        </span>
      )}
      {m.unindexed.length > 0 && (
        <span class="chip tone-warn" title="Memory files that MEMORY.md does not point to.">
          <Icon name="warning" /> {fmtCount(m.unindexed.length)} unindexed
        </span>
      )}
      {m.tooLong && (
        <span class="chip tone-warn" title="Longer than the first 200 lines Claude Code loads.">
          <Icon name="warning" /> too long
        </span>
      )}
    </>
  );
}

// ---------------------------------------------------------------- sidebar

function filterFiles(files: ContextFile[], q: string): ContextFile[] {
  const s = q.trim().toLowerCase();
  if (!s) return files;
  return files.filter((f) => f.display.toLowerCase().includes(s) || (f.memory?.name ?? '').toLowerCase().includes(s) || (f.memory?.description ?? '').toLowerCase().includes(s) || f.load === s || SCOPE_LABEL[f.scope].toLowerCase() === s);
}

function filterEntries(entries: SettingEntry[], q: string): SettingEntry[] {
  const s = q.trim().toLowerCase();
  if (!s) return entries;
  return entries.filter((e) => e.path.join('.').toLowerCase().includes(s) || (e.description ?? '').toLowerCase().includes(s) || (!e.value.secret && e.value.text.toLowerCase().includes(s)));
}

/** Sidebar of the Context section: folder picker, Memory / Settings tabs, the file list or the settings groups. */
export function ContextList(props: { ui: UiState; onUi: OnUi }) {
  const { ui, onUi } = props;
  const c = ctxUi(ui);
  const s = useStore();
  const view = s.view;

  // The host computes only while the section is shown, for the folder and tab it shows.
  useEffect(() => {
    shown = { type: 'contextView', visible: true, folder: c.folder, tab: c.tab, selected: c.tab === 'memory' ? c.file : null };
    post(shown);
  }, [c.folder, c.tab, c.file]);
  useEffect(
    () => () => {
      shown = null;
      post({ type: 'contextView', visible: false, folder: null, tab: 'memory', selected: null });
      forgetEnv();
    },
    [],
  );
  useEffect(forgetEnv, [c.folder, c.tab]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (c.tab === 'memory' && c.file) setCtx(ui, onUi, { file: null });
      else if (c.tab === 'settings' && c.group) setCtx(ui, onUi, { group: null });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const folders = view?.folders ?? [];
  const folder = view?.folder ?? c.folder;
  return (
    <>
      {folders.length > 1 && (
        <label class="ctx-folder">
          <Icon name="root-folder" />
          <span class="sr-only">Workspace folder</span>
          <select aria-label="Workspace folder" value={folder ?? ''} onChange={(e) => setCtx(ui, onUi, { folder: (e.target as HTMLSelectElement).value, file: null })}>
            {folders.map((f) => (
              <option value={f.path} title={f.path}>
                {f.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <nav class="tabs small ctx-tabs" role="tablist" aria-label="Context views" onKeyDown={onTablistKey}>
        <button role="tab" aria-selected={c.tab === 'memory'} class={c.tab === 'memory' ? 'on' : ''} onClick={() => setCtx(ui, onUi, { tab: 'memory' })}>
          <Icon name="book" /> Memory
        </button>
        <button role="tab" aria-selected={c.tab === 'settings'} class={c.tab === 'settings' ? 'on' : ''} onClick={() => setCtx(ui, onUi, { tab: 'settings' })}>
          <Icon name="settings" /> Settings
        </button>
      </nav>
      {c.tab === 'memory' ? <MemoryList ui={ui} onUi={onUi} view={view?.tab === 'memory' ? view.memory : undefined} /> : <SettingsList ui={ui} onUi={onUi} view={view?.tab === 'settings' ? view.settings : undefined} />}
    </>
  );
}

function MemoryList({ ui, onUi, view }: { ui: UiState; onUi: OnUi; view?: ContextMemoryView }) {
  const c = ctxUi(ui);
  const files = view ? filterFiles(view.files, ui.search) : [];
  const groups = SCOPES.map((scope) => ({ scope, list: files.filter((f) => f.scope === scope) })).filter((g) => g.list.length);
  const ordered = groups.flatMap((g) => g.list);
  const active = ordered.find((f) => f.id === c.file);
  const listbox = useListbox({
    prefix: 'ctx',
    label: 'Instruction and memory files',
    keys: ordered.map((f) => f.id),
    active: active?.id,
    onSelect: (i) => setCtx(ui, onUi, { file: ordered[i].id }),
  });
  return (
    <>
      <div class="defs-tools">
        <button class="btn primary" onClick={() => post({ type: 'contextAction', folder: view?.folder ?? c.folder, action: 'newClaudeMd' })} title="Create a project, local or user CLAUDE.md">
          <Icon name="add" /> CLAUDE.md
        </button>
        <button
          class="btn"
          disabled={!view?.canCreate.memory}
          onClick={() => post({ type: 'contextAction', folder: view?.folder ?? c.folder, action: 'newMemory' })}
          title={!view?.folder ? 'Open a folder first' : view.memoryReadOnly ? view.memoryReadOnly : 'Write a memory file and add it to MEMORY.md'}
        >
          <Icon name="lightbulb" /> Memory
        </button>
        <button class="icon-btn" title="Rescan" aria-label="Rescan the instruction and memory files" onClick={() => post({ type: 'contextAction', folder: view?.folder ?? c.folder, action: 'refresh' })}>
          <Icon name="refresh" />
        </button>
      </div>
      <label class="search">
        <Icon name="search" />
        <input placeholder="Filter files" aria-label="Filter the instruction and memory files" value={ui.search} onInput={(e) => onUi({ search: (e.target as HTMLInputElement).value })} />
      </label>
      {!view ? (
        <div class="run-list">
          <div class="muted pad">Scanning…</div>
        </div>
      ) : ordered.length ? (
        <div class="run-list" {...listbox}>
          {groups.map(({ scope, list }) => (
            <div key={scope} role="group" aria-labelledby={`ctx-group-${scope}`}>
              <div class="group-head" id={`ctx-group-${scope}`} role="presentation" title={SCOPE_HELP[scope]}>
                <span class="ellipsis">{SCOPE_LABEL[scope]}</span>
                <span class="grow" />
                <span class="count-plain">{fmtCount(list.length)}</span>
              </div>
              {list.map((f) => (
                <FileCard key={f.id} f={f} selected={f === active} onClick={() => setCtx(ui, onUi, { file: f.id })} />
              ))}
            </div>
          ))}
        </div>
      ) : (
        <div class="run-list">
          <div class="muted pad">{view.files.length ? 'No files match.' : 'No instruction or memory files found.'}</div>
        </div>
      )}
    </>
  );
}

function FileCard({ f, selected, onClick }: { f: ContextFile; selected: boolean; onClick: () => void }) {
  return (
    <div id={optionId('ctx', f.id)} class={`run-card ${selected ? 'selected' : ''} ${f.load === 'off' ? 'dim' : ''}`} onClick={onClick} role="option" aria-selected={selected} title={f.path}>
      <div class="run-card-top">
        <Icon name={KIND_ICON[f.kind]} class={f.load === 'startup' ? 'tone-accent' : 'muted'} />
        <span class="run-card-name">{fileTitle(f)}</span>
        <span class="run-card-time" title={TOKENS_HELP}>
          {tokensText(f.tokens)}
        </span>
      </div>
      <div class="run-card-meta">
        <span>{LOAD_LABEL[f.load]}</span>
        {f.kind !== 'claude-md' && <span>{KIND_LABEL[f.kind]}</span>}
        {f.error && <span class="tone-warn">unreadable</span>}
        {f.memory && !f.memory.inIndex && <span class="tone-warn">not indexed</span>}
        {f.memory?.type && <span>{f.memory.type}</span>}
        {f.mtime && <span title="Modified">{fmtAgo(Date.now() - f.mtime)}</span>}
      </div>
    </div>
  );
}

function SettingsList({ ui, onUi, view }: { ui: UiState; onUi: OnUi; view?: SettingsView }) {
  const c = ctxUi(ui);
  const entries = view ? filterEntries(view.entries, ui.search) : [];
  const groups = SETTINGS_GROUPS.map((g) => ({ g, n: entries.filter((e) => e.group === g).length }));
  const keys = ['all', ...SETTINGS_GROUPS];
  const listbox = useListbox({
    prefix: 'ctxg',
    label: 'Settings groups',
    keys,
    active: c.group ?? 'all',
    onSelect: (i) => setCtx(ui, onUi, { group: i === 0 ? null : SETTINGS_GROUPS[i - 1] }),
  });
  const issues = view ? view.sources.reduce((n, s) => n + s.issues + (s.error ? 1 : 0), 0) : 0;
  return (
    <>
      <div class="defs-tools">
        <button class="btn" onClick={() => post({ type: 'contextAction', folder: view?.folder ?? c.folder, action: 'refresh' })}>
          <Icon name="refresh" /> Reload settings
        </button>
      </div>
      <label class="search">
        <Icon name="search" />
        <input placeholder="Filter settings" aria-label="Filter the settings by key, value or description" value={ui.search} onInput={(e) => onUi({ search: (e.target as HTMLInputElement).value })} />
      </label>
      {!view ? (
        <div class="run-list">
          <div class="muted pad">Reading settings…</div>
        </div>
      ) : (
        <div class="run-list" {...listbox}>
          <div id={optionId('ctxg', 'all')} class={`run-card ${!c.group ? 'selected' : ''}`} role="option" aria-selected={!c.group} onClick={() => setCtx(ui, onUi, { group: null })}>
            <div class="run-card-top">
              <Icon name="list-flat" class="muted" />
              <span class="run-card-name">All settings</span>
              <span class="run-card-time">{fmtCount(entries.length)}</span>
            </div>
            <div class="run-card-meta">
              <span>{plural(view.sources.filter((s) => s.exists && s.active).length, 'file')} in effect</span>
              {issues > 0 && <span class="tone-warn">{plural(issues, 'issue')}</span>}
            </div>
          </div>
          {groups.map(({ g, n }) => (
            <div id={optionId('ctxg', g)} class={`run-card ${c.group === g ? 'selected' : ''} ${n ? '' : 'dim'}`} role="option" aria-selected={c.group === g} onClick={() => setCtx(ui, onUi, { group: g })}>
              <div class="run-card-top">
                <Icon name={SETTINGS_GROUP_ICON[g]} class={n ? 'tone-accent' : 'muted'} />
                <span class="run-card-name">{SETTINGS_GROUP_LABEL[g]}</span>
                <span class="run-card-time">{n || '–'}</span>
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

// ---------------------------------------------------------------- main area

export function ContextMain(props: { ui: UiState; onUi: OnUi }) {
  const { ui, onUi } = props;
  const c = ctxUi(ui);
  const s = useStore();
  const view = s.view;
  if (!view || view.tab !== c.tab) return <Empty icon="loading~spin" title="Reading…" />;
  if (view.error) {
    return (
      <Empty icon="warning" title="Could not read the context">
        {view.error}
      </Empty>
    );
  }
  if (c.tab === 'settings') return view.settings ? <SettingsPanel view={view.settings} group={c.group} search={ui.search} env={s.env} onGroup={(g) => setCtx(ui, onUi, { group: g })} /> : <Empty icon="loading~spin" title="Reading…" />;
  const m = view.memory;
  if (!m) return <Empty icon="loading~spin" title="Reading…" />;
  const file = c.file ? m.files.find((f) => f.id === c.file) : undefined;
  const select = (id: string | null) => setCtx(ui, onUi, { file: id });
  return file ? <FilePanel f={file} m={m} content={s.file?.id === file.id ? s.file : null} onSelect={select} /> : <MemoryOverview m={m} onSelect={select} />;
}

const act = (folder: string | null, action: 'open' | 'delete', id: string) => (e: Event) => {
  e.stopPropagation();
  post({ type: 'contextAction', folder, action, id });
};

function MemoryOverview({ m, onSelect }: { m: ContextMemoryView; onSelect: (id: string) => void }) {
  const startup = m.files.filter((f) => f.load === 'startup');
  const demand = m.files.filter((f) => f.load === 'demand');
  const memories = m.files.filter((f) => f.kind === 'memory');
  const byId = new Map(m.files.map((f) => [f.id, f]));
  return (
    <section class="run">
      <header class="run-header">
        <div class="run-title-row">
          <h1>Memory &amp; instructions</h1>
        </div>
        <p class="run-desc">
          The CLAUDE.md files, rules, imports and auto memory Claude Code applies {m.folder ? `in ${baseName(m.folder)}` : 'with no folder open'}. Files marked “at startup” are in the context of every
          new session; the others load when Claude works with matching files or recalls them.
        </p>
        <div class="stats">
          <Stat label="At startup" value={fmtCount(startup.length)} sub="files" title="Files in the context of every new session" />
          <Stat label="Startup context" value={tokensText(m.startupTokens)} sub={`${fmtChars(m.startupChars)} chars`} title={`${TOKENS_HELP} MEMORY.md counts up to its first 200 lines.`} />
          <Stat label="On demand" value={fmtCount(demand.length)} sub="files" title={LOAD_HELP.demand} />
          <Stat label="Memories" value={fmtCount(memories.length)} sub={m.memoryEnabled ? undefined : 'auto memory off'} title={SCOPE_HELP.memory} />
        </div>
        <div class="actions">
          <button class="btn primary" onClick={() => post({ type: 'contextAction', folder: m.folder, action: 'newClaudeMd' })} disabled={!m.canCreate.project && !m.canCreate.local && !m.canCreate.user}>
            <Icon name="add" /> New CLAUDE.md
          </button>
          <button class="btn" onClick={() => post({ type: 'contextAction', folder: m.folder, action: 'newMemory' })} disabled={!m.canCreate.memory}>
            <Icon name="lightbulb" /> New memory
          </button>
          <button class="btn ghost" onClick={() => post({ type: 'contextAction', folder: m.folder, action: 'refresh' })}>
            <Icon name="refresh" /> <span class="btn-label">Rescan</span>
          </button>
        </div>
        {m.truncated && (
          <div class="banner tone-warn">
            <Icon name="warning" />
            <span>The scan stopped at its limits ({m.limits?.length ? m.limits.join('; ') : 'files, folders or depth'}): some files may be missing.</span>
          </div>
        )}
        {m.memoryReadOnly && (
          <div class="banner">
            <Icon name="lock" />
            <span>{m.memoryReadOnly}</span>
          </div>
        )}
        {m.notes.map((n) => (
          <div class="banner">
            <Icon name="info" />
            <span>{n}</span>
          </div>
        ))}
        {!m.memoryEnabled && m.memoryNote && (
          <div class="banner">
            <Icon name="circle-slash" />
            <span>{m.memoryNote}</span>
          </div>
        )}
        <SessionBanner m={m} />
      </header>
      <div class="tab-body">
        {!m.files.length ? (
          <Empty icon="book" title="No instruction files">
            Create a CLAUDE.md with the project’s commands and conventions: Claude reads it at the start of every session.
          </Empty>
        ) : (
          <table class="token-table defs-table ctx-table">
            <thead>
              <tr>
                <th>File</th>
                <th>Scope</th>
                <th>Loads</th>
                <th class="num">Chars</th>
                <th class="num" title={TOKENS_HELP}>
                  ~Tokens
                </th>
                <th>Modified</th>
                <th>Imported by</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {m.files.map((f) => (
                <tr class={f.load === 'off' ? 'dim' : ''} onClick={() => onSelect(f.id)} title={f.path}>
                  <td class="ellipsis">
                    <Icon name={KIND_ICON[f.kind]} class="muted" />{' '}
                    <button
                      type="button"
                      class="row-link"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelect(f.id);
                      }}
                    >
                      {fileTitle(f)}
                    </button>
                  </td>
                  <td class="ellipsis">
                    <span class="chip" title={SCOPE_HELP[f.scope]}>
                      {SCOPE_LABEL[f.scope]}
                    </span>{' '}
                    <FileFlags f={f} />
                  </td>
                  <td>
                    <LoadChip load={f.load} note={f.loadNote} />
                  </td>
                  <td class="num">{fmtChars(f.chars)}</td>
                  <td class="num" title={TOKENS_HELP}>
                    {tokensText(f.tokens)}
                  </td>
                  <td>{f.mtime ? fmtAgo(Date.now() - f.mtime) : <span class="muted">–</span>}</td>
                  <td class="ellipsis muted">{f.importedBy?.length ? f.importedBy.map((id) => (byId.get(id) ? fileTitle(byId.get(id)!) : '?')).join(', ') : '–'}</td>
                  <td class="row-actions">
                    {f.kind !== 'managed-setting' && (
                      <button class="icon-btn" title={f.readOnly ? 'Open (read-only)' : 'Open in the editor'} aria-label={`Open ${fileTitle(f)}`} onClick={act(m.folder, 'open', f.id)}>
                        <Icon name="go-to-file" />
                      </button>
                    )}
                    {f.deletable && (
                      <button class="icon-btn danger" title="Delete (moves the file to the trash, after confirmation)" aria-label={`Delete ${fileTitle(f)}`} onClick={act(m.folder, 'delete', f.id)}>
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

function SessionBanner({ m }: { m: ContextMemoryView }) {
  const s = m.session;
  if (!s) return null;
  const absent = m.files.filter((f) => f.session === 'absent' && f.load === 'startup');
  return (
    <div class="banner">
      <Icon name="history" />
      <span>
        The latest session here{s.at ? ` (${fmtAgo(Date.now() - s.at)})` : ''} loaded {plural(s.files.length, 'instruction file')}
        {s.nested.length ? ` and ${fmtCount(s.nested.length)} on demand` : ''}.
        {absent.length > 0 && <span class="muted"> Not in it: {absent.map(fileTitle).join(', ')}.</span>}
        {s.unknown.length > 0 && <span class="muted"> Also loaded, not found here: {s.unknown.map((u) => `${baseName(u.path)} (${u.type})`).join(', ')}.</span>}
      </span>
    </div>
  );
}

function FilePanel({ f, m, content, onSelect }: { f: ContextFile; m: ContextMemoryView; content: ContextFileContent | null; onSelect: (id: string | null) => void }) {
  const byId = new Map(m.files.map((x) => [x.id, x]));
  const link = (id: string) => {
    const x = byId.get(id);
    return x ? (
      <button class="link" onClick={() => onSelect(id)} title={x.path}>
        {fileTitle(x)}
      </button>
    ) : null;
  };
  const idx = f.kind === 'memory-index' ? m.memoryIndex : undefined;
  return (
    <section class="run">
      <header class="run-header">
        <div class="run-title-row">
          <Icon name={KIND_ICON[f.kind]} class={f.load === 'startup' ? 'tone-accent' : 'muted'} />
          <h1>{fileTitle(f)}</h1>
          <span class="chip" title={SCOPE_HELP[f.scope]}>
            {SCOPE_LABEL[f.scope]} · {KIND_LABEL[f.kind]}
          </span>
          <LoadChip load={f.load} note={f.loadNote} />
          <SessionChip f={f} />
          {f.readOnly && <span class="chip">read-only</span>}
          <FileFlags f={f} />
        </div>
        {f.memory?.description && <p class="run-desc def-desc">{f.memory.description}</p>}
        <div class="run-ids">
          {f.kind !== 'managed-setting' && (
            <button class="link mono ellipsis" title={f.path} onClick={act(m.folder, 'open', f.id)}>
              <Icon name="go-to-file" /> {f.display}
            </button>
          )}
          <button class="link" onClick={() => onSelect(null)}>
            <Icon name="list-flat" /> All files
          </button>
        </div>
        {f.loadNote && (
          <div class="banner">
            <Icon name="info" />
            <span>{f.loadNote}</span>
          </div>
        )}
        {f.error && (
          <div class="banner tone-warn">
            <Icon name="warning" />
            <span>{f.error}</span>
          </div>
        )}
        {f.memory?.problem && (
          <div class="banner tone-warn">
            <Icon name="warning" />
            <span>{f.memory.problem}</span>
          </div>
        )}
        <div class="stats">
          <Stat label="Characters" value={fmtChars(f.chars)} />
          <Stat label="Tokens" value={tokensText(f.tokens)} sub="estimate" title={TOKENS_HELP} />
          <Stat label="Size" value={fmtBytes(f.bytes)} />
          <Stat label="Modified" value={f.mtime ? fmtAgo(Date.now() - f.mtime) : '–'} title={f.mtime ? new Date(f.mtime).toLocaleString() : undefined} />
        </div>
        <div class="actions">
          {f.kind !== 'managed-setting' && (
            <button class="btn" onClick={act(m.folder, 'open', f.id)}>
              <Icon name={f.readOnly ? 'go-to-file' : 'edit'} /> {f.readOnly ? 'Open (read-only)' : 'Open'}
            </button>
          )}
          {f.deletable && (
            <button class="btn danger" onClick={act(m.folder, 'delete', f.id)} title={f.kind === 'memory' ? 'Moves the file to the trash and removes its line from MEMORY.md, after confirmation' : 'Moves the file to the trash, after confirmation'}>
              <Icon name="trash" /> Delete
            </button>
          )}
          {f.kind !== 'managed-setting' && (
            <button class="btn ghost" onClick={() => post({ type: 'copy', text: f.path })}>
              <Icon name="copy" /> <span class="btn-label">Copy path</span>
            </button>
          )}
        </div>
      </header>
      <div class="tab-body def-body">
        {(f.importedBy?.length || f.imports?.length || f.rulePaths?.length || f.memory) && (
          <dl class="facts">
            {f.importedBy && f.importedBy.length > 0 && (
              <>
                <dt>Imported by</dt>
                <dd>
                  {f.importedBy.map((id, i) => (
                    <>
                      {i > 0 && ', '}
                      {link(id) ?? '?'}
                    </>
                  ))}
                  {f.depth ? <span class="muted"> (depth {f.depth})</span> : null}
                </dd>
              </>
            )}
            {f.imports && f.imports.length > 0 && (
              <>
                <dt>Imports</dt>
                <dd>
                  {f.imports.map((imp) => (
                    <div class="ctx-import">
                      <span class="mono">@{imp.raw}</span>{' '}
                      {imp.id ? (
                        link(imp.id)
                      ) : imp.missing ? (
                        <span class="muted" title="No such file: Claude Code ignores it (it may just be an @mention).">
                          not found
                        </span>
                      ) : imp.tooDeep ? (
                        <span class="tone-warn">beyond 5 hops: not loaded</span>
                      ) : imp.cycle ? (
                        <span class="muted">cycle: already imported</span>
                      ) : null}
                    </div>
                  ))}
                </dd>
              </>
            )}
            {f.rulePaths && f.rulePaths.length > 0 && (
              <>
                <dt>Paths</dt>
                <dd class="mono">{f.rulePaths.join(', ')}</dd>
              </>
            )}
            {f.memory && (
              <>
                <dt>name</dt>
                <dd class="mono">{f.memory.name ?? <span class="tone-warn">missing</span>}</dd>
                <dt>description</dt>
                <dd>{f.memory.description ?? <span class="tone-warn">missing</span>}</dd>
                <dt>type</dt>
                <dd class="mono">{f.memory.type ? <span class={f.memory.typeValid ? '' : 'tone-warn'}>{f.memory.type}</span> : <span class="tone-warn">missing</span>}</dd>
                <dt>In MEMORY.md</dt>
                <dd>{f.memory.inIndex ? (f.memory.indexTitle ?? 'yes') : <span class="tone-warn">no line points to it</span>}</dd>
                {(f.memory.other ?? []).map(([k, v]) => (
                  <>
                    <dt class="mono">{k}</dt>
                    <dd class="mono">{v}</dd>
                  </>
                ))}
              </>
            )}
          </dl>
        )}
        {idx && <IndexTable idx={idx} byId={byId} onSelect={onSelect} />}
        {content?.frontmatter && content.frontmatter.length > 0 && !f.memory && (
          <>
            <div class="act-label">Frontmatter</div>
            <table class="token-table settings-table">
              <tbody>
                {content.frontmatter.map(([k, v]) => (
                  <tr>
                    <td class="mono">{k}</td>
                    <td class="mono">{v}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
        <div class="act-label">Content</div>
        {!content ? (
          <p class="muted">Loading…</p>
        ) : content.error ? (
          <p class="tone-warn">{content.error}</p>
        ) : content.text.trim() ? (
          <div class="def-prompt">
            <Markdown text={content.text} />
            {content.truncated && <p class="muted">… more: open the file to read it all.</p>}
          </div>
        ) : (
          <p class="muted">Empty.</p>
        )}
      </div>
    </section>
  );
}

function IndexTable({ idx, byId, onSelect }: { idx: NonNullable<ContextMemoryView['memoryIndex']>; byId: Map<string, ContextFile>; onSelect: (id: string) => void }) {
  return (
    <>
      <div class="act-label">
        Index · {plural(idx.entries.length, 'entry', 'entries')} · {plural(idx.lines, 'line')}{idx.tooLong ? ' (Claude Code loads the first 200)' : ''}
      </div>
      {idx.entries.length > 0 && (
        <table class="token-table ctx-index">
          <thead>
            <tr>
              <th class="num">Line</th>
              <th>Title</th>
              <th>File</th>
              <th>Hook</th>
            </tr>
          </thead>
          <tbody>
            {idx.entries.map((e) => (
              <tr>
                <td class="num muted">{e.line}</td>
                <td>{e.title}</td>
                <td class="mono">
                  {e.missing ? (
                    <span class="tone-warn" title="No such file in the memory folder">
                      <Icon name="warning" /> {e.target}
                    </span>
                  ) : e.id && byId.has(e.id) ? (
                    <button class="link mono" onClick={() => onSelect(e.id!)}>
                      {e.target}
                    </button>
                  ) : (
                    e.target
                  )}
                </td>
                <td class="muted">{e.hook ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {idx.unindexed.length > 0 && (
        <div class="banner tone-warn">
          <Icon name="warning" />
          <span>
            Not in the index:{' '}
            {idx.unindexed.map((id, i) => (
              <>
                {i > 0 && ', '}
                {byId.has(id) ? (
                  <button class="link" onClick={() => onSelect(id)}>
                    {fileTitle(byId.get(id)!)}
                  </button>
                ) : (
                  '?'
                )}
              </>
            ))}
            . Claude finds memories through MEMORY.md, so it may never recall these.
          </span>
        </div>
      )}
    </>
  );
}

// ---------------------------------------------------------------- settings

function SettingsPanel({ view, group, search, env, onGroup }: { view: SettingsView; group: SettingsGroup | null; search: string; env: EnvValues; onGroup: (g: SettingsGroup | null) => void }) {
  const src = new Map(view.sources.map((s) => [s.id, s]));
  const entries = filterEntries(view.entries, search);
  const shown = SETTINGS_GROUPS.filter((g) => !group || g === group)
    .map((g) => ({ g, list: entries.filter((e) => e.group === g) }))
    .filter((x) => x.list.length || x.g === group);
  const inEffect = view.sources.filter((s) => s.exists && s.active);
  const issues = view.entries.reduce((n, e) => n + (e.issues?.length ?? 0), 0);
  const overridden = view.entries.filter((e) => e.overridden.length).length;
  return (
    <section class="run">
      <header class="run-header">
        <div class="run-title-row">
          <h1>Effective settings</h1>
          {view.schema && (
            <span class="chip" title={`Descriptions and checks from ${view.schema.path}`}>
              schema {view.schema.version ?? ''}
            </span>
          )}
        </div>
        <p class="run-desc">
          The settings Claude Code would use {view.folder ? `in ${baseName(view.folder)}` : 'with no folder open'}, merged from the files below. Read-only: click a key to open its file at that line.
        </p>
        <div class="stats">
          <Stat label="Files in effect" value={fmtCount(inEffect.length)} sub={`of ${fmtCount(view.sources.length)}`} />
          <Stat label="Settings" value={fmtCount(view.entries.length)} />
          <Stat label="Overridden" value={fmtCount(overridden)} title="Settings whose value replaces one from a lower scope" />
          <Stat label="Issues" value={fmtCount(issues + view.sources.filter((s) => s.error).length)} title="Syntax errors, unknown keys and values that do not match the schema" />
        </div>
        {view.schemaError && (
          <div class="banner tone-warn">
            <Icon name="warning" />
            <span>{view.schemaError}</span>
          </div>
        )}
        {view.notes.map((n) => (
          <div class="banner">
            <Icon name="info" />
            <span>{n}</span>
          </div>
        ))}
      </header>
      <div class="tab-body def-body">
        <div class="act-label">Files (lowest precedence first)</div>
        <table class="token-table ctx-sources">
          <thead>
            <tr>
              <th>Scope</th>
              <th>File</th>
              <th>Status</th>
              <th class="num">Keys</th>
              <th class="num">Issues</th>
            </tr>
          </thead>
          <tbody>
            {view.sources.map((s) => (
              <tr class={s.exists && s.active ? '' : 'dim'}>
                <td>
                  <span class="chip" title={s.label}>
                    {SETTINGS_SCOPE_LABEL[s.scope]}
                  </span>
                </td>
                <td class="ellipsis" title={s.path}>
                  {s.exists && s.id !== 'mdm' ? (
                    <button class="link mono" onClick={() => openSetting(view.folder, s.id, [])}>
                      {s.display}
                    </button>
                  ) : (
                    <span class="mono muted">{s.display}</span>
                  )}
                </td>
                <td>
                  {s.error ? (
                    <span class="tone-warn" title={s.error}>
                      <Icon name="warning" /> {s.error}
                    </span>
                  ) : !s.exists ? (
                    <span class="muted">not present</span>
                  ) : !s.active ? (
                    <span class="muted" title={s.note}>
                      not used{s.note ? `: ${s.note}` : ''}
                    </span>
                  ) : (
                    <span>
                      in effect{s.mtime ? <span class="muted"> · {fmtAgo(Date.now() - s.mtime)}</span> : null}
                      {s.note ? <span class="muted"> · {s.note}</span> : null}
                    </span>
                  )}
                </td>
                <td class="num">{s.exists ? s.keys : '–'}</td>
                <td class="num">{s.issues ? <span class="tone-warn">{fmtCount(s.issues)}</span> : <span class="muted">–</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <ul class="ctx-invisible muted" aria-label="Sources not visible here">
          {view.invisible.map((t) => (
            <li>
              <Icon name="eye-closed" /> {t}
            </li>
          ))}
        </ul>
        {group && (
          <p>
            <button class="link" onClick={() => onGroup(null)}>
              <Icon name="list-flat" /> All groups
            </button>
          </p>
        )}
        {shown.map(({ g, list }) => (
          <section class="ctx-group" aria-labelledby={`ctx-sg-${g}`}>
            <h2 class="ctx-group-head" id={`ctx-sg-${g}`}>
              <Icon name={SETTINGS_GROUP_ICON[g]} /> {SETTINGS_GROUP_LABEL[g]} <span class="count-plain muted">{fmtCount(list.length)}</span>
            </h2>
            {g === 'hooks' && <p class="muted ctx-note">Hooks are shown as counts per file; the hooks themselves are listed elsewhere.</p>}
            {g === 'env' && list.length > 0 && <p class="muted ctx-note">Values are hidden: reveal them one at a time. They are not saved or logged.</p>}
            {list.length ? list.map((e) => <EntryRow e={e} src={src} folder={view.folder} env={env} />) : <p class="muted">Nothing set.</p>}
          </section>
        ))}
        {!entries.length && <p class="muted">{view.entries.length ? 'No settings match the filter.' : 'No settings in any file.'}</p>}
      </div>
    </section>
  );
}

function openSetting(folder: string | null, source: string, path: string[]) {
  post({ type: 'contextAction', folder, action: 'openSetting', source, path });
}

function SourceChip({ id, src, folder, path, line }: { id: string; src: Map<string, SettingsSourceView>; folder: string | null; path: string[]; line?: number }) {
  const s = src.get(id);
  const label = s ? (s.id.startsWith('dropin-') ? `Managed: ${baseName(s.path)}` : s.id === 'mdm' ? 'Managed (MDM)' : SETTINGS_SCOPE_LABEL[s.scope]) : id;
  if (!s || id === 'mdm') {
    return (
      <span class="chip" title={s?.path}>
        {label}
      </span>
    );
  }
  return (
    <button class="chip chip-link" title={`${s.display}${line ? `, line ${line}` : ''}: open it there`} onClick={() => openSetting(folder, id, path)}>
      {label}
      {line ? `:${line}` : ''}
    </button>
  );
}

function ValueText({ v, source, path, env }: { v: SettingValue; source: string; path: string[]; env: EnvValues }) {
  if (v.secret === 'env' && path[0] === 'env' && path.length === 2) {
    const k = envKey(source, path[1]);
    const shown = env.has(k);
    const value = env.get(k);
    return (
      <span class="ctx-value">
        <span class="mono">{shown ? (value === undefined ? '…' : value === null ? '(not found)' : value) : '••••••'}</span>
        <button
          class="icon-btn"
          aria-pressed={shown}
          title={shown ? 'Hide the value' : 'Reveal this value (not saved or logged)'}
          aria-label={`${shown ? 'Hide' : 'Reveal'} the value of ${path[1]}`}
          onClick={() => {
            const next = new Map(store.env);
            if (shown) next.delete(k);
            else {
              next.set(k, undefined);
              post({ type: 'contextAction', folder: store.view?.folder ?? null, action: 'revealEnv', source, key: path[1] });
            }
            store = { ...store, env: next };
            notify();
          }}
        >
          <Icon name={shown ? 'eye-closed' : 'eye'} />
        </button>
      </span>
    );
  }
  return (
    <span class="ctx-value mono" title={v.secret === 'hidden' ? 'Hidden: open the file to see it' : v.secret === 'redacted' ? 'Parts that look secret are hidden' : undefined}>
      {v.text}
      {v.secret === 'hidden' && <Icon name="lock" class="muted" />}
    </span>
  );
}

function EntryRow({ e, src, folder, env }: { e: SettingEntry; src: Map<string, SettingsSourceView>; folder: string | null; env: EnvValues }) {
  const key = e.path.join('.');
  const openable = e.source !== 'mdm' && src.get(e.source)?.exists;
  return (
    <div class="ctx-entry">
      <div class="ctx-entry-head">
        {openable ? (
          <button class="link mono ctx-key" title={`Open ${src.get(e.source)?.display ?? ''}${e.line ? ` at line ${e.line}` : ''}`} onClick={() => openSetting(folder, e.source, e.path)}>
            {key}
          </button>
        ) : (
          <span class="mono ctx-key">{key}</span>
        )}
        {e.kind !== 'array' && !e.hookCounts && <ValueText v={e.value} source={e.source} path={e.path} env={env} />}
        <span class="grow" />
        {e.issues?.map((i) => (
          <span class={`chip ${i.severity === 'error' ? 'tone-err' : 'tone-warn'}`} title={i.message}>
            <Icon name="warning" /> {i.message.length > 60 ? `${i.message.slice(0, 60)}…` : i.message}
          </span>
        ))}
        <SourceChip id={e.source} src={src} folder={folder} path={e.path} line={e.line} />
      </div>
      {e.description && <div class="ctx-desc muted">{e.description.length > 300 ? `${e.description.slice(0, 300)}…` : e.description}</div>}
      {e.hookCounts && (
        <ul class="ctx-items">
          {e.hookCounts.map((h) => (
            <li>
              <span>
                {plural(h.count, 'hook command')}
              </span>
              <SourceChip id={h.source} src={src} folder={folder} path={e.path} />
            </li>
          ))}
        </ul>
      )}
      {e.items && (
        <ul class="ctx-items" aria-label={`Items of ${key}`}>
          {e.items.length ? (
            e.items.map((it) => (
              <li>
                <span class="mono ellipsis" title={it.value.text}>
                  {it.value.text}
                </span>
                <span class="grow" />
                {it.sources.map((sid, i) => (
                  <SourceChip id={sid} src={src} folder={folder} path={e.path} line={i === it.sources.length - 1 ? it.line : undefined} />
                ))}
              </li>
            ))
          ) : (
            <li class="muted">empty</li>
          )}
        </ul>
      )}
      {e.overridden.length > 0 && (
        <ul class="ctx-overridden" aria-label={`Values of ${key} that are overridden`}>
          {e.overridden.map((o) => (
            <li>
              <Icon name="arrow-small-right" class="muted" />
              <span class="muted">overrides</span>
              {o.path && <span class="mono muted">{o.path.join('.')}</span>}
              <ValueText v={o.value} source={o.source} path={o.path ?? e.path} env={env} />
              <SourceChip id={o.source} src={src} folder={folder} path={o.path ?? e.path} line={o.line} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
