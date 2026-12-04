/**
 * 团队模板（第 31 项）的接口形状与纯逻辑。接口见契约 9.10 / `awb_cp/team/templates.py`。
 * 快照、预览、安装结果的字段以契约描述为准，读的时候一律容错：缺字段不崩、复数 / 单数的 kind 都认。
 */
import { teamPath, teamSettingsPath } from '../nav';
import { teamApi } from '../api';
import type { Engine } from '../employees/types';
import { templateDetailOptions, templateInstallsOptions, templateListOptions } from '../query/pageQueries';
import { useTeamQuery } from '../query/useTeamQuery';

export const TEMPLATE_KINDS = ['employee', 'skill', 'squad', 'workflow', 'quick_action', 'label', 'skill_label', 'view', 'autopilot'] as const;
export type PublishKind = (typeof TEMPLATE_KINDS)[number];
/** Published snapshots retain the item types available when they were created. */
export const INSTALL_KINDS = [...TEMPLATE_KINDS, 'project', 'goal'] as const;
export type TemplateKind = (typeof INSTALL_KINDS)[number];

/** 发布接口的字段名：`employee` → `employee_ids` */
export const kindField = (kind: TemplateKind) => `${kind}_ids` as const;

export interface TeamTemplate {
  id: string;
  name: string;
  description?: string;
  source_space_id?: string;
  source_space_name?: string;
  published_by?: string;
  published_by_name?: string;
  status?: string;
  /** `{employees: n, skills: n, ...}` */
  summary?: Partial<Record<string, number>>;
  install_count?: number;
  /** 每次「发布新版本」加 1 */
  version?: number;
  /** 服务端算好的「我能不能撤回」（发布人或来源团队空间 owner / admin）；没给就按「是不是我发布的」 */
  can_withdraw?: boolean;
  created_at?: string;
  /** 详情接口才有：发布时的快照 */
  content?: TemplateContent;
  /** 详情接口才有：模板内 key → 缺了就装不起来的 key（小队的队长、自动化的执行方、工作流处理人和筛选标签） */
  needs?: Record<string, string[]>;
  /** 详情接口才有：发布时在来源团队空间里选的对象 `{employee_ids: [...]}`，「发布新版本」预先勾上 */
  source_ids?: Partial<Record<string, string[]>>;
}

/** 快照里互相引用用 key（`e1`、`s2`…），不是团队空间里的 id */
export interface TemplateEmployee {
  key: string;
  name: string;
  avatar?: string | null;
  description?: string;
  instructions?: string;
  skill_keys?: string[];
  /** 只有变量名，值不进模板 */
  env_keys?: string[];
  engine?: string;
}
export interface TemplateSkill {
  key: string;
  name: string;
  description?: string;
  files?: { path: string }[];
  label_keys?: string[];
}
export interface TemplateSquad {
  key: string;
  name: string;
  description?: string;
  avatar?: string | null;
  leader_key?: string | null;
  members?: { employee_key: string | null }[];
}
export interface TemplateWorkflowStep {
  status_key: string;
  status?: { name: string };
}
export interface TemplateWorkflow {
  key: string;
  name: string;
  description?: string;
  bindings?: TemplateBinding[];
  steps?: TemplateWorkflowStep[];
}
export interface TemplateBinding {
  key: string;
  kind: string;
  name: string;
  required: boolean;
  workflow_key?: string;
}

export const TEMPLATE_NAME_LIMITS: Partial<Record<TemplateKind, number>> = { workflow: 64, quick_action: 32, label: 64, skill_label: 64, view: 80 };

