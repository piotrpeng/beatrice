/**
 * 单测里的 react-virtuoso 替身：jsdom 没有布局，真 Virtuoso 一行都不画。
 * 用法：测试文件里 `vi.mock('react-virtuoso', () => import('<相对路径>/test/vitest/react-virtuoso-stub'))`；
 * 窗口化本身由 `issue-views/__tests__/virtualWindow.test.tsx` 等用真 Virtuoso 单独测。
 * 这里把全部数据按顺序画出来，保留 Header / Footer / List / Item、`computeItemKey`、`data-index` 和 ref 上的滚动方法。
 */
import { createElement, forwardRef, useImperativeHandle, type ComponentType, type CSSProperties, type ReactNode } from 'react';

interface Props {
  data?: readonly unknown[];
  totalCount?: number;
  itemContent: (index: number, item: unknown) => ReactNode;
  computeItemKey?: (index: number, item: unknown) => string | number;
  components?: {
    Header?: ComponentType;
    Footer?: ComponentType;
    List?: ComponentType<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    Item?: ComponentType<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  };
  firstItemIndex?: number;
  className?: string;
  style?: CSSProperties;
  context?: unknown;
}

export interface VirtuosoHandle {
  scrollToIndex: (location: number | { index: number | 'LAST' }) => void;
  scrollTo: (options: unknown) => void;
  scrollBy: (options: unknown) => void;
}

export const Virtuoso = forwardRef<VirtuosoHandle, Props>(function Virtuoso(props, ref) {
  const { data, totalCount, itemContent, computeItemKey, components = {}, className, style, firstItemIndex = 0 } = props;
  useImperativeHandle(ref, () => ({ scrollToIndex: () => {}, scrollTo: () => {}, scrollBy: () => {} }), []);
  const count = data ? data.length : (totalCount ?? 0);
  const List = components.List ?? 'div';
  const Item = components.Item ?? 'div';
  const rows = Array.from({ length: count }, (_, i) => {
    const item = data?.[i];
    return createElement(
      Item,
      { key: computeItemKey ? computeItemKey(i + firstItemIndex, item) : i, 'data-index': i + firstItemIndex, 'data-item-index': i + firstItemIndex },
      itemContent(i + firstItemIndex, item),
    );
  });
  return (
    <div className={className} style={style} data-virtuoso-stub>
      {components.Header ? <components.Header /> : null}
      {createElement(List, { context: props.context }, rows)}
      {components.Footer ? <components.Footer /> : null}
    </div>
  );
});
