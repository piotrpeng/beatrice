/**
 * 任务视图的显示配置（照 Multica view-store）：视图模式、范围页签、筛选、排序、看板分组、泳道分组、
 * 表格的列 / 列宽 / 分组 / 层级、卡片属性、子任务开关、隐藏的状态列、甘特缩放。整份存进 localStorage，也整份存成「保存的视图」的 config。
 * 搜索词是临时的，不在这里。
 */
import type { BoardGrouping } from '../issues/IssueViews';
import type { IssueFilters, IssueSort, PropertyFilterValue } from '../issues/useIssues';

export type ViewMode = 'list' | 'board' | 'table' | 'swimlane' | 'gantt';
export type ScopeTab = 'all' | 'members' | 'employees';
export type SwimlaneGrouping = 'assignee' | 'project' | 'parent';
export type GanttZoom = 'day' | 'week' | 'month';
export type CardProp =
  | 'priority'
  | 'description'
  | 'assignee'
  | 'startDate'
  | 'dueDate'
  | 'project'
  | 'labels'
  | 'childProgress'
  | 'pullRequests';
export type SystemColumn =
  | 'title'
  | 'identifier'
  | 'status'
  | 'priority'
  | 'assignee'
  | 'labels'
  | 'project'
  | 'start_date'
  | 'due_date'
  | 'created_at'
  | 'updated_at'
  | 'child_progress'
  | 'pull_requests'
  | 'creator';
export type TableColumn = SystemColumn | `property:${string}`;
/** 表格分组（照 Multica TableGrouping）：属性只能是单选或勾选 */
export type TableGrouping = 'none' | 'status' | 'assignee' | 'project' | `property:${string}`;

export const VIEW_MODES: ViewMode[] = ['board', 'list', 'table', 'swimlane', 'gantt'];
export const SWIMLANE_GROUPINGS: SwimlaneGrouping[] = ['assignee', 'project', 'parent'];
export const GANTT_ZOOMS: GanttZoom[] = ['day', 'week', 'month'];
export const CARD_PROPS: CardProp[] = [
  'priority',
  'description',
  'assignee',
  'startDate',
  'dueDate',
  'project',
  'labels',
  'childProgress',
  'pullRequests',
];
export const SYSTEM_COLUMNS: SystemColumn[] = [
  'title',
  'identifier',
  'status',
  'priority',
  'assignee',
  'labels',
  'project',
  'start_date',
  'due_date',
  'created_at',
  'updated_at',
  'child_progress',
  'pull_requests',
  'creator',
];
/** 表头点按能排序的列（其余列服务端没有对应排序） */
const SORTABLE: Partial<Record<SystemColumn, IssueSort>> = {
  title: 'title',
  status: 'status',
  priority: 'priority',
  start_date: 'start_date',
  due_date: 'due_date',
  created_at: 'created_at',
  updated_at: 'updated_at',
};

export interface DateFilter {
  field: 'created' | 'updated';
  from?: string;
  to?: string;
}

export interface ViewFilters {
  status?: string[];
  priority?: string[];
  assignee?: string[];
  creator?: string[];
  project?: string[];
  project_status?: string[];
  label?: string[];
  property?: Record<string, PropertyFilterValue[]>;
  date?: DateFilter | null;
  /** 「在工作」：只看有数字员工正在跑的任务（照 Multica agentRunningFilter，存进视图） */
  working?: boolean;
  idle?: boolean;
  /** 只看我订阅了的任务（照 Multica 关系筛选 subscribed） */
  subscribed?: boolean;
  /** 已读状态：unread / read（照 Multica 的「已读状态 → 未读」，这里加「已读」；存进视图） */
  read_state?: ReadState[];
  /** 列出已归档的任务（默认不含；存进视图） */
  archived?: boolean;
}

export type ReadState = 'unread' | 'read';

export interface ViewConfig {
  mode: ViewMode;
  tab: ScopeTab;
  filters: ViewFilters;
  sort: IssueSort;
  direction: 'asc' | 'desc';
  /** 列表 / 看板的分组；和排序分开存，改分组不动排序（见 effectiveSort） */
  grouping: BoardGrouping;
  swimlane: SwimlaneGrouping;
  /** 泳道拖过的顺序，按泳道分组方式分开存（assignee 存 `类型:id`，project / parent 存 id）；没拖过的不在里面 */
  swimlane_order?: Partial<Record<SwimlaneGrouping, string[]>>;
  columns: TableColumn[];
  /** 拖过宽度的表格列（px）；没拖过的用默认宽度 */
  column_widths: Record<string, number>;
  table_grouping: TableGrouping;
  /** 表格里子任务缩进在父任务下面（父任务也在结果里时） */
  table_hierarchy: boolean;
  card: Record<CardProp, boolean>;
  /** 卡片属性默认值的版本：2 起「项目」默认不显示（照 Multica），3 起「描述」默认显示一行摘要；旧配置读进来时按新默认补上 */
  card_version: number;
  /** 卡片上显示值的自定义属性 */
  card_property_ids: string[];
  show_sub_issues: boolean;
  /** 看板 / 列表隐藏的状态列 */
  hidden_statuses: string[];
  /** 看板把没有任务的列折叠成竖条；没设过就不折叠 */
  collapse_empty?: boolean;
  gantt_zoom: GanttZoom;
}

