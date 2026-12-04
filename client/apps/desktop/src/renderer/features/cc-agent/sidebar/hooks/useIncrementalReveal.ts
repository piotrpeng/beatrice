import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';

import { SECTION_COLLAPSE_DURATION_MS } from '../SectionCollapse';

/**
 * 「最多 N 条 + 显示更多」列表的渐进展开状态,段落收起后自动复位。
 *
 * 与 useCollapsibleShowAll 的差别:点一次页脚只多露一批(步长由调用方定),
 * 不是一次摊开整张列表。extraCount 是「在基础上限之外追加显示的条数」,
 * 喂给 getSessionListCollapseView 的 minVisibleCount = 基础上限 + extraCount。
 *
 * 复位语义与 useCollapsibleShowAll 一致:SectionCollapse 收起时内容保持挂载,
 * 状态不会随卸载归零,这里在收起动画结束后主动复位,避免动画过程中列表数量
 * 先缩短再收起造成视觉跳变。sectionCollapsed 只能传项目 / 段落自身的折叠态,
 * 不要传 Sidebar peek / pinning 这类外壳状态。
 */
export function useIncrementalReveal(
  sectionCollapsed: boolean,
): [number, Dispatch<SetStateAction<number>>] {
  const [extraCount, setExtraCount] = useState(0);

  useEffect(() => {
    if (!sectionCollapsed || extraCount === 0) return;

    const timeoutId = window.setTimeout(() => {
      setExtraCount(0);
    }, SECTION_COLLAPSE_DURATION_MS);

    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [sectionCollapsed, extraCount]);

  return [extraCount, setExtraCount];
}