interface NamedItem {
  key: string;
  name: string;
}
interface TemplateQuickAction extends NamedItem {
  description?: string;
  prompt: string;
  target_type: string;
  target_key?: string;
}
interface TemplateView extends NamedItem {
  config: { scope?: string };
  bindings?: TemplateBinding[];
}
export interface TemplateActorRef {
  type: string;
  key: string | null;
}
export interface TemplateAutopilot {
  key: string;
  title: string;
  description?: string;
  bindings?: TemplateBinding[];
  assignee?: TemplateActorRef;
  triggers?: { label?: string; cron_expression?: string; timezone?: string }[];
}
export interface TemplateProject {
  key: string;
  title: string;
  description?: string;
  icon?: string;
  lead_key?: string | null;
  workflow_key?: string | null;
}
export interface TemplateGoal {
  key: string;
  title: string;
  description?: string;
  owner?: TemplateActorRef;
  /** 目标的另外四段（ADR-0036） */
  scope?: string;
  constraints?: string;
  done_when?: string;
  stop_if?: string;
  token_budget?: number | null;
}
export interface TemplateContent {
  projects?: TemplateProject[];
  goals?: TemplateGoal[];
  employees?: TemplateEmployee[];
  skills?: TemplateSkill[];
  squads?: TemplateSquad[];
  quick_actions?: TemplateQuickAction[];
  labels?: NamedItem[];
  skill_labels?: (NamedItem & { color: string; description?: string })[];
  views?: TemplateView[];
  autopilots?: TemplateAutopilot[];
  workflows?: TemplateWorkflow[];
}

export interface PreviewItem {
  kind: TemplateKind;
  key: string;
  name: string;
  /** 建议名：没撞名时等于 name */
  new_name: string;
  conflict: boolean;
  /** 撞名时本空间那个同名的对象（可以直接接上） */
  existing_id: string | null;
  /** 缺了就装不起来的 key */
  needs: string[];
  bindings?: TemplateBinding[];
  /** 数字员工：模板里的引擎、要填的环境变量名 */
  engine?: string;
  env_keys?: string[];
}

export interface ExistingOption {
  id: string;
  name: string;
}
/** 能「用本空间已有的」接上的种类；自动化只能新建或不装 */
export const USABLE_KINDS = ['employee', 'skill', 'squad', 'label', 'skill_label', 'workflow', 'view', 'quick_action', 'project'] as const satisfies readonly TemplateKind[];
export type UsableKind = (typeof USABLE_KINDS)[number];
export const isUsable = (kind: TemplateKind): kind is UsableKind => (USABLE_KINDS as readonly string[]).includes(kind);

export interface Preview {
  version: number;
  items: PreviewItem[];
  existing: Record<string, ExistingOption[]>;
}

export interface Runtime {
  engine: Engine;
  model: string;
  effort: string;
}

/** 每一项怎么装：新建（员工另带运行设置和环境变量）、用本空间已有的、不装 */
export type Choice =
  | { action: 'create'; name: string; runtime?: Runtime; env?: Record<string, string>; bindings?: Record<string, string | null> }
  | { action: 'use'; id: string }
  | { action: 'skip' };

export interface InstallRecordItem {
  kind: TemplateKind;
  key: string;
  id: string;
  name: string;
  /** 现在还在不在（删了、归档了算不在） */
  present: boolean;
}
export interface InstallRecord {
  id: string;
  template_id: string;
  template_name: string;
  template_version: number;
  /** 模板还在库里时它现在的版本；比装的新就是「有新版本」 */
  latest_version: number | null;
  installed_by_name?: string;
  created_at: string;
  status: 'installed' | 'undone';
  items: InstallRecordItem[];
}
export interface UndoResult extends InstallRecord {
  removed: { kind: string; id: string; name: string }[];
  kept: { kind: string; id: string; name: string; reason: string }[];
}

export interface CreatedItem {
  kind: TemplateKind;
  id: string;
  name: string;
}

export function installedItemPath(spaceId: string, item: CreatedItem): string {
  const id = encodeURIComponent(item.id);
  switch (item.kind) {
    case 'workflow': return teamSettingsPath(spaceId, 'workflows', { workflow: item.id });
    case 'quick_action': return teamSettingsPath(spaceId, 'quick-actions');
    case 'label': return teamSettingsPath(spaceId, 'labels');
    case 'skill_label': return teamSettingsPath(spaceId, 'labels', { resource_type: 'skill' });
    case 'view': return teamPath(spaceId, `issues?view=${id}`);
    default: return teamPath(spaceId, `${item.kind}s/${id}`);
  }
}

