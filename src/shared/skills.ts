// Skill helpers shared by the host, the data layer and the webview (no Node or VS Code dependency):
// sources and references, the estimated cost of loading a skill, and usage per skill from the
// views (sessions, workflow agents, agents outside workflows), like usageByAgentType.
import type { AgentSummary, RunView, SessionView, SkillDefinition, SkillRef, SkillSource, SkillUsage, SkillUse, SkillUser, StandaloneAgentView } from './protocol';
import { NESTED_KEY_PREFIX } from './protocol';
import { normalizeModelId, type PriceTable } from './pricing';
import { findRef, parseRef, refTo, resolveRef, sameRefTo, type Lookup } from './definitions';

export const SKILL_SOURCES: readonly SkillSource[] = ['project', 'user', 'plugin', 'listed'];

export const SKILL_SOURCE_LABEL: Record<SkillSource, string> = {
  project: 'Project',
  user: 'User',
  plugin: 'Plugin',
  listed: 'Listed only',
};

export const isSkillSource = (x: unknown): x is SkillSource => typeof x === 'string' && (SKILL_SOURCES as readonly string[]).includes(x);

/** SkillDefinition.id: 's' + 16 hex digits, with a counter suffix in the (unexpected) case of a collision. */
export const SKILL_ID_RE = /^s[0-9a-f]{16}(?:-\d{1,4})?$/;

export type SkillLookup = Lookup<SkillSource>;

export const skillRef = (s: SkillDefinition): SkillRef => refTo(s);
export const sameSkill = (s: SkillDefinition, ref?: Partial<SkillRef> | null): boolean => sameRefTo(s, ref);
/** Validates an untrusted (webview / command argument) skill reference: an id is authoritative. */
export const parseSkillRef = (x: unknown): SkillLookup | undefined => parseRef(x, SKILL_ID_RE, isSkillSource);
/** Strict lookup for actions: by id, or by source and name when exactly one skill matches. */
export const resolveSkill = (skills: SkillDefinition[], ref: SkillLookup): SkillDefinition | undefined => resolveRef(skills, ref);
/** Lookup for display (the webview's selection). */
export const findSkill = (skills: SkillDefinition[], ref: Partial<SkillRef> | null | undefined): SkillDefinition | undefined => findRef(skills, ref);

export const SKILL_ACTIONS = ['new', 'refresh', 'open', 'reveal', 'delete'] as const;
export type SkillAction = (typeof SKILL_ACTIONS)[number];

/** The extension command each dashboard action runs. */
export const SKILL_ACTION_COMMAND: Record<SkillAction, string> = {
  new: 'workflowLens.newSkill',
  refresh: 'workflowLens.refreshSkills',
  open: 'workflowLens.openSkill',
  reveal: 'workflowLens.revealSkill',
  delete: 'workflowLens.deleteSkill',
};

/**
 * Validates an untrusted `skillAction` message from the webview: a known action and, for the
 * actions on one skill, a valid reference (the host still resolves it strictly). Undefined when
 * the message is not valid.
 */
export function parseSkillAction(m: unknown): { action: 'new' | 'refresh' } | { action: 'open' | 'reveal' | 'delete'; ref: SkillLookup } | undefined {
  if (!m || typeof m !== 'object') return undefined;
  const action = (m as { action?: unknown }).action;
  if (action === 'new' || action === 'refresh') return { action };
  if (action !== 'open' && action !== 'reveal' && action !== 'delete') return undefined;
  const ref = parseSkillRef(m);
  return ref ? { action, ref } : undefined;
}

/** Names a skill answers to: its folder name and, when it differs, its frontmatter name (with the plugin prefix). */
export const skillNames = (s: Pick<SkillDefinition, 'name' | 'title' | 'plugin'>): string[] =>
  s.title ? [s.name, s.plugin ? `${s.plugin}:${s.title}` : s.title] : [s.name];

/** The skill behind a name used in a transcript, for links from agents: the effective one, else any. */
export function skillForName(skills: SkillDefinition[], name: string | undefined): SkillDefinition | undefined {
  if (!name) return undefined;
  const all = skills.filter((s) => skillNames(s).includes(name));
  return all.find((s) => !s.shadowedBy) ?? all[0];
}

/** The short name shown in chips: without the plugin prefix. */
export const shortSkillName = (name: string) => {
  const i = name.lastIndexOf(':');
  return i > 0 && i < name.length - 1 ? name.slice(i + 1) : name;
};

/** Distinct skills in a list of uses (failed calls left out), in first-use order. */
export const usedSkillNames = (uses: readonly SkillUse[] | undefined): string[] => [...new Set((uses ?? []).filter((u) => !u.failed).map((u) => u.name))];

// ---------------------------------------------------------------- the cost of loading a skill

/** A loaded skill body's approximate size in tokens (about 4 characters per token). */
export const approxTokens = (chars: number) => Math.max(0, Math.ceil(chars / 4));

/**
 * Estimated cost of `tokens` loaded into the context of `model`, at its uncached input price;
 * undefined when the model has no known price. (The body is then cached and re-read every turn;
 * this counts the load once.)
 */
