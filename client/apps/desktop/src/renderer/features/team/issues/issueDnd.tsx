/**
 * 看板和列表共用的拖拽（照 Multica board-view / list-view / drag-utils）：@dnd-kit，卡片 / 行跟手走，
 * 经过的列让出位置，浮在指针下的是 DragOverlay，原位留一张半透明的占位。
 *
 *   const dnd = useIssueDnd({ groups, reorderable, blockedFor, onMove, onPatch, tv });
 *   <IssueDndContext dnd={dnd} overlay={(issue) => <Preview issue={issue} />}>
 *     <DropZone groupKey={g.key}>… <SortableContext items={dnd.idsOf(g)} …>…</SortableContext></DropZone>
 *   </IssueDndContext>
 *
 * - 手动排序（`reorderable`）且按状态分组时，拖到别的列立刻把卡片挪进那一列（别的卡让位），松手按这一刻的前后邻居算 position；
 *   非手动排序或按负责人 / 项目 / 属性分组时卡片不挪，只高亮目标列，松手按落点判断（见 `resolveDrop`）。
 * - 工作流不收的列不挪进去、盖斜纹，松手弹提示。
 * - 拖动期间本地的 `layout` 冻结列的排布，列表的重取、事件刷新不会把它冲掉；松手后清掉，乐观改动（`patchLocal`）同一帧接上。
 */
