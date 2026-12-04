/**
 * 泳道视图（照 Multica swimlane-view）：按负责人 / 项目 / 父任务分成横向泳道，每条泳道里是按状态分列的看板，
 * 能拖卡片改状态。「无 X」的泳道固定在最后；泳道可折叠；整条泳道抓标题行拖动改顺序（顺序存在视图配置的 swimlane_order）。
 */
import {
  closestCenter,
  DndContext,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import { arrayMove, SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { ChevronDown, ChevronRight, FolderKanban, GripVertical } from 'lucide-react';
import { useState, type HTMLAttributes, type MouseEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Virtuoso } from 'react-virtuoso';

import { cn } from '@/lib/utils';

import { useIssueCatalog } from '../issues/catalog';
import { IssueBoardView } from '../issues/IssueViews';
import { ActorAvatar } from '../avatar/ActorAvatar';
import { catalogProject } from '../projects/model';
import { DRAG_LIFTED } from '../components/motion';
import type { TeamIssue, TeamStatus } from '../issues/types';
import type { CardDisplay } from '../issues/IssueViews';
import { EMPTY_VIRTUOSO_COMPONENTS, useIssueScrollParent, VIRTUOSO_SEED_COUNT, VirtuosoSeed } from '../issues/virtual';
import type { SwimlaneGrouping } from './viewConfig';

/** 一条泳道（标题行 + 一排看板列）的估高：Virtuoso 量到真实高度前、种子尾部占位用 */
const LANE_ESTIMATED_HEIGHT = 340;

interface Lane {
  key: string;
  issues: TeamIssue[];
}

/** 分泳道；`none` 是「无负责人 / 无项目 / 无父任务」，排最后。 */
export function laneKey(issue: TeamIssue, by: SwimlaneGrouping): string {
  if (by === 'assignee')
    return issue.assignee_type && issue.assignee_id
      ? `${issue.assignee_type}:${issue.assignee_id}`
      : 'none';
  if (by === 'project') return issue.project_id ?? 'none';
  return issue.parent_id ?? 'none';
}

/** `order` 里有的泳道按它排，没有的（新出现的）接在后面保持原顺序 */
export function buildLanes(issues: TeamIssue[], by: SwimlaneGrouping, order: string[] = []): Lane[] {
  const lanes = new Map<string, TeamIssue[]>();
  for (const issue of issues) {
    const key = laneKey(issue, by);
    const list = lanes.get(key);
    if (list) list.push(issue);
    else lanes.set(key, [issue]);
  }
  const out = [...lanes.entries()]
    .filter(([k]) => k !== 'none')
    .map(([key, list]) => ({ key, issues: list }));
  if (order.length) {
    const at = (k: string) => (order.includes(k) ? order.indexOf(k) : order.length);
    out.sort((a, b) => at(a.key) - at(b.key));
  }
  if (lanes.has('none')) out.push({ key: 'none', issues: lanes.get('none') ?? [] });
  return out;
}

/**
 * 拖完后要存的顺序（照 Multica handleDragEnd）：只重排当前看得见的泳道，被筛掉的泳道在存的顺序里原位不动，
 * 存的顺序里还没有的看得见的泳道接在最后。拖的不是能拖的泳道时返回 null。
 */
export function mergeLaneOrder(visible: string[], stored: string[], from: string, to: string): string[] | null {
  const a = visible.indexOf(from);
  const b = visible.indexOf(to);
  if (a < 0 || b < 0 || a === b) return null;
  const next = arrayMove(visible, a, b);
  const seen = new Set(visible);
  let cursor = 0;
  const merged = stored.map((k) => (seen.has(k) ? next[cursor++] : k));
  return [...merged, ...next.slice(cursor)];
}

export function IssueSwimlaneView({
  issues,
  allIssues,
  by,
  onOpen,
  onMove,
  ordered,
  display,
  order,
  onReorder,
}: {
  issues: TeamIssue[];
  /** 找父任务标题用（父任务本身可能被隐藏列过滤掉） */
  allIssues: TeamIssue[];
  by: SwimlaneGrouping;
  onOpen: (issue: TeamIssue, e?: MouseEvent) => void;
  onMove: (issue: TeamIssue, status: string, position: number | undefined) => void;
  ordered?: TeamStatus[];
  display?: CardDisplay;
  /** 这个分组方式下存的泳道顺序 */
  order?: string[];
  onReorder?: (order: string[]) => void;
}) {
  const { t } = useTranslation('teamIssueViews');
  const catalog = useIssueCatalog();
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const lanes = buildLanes(issues, by, order);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));
  const scrollParent = useIssueScrollParent();
  const movable = lanes.filter((l) => l.key !== 'none').map((l) => l.key);

  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    const next = mergeLaneOrder(movable, order ?? [], String(active.id), String(over.id));
    if (next) onReorder?.(next);
  };

  // 泳道标题的纯文本版，给 title 提示用（title 本身带头像和图标）
  const titleText = (key: string) => {
    if (key === 'none') return t(`swimlane.none.${by}`);
    if (by === 'assignee') {
      const [type, ...rest] = key.split(':');
      return catalog.actorName(type, rest.join(':')) || key;
    }
    if (by === 'project') return catalogProject(catalog, key)?.title ?? key;
    const parent = allIssues.find((i) => i.id === key);
    return parent ? `${parent.identifier} ${parent.title}` : t('swimlane.parentUnknown');
  };

  const title = (key: string) => {
    if (key === 'none')
      return <span className="text-[var(--text-tertiary)]">{t(`swimlane.none.${by}`)}</span>;
    if (by === 'assignee') {
      const [type, ...rest] = key.split(':');
      const name = catalog.actorName(type, rest.join(':'));
      return (
        <>
          <ActorAvatar name={name} type={type} id={rest.join(':')} hoverCard />
          {name || key}
        </>
      );
    }
    if (by === 'project') {
      return (
        <>
          <FolderKanban className="h-3.5 w-3.5 text-[var(--text-tertiary)]" />
          {catalogProject(catalog, key)?.title ?? key}
        </>
      );
    }
    const parent = allIssues.find((i) => i.id === key);
    return parent ? `${parent.identifier} ${parent.title}` : t('swimlane.parentUnknown');
  };

  const laneId = (_: number, lane: Lane) => lane.key;
  const renderLane = (_: number, lane: Lane) => {
    const isCollapsed = collapsed.has(lane.key);
    return (
      <div className="pb-2">
        <SortableLane id={lane.key} pinned={lane.key === 'none'}>
          {(handle) => (
            <>
              <div className="flex w-full items-center gap-1 pl-1 pr-3" {...handle}>
                {lane.key !== 'none' && (
                  <GripVertical className="h-3.5 w-3.5 shrink-0 cursor-grab text-[var(--text-tertiary)]" aria-hidden />
                )}
                <button
                  type="button"
                  aria-expanded={!isCollapsed}
                  className="flex min-w-0 flex-1 items-center gap-2 py-2 pl-1 text-left text-sm font-medium"
                  onClick={() =>
                    setCollapsed((s) => {
                      const next = new Set(s);
                      if (next.has(lane.key)) next.delete(lane.key);
                      else next.add(lane.key);
                      return next;
                    })
                  }
                >
                  {isCollapsed ? (
                    <ChevronRight className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5" />
                  )}
                  <span className="min-w-0 truncate" title={titleText(lane.key)}>{title(lane.key)}</span>
                  <span className="shrink-0 text-xs font-normal text-[var(--text-tertiary)]">
                    {lane.issues.length}
                  </span>
                </button>
              </div>
              {!isCollapsed && (
                <IssueBoardView
                  issues={lane.issues}
                  onOpen={onOpen}
                  onMove={onMove}
                  reorderable={false}
                  ordered={ordered}
                  display={display}
                />
              )}
            </>
          )}
        </SortableLane>
      </div>
    );
  };

  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
      <SortableContext items={movable} strategy={verticalListSortingStrategy}>
        <div className="p-3" aria-label={t('mode.swimlane')}>
          {lanes.length > 0 &&
            (scrollParent === undefined ? (
              <VirtuosoSeed data={lanes} itemContent={renderLane} computeItemKey={laneId} count={lanes.length} />
            ) : scrollParent ? (
              // 泳道一多每条里又是一排看板列：只画进视野 ± 400px 的泳道
              <Virtuoso
                customScrollParent={scrollParent}
                data={lanes}
                computeItemKey={laneId}
                initialItemCount={Math.min(lanes.length, VIRTUOSO_SEED_COUNT)}
                defaultItemHeight={LANE_ESTIMATED_HEIGHT}
                increaseViewportBy={{ top: 400, bottom: 400 }}
                components={EMPTY_VIRTUOSO_COMPONENTS}
                itemContent={renderLane}
              />
            ) : (
              <VirtuosoSeed data={lanes} itemContent={renderLane} computeItemKey={laneId} estimatedItemHeight={LANE_ESTIMATED_HEIGHT} />
            ))}
        </div>
      </SortableContext>
    </DndContext>
  );
}

/** 一条泳道：抓标题行拖动（点一下仍是折叠 / 展开，拖满 5px 才算拖）；「无 X」泳道固定在最后不能拖 */
function SortableLane({
  id,
  pinned,
  children,
}: {
  id: string;
  pinned: boolean;
  children: (handle: HTMLAttributes<HTMLElement>) => ReactNode;
}) {
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id, disabled: pinned });
  return (
    <section
      ref={setNodeRef}
      data-lane={id}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={cn('rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)]', isDragging && DRAG_LIFTED)}
    >
      {children(pinned ? {} : (listeners ?? {}))}
    </section>
  );
}
