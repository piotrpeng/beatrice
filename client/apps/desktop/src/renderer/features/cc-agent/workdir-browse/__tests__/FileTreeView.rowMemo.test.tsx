// @vitest-environment jsdom

/**
 * E6 FileTreeRow memo 判据:props 不变时重渲父组件不重渲行。
 *
 * 判据载体:FileTreeRow 每次函数体执行都会刷新所在行 DOM 上的
 * `data-row-render-seq` 探针(随挂载 +1,随每次实际重渲 +1)。
 * 旧实现(无 memo)父组件每次 setState 重渲都会重新执行所有行函数体 →
 * seq 增长,本文件第二条用例红;memo 生效后 props 相同的行跳过执行。
 */

import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { FileTreeView } from '../FileTreeView';
import { installTreeViewportStub, resetTestViewportSize } from './treeViewportStub';
import type { DirEntry, UseFileTreeReturn } from '../hooks/useFileTree';

const entries: DirEntry[] = [
  { name: 'README.md', relPath: 'README.md', type: 'file', size: 10, mtimeMs: 2 },
];

function makeTree(): UseFileTreeReturn {
  return {
    entries: new Map([['', entries]]),
    expanded: new Set(['']),
    loadingPaths: new Set(),
    initialLoading: false,
    loadError: null,
    toggleFolder: vi.fn(),
    collapseAll: vi.fn(),
    refresh: vi.fn(async () => undefined),
    expandToPath: vi.fn(async () => undefined),
    storeKey: 'test-store',
    treeIdentityKey: 'test-store',
  };
}

// 模块级固定实例:Harness 重渲不得换引用(memo 测的就是 props 引用稳定)。
const STABLE_TREE = makeTree();
const STABLE_SELECT = () => {};

function Harness(): React.ReactElement {
  const [, setBump] = useState(0);
  return (
    <>
      <button type="button" onClick={() => setBump((v) => v + 1)}>
        bump
      </button>
      <FileTreeView tree={STABLE_TREE} rootName="kwork" scrollScope="test-tab" selectedPath={null} onSelectFile={STABLE_SELECT} />
    </>
  );
}

function rowSeq(container: HTMLElement, relPath: string): string | null {
  return container.querySelector(`[data-relpath="${relPath}"]`)?.getAttribute('data-row-render-seq') ?? null;
}

// jsdom 无布局：不装视口替身的话虚拟器产出 0 行（见 treeViewportStub 注释）。
beforeAll(installTreeViewportStub);

afterEach(() => {
  cleanup();
  resetTestViewportSize();
});

describe('FileTreeRow memoization', () => {
  it('counts row body executions via the render-seq probe', () => {
    const { container } = render(<Harness />);
    // 探针随执行递增(模块级计数器,跨用例累加),这里只断言「已执行」。
    expect(Number(rowSeq(container, 'README.md'))).toBeGreaterThan(0);
  });

  it('does not re-render FileTreeRow when the parent rerenders with identical props', async () => {
    const { container } = render(<Harness />);
    const seqBefore = rowSeq(container, 'README.md');
    expect(Number(seqBefore)).toBeGreaterThan(0);
    // 父组件重渲(tree/选中/git 装饰引用全部稳定):memo 命中 → 行函数体不再执行,
    // 探针保持不变。旧实现(无 memo)每次父重渲都重执行,探针必然 +1。
    await act(async () => {
      screen.getByRole('button', { name: 'bump' }).click();
    });
    expect(rowSeq(container, 'README.md')).toBe(seqBefore);
  });

  it('keeps the hook count stable across the initial-loading early return', async () => {
    // 首渲染 initialLoading=true 走 loading 占位提前返回,数据到达后第二次渲染
    // 继续往下执行。若早返回排在 hook 中间(新增 hook 在它之后),两次渲染的 hook
    // 数不同,React 抛 "Rendered more hooks than during the previous render",
    // 整个路由崩掉。这条用例把该顺序钉死:两次渲染都必须成功。
    const loadingTree: UseFileTreeReturn = { ...makeTree(), initialLoading: true };
    const readyTree: UseFileTreeReturn = { ...makeTree(), initialLoading: false };

    function LoadingHarness(): React.ReactElement {
      const [ready, setReady] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setReady(true)}>
            ready
          </button>
          <FileTreeView
            tree={ready ? readyTree : loadingTree}
            rootName="kwork"
            scrollScope="test-tab"
            selectedPath={null}
            onSelectFile={STABLE_SELECT}
          />
        </>
      );
    }

    const { container } = render(<LoadingHarness />);
    // 首渲染:loading 占位,还没有行。
    expect(rowSeq(container, 'README.md')).toBeNull();
    await act(async () => {
      screen.getByRole('button', { name: 'ready' }).click();
    });
    // 第二次渲染走到全部 hook 并渲染出树;hook 数不一致会在这里抛错。
    expect(Number(rowSeq(container, 'README.md'))).toBeGreaterThan(0);
  });
});