export const DEFAULT_CONFIG: ViewConfig = {
  mode: 'list',
  tab: 'all',
  filters: {},
  sort: 'position',
  direction: 'asc',
  grouping: 'status',
  swimlane: 'assignee',
  columns: ['title', 'status', 'priority', 'assignee', 'due_date', 'labels'],
  column_widths: {},
  table_grouping: 'none',
  table_hierarchy: true,
  card: {
    priority: true,
    // 照 Multica DEFAULT_CARD_PROPERTIES：描述摘要默认不显示，在「显示」里打开
    description: false,
    assignee: true,
    startDate: false,
    dueDate: true,
    project: false,
    labels: false,
    childProgress: true,
    pullRequests: false,
  },
  card_version: 4,
  card_property_ids: [],
  show_sub_issues: true,
  // 照 Multica DEFAULT_HIDDEN_STATUSES：已取消默认不占一列
  hidden_statuses: ['cancelled'],
  gantt_zoom: 'week',
};

const GROUPINGS = ['status', 'assignee', 'project'];
const TABLE_GROUPINGS = ['none', 'status', 'assignee', 'project'];
const keyed = <T extends string>(v: unknown, plain: string[], d: T): T =>
  typeof v === 'string' && (plain.includes(v) || v.startsWith('property:')) ? (v as T) : d;

/**
 * 实际按什么排：手动排序只对按状态分组的列表 / 看板有意义，别的分组下按创建时间倒序。
 * 分组和排序分开存（Multica 改分组时把存的排序也改掉），所以切回按状态分组还是用户选的「手动」。
 */
export function effectiveSort(c: Pick<ViewConfig, 'mode' | 'grouping' | 'sort' | 'direction'>): Pick<ViewConfig, 'sort' | 'direction'> {
  return manualIgnored(c) ? { sort: 'created_at', direction: 'desc' } : { sort: c.sort, direction: c.direction };
}

/** 选了「手动」但当前分组下用不上（显示菜单里排序写成「创建时间」，选项里没有「手动」） */
export function manualIgnored(c: Pick<ViewConfig, 'mode' | 'grouping' | 'sort'>): boolean {
  return c.sort === 'position' && c.grouping !== 'status' && (c.mode === 'list' || c.mode === 'board');
}

/** 存储 / 保存的视图里的配置可能缺字段：逐项补默认值。 */
export function normalizeConfig(raw: unknown): ViewConfig {
  const c = (raw && typeof raw === 'object' ? raw : {}) as Partial<ViewConfig>;
  const pick = <T>(v: T | undefined, ok: readonly T[], d: T) =>
    v !== undefined && ok.includes(v) ? v : d;
  const columns = Array.isArray(c.columns)
    ? c.columns.filter((x): x is TableColumn => typeof x === 'string')
    : [];
  const grouping = keyed<BoardGrouping>(c.grouping, GROUPINGS, 'status');
  const widths = c.column_widths && typeof c.column_widths === 'object' ? c.column_widths : {};
  return {
    mode: pick(c.mode, VIEW_MODES, DEFAULT_CONFIG.mode),
    tab: pick(c.tab, ['all', 'members', 'employees'] as ScopeTab[], 'all'),
    filters: c.filters && typeof c.filters === 'object' ? c.filters : {},
    sort: typeof c.sort === 'string' ? c.sort : DEFAULT_CONFIG.sort,
    direction: c.direction === 'desc' ? 'desc' : 'asc',
    grouping,
    swimlane: pick(c.swimlane, SWIMLANE_GROUPINGS, DEFAULT_CONFIG.swimlane),
    // 标题列必有、在最前
    columns: ['title', ...columns.filter((x) => x !== 'title')] as TableColumn[],
    column_widths: Object.fromEntries(
      Object.entries(widths).filter(([, w]) => typeof w === 'number' && Number.isFinite(w)),
    ),
    table_grouping: keyed<TableGrouping>(c.table_grouping, TABLE_GROUPINGS, 'none'),
    table_hierarchy: c.table_hierarchy !== false,
    // 版本 1 的「项目」、版本 3 的「描述」是默认开着的，没人特意选过：按新默认关掉
    card: {
      ...DEFAULT_CONFIG.card,
      ...(c.card ?? {}),
      ...((c.card_version ?? 1) < 2 ? { project: false } : {}),
      ...((c.card_version ?? 1) < 4 ? { description: false } : {}),
    },
    card_version: 4,
    card_property_ids: Array.isArray(c.card_property_ids) ? c.card_property_ids : [],
    show_sub_issues: c.show_sub_issues !== false,
    hidden_statuses: Array.isArray(c.hidden_statuses)
      ? c.hidden_statuses
      : DEFAULT_CONFIG.hidden_statuses,
    gantt_zoom: pick(c.gantt_zoom, GANTT_ZOOMS, DEFAULT_CONFIG.gantt_zoom),
    ...(typeof c.collapse_empty === 'boolean' ? { collapse_empty: c.collapse_empty } : {}),
    ...(c.swimlane_order && typeof c.swimlane_order === 'object'
      ? {
          swimlane_order: Object.fromEntries(
            SWIMLANE_GROUPINGS.map((g) => [g, c.swimlane_order?.[g]] as const).filter(
              (e): e is [SwimlaneGrouping, string[]] =>
                Array.isArray(e[1]) && e[1].every((k) => typeof k === 'string'),
            ),
          ),
        }
      : {}),
  };
}