export function skillLoadUsd(tokens: number, model: string | undefined, table: PriceTable): number | undefined {
  const id = normalizeModelId(model);
  const p = id ? table[id] : undefined;
  return p ? (tokens * p.input) / 1e6 : undefined;
}

// ---------------------------------------------------------------- usage

const MAX_USERS = 100;

/**
 * How each skill was used in the tracked sessions: activations by Claude, by the user and with
 * the user's prompt, when it was last used, who used it and the approximate tokens and cost of
 * the loads. User commands (/<name>) only count when `known(name)` says the name is a skill
 * (built-ins such as /model look the same); the others always count. Every transcript is
 * counted once.
 */
export function skillUsage(runs: RunView[], agents: StandaloneAgentView[], sessions: SessionView[], known?: (name: string) => boolean): Map<string, SkillUsage> {
  const out = new Map<string, SkillUsage>();
  const users = new Map<string, Map<string, SkillUser>>();
  const add = (uses: readonly SkillUse[] | undefined, who: Omit<SkillUser, 'count' | 'lastAt'>) => {
    if (!uses?.length) return;
    const key = `${who.kind}:${who.sessionId}:${who.runId ?? ''}:${who.agentKey ?? ''}:${who.agentId ?? ''}`;
    for (const u of uses) {
      if (u.by === 'user' && known && !known(u.name)) continue;
      let s = out.get(u.name);
      if (!s) out.set(u.name, (s = { claude: 0, user: 0, auto: 0, failed: 0, tokens: 0, usd: 0, unpriced: false, users: [] }));
      if (u.failed) s.failed++;
      else if (u.by === 'user') s.user++;
      else if (u.by === 'auto') s.auto++;
      else s.claude++;
      if (u.at && (!s.lastAt || u.at > s.lastAt)) s.lastAt = u.at;
      if (u.tokens) {
        s.tokens += u.tokens;
        if (u.usd === undefined) s.unpriced = true;
        else s.usd += u.usd;
      }
      let m = users.get(u.name);
      if (!m) users.set(u.name, (m = new Map()));
      let w = m.get(key);
      if (!w) m.set(key, (w = { ...who, count: 0 }));
      w.count++;
      if (u.at && (!w.lastAt || u.at > w.lastAt)) w.lastAt = u.at;
    }
  };
  for (const s of sessions) add(s.skills, { kind: 'session', sessionId: s.sessionId, label: 'Main conversation', context: s.title || `Session ${s.sessionId.slice(0, 8)}` });
  const visit = (a: StandaloneAgentView) => {
    add(a.skills, { kind: 'agent', sessionId: a.sessionId, agentId: a.agentId, label: a.label, context: a.agentType });
    for (const c of (a.children ?? []) as StandaloneAgentView[]) visit(c);
  };
  agents.forEach(visit);
  for (const r of runs) {
    const nested = (a: AgentSummary) => {
      for (const c of a.children ?? []) {
        add(c.skills, { kind: 'run', sessionId: r.sessionId, runId: r.runId, agentKey: `${NESTED_KEY_PREFIX}${c.agentId}`, agentId: c.agentId, label: c.label, context: r.name });
        nested(c);
      }
    };
    for (const a of [...r.agents, ...(r.superseded ?? [])]) {
      add(a.skills, { kind: 'run', sessionId: r.sessionId, runId: r.runId, agentKey: a.key, label: a.label, context: r.name });
      nested(a);
    }
  }
  for (const [name, s] of out) {
    s.users = [...(users.get(name)?.values() ?? [])].sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0) || b.count - a.count).slice(0, MAX_USERS);
  }
  return out;
}

/** The names that count as skills for user commands: every skill's names. */
export const knownSkillNames = (skills: SkillDefinition[]): ((name: string) => boolean) => {
  const set = new Set(skills.flatMap(skillNames));
  return (n) => set.has(n);
};

/** Attaches usage to the effective skill of each name (a shadowed skill is not the one that loaded). */
export function withSkillUsage(skills: SkillDefinition[], usage: Map<string, SkillUsage>): SkillDefinition[] {
  return skills.map((s) => {
    const u = s.shadowedBy ? undefined : skillNames(s).map((n) => usage.get(n)).find(Boolean);
    return u ? { ...s, usage: u } : s.usage ? { ...s, usage: undefined } : s;
  });
}

/** A compact key of the usage map, to tell whether views showing usage need a refresh. */
export function skillUsageKey(usage: Map<string, SkillUsage>): string {
  return [...usage]
    .map(([k, u]) => `${k}:${u.claude}:${u.user}:${u.auto}:${u.failed}:${u.lastAt ?? 0}:${u.tokens}:${Math.round(u.usd * 1e4)}:${u.users.length}`)
    .sort()
    .join('|');
}

/** "3× by Claude · 1× by you · 1× with your prompt" */
export function usageSummary(u: SkillUsage | undefined): string {
  if (!u) return 'unused';
  const parts = [u.claude ? `${u.claude}× by Claude` : '', u.user ? `${u.user}× by you` : '', u.auto ? `${u.auto}× with your prompt` : '', u.failed ? `${u.failed} failed` : ''].filter(Boolean);
  return parts.join(' · ') || 'unused';
}
