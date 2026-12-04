/**
 * 表格视图（照 Multica table-view）：列可选、表头点按排序、拖表头换列序（标题列固定在最前）、拖表头右缘改列宽、
 * 行首勾选（Shift+点击勾一整段）、状态 / 优先级 / 负责人 / 标签 / 项目 / 起止日期 / 自定义属性列内直接改，标题悬停出铅笔（原地改名）和「+」（加子任务），
 * 整行点一下打开任务；可按状态 / 负责人 / 项目 / 单选或勾选属性分组（组可折叠），
 * 开「层级」时子任务缩进在父任务下面（父任务也在结果里才算，照 Multica 的 membership 规则），父任务可折叠。
 * 勾选列和标题列横向滚动时固定在左边（窄窗口标题列收到 240，没拖过的状态、优先级列收到 96）；右边还有列时和看板一样右缘渐隐 + 圆形「›」（useScrollEdges）。
 */
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Pencil, Plus } from 'lucide-react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useMemo, useRef, useState, type MouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

import { Skeleton } from '../components/LoadStates';
import { useIssueCatalog } from '../issues/catalog';
import { IssueMergeRequests } from '../issues/IssueMergeRequests';
import { groupStatuses, PriorityIcon, StatusIcon } from '../issues/icons';
import { SELECTED, useScrollEdges } from '../issues/IssueViews';
import { TABLE_VIRTUALIZE_THRESHOLD } from '../issues/virtual';
import { ActorAvatar } from '../avatar/ActorAvatar';
import { AssigneePicker, DateChip, LabelChips, LabelPicker, PriorityPicker, ProjectPicker, PropertyButton, PropertyEditor, StatusPicker, truncTitle, type HandoffChoice, useStatusLabel } from '../issues/pickers';
import type { ActorType, TeamIssue, TeamProperty, TeamStatus } from '../issues/types';
import { ChildProgress } from './display';
import { sortForColumn, type TableColumn, type TableGrouping, type ViewConfig } from './viewConfig';
import { useNarrowWindow } from '../useNarrowWindow';
import { TeamTip } from '../components/TeamTip';
import { catalogProject } from '../projects/model';

export type IssueEdit = (
  issue: TeamIssue,
  patch: Record<string, unknown>,
  handoff?: HandoffChoice,
) => void;

/** 默认列宽（照 Multica DEFAULT_TABLE_COLUMNS，其余列 150）与拖动范围（标题 260 起，其余 96 起，最宽 640） */
const DEFAULT_WIDTH: Partial<Record<string, number>> = {
  title: 360,
  status: 150,
  priority: 130,
  assignee: 180,
  due_date: 140,
  labels: 220,
  pull_requests: 200,
};
export const columnWidth = (c: ViewConfig, col: TableColumn) =>
  c.column_widths[col] ?? DEFAULT_WIDTH[col] ?? 150;
export const clampWidth = (col: TableColumn, w: number) =>
  Math.round(Math.min(640, Math.max(col === 'title' ? 260 : 96, w)));

/** 把 from 列挪到 to 列的位置（照 Multica reorderTableColumn；标题列不动） */
export function moveColumn(cols: TableColumn[], from: TableColumn, to: TableColumn): TableColumn[] {
  if (from === 'title' || to === 'title' || from === to) return cols;
  const i = cols.indexOf(from);
  const j = cols.indexOf(to);
  if (i < 0 || j < 0) return cols;
  const next = [...cols];
  next.splice(i, 1);
  next.splice(j, 0, from);
  return next;
}

export interface TableGroup {
  key: string;
  label: string;
  issues: TeamIssue[];
}

const ASSIGNEE_ORDER: Record<string, number> = { member: 0, employee: 1, squad: 2 };

/**
 * 表格分组（照 Multica issue_table_group 的组序）：状态按状态列顺序；负责人成员、数字员工、小队、无负责人依次，同类按名字；
 * 项目「无项目」在前、其余按名字；单选属性按选项顺序、最后「无值」；勾选属性 否、是、无值。只出有任务的组。
 */