import {
  closestCenter,
  DndContext,
  DragOverlay,
  PointerSensor,
  pointerWithin,
  useDroppable,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
} from '@dnd-kit/core';
import { arrayMove, useSortable, verticalListSortingStrategy, type SortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import type { TFunction } from 'i18next';
import { useCallback, useEffect, useRef, useState, type ComponentProps, type CSSProperties, type ElementType, type ReactNode } from 'react';

import { toast } from '@/lib/toast';

import { teamDropAnimation, TOAST_READ_MS } from '../components/motion';

import type { TeamIssue } from './types';

// ---------------------------------------------------------------------------
// 落点判断
// ---------------------------------------------------------------------------

/** 分组的列（列表的组 / 看板的列） */
export interface BoardColumn {
  key: string;
  name: string;
  header: ReactNode;
  /** 状态列：拖进来改状态（可列内排序）；其它列：拖进来按 patch 改 */
  status?: string;
  /** 状态列的颜色：列底铺一层极淡的它（照 Multica）；计数和 Multica、Solo 一样是中性灰 */
  tint?: string;
  patch?: Record<string, unknown>;
  has: (issue: TeamIssue) => boolean;
}

/** 落下后该做什么：什么都不做 / 同列提示 / 工作流不收 / 按列的值改 / 改状态（可带位置） */
export type DropResult =
  | { kind: 'ignore' }
  | { kind: 'hint' }
  | { kind: 'blocked'; status: string; workflow: string }
  | { kind: 'patch'; patch: Record<string, unknown> }
  | { kind: 'move'; status: string; position: number | undefined };

/** 落到某列第 index 个位置时的新 position（夹在前后两张卡之间）。 */
export function positionAt(column: { position: number }[], index: number): number {
  const before = column[index - 1];
  const after = column[index];
  if (!before && !after) return 0;
  if (!before) return after.position - 1;
  if (!after) return before.position + 1;
  return (before.position + after.position) / 2;
}

/**
 * 列表和看板共用的落点判断。`column` 是目标列 / 组里现有的任务（按显示顺序），`index` 是落在第几个位置前。
 * 工作流（命名且没有目标状态）拒收的先拦下；同列落下时，手动排序才改 position，否则只在 `hintSame` 时提示「切到手动排序」。
 */
export function resolveDrop(
  issue: TeamIssue,
  col: BoardColumn,
  column: TeamIssue[],
  index: number,
  o: { reorderable: boolean; blockedFor?: (issue: TeamIssue, status: string) => string | null; hintSame?: boolean },
): DropResult {
  if (col.status === undefined) return col.patch && !col.has(issue) ? { kind: 'patch', patch: col.patch } : { kind: 'ignore' };
  const status = col.status;
  const workflow = status !== issue.status ? o.blockedFor?.(issue, status) : null;
  if (workflow) return { kind: 'blocked', status: col.name, workflow };
  const own = column.findIndex((i) => i.id === issue.id);
  if (status === issue.status && !o.reorderable) return o.hintSame && index !== own ? { kind: 'hint' } : { kind: 'ignore' };
  const rest = column.filter((i) => i.id !== issue.id);
  const at = Math.min(index - (column.slice(0, index).some((i) => i.id === issue.id) ? 1 : 0), rest.length);
  const position = o.reorderable || status !== issue.status ? positionAt(rest, o.reorderable ? at : 0) : undefined;
  if (status === issue.status && position === issue.position) return { kind: 'ignore' };
  return { kind: 'move', status, position };
}

export interface DropHandlers {
  onMove?: (issue: TeamIssue, status: string, position: number | undefined) => void;
  onPatch?: (issue: TeamIssue, patch: Record<string, unknown>) => void;
}

export function runDrop(r: DropResult, issue: TeamIssue, h: DropHandlers, tv: TFunction) {
  if (r.kind === 'blocked') toast.info(tv('workflow.dropBlocked', { status: r.status, name: r.workflow }), { duration: TOAST_READ_MS });
  else if (r.kind === 'hint') toast.info(tv('board.manualReorderHint'), { duration: TOAST_READ_MS });
  else if (r.kind === 'patch') h.onPatch?.(issue, r.patch);
  else if (r.kind === 'move') h.onMove?.(issue, r.status, r.position);
}

// ---------------------------------------------------------------------------
// 拖拽状态
// ---------------------------------------------------------------------------

/** 一组 / 一列：它的列定义和现有的任务（按显示顺序） */
export interface DndGroup {
  key: string;
  col: BoardColumn;
  items: TeamIssue[];
  /** 这一组现在没有把任务画出来（列表里收起的组）：卡片不往里挪，松手按落点直接算 */
  fixed?: boolean;
}

type Layout = Record<string, string[]>;

/** 组 / 列的 droppable id 前缀：任务 id 不会以它开头 */
const GROUP_PREFIX = 'group:';

/** 优先命中卡片（让位 / 插入位置），指针在卡片之间的空隙里才算命中列；指针不在任何东西上时取最近的（照 Multica makeKanbanCollision） */
const collision: CollisionDetection = (args) => {
  const pointer = pointerWithin(args);
  if (pointer.length > 0) {
    const items = pointer.filter((c) => !String(c.id).startsWith(GROUP_PREFIX));
    return items.length > 0 ? items : pointer;
  }
  return closestCenter(args);
};

let lastDragEnd = 0;
/** 松手后最多按松手时的排布画这么久，等不到新数据就照旧按数据画 */
const HOLD_MS = 1000;
/** 刚拖完（松手后 300ms 内）：卡片 / 行的点击不当作「打开」 */
export function justDragged(): boolean {
  return Date.now() - lastDragEnd < 300;
}

const keyOf = (layout: Layout, id: string) => Object.keys(layout).find((k) => layout[k]?.includes(id)) ?? null;
const sameIds = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

export function useIssueDnd(o: {
  groups: DndGroup[];
  /** 手动排序（且按状态分组）：能在列内拖拽排序、跨列时立刻让位 */
  reorderable: boolean;
  blockedFor?: (issue: TeamIssue, status: string) => string | null;
  onMove?: DropHandlers['onMove'];
  onPatch?: DropHandlers['onPatch'];
  tv: TFunction;
  /** 拖着经过某组 / 列（折叠的空列借此展开） */
  onOverGroup?: (key: string) => void;
}) {
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));
  const [activeId, setActiveId] = useState<string | null>(null);
  const [overKey, setOverKey] = useState<string | null>(null);
  const [layout, setLayoutState] = useState<Layout | null>(null);
  const layoutRef = useRef<Layout | null>(null);
  const setLayout = useCallback((next: Layout | null) => {
    layoutRef.current = next;
    setLayoutState(next);
  }, []);
  const latest = useRef(o);
  latest.current = o;
  /** 一次让位之后等一帧再接着让，免得列高变化把指针下的卡片换掉、来回抖 */
  const settling = useRef(false);

  const issueOf = (id: string) => latest.current.groups.flatMap((g) => g.items).find((i) => i.id === id);
  const active = activeId ? issueOf(activeId) : undefined;
  /** 松手时浮层要不要落位：卡片已经待在它要去的格子里（或取消 / 落不下、回原位）才落，否则浮层原地收起 */
  const [landing, setLanding] = useState(true);
  /**
   * 松手后先按松手时的排布画，等新数据（乐观更新）到了再换回按数据画。
   * 新数据要晚一拍才到：中间这一下要是按旧数据画，卡片回到原来那列，落位动画也朝那里飞，看着是往回弹了一下。
   */
  const holding = useRef<{ seq: number; issue: TeamIssue } | null>(null);
  const release = useCallback(() => {
    holding.current = null;
    setLayout(null);
  }, [setLayout]);
  // 拖的那条任务在数据里换了（乐观更新到了）就按数据画
  useEffect(() => {
    const held = holding.current;
    if (held && issueOf(held.issue.id) !== held.issue) release();
  });
  const finish = (hold?: Layout, issue?: TeamIssue) => {
    lastDragEnd = Date.now();
    setActiveId(null);
    setOverKey(null);
    if (!hold || !issue) return setLayout(null);
    setLayout(hold);
    const seq = Date.now();
    holding.current = { seq, issue };
    // 改状态要先确认（交接弹窗）或写入失败时数据不会变：过一会儿照旧按数据画
    setTimeout(() => holding.current?.seq === seq && release(), HOLD_MS);
  };

  const onDragStart = (e: DragStartEvent) => {
    holding.current = null;
    setLanding(true);
    setActiveId(String(e.active.id));
    setLayout(Object.fromEntries(latest.current.groups.map((g) => [g.key, g.items.map((i) => i.id)])));
  };

  const onDragOver = (e: DragOverEvent) => {
    const { groups, reorderable, blockedFor, onOverGroup } = latest.current;
    const toKey = e.over?.data.current?.groupKey as string | undefined;
    setOverKey(toKey ?? null);
    if (!toKey) return;
    onOverGroup?.(toKey);
    const layoutNow = layoutRef.current;
    if (!e.over || !reorderable || settling.current || !layoutNow) return;
    const id = String(e.active.id);
    const fromKey = keyOf(layoutNow, id);
    const to = groups.find((g) => g.key === toKey);
    const issue = groups.flatMap((g) => g.items).find((i) => i.id === id);
    if (!fromKey || fromKey === toKey || !to || to.fixed || to.col.status === undefined || !issue) return;
    if (to.col.status !== issue.status && blockedFor?.(issue, to.col.status)) return;
    settling.current = true;
    requestAnimationFrame(() => {
      settling.current = false;
    });
    const overId = String(e.over.id);
    setLayout({
      ...layoutNow,
      [fromKey]: layoutNow[fromKey].filter((x) => x !== id),
      [toKey]: (() => {
        const ids = [...(layoutNow[toKey] ?? [])];
        const at = ids.indexOf(overId);
        ids.splice(at >= 0 ? at : ids.length, 0, id);
        return ids;
      })(),
    });
  };

  const onDragEnd = (e: DragEndEvent) => {
    const { groups, reorderable, blockedFor, tv, onMove, onPatch } = latest.current;
    const layoutNow = layoutRef.current;
    const id = String(e.active.id);
    const issue = groups.flatMap((g) => g.items).find((i) => i.id === id);
    const toKey = e.over?.data.current?.groupKey as string | undefined;
    const to = groups.find((g) => g.key === toKey);
    if (!issue || !e.over || !to) return finish();
    const overId = String(e.over.id);
    const blocked = to.col.status !== undefined && to.col.status !== issue.status && !!blockedFor?.(issue, to.col.status);
    const byId = new Map(groups.flatMap((g) => g.items).map((i) => [i.id, i]));
    let result: DropResult;
    let hold: Layout | undefined;
    if (reorderable && !to.fixed && to.col.status !== undefined && !blocked && layoutNow && keyOf(layoutNow, id) === toKey) {
      // 卡片已经让位挪进了这一列：按这一刻的排布（落在某张卡上时再换到它的位置）算前后邻居
      let ids = layoutNow[toKey!] ?? [];
      const from = ids.indexOf(id);
      const target = ids.indexOf(overId);
      if (target >= 0 && target !== from) ids = arrayMove(ids, from, target);
      if (to.col.status === issue.status && sameIds(ids, to.items.map((i) => i.id))) return finish();
      const rest = ids.filter((x) => x !== id).flatMap((x) => byId.get(x) ?? []);
      result = resolveDrop(issue, to.col, rest, ids.indexOf(id), { reorderable, blockedFor, hintSame: true });
      hold = { ...layoutNow, [toKey!]: ids };
    } else {
      const at = to.items.findIndex((i) => i.id === overId);
      result = resolveDrop(issue, to.col, to.items, at >= 0 ? at : to.items.length, { reorderable, blockedFor, hintSame: true });
    }
    const changes = result.kind === 'move' || result.kind === 'patch';
    // 会改数据但卡片还没在它要去的格子里（按别的字段排序、收起的组）：落点要等数据回来才知道，浮层原地收起，不往原位飞
    setLanding(!changes || !!hold);
    finish(changes ? hold : undefined, issue);
    runDrop(result, issue, { onMove, onPatch }, tv);
  };

  return {
    props: { sensors, collisionDetection: collision, onDragStart, onDragOver, onDragEnd, onDragCancel: () => finish() },
    /** 正在拖的任务 */
    active,
    landing,
    /** 指针现在落在哪个组 / 列上 */
    overKey,
    /** 渲染一个组 / 列时用的任务 id 顺序：拖动期间是让位后的排布 */
    idsOf: (g: DndGroup): string[] => layout?.[g.key] ?? g.items.map((i) => i.id),
    /** 渲染一个组 / 列时用的任务（拖动期间是让位后的排布；拖动中消失的任务不画） */
    itemsOf: (g: DndGroup): TeamIssue[] => {
      if (!layout) return g.items;
      const all = new Map(latest.current.groups.flatMap((x) => x.items).map((i) => [i.id, i]));
      return (layout[g.key] ?? []).flatMap((id) => all.get(id) ?? []);
    },
  };
}