export const templatesApi = {
  publish: (spaceId: string, body: Record<string, unknown>) =>
    teamApi.post<TeamTemplate>(`/team/v1/spaces/${encodeURIComponent(spaceId)}/templates`, body),
  withdraw: (id: string) => teamApi.post(`/team/v1/templates/${encodeURIComponent(id)}/withdraw`, {}),
  publishVersion: (id: string, body: Record<string, unknown>) =>
    teamApi.post<TeamTemplate>(`/team/v1/templates/${encodeURIComponent(id)}/versions`, body),
  preview: (id: string, spaceId: string) =>
    teamApi.post<unknown>(`/team/v1/templates/${encodeURIComponent(id)}/preview`, { space_id: spaceId }),
  install: (id: string, spaceId: string, choices: Record<string, Choice>) =>
    teamApi.post<{ created?: unknown }>(`/team/v1/templates/${encodeURIComponent(id)}/install`, {
      space_id: spaceId,
      items: installItems(choices),
    }),
  undo: (installId: string) => teamApi.post<UndoResult>(`/team/v1/template-installs/${encodeURIComponent(installId)}/undo`, {}),
};

/** 安装接口的 items：员工的运行设置摊平成 engine / model / effort */
export function installItems(choices: Record<string, Choice>): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [key, c] of Object.entries(choices)) {
    if (c.action !== 'create') out[key] = { ...c };
    else {
      const item: Record<string, unknown> = { action: 'create', name: c.name.trim() };
      if (c.runtime) Object.assign(item, c.runtime, { env: c.env ?? {} });
      if (c.bindings) item.bindings = c.bindings;
      out[key] = item;
    }
  }
  return out;
}

/** 本团队空间装过的模板（新的在前）；`template:` 事件由 `pageRealtime.ts` 一起失效 */
export function useTemplateInstalls(spaceId: string) {
  const res = useTeamQuery<InstallRecord[]>(templateInstallsOptions(spaceId), []);
  return { ...res, installs: res.data };
}

/** 全公司已发布的模板；`template:` 事件（和 reset）由 `pageRealtime.ts` 失效 */
export function useTemplates() {
  const res = useTeamQuery<TeamTemplate[]>(templateListOptions(), []);
  return { ...res, templates: res.data };
}

/** 一个模板的详情（带快照）；`id` 为空串时不取 */
export function useTemplateDetail(id: string) {
  const res = useTeamQuery<TeamTemplate | null, TeamTemplate>(templateDetailOptions(id), null);
  return { ...res, template: res.data };
}

/** `employees` / `Employee` → `employee`；认不出来的返回 null */
export function normalizeKind(raw: unknown): TemplateKind | null {
  const k = String(raw ?? '').toLowerCase().replace(/s$/, '');
  return (INSTALL_KINDS as readonly string[]).includes(k) ? (k as TemplateKind) : null;
}

const str = (v: unknown) => (typeof v === 'string' ? v : v == null ? '' : String(v));

export function normalizePreview(raw: unknown): PreviewItem[] {
  const items = Array.isArray(raw) ? raw : [];
  const out: PreviewItem[] = [];
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    const r = it as Record<string, unknown>;
    const kind = normalizeKind(r.kind);
    const key = str(r.key);
    if (!kind || !key) continue;
    const name = str(r.name);
    out.push({
      kind,
      key,
      name,
      new_name: str(r.new_name) || name,
      conflict: Boolean(r.conflict),
      existing_id: str(r.existing_id) || null,
      needs: Array.isArray(r.needs) ? r.needs.map(str).filter(Boolean) : [],
      ...(Array.isArray(r.bindings) && { bindings: r.bindings as TemplateBinding[] }),
      ...(kind === 'employee' && {
        engine: str(r.engine),
        env_keys: Array.isArray(r.env_keys) ? r.env_keys.map(str).filter(Boolean) : [],
      }),
    });
  }
  return out;
}

export function normalizeFullPreview(raw: unknown): Preview {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const ex = (r.existing && typeof r.existing === 'object' ? r.existing : {}) as Record<string, unknown>;
  const existing = Object.fromEntries(
    Object.keys(ex).map((kind) => [
      kind,
      (Array.isArray(ex[kind]) ? (ex[kind] as Record<string, unknown>[]) : [])
        .map((o) => ({ id: str(o?.id), name: str(o?.name) }))
        .filter((o) => o.id),
    ]),
  ) as Record<UsableKind, ExistingOption[]>;
  return { version: Number(r.version) || 1, items: normalizePreview(r.items), existing };
}