export function tableGroups(
  issues: TeamIssue[],
  grouping: Exclude<TableGrouping, 'none'>,
  ctx: {
    statuses: TeamStatus[];
    statusLabel: (key: string) => string;
    actorName: (type: string, id: string) => string;
    projectTitle: (id: string) => string | undefined;
    property: TeamProperty | undefined;
    labels: { noAssignee: string; noProject: string; noValue: string };
  },
): TableGroup[] {
  const buckets = new Map<string, TeamIssue[]>();
  const rank = new Map<string, [number, string]>();
  const add = (key: string, order: number, label: string, issue: TeamIssue) => {
    if (!buckets.has(key)) {
      buckets.set(key, []);
      rank.set(key, [order, label]);
    }
    buckets.get(key)?.push(issue);
  };
  const statusOrder = new Map(ctx.statuses.map((st, i) => [st.key, i]));
  const prop = ctx.property;
  const options = prop?.config.options ?? [];
  for (const i of issues) {
    if (grouping === 'status') {
      add(i.status, statusOrder.get(i.status) ?? 999, ctx.statusLabel(i.status), i);
    } else if (grouping === 'assignee') {
      if (i.assignee_type && i.assignee_id)
        add(`${i.assignee_type}:${i.assignee_id}`, ASSIGNEE_ORDER[i.assignee_type] ?? 3,
          ctx.actorName(i.assignee_type, i.assignee_id), i);
      else add('none', 3, ctx.labels.noAssignee, i);
    } else if (grouping === 'project') {
      if (i.project_id) add(i.project_id, 1, ctx.projectTitle(i.project_id) ?? i.project_id, i);
      else add('none', 0, ctx.labels.noProject, i);
    } else if (prop) {
      const v = i.properties?.[prop.id];
      if (prop.type === 'checkbox') {
        if (typeof v === 'boolean') add(String(v), v ? 1 : 0, v ? '✓' : '✗', i);
        else add('none', 2, ctx.labels.noValue, i);
      } else {
        const at = options.findIndex((o) => o.id === v);
        if (at >= 0) add(options[at].id, at, options[at].name, i);
        else add('none', options.length, ctx.labels.noValue, i);
      }
    }
  }
  return [...buckets.entries()]
    .map(([key, list]) => ({ key, label: rank.get(key)?.[1] ?? key, issues: list }))
    .sort((a, b) => {
      const [ra, la] = rank.get(a.key) ?? [0, ''];
      const [rb, lb] = rank.get(b.key) ?? [0, ''];
      return ra - rb || (grouping === 'status' ? 0 : la.localeCompare(lb));
    });
}

export interface TableRow {
  issue: TeamIssue;
  depth: number;
  hasChildren: boolean;
}

/**
 * 层级行（照 Multica table hierarchy）：父任务不在这批里的算顶层，子任务排在父任务下面、深一层；折叠的父任务不展开。
 * 同层保持传入的排序。
 */
export function hierarchyRows(issues: TeamIssue[], collapsed: ReadonlySet<string>): TableRow[] {
  const ids = new Set(issues.map((i) => i.id));
  const kids = new Map<string, TeamIssue[]>();
  for (const i of issues)
    if (i.parent_id && ids.has(i.parent_id)) {
      const list = kids.get(i.parent_id);
      if (list) list.push(i);
      else kids.set(i.parent_id, [i]);
    }
  const out: TableRow[] = [];
  const seen = new Set<string>();
  const walk = (issue: TeamIssue, depth: number) => {
    if (seen.has(issue.id)) return;
    seen.add(issue.id);
    const children = kids.get(issue.id) ?? [];
    out.push({ issue, depth, hasChildren: children.length > 0 });
    if (!collapsed.has(issue.id)) for (const c of children) walk(c, depth + 1);
  };
  for (const i of issues) if (!i.parent_id || !ids.has(i.parent_id)) walk(i, 0);
  return out;
}