export type IssueDnd = ReturnType<typeof useIssueDnd>;

export function IssueDndContext({ dnd, overlay, children }: { dnd: IssueDnd; overlay: (issue: TeamIssue) => ReactNode; children: ReactNode }) {
  return (
    <DndContext {...dnd.props}>
      {children}
      {/* 松手时浮层落到目标位置再消失 */}
      <DragOverlay dropAnimation={dnd.landing ? teamDropAnimation() : null}>{dnd.active ? overlay(dnd.active) : null}</DragOverlay>
    </DndContext>
  );
}

// ---------------------------------------------------------------------------
// 组件
// ---------------------------------------------------------------------------

/** 一组 / 一列：拖着卡片经过它（含卡片之间的空隙）就是落在这一组 */
export function DropZone({
  groupKey,
  as: Tag = 'section',
  ...rest
}: { groupKey: string; as?: 'section' | 'button' | 'div' } & ComponentProps<'section'> & { type?: 'button' }) {
  const { setNodeRef } = useDroppable({ id: `${GROUP_PREFIX}${groupKey}`, data: { groupKey } });
  const Component = Tag as ElementType;
  return <Component ref={setNodeRef} {...rest} />;
}

/** 非手动排序、非状态分组：别的卡不让位 */
const noShift: SortingStrategy = () => null;
export const shiftStrategy = (shift: boolean): SortingStrategy => (shift ? verticalListSortingStrategy : noShift);

export interface DragBinding {
  ref: (el: HTMLElement | null) => void;
  style: CSSProperties;
  listeners: ReturnType<typeof useSortable>['listeners'];
  dragging: boolean;
}

export function useDragBinding(id: string, groupKey: string, disabled: boolean): DragBinding {
  const s = useSortable({ id, data: { groupKey }, disabled });
  return {
    ref: s.setNodeRef,
    style: { transform: CSS.Transform.toString(s.transform), transition: s.transition },
    listeners: s.listeners,
    dragging: s.isDragging,
  };
}

/** 看板列里一张卡的外壳：可拖、让位。`data-board-card` 让「按住空白处平移」不抢它的按下 */
export function SortableItem({ id, groupKey, disabled, children }: { id: string; groupKey: string; disabled: boolean; children: (dragging: boolean) => ReactNode }) {
  const drag = useDragBinding(id, groupKey, disabled);
  return (
    <div ref={drag.ref} style={drag.style} data-board-card="" {...drag.listeners}>
      {children(drag.dragging)}
    </div>
  );
}