/**
 * 安装结果 `created` 认三种形状：`[{kind,id,name}]`、`{employees: [{id,name}]}`、`{employees: {模板内 key: 新 id}}`
 * （最后一种名字从预览里按 key 找，改过名的用改后的）。
 */
export function normalizeCreated(raw: unknown, preview: PreviewItem[] = [], renames: Record<string, string> = {}): CreatedItem[] {
  const out: CreatedItem[] = [];
  const push = (kind: TemplateKind | null, v: unknown, key?: string) => {
    if (!kind) return;
    if (v && typeof v === 'object') {
      const r = v as Record<string, unknown>;
      const id = str(r.id);
      if (id) out.push({ kind, id, name: str(r.name ?? r.title) || id });
      return;
    }
    const id = str(v);
    if (!id) return;
    const item = preview.find((p) => p.key === key);
    out.push({ kind, id, name: (key && renames[key]) || item?.new_name || item?.name || id });
  };
  if (Array.isArray(raw)) {
    for (const v of raw) push(normalizeKind((v as Record<string, unknown> | null)?.kind), v);
  } else if (raw && typeof raw === 'object') {
    for (const [k, group] of Object.entries(raw as Record<string, unknown>)) {
      const kind = normalizeKind(k);
      if (Array.isArray(group)) group.forEach((v) => push(kind, v));
      else if (group && typeof group === 'object') for (const [key, v] of Object.entries(group)) push(kind, v, key);
    }
  }
  return out;
}

export type RenameProblem = 'empty' | 'taken' | 'duplicate';

/** 目标空间里的 Engine：模板里记的引擎认得就用它，认不得用 claude */
export const templateEngine = (raw: string | undefined): Engine => (raw === 'codex' ? 'codex' : 'claude');

/**
 * 预览拿到后每一项的默认处理：撞名的 Skill 直接用本空间同名的那个（多半就是同一个），其余新建、撞名的用建议名；
 * 员工的运行设置用模板里的引擎、模型留空（选择器按目录补上默认模型）。
 */
export function defaultChoices(items: PreviewItem[]): Record<string, Choice> {
  const out: Record<string, Choice> = {};
  for (const item of items) {
    if (item.kind === 'skill' && item.existing_id) out[item.key] = { action: 'use', id: item.existing_id };
    else if (item.kind === 'employee')
      out[item.key] = { action: 'create', name: item.new_name, runtime: { engine: templateEngine(item.engine), model: '', effort: '' }, env: {} };
    else out[item.key] = { action: 'create', name: item.new_name };
  }
  return out;
}

/** 依赖图：`needs` 是 key → 它要的 key */
const dependents = (needs: Record<string, string[]>, key: string) =>
  Object.keys(needs).filter((k) => needs[k]?.includes(key));

/**
 * 改一项的处理并带上依赖：改成「不装」时，离不开它的项（层层往上）一起不装；从「不装」改回来时，它离不开的
 * 项（层层往下）要是不装，就改回新建（`revive` 给出新建时的默认值）。
 */
export function applyChoice(
  choices: Record<string, Choice>,
  needs: Record<string, string[]>,
  key: string,
  next: Choice,
  revive: (key: string) => Choice,
): Record<string, Choice> {
  const out = { ...choices, [key]: next };
  const queue = [key];
  const visited = new Set(queue);
  while (queue.length) {
    const current = queue.shift()!;
    const action = out[current].action;
    if (action === 'use') continue;
    const related = action === 'skip' ? dependents(needs, current) : needs[current] ?? [];
    for (const relatedKey of related) {
      if (visited.has(relatedKey) || !out[relatedKey]) continue;
      visited.add(relatedKey);
      if (out[relatedKey].action === 'use') continue;
      if (action === 'skip') out[relatedKey] = { action: 'skip' };
      else if (out[relatedKey].action === 'skip') out[relatedKey] = revive(relatedKey);
      queue.push(relatedKey);
    }
  }
  return out;
}

/**
 * 新建项的名字检查：空的不行；撞了本空间现有的（预览里撞名且名字没改开）不行；和同类另一项新建的同名不行
 * （不分大小写、去首尾空格）。
 */