export function useColumnLabel(): (col: TableColumn) => string {
  const { t } = useTranslation('teamIssueViews');
  const tvcs = useTranslation('teamVcs').t;
  const catalog = useIssueCatalog();
  return (col) => {
    if (col === 'pull_requests') return tvcs('pr.title');
    return col.startsWith('property:')
      ? (catalog.properties.find((p) => p.id === col.slice('property:'.length))?.name ?? col)
      : t(`column.${col}`);
  };
}

/** Shift+点击勾选框：从锚点到这一条（含两端）在可见顺序里的一整段；没有锚点或不在可见行里返回 null（照 Multica getIssueTableSelectionRange） */
export function selectionRange(order: string[], anchor: string | null, target: string): string[] | null {
  const a = anchor ? order.indexOf(anchor) : -1;
  const b = order.indexOf(target);
  if (a < 0 || b < 0) return null;
  return order.slice(Math.min(a, b), Math.max(a, b) + 1);
}

/** 点行上这些东西时由它们自己处理，不当成「点整行」；Popover 是 portal，里面的点击也会沿 React 树冒泡上来 */
const ROW_CONTROLS = 'a, button, input, select, textarea, label, [role="button"], [role="checkbox"], [contenteditable="true"]';

/** 标题行内改名（照 Multica InlineTitle）：悬停出铅笔，Enter / 失焦保存，Esc 取消；空标题和没改的不写 */
function InlineTitle({
  issue,
  onOpen,
  onRename,
  onAddChild,
}: {
  issue: TeamIssue;
  onOpen: (issue: TeamIssue, e?: MouseEvent) => void;
  onRename: (title: string) => void;
  onAddChild?: () => void;
}) {
  const { t } = useTranslation('teamIssueViews');
  const [draft, setDraft] = useState<string | null>(null);
  // Enter / Esc 之后输入框卸载会跟着失焦，别再保存一次
  const settled = useRef(true);
  const finish = (save: boolean) => {
    if (settled.current) return;
    settled.current = true;
    const title = draft?.trim();
    setDraft(null);
    if (save && title && title !== issue.title) onRename(title);
  };
  if (draft !== null)
    return (
      <input
        autoFocus
        aria-label={t('table.rename')}
        className="h-7 min-w-0 flex-1 rounded-md border border-[var(--border-default)] bg-[var(--surface)] px-1.5 text-sm"
        value={draft}
        onFocus={(e) => e.target.select()}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => finish(true)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Enter') finish(true);
          else if (e.key === 'Escape') {
            e.stopPropagation();
            finish(false);
          }
        }}
      />
    );
  const hover = 'rounded-sm p-1 text-[var(--text-secondary)] hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)]';
  return (
    <>
      <button
        type="button"
        className="min-w-0 flex-1 truncate text-left hover:underline"
        title={issue.title}
        data-issue-open
        onClick={(e) => onOpen(issue, e)}
      >
        {issue.title}
      </button>
      {/* 叠在标题格右端、不占位（照 Multica）：渐变底盖住底下的标题字，颜色跟随行的悬停底色（--row-bg）；键盘聚焦时也显示 */}
      <span className="pointer-events-none absolute inset-y-0 right-0 flex items-center gap-0.5 pl-8 pr-1 opacity-0 transition-opacity [background-image:linear-gradient(to_left,var(--row-bg)_70%,transparent),linear-gradient(to_left,var(--surface)_70%,transparent)] focus-within:pointer-events-auto focus-within:opacity-100 group-hover/title:pointer-events-auto group-hover/title:opacity-100">
        {onAddChild && (
          <TeamTip text={t('table.addSubIssue')}>
            <button type="button" aria-label={t('table.addSubIssue')} className={hover} onClick={onAddChild}>
              <Plus className="size-3" />
            </button>
          </TeamTip>
        )}
        <TeamTip text={t('table.rename')}>
          <button
            type="button"
            aria-label={t('table.rename')}
            className={hover}
            onClick={() => {
              settled.current = false;
              setDraft(issue.title);
            }}
          >
            <Pencil className="size-3" />
          </button>
        </TeamTip>
      </span>
    </>
  );
}

