// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { FileTreeView } from '../FileTreeView';
import { installTreeViewportStub, resetTestViewportSize } from './treeViewportStub';
import type { DirEntry, UseFileTreeReturn } from '../hooks/useFileTree';

const entries: DirEntry[] = [
  { name: 'readme.md', relPath: 'docs/readme.md', type: 'file', size: 5, mtimeMs: 3 },
];

function makeTree(): UseFileTreeReturn {
  return {
    entries: new Map([
      ['', [{ name: 'docs', relPath: 'docs', type: 'directory', size: 0, mtimeMs: 2 }]],
      ['docs', entries],
    ]),
    expanded: new Set(['', 'docs']),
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

// jsdom 无布局：不装视口替身的话虚拟器产出 0 行（见 treeViewportStub 注释）。
beforeAll(installTreeViewportStub);

afterEach(() => {
  cleanup();
  resetTestViewportSize();
});

describe('FileTreeView copy relative path action', () => {
  it('shows the item and dispatches the entry when onCopyRelativePath is provided', async () => {
    const onCopyRelativePath = vi.fn();
    const { container } = render(
      <FileTreeView
        tree={makeTree()}
        rootName="kwork"
        scrollScope="test-tab"
        selectedPath={null}
        onSelectFile={vi.fn()}
        onCopyRelativePath={onCopyRelativePath}
      />,
    );

    fireEvent.contextMenu(container.querySelector<HTMLElement>('[data-relpath="docs/readme.md"]')!);
    fireEvent.click(await screen.findByText('ccAgent.workdirBrowse.treeMenu.copyRelativePath'));

    expect(onCopyRelativePath).toHaveBeenCalledWith(entries[0]);
  });

  it('hides the item when the host does not provide the handler', async () => {
    const { container } = render(
      <FileTreeView
        tree={makeTree()}
        rootName="kwork"
        scrollScope="test-tab"
        selectedPath={null}
        onSelectFile={vi.fn()}
        onCopyFilePath={vi.fn()}
      />,
    );

    const row = container.querySelector<HTMLElement>('[data-relpath="docs/readme.md"]')!;
    fireEvent.contextMenu(row);

    expect(
      within(await screen.findByRole('menu')).queryByText(
        'ccAgent.workdirBrowse.treeMenu.copyRelativePath',
      ),
    ).toBeNull();
  });
});