export function nameProblems(items: PreviewItem[], choices: Record<string, Choice>): Record<string, RenameProblem> {
  const norm = (s: string) => s.trim().toLowerCase();
  const problems: Record<string, RenameProblem> = {};
  const nameOf = (item: PreviewItem) => {
    const c = choices[item.key];
    return c?.action === 'create' ? norm(c.name) : null;
  };
  for (const item of items) {
    const name = nameOf(item);
    if (name === null) continue;
    if (!name) problems[item.key] = 'empty';
    else if (item.conflict && name === norm(item.name)) problems[item.key] = 'taken';
    else if (items.some((o) => o.key !== item.key && o.kind === item.kind && nameOf(o) === name)) problems[item.key] = 'duplicate';
  }
  return problems;
}

/** 全部新建、用模板里的名字（新建团队空间时：空间是空的，不会撞名） */
export function createAllChoices(content: TemplateContent | undefined, runtime: Runtime, selected: Set<string>): Record<string, Choice> {
  const out: Record<string, Choice> = {};
  for (const item of contentItems(content)) {
    if (!selected.has(item.key)) out[item.key] = { action: 'skip' };
    else out[item.key] = item.kind === 'employee' ? { action: 'create', name: item.name, runtime, env: {} } : { action: 'create', name: item.name };
  }
  return out;
}

/** 快照里的每一项（按种类顺序） */
export function contentItems(content: TemplateContent | undefined): { kind: TemplateKind; key: string; name: string }[] {
  if (!content) return [];
  const pick = <T extends { key: string }>(kind: TemplateKind, list: T[] | undefined, name: (o: T) => string) =>
    (list ?? []).map((o) => ({ kind, key: o.key, name: name(o) }));
  return [
    ...pick('skill_label', content.skill_labels, (o) => o.name),
    ...pick('skill', content.skills, (o) => o.name),
    ...pick('employee', content.employees, (o) => o.name),
    ...pick('squad', content.squads, (o) => o.name),
    ...pick('project', content.projects, (o) => o.title),
    ...pick('goal', content.goals, (o) => o.title),
    ...pick('workflow', content.projects || content.goals ? undefined : content.workflows, (o) => o.name),
    ...pick('quick_action', content.quick_actions, (o) => o.name),
    ...pick('label', content.labels, (o) => o.name),
    ...pick('view', content.views, (o) => o.name),
    ...pick('autopilot', content.autopilots, (o) => o.title),
  ];
}

/** 撤回按钮：服务端说了算；没说就看是不是我发布的 */
export function canWithdraw(tpl: TeamTemplate, myId: string | null | undefined): boolean {
  if (typeof tpl.can_withdraw === 'boolean') return tpl.can_withdraw;
  return !!myId && tpl.published_by === myId;
}

export const canManageSpace = (role: string | null | undefined) => role === 'owner' || role === 'admin';

/** 发布时勾选的一项依赖别的项（员工挂的 Skill、小队的 leader、自动化的执行员工、快捷操作的执行方） */
export interface Dependency {
  kind: PublishKind;
  id: string;
  name: string;
  needs: { kind: PublishKind; id: string; name: string }[];
}

export type Selection = Record<PublishKind, string[]>;

export const emptySelection = (): Selection => ({ employee: [], skill: [], squad: [], workflow: [], quick_action: [], label: [], skill_label: [], view: [], autopilot: [] });

/** 已勾的项里还缺哪些依赖没勾：每个缺依赖的项一条，`needs` 只列没勾上的 */
export function missingDeps(deps: Dependency[], selection: Selection): Dependency[] {
  const out: Dependency[] = [];
  for (const dep of deps) {
    if (!selection[dep.kind].includes(dep.id)) continue;
    const needs = dep.needs.filter((n) => !selection[n.kind].includes(n.id));
    if (needs.length) out.push({ ...dep, needs });
  }
  return out;
}

/** 补齐已勾项的全部依赖，包括刚补勾的项自己的依赖。 */
export function addMissing(selection: Selection, deps: Dependency[]): Selection {
  const next = { ...selection };
  let missing = missingDeps(deps, next);
  while (missing.length) {
    for (const dep of missing) {
      for (const n of dep.needs) {
        if (!next[n.kind].includes(n.id)) next[n.kind] = [...next[n.kind], n.id];
      }
    }
    missing = missingDeps(deps, next);
  }
  return next;
}
