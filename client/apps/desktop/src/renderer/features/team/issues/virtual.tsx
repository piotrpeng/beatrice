/**
 * 任务列表 / 看板 / 泳道 / 收件箱的虚拟滚动公用件（照 Multica common/virtuoso-seed + 各视图的 customScrollParent 做法）：
 * - 滚动容器通过 context 交给各组的 Virtuoso 当 `customScrollParent`；没有 Provider（单独渲染一个视图）就整段直接画出来
 * - 滚动容器的 ref 还没落到 state 时（切回页面重挂载的第一帧）先画一段真实行当「种子」，不让列表空白一帧，
 *   接上 Virtuoso 时 `initialItemCount` 与种子同数，视觉连续
 */
import { createContext, Fragment, useContext, type Key, type ReactNode } from 'react';

/** 首帧种子 / Virtuoso `initialItemCount` 的上限：够铺满一屏，又不至于大列表同步挂载几百行 */
export const VIRTUOSO_SEED_COUNT = 30;

/** 看板列超过这个张数才虚拟化，小列直接全画（不用种子、不用估高） */
export const BOARD_VIRTUALIZE_THRESHOLD = 30;
/** 看板大列的首帧种子张数：一屏卡片比一屏行少 */
export const BOARD_SEED_COUNT = 10;
/** 看板卡片的估高（含卡间 8px 间距）：种子尾部占位和 Virtuoso 的 defaultItemHeight 共用 */
export const BOARD_CARD_ESTIMATED_HEIGHT = 110;
/** 列表一行的高度（h-9）：同上 */
export const LIST_ROW_HEIGHT = 36;
/** 表格行数超过这个才虚拟化 */
export const TABLE_VIRTUALIZE_THRESHOLD = 60;

/** 没传 Provider = undefined：整段直接画；传了但元素还没就绪 = null：先画种子 */
export const IssueScrollParentContext = createContext<HTMLElement | null | undefined>(undefined);

export function useIssueScrollParent(): HTMLElement | null | undefined {
  return useContext(IssueScrollParentContext);
}

/** 没有 footer 时传给 `<Virtuoso components>`：必须是稳定引用，否则每次重画 Virtuoso 都重挂子树 */
export const EMPTY_VIRTUOSO_COMPONENTS = {};

/** 种子：前 `count` 条真实行 + 一块按估高占位的尾巴，让滚动条从第一帧就接近全长 */
export function VirtuosoSeed<T>({
  data,
  itemContent,
  computeItemKey,
  count = VIRTUOSO_SEED_COUNT,
  estimatedItemHeight,
}: {
  data: T[];
  itemContent: (index: number, item: T) => ReactNode;
  computeItemKey: (index: number, item: T) => Key;
  count?: number;
  estimatedItemHeight?: number;
}) {
  const seeded = data.slice(0, count);
  const remaining = data.length - seeded.length;
  return (
    <>
      {seeded.map((item, index) => (
        <Fragment key={computeItemKey(index, item)}>{itemContent(index, item)}</Fragment>
      ))}
      {estimatedItemHeight !== undefined && remaining > 0 && <div aria-hidden style={{ height: remaining * estimatedItemHeight }} />}
    </>
  );
}