/** 窄窗口下标题列宽；状态、优先级没拖过宽度时收到 96，让负责人不用横向滚动就看得到 */
const NARROW_TITLE = 240;
const NARROW_COMPACT = 96;

/**
 * 横向滚动时固定在左边的格子（勾选列 left 0、标题列 left 32）：底色是页面底色，再用内阴影叠这一行的悬停 / 选中色（行上的 --row-bg），
 * 滚过去的格子不会从下面透出来，悬停 / 选中时和整行同色。不用 background-image 叠：开壁纸时全局样式会把 sticky 格子的
 * background-image 换成壁纸画布，叠的那层就没了，标题格悬停时比同一行别的格子白一截。
 */
/** 表格虚拟滚动用的行高估值：任务行 h-9、组标题行 h-8（Tailwind 的 36 / 32px） */
const ROW_HEIGHT = 36;
const GROUP_ROW_HEIGHT = 32;

type TableEntry = { kind: 'group'; group: TableGroup } | { kind: 'row'; row: TableRow };

const STICKY_CELL = 'wallpaper-sticky-left sticky z-[1] bg-[var(--surface)] [box-shadow:inset_0_0_0_9999px_var(--row-bg)]';


export function IssueTableView({
  issues,
  config,
  onConfig,
  onOpen,
  onEdit,
  onCreate,
  selected,
  onSelect,
  loading = false,
}: {
  issues: TeamIssue[];
  config: ViewConfig;
  onConfig: (patch: Partial<ViewConfig>) => void;
  onOpen: (issue: TeamIssue, e?: MouseEvent) => void;
  onEdit: IssueEdit;
  /** 给了就在标题悬停出「+」：给这条任务加子任务（带上它的项目） */
  onCreate?: (defaults: Record<string, unknown>) => void;
  selected: Set<string>;
  onSelect: (ids: string[], on: boolean) => void;
  /** 首次加载：表头照常，表体画占位行（照 Multica，列宽、表头先到位，数据来了不跳） */
  loading?: boolean;
}) {
  const { t } = useTranslation('teamIssueViews');
  const catalog = useIssueCatalog();
  const columnLabel = useColumnLabel();
  const statusLabel = useStatusLabel();
  const ti = useTranslation('teamIssues').t;
  const props = new Map(catalog.properties.map((p) => [p.id, p]));
  const narrow = useNarrowWindow();
  // 已归档 / 删掉的属性列不显示；窗口窄时先让出标签列，负责人等不用横向滚动就看得到
  const columns = config.columns.filter(
    (c) => (!c.startsWith('property:') || props.has(c.slice('property:'.length))) && !(narrow && c === 'labels'),
  );
  // 没单独开「编号」列时，编号显示在标题前（和列表、看板一样认得出是哪条）
  const inlineId = !columns.includes('identifier');
  const allOn = issues.length > 0 && issues.every((i) => selected.has(i.id));
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
  const [collapsedParents, setCollapsedParents] = useState<Set<string>>(new Set());
  const [live, setLive] = useState<{ col: TableColumn; width: number } | null>(null);
  const [dragCol, setDragCol] = useState<TableColumn | null>(null);
  const flip = (set: Set<string>, key: string) => {
    const next = new Set(set);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  };
  const widthOf = (col: TableColumn) =>
    live?.col === col
      ? live.width
      : col === 'title' && narrow
        ? Math.min(NARROW_TITLE, columnWidth(config, col))
        : narrow && (col === 'status' || col === 'priority') && config.column_widths[col] === undefined
          ? NARROW_COMPACT
          : columnWidth(config, col);
  const scrollRef = useRef<HTMLDivElement>(null);
  const edges = useScrollEdges(scrollRef, columns.map(columnLabel), 'thead th[data-column]', { left: false });

  /** 拖表头右缘：拖动中只改本地宽度，松手才写进配置 */
  const startResize = (col: TableColumn) => (e: ReactPointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const x0 = e.clientX;
    const w0 = widthOf(col);
    let width = w0;
    // 整张表每次都重画，一帧里只画最后一次位置
    let frame = 0;
    const move = (ev: PointerEvent) => {
      width = clampWidth(col, w0 + ev.clientX - x0);
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        setLive({ col, width });
      });
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      cancelAnimationFrame(frame);
      setLive(null);
      if (width !== w0) onConfig({ column_widths: { ...config.column_widths, [col]: width } });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  // 分组属性没了（归档 / 删除）或类型不对就不分组（照 Multica）
  const groupProp = config.table_grouping.startsWith('property:')
    ? props.get(config.table_grouping.slice('property:'.length))
    : undefined;
  const grouping: TableGrouping =
    config.table_grouping.startsWith('property:') &&
    !(groupProp && (groupProp.type === 'select' || groupProp.type === 'checkbox'))
      ? 'none'
      : config.table_grouping;
  // 分组和行模型只在任务、分组、折叠变化时重建：拖列宽时每帧都重渲染，不跟着重算
  const groups = useMemo<(TableGroup | null)[]>(
    () =>
      grouping === 'none'
        ? [null]
        : tableGroups(issues, grouping, {
            statuses: groupStatuses(catalog.statuses).flatMap((g) => g.statuses),
            statusLabel: (k) => statusLabel(catalog.status(k), k),
            actorName: catalog.actorName,
            projectTitle: (id) => catalogProject(catalog, id)?.title,
            property: groupProp,
            labels: {
              noAssignee: ti('assignee.none'),
              noProject: ti('project.none'),
              noValue: t('filter.noValue'),
            },
          }),
    [issues, grouping, catalog, statusLabel, groupProp, ti, t],
  );
  // 屏幕上要画的所有行（组标题行 + 任务行）拍平成一列，超过 TABLE_VIRTUALIZE_THRESHOLD 行只画进视野的；
  // visibleIds 是 Shift+点击勾选用的、屏幕上看得到的行的顺序（折叠的组、折叠的子任务不算），锚点是上一次点的那条
  const { entries, visibleIds } = useMemo(() => {
    const entries: TableEntry[] = [];
    const visibleIds: string[] = [];
    for (const group of groups) {
      if (group) entries.push({ kind: 'group', group });
      if (group && collapsedGroups.has(group.key)) continue;
      const list = group ? group.issues : issues;
      const rows = config.table_hierarchy
        ? hierarchyRows(list, collapsedParents)
        : list.map((issue) => ({ issue, depth: 0, hasChildren: false }));
      for (const row of rows) {
        entries.push({ kind: 'row', row });
        visibleIds.push(row.issue.id);
      }
    }
    return { entries, visibleIds };
  }, [groups, issues, config.table_hierarchy, collapsedParents, collapsedGroups]);
  const virtual = entries.length > TABLE_VIRTUALIZE_THRESHOLD;
  const virtualizer = useVirtualizer({
    count: virtual ? entries.length : 0,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => (entries[i]?.kind === 'group' ? GROUP_ROW_HEIGHT : ROW_HEIGHT),
    getItemKey: (i) => {
      const e = entries[i];
      return e ? (e.kind === 'group' ? `group:${e.group.key}` : e.row.issue.id) : i;
    },
    overscan: 12,
    // 滚动容器挂上之前（第一帧）用一屏的高度，不让表体空一帧
    initialRect: { width: 0, height: 800 },
  });
  const items = virtual ? virtualizer.getVirtualItems() : null;
  const padTop = items?.length ? items[0].start : 0;
  const padBottom = items?.length ? virtualizer.getTotalSize() - items[items.length - 1].end : 0;
  const shownEntries = (items ? items.map((v) => ({ entry: entries[v.index], index: v.index })) : entries.map((entry, index) => ({ entry, index }))).filter((x) => x.entry);
  const measure = virtual ? { ref: virtualizer.measureElement } : {};
  const anchor = useRef<string | null>(null);
  if (selected.size === 0) anchor.current = null;
  const pick = (id: string, on: boolean, shift: boolean) => {
    const range = shift ? selectionRange(visibleIds, anchor.current, id) : null;
    if (range) {
      onSelect(range, on);
      return;
    }
    onSelect([id], on);
    anchor.current = id;
  };
  /** 点整行打开任务（Shift+点击预览 / 进页面照任务打开按钮的规则）；行里的控件和 Popover 里的点击不算 */
  const rowClick = (issue: TeamIssue) => (e: MouseEvent<HTMLElement>) => {
    const target = e.target as Element;
    if (!e.currentTarget.contains(target) || target.closest(ROW_CONTROLS)) return;
    onOpen(issue, e);
  };

  const cell = (row: TableRow, col: TableColumn) => {
    const issue = row.issue;
    switch (col) {
      case 'title':
        return (
          <span className="group/title relative flex min-w-0 flex-1 items-center gap-1" style={{ paddingLeft: row.depth * 16 }}>
            {row.hasChildren ? (
              <button
                type="button"
                aria-label={t('table.toggleChildren')}
                aria-expanded={!collapsedParents.has(issue.id)}
                className="shrink-0 rounded p-0.5 hover:bg-[var(--surface-chip)]"
                onClick={() => setCollapsedParents((c) => flip(c, issue.id))}
              >
                {collapsedParents.has(issue.id) ? (
                  <ChevronRight className="h-3.5 w-3.5" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5" />
                )}
              </button>
            ) : (
              row.depth > 0 && <span className="w-[18px] shrink-0" />
            )}
            {inlineId && <span className="w-14 shrink-0 truncate text-xs text-[var(--text-tertiary)]">{issue.identifier}</span>}
            <InlineTitle
              issue={issue}
              onOpen={onOpen}
              onRename={(title) => onEdit(issue, { title })}
              onAddChild={onCreate && (() => onCreate({ parent_id: issue.id, project_id: issue.project_id ?? undefined }))}
            />
          </span>
        );
      case 'identifier':
        return <span className="text-xs text-[var(--text-tertiary)]">{issue.identifier}</span>;
      case 'status': {
        const st = catalog.status(issue.status);
        return (
          <StatusPicker
            value={issue.status}
            projectId={issue.project_id}
            issue={{ id: issue.id, identifier: issue.identifier }}
            onChange={(status, handoff) => onEdit(issue, { status }, handoff)}
            trigger={
              <PropertyButton
                icon={<StatusIcon status={st} category={issue.status_category} />}
                label={statusLabel(st, issue.status)}
              />
            }
          />
        );
      }
      case 'priority':
        return (
          <PriorityPicker
            value={issue.priority}
            onChange={(priority) => onEdit(issue, { priority })}
            trigger={
              <PropertyButton
                icon={<PriorityIcon priority={issue.priority} />}
                label={ti(`priority.${issue.priority}`)}
              />
            }
          />
        );
      case 'assignee':
        return (
          <AssigneePicker
            type={issue.assignee_type}
            id={issue.assignee_id}
            onChange={(type: ActorType | null, id: string | null) =>
              onEdit(issue, { assignee_type: type, assignee_id: id })
            }
          />
        );
      case 'labels':
        return (
          <LabelPicker
            value={issue.labels.map((l) => l.id)}
            onChange={(label_ids) => onEdit(issue, { label_ids })}
            trigger={
              <PropertyButton
                aria-label={columnLabel(col)}
                label={issue.labels.length ? <LabelChips labels={issue.labels} max={2} /> : undefined}
                placeholder="—"
              />
            }
          />
        );
      case 'project': {
        const projectTitle = catalogProject(catalog, issue.project_id)?.title;
        return (
          <ProjectPicker
            value={issue.project_id}
            showCurrentArchived
            onChange={(project_id) => onEdit(issue, { project_id })}
            trigger={
              <PropertyButton
                aria-label={columnLabel(col)}
                label={projectTitle}
                placeholder="—"
                {...truncTitle(projectTitle)}
              />
            }
          />
        );
      }
      case 'start_date':
      case 'due_date':
        return (
          <DateChip
            value={issue[col]}
            onChange={(v) => onEdit(issue, { [col]: v })}
            label={columnLabel(col)}
            placeholder="—"
            start={col === 'start_date'}
          />
        );
      case 'created_at':
      case 'updated_at':
        return (
          <span className="text-xs text-[var(--text-tertiary)]">{issue[col]?.slice(0, 10)}</span>
        );
      case 'child_progress':
        return <ChildProgress issue={issue} />;
      case 'pull_requests':
        return issue.merge_requests?.length
          ? <IssueMergeRequests issue={issue} max={3} />
          : <span className="text-xs text-[var(--text-tertiary)]">—</span>;
      case 'creator': {
        const name = catalog.actorName(issue.creator_type, issue.creator_id);
        return (
          <span className="flex min-w-0 items-center gap-1.5">
            <ActorAvatar name={name} type={issue.creator_type} id={issue.creator_id} hoverCard />
            <span className="truncate">{name}</span>
          </span>
        );
      }
      default: {
        const prop = props.get(col.slice('property:'.length));
        return prop ? (
          <PropertyEditor
            property={prop}
            value={issue.properties?.[prop.id]}
            onChange={(v) => onEdit(issue, { properties: { [prop.id]: v ?? null } })}
          />
        ) : null;
      }
    }
  };

  return (
    <div className="relative h-full">
      <div ref={scrollRef} className="wallpaper-scroll-state h-full overflow-auto" style={edges.style}>
        <table
          className="min-w-full table-fixed border-collapse text-sm"
          style={{ width: `calc(${32 + columns.reduce((sum, c) => sum + widthOf(c), 0)}px + var(--issue-peek-reserve, 0px))` }}
          aria-label={t('mode.table')}
        >
          <colgroup>
            <col style={{ width: 32 }} />
            {columns.map((col) => (
              <col key={col} style={{ width: widthOf(col) }} />
            ))}
            {/* 末尾的空列吃掉多出来的宽度：表格铺满，各列仍是设定的宽度 */}
            <col />
          </colgroup>
          <thead className="wallpaper-sticky-top sticky top-0 z-[2] bg-[var(--surface)]">
            <tr className="border-b border-[var(--border-default)] text-left text-xs text-[var(--text-secondary)] [--row-bg:transparent]">
              <th className={cn('left-0 w-8 px-2', STICKY_CELL)}>
                <input
                  type="checkbox"
                  aria-label={t('selectAll')}
                  checked={allOn}
                  onChange={(e) =>
                    onSelect(
                      issues.map((i) => i.id),
                      e.target.checked,
                    )
                  }
                />
              </th>
              {columns.map((col) => {
                const next = sortForColumn(config, col);
                const active = next && config.sort === next.sort;
                const movable = col !== 'title';
                return (
                  <th
                    key={col}
                    data-column={col}
                    draggable={movable}
                    onDragStart={(e) => {
                      e.dataTransfer.effectAllowed = 'move';
                      e.dataTransfer.setData('text/plain', col);
                      setDragCol(col);
                    }}
                    onDragEnd={() => setDragCol(null)}
                    onDragOver={(e) => {
                      if (dragCol && movable) e.preventDefault();
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      if (dragCol) onConfig({ columns: moveColumn(config.columns, dragCol, col) });
                      setDragCol(null);
                    }}
                    className={cn(
                      'overflow-hidden whitespace-nowrap px-2 py-1.5 font-medium',
                      movable ? 'relative cursor-grab' : cn('left-8', STICKY_CELL),
                      dragCol === col && 'opacity-50',
                    )}
                  >
                    {next ? (
                      <button
                        type="button"
                        className="inline-flex items-center gap-1 hover:text-[var(--text-primary)]"
                        aria-sort={
                          active
                            ? config.direction === 'asc'
                              ? 'ascending'
                              : 'descending'
                            : undefined
                        }
                        onClick={() => onConfig(next)}
                      >
                        {columnLabel(col)}
                        {active &&
                          (config.direction === 'asc' ? (
                            <ArrowUp className="h-3 w-3" />
                          ) : (
                            <ArrowDown className="h-3 w-3" />
                          ))}
                      </button>
                    ) : (
                      columnLabel(col)
                    )}
                    <span
                      role="separator"
                      aria-orientation="vertical"
                      aria-label={t('table.resize', { column: columnLabel(col) })}
                      className="absolute right-0 top-0 h-full w-1.5 cursor-col-resize hover:bg-[var(--border-default)]"
                      draggable={false}
                      onDragStart={(e) => e.preventDefault()}
                      onPointerDown={startResize(col)}
                    />
                  </th>
                );
              })}
              <th aria-hidden />
            </tr>
          </thead>
          <tbody data-peek-ids={virtual ? visibleIds.join(',') : undefined} aria-busy={loading || undefined}>
            {loading &&
              Array.from({ length: 6 }, (_, i) => (
                <tr key={`sk:${i}`} aria-hidden className="h-9 border-b border-[var(--border-default)]">
                  <td className="px-2" />
                  {columns.map((col) => (
                    <td key={col} className="px-2">
                      <Skeleton className="h-3.5" style={{ width: col === 'title' ? `${55 + ((i * 13) % 35)}%` : '60%' }} />
                    </td>
                  ))}
                  <td />
                </tr>
              ))}
            {padTop > 0 && (
              <tr aria-hidden>
                <td colSpan={columns.length + 2} style={{ height: padTop, padding: 0 }} />
              </tr>
            )}
            {shownEntries.map(({ entry, index }) => {
              if (entry.kind === 'group') {
                const group = entry.group;
                const folded = collapsedGroups.has(group.key);
                return (
                  <tr
                    key={`group:${group.key}`}
                    data-index={index}
                    {...measure}
                    data-group={group.key}
                    className="h-8 cursor-pointer border-b border-[var(--border-default)] bg-[var(--surface-hover-soft)]"
                    // 整行都能点（折叠按钮的点击也冒泡到这里，只翻一次）
                    onClick={() => setCollapsedGroups((c) => flip(c, group.key))}
                  >
                    <td colSpan={columns.length + 2} className="px-2">
                      <button
                        type="button"
                        aria-expanded={!folded}
                        // 横向滚动时组名跟着标题列留在左边
                        className="sticky left-2 flex items-center gap-1.5 text-xs font-medium"
                      >
                        {folded ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                        {group.label}
                        <span className="font-normal text-[var(--text-tertiary)]">{group.issues.length}</span>
                      </button>
                    </td>
                  </tr>
                );
              }
              const row = entry.row;
              return (
                  <tr
                    key={row.issue.id}
                    data-index={index}
                    {...measure}
                    data-issue-id={row.issue.id}
                    data-depth={row.depth}
                    data-selected={selected.has(row.issue.id) || undefined}
                    onClick={rowClick(row.issue)}
                    className={cn(
                      'group/row h-9 cursor-pointer border-b border-[var(--border-default)]',
                      selected.has(row.issue.id)
                        ? cn(SELECTED, '[--row-bg:var(--chat-input-chip-bg)]')
                        : '[--row-bg:transparent] hover:bg-[var(--surface-hover)] hover:[--row-bg:var(--surface-hover)]',
                    )}
                  >
                    <td className={cn('left-0 px-2', STICKY_CELL)}>
                      <input
                        type="checkbox"
                        aria-label={t('selectIssue', { id: row.issue.identifier })}
                        checked={selected.has(row.issue.id)}
                        onChange={(e) => pick(row.issue.id, e.target.checked, (e.nativeEvent as globalThis.MouseEvent).shiftKey)}
                      />
                    </td>
                    {columns.map((col) => (
                      <td key={col} className={cn('max-w-0 overflow-hidden px-2', col === 'title' && cn('left-8', STICKY_CELL))}>
                        <div className="flex min-w-0 items-center">{cell(row, col)}</div>
                      </td>
                    ))}
                    <td aria-hidden />
                  </tr>
              );
            })}
            {padBottom > 0 && (
              <tr aria-hidden>
                <td colSpan={columns.length + 2} style={{ height: padBottom, padding: 0 }} />
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {edges.overlay}
    </div>
  );
}