/** 配置 → 列表接口参数（搜索词另给）。 */
export function configToFilters(c: ViewConfig): IssueFilters {
  const f = c.filters;
  const date = f.date;
  return {
    status: f.status,
    priority: f.priority,
    assignee: f.assignee,
    creator: f.creator,
    project: f.project,
    project_status: f.project_status,
    label: f.label,
    property: f.property,
    subscribed: f.subscribed || undefined,
    read_state: f.read_state?.length ? f.read_state : undefined,
    archived: f.archived ? 'include' : undefined,
    ...(date?.from ? { [`${date.field}_from`]: date.from } : {}),
    ...(date?.to ? { [`${date.field}_to`]: date.to } : {}),
    assignee_types:
      c.tab === 'members' ? ['member'] : c.tab === 'employees' ? ['employee', 'squad'] : undefined,
    working: f.working || undefined,
    idle: !f.working && f.idle || undefined,
    parent_id: c.show_sub_issues ? undefined : 'none',
    ...effectiveSort(c),
  };
}

export type FilterDimension =
  | 'status'
  | 'priority'
  | 'assignee'
  | 'creator'
  | 'project'
  | 'project_status'
  | 'label'
  | 'date'
  | 'subscribed'
  | 'archived'
  | 'read_state'
  | `property:${string}`;

/** 有值的筛选维度（筛选条一维一个 chip）。 */
export function activeDimensions(f: ViewFilters): FilterDimension[] {
  const out: FilterDimension[] = [];
  for (const k of ['status', 'priority', 'assignee', 'creator', 'project', 'project_status', 'label', 'read_state'] as const) {
    if (f[k]?.length) out.push(k);
  }
  for (const [id, values] of Object.entries(f.property ?? {}))
    if (values.length) out.push(`property:${id}`);
  if (f.date && (f.date.from || f.date.to)) out.push('date');
  if (f.subscribed) out.push('subscribed');
  if (f.archived) out.push('archived');
  return out;
}

export function clearDimension(f: ViewFilters, dim: FilterDimension): ViewFilters {
  if (dim.startsWith('property:')) {
    const property = { ...(f.property ?? {}) };
    delete property[dim.slice('property:'.length)];
    return { ...f, property };
  }
  if (dim === 'date') return { ...f, date: null };
  if (dim === 'subscribed') return { ...f, subscribed: false };
  if (dim === 'archived') return { ...f, archived: false };
  return { ...f, [dim]: [] };
}

export function toggleIn<T>(list: T[] | undefined, value: T): T[] {
  const cur = list ?? [];
  return cur.includes(value) ? cur.filter((x) => x !== value) : [...cur, value];
}

/** 表头点按：同一列在升 / 降序间切换，换列从该列的默认方向开始（创建 / 更新时间默认降序，照 Multica）。 */
export function sortForColumn(
  c: ViewConfig,
  col: TableColumn,
): Pick<ViewConfig, 'sort' | 'direction'> | null {
  const sort: IssueSort | undefined = col.startsWith('property:')
    ? (col as IssueSort)
    : SORTABLE[col as SystemColumn];
  if (!sort) return null;
  if (c.sort === sort) return { sort, direction: c.direction === 'asc' ? 'desc' : 'asc' };
  return { sort, direction: sort === 'created_at' || sort === 'updated_at' ? 'desc' : 'asc' };
}

/** 两份配置是否等价（视图条判断「有未保存的改动」）。 */
export function sameConfig(a: ViewConfig, b: ViewConfig): boolean {
  return JSON.stringify(normalizeConfig(a)) === JSON.stringify(normalizeConfig(b));
}

export function loadConfig(key: string): ViewConfig {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return DEFAULT_CONFIG;
    return normalizeConfig(JSON.parse(raw));
  } catch {
    return DEFAULT_CONFIG;
  }
}

export function saveConfig(key: string, c: ViewConfig): void {
  try {
    localStorage.setItem(key, JSON.stringify(c));
  } catch {
    // 记不住视图不要紧
  }
}
