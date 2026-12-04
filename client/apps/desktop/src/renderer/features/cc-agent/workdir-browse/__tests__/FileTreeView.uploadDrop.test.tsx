// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

// 拖拽上传需要 read dropped File → absolute path。
const getFilePathMock = vi.fn((file: File) => `C:\\dropped\\${file.name}`);

Object.defineProperty(window, 'electronAPI', {
  value: { getFilePath: getFilePathMock },
  writable: true,
});

import { FileTreeView } from '../FileTreeView';
import { installTreeViewportStub, resetTestViewportSize } from './treeViewportStub';
import type { DirEntry, UseFileTreeReturn } from '../hooks/useFileTree';

const entries: DirEntry[] = [
  { name: 'cat.png', relPath: 'cat.png', type: 'file', size: 10, mtimeMs: 1 },
  { name: 'docs', relPath: 'docs', type: 'directory', size: 0, mtimeMs: 2 },
];

function makeTree(expanded: Set<string> = new Set([''])): UseFileTreeReturn {
  return {
    entries: new Map([
      ['', entries],
      [
        'docs',
        [{ name: 'readme.md', relPath: 'docs/readme.md', type: 'file', size: 5, mtimeMs: 3 }],
      ],
    ]),
    expanded,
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

function makeFileTransfer(...names: string[]): DataTransfer {
  const files = names.map((n) => new File([n], n));
  return {
    types: ['Files'],
    files,
    items: [],
  } as unknown as DataTransfer;
}

// jsdom 无布局：不装视口替身的话虚拟器产出 0 行（见 treeViewportStub 注释）。
beforeAll(installTreeViewportStub);

afterEach(() => {
  cleanup();
  resetTestViewportSize();
});

describe('FileTreeView workspace root', () => {
  it('renders the workdir as the single root and keeps child paths relative', () => {
    const onSelectFile = vi.fn();
    const { container } = render(
      <FileTreeView
        tree={makeTree()}
        rootName="kwork"
        scrollScope="test-tab"
        selectedPath={null}
        onSelectFile={onSelectFile}
      />,
    );

    const root = container.querySelector<HTMLElement>('[data-tree-root]')!;
    expect(within(root).getByText('kwork')).toBeTruthy();
    expect(container.querySelectorAll('[data-tree-root]')).toHaveLength(1);

    const fileRow = container.querySelector<HTMLElement>('[data-relpath="cat.png"]')!;
    fireEvent.click(fileRow);
    expect(onSelectFile).toHaveBeenCalledWith('cat.png');
  });

  it('collapses and expands the workdir root without changing tree data', () => {
    const { container } = render(
      <FileTreeView
        tree={makeTree()}
        rootName="kwork"
        scrollScope="test-tab"
        selectedPath={null}
        onSelectFile={vi.fn()}
      />,
    );

    const rootButton = within(container.querySelector<HTMLElement>('[data-tree-root]')!).getByRole(
      'button',
      { name: 'kwork' },
    );
    fireEvent.click(rootButton);
    expect(container.querySelector('[data-relpath="cat.png"]')).toBeNull();

    fireEvent.click(rootButton);
    expect(container.querySelector('[data-relpath="cat.png"]')).not.toBeNull();
  });

  it('keeps the root visible for an empty workdir', () => {
    const tree = makeTree();
    tree.entries = new Map([['', []]]);
    const { container } = render(
      <FileTreeView
        tree={tree}
        rootName="empty-project"
        scrollScope="test-tab"
        selectedPath={null}
        onSelectFile={vi.fn()}
      />,
    );

    expect(
      within(container.querySelector<HTMLElement>('[data-tree-root]')!).getByText('empty-project'),
    ).toBeTruthy();
    expect(screen.getByText('ccAgent.workdirBrowse.treeEmpty')).toBeTruthy();
  });

  it('downloads the workdir root with an empty relative path', async () => {
    const onDownload = vi.fn();
    const { container } = render(
      <FileTreeView
        tree={makeTree()}
        rootName="kwork"
        scrollScope="test-tab"
        selectedPath={null}
        onSelectFile={vi.fn()}
        onDownload={onDownload}
      />,
    );

    fireEvent.contextMenu(container.querySelector<HTMLElement>('[data-tree-root]')!);
    fireEvent.click(await screen.findByText('ccAgent.workdirBrowse.treeMenu.download'));

    expect(onDownload).toHaveBeenCalledWith('');
  });

  it('uploads files dropped on the workdir root to the relative root path', () => {
    const onUploadDrop = vi.fn();
    const { container } = render(
      <FileTreeView
        tree={makeTree()}
        rootName="kwork"
        scrollScope="test-tab"
        selectedPath={null}
        onSelectFile={vi.fn()}
        onUploadDrop={onUploadDrop}
      />,
    );

    fireEvent.drop(container.querySelector<HTMLElement>('[data-tree-root]')!, {
      dataTransfer: makeFileTransfer('root.txt'),
    });

    expect(onUploadDrop).toHaveBeenCalledWith('', ['C:\\dropped\\root.txt']);
  });
});

describe('FileTreeView external-file upload drop', () => {
  it('uploads dropped files to the workdir root via onUploadDrop', () => {
    const onUploadDrop = vi.fn();
    const { container } = render(
      <FileTreeView
        tree={makeTree()}
        rootName="kwork"
        scrollScope="test-tab"
        selectedPath={null}
        onSelectFile={vi.fn()}
        onUploadDrop={onUploadDrop}
      />,
    );

    fireEvent.drop(container.firstElementChild!, {
      dataTransfer: makeFileTransfer('a.png', 'b.txt'),
    });

    expect(onUploadDrop).toHaveBeenCalledWith('', ['C:\\dropped\\a.png', 'C:\\dropped\\b.txt']);
  });

  it('uploads dropped files into the hovered folder', () => {
    const onUploadDrop = vi.fn();
    const { container } = render(
      <FileTreeView
        tree={makeTree()}
        rootName="kwork"
        scrollScope="test-tab"
        selectedPath={null}
        onSelectFile={vi.fn()}
        onUploadDrop={onUploadDrop}
      />,
    );
    const docsRow = container.querySelector<HTMLElement>('[data-relpath="docs"]')!;

    fireEvent.drop(docsRow, {
      dataTransfer: makeFileTransfer('logo.png'),
    });

    expect(onUploadDrop).toHaveBeenCalledWith('docs', ['C:\\dropped\\logo.png']);
  });

  it('shows the copy drop-effect and drop-target ring on dragover', () => {
    const onUploadDrop = vi.fn();
    const { container } = render(
      <FileTreeView
        tree={makeTree()}
        rootName="kwork"
        scrollScope="test-tab"
        selectedPath={null}
        onSelectFile={vi.fn()}
        onUploadDrop={onUploadDrop}
      />,
    );
    const docsRow = container.querySelector<HTMLElement>('[data-relpath="docs"]')!;

    fireEvent.dragOver(docsRow, {
      dataTransfer: {
        types: ['Files'],
        files: [],
        items: [],
        dropEffect: '',
      } as unknown as DataTransfer,
    });

    expect(docsRow.className).toContain('ring-[var(--focus-ring)]');
  });

  it('keeps tree-move drop behavior when only a tree-move payload is present', () => {
    const onMoveEntry = vi.fn();
    const onUploadDrop = vi.fn();
    const { container } = render(
      <FileTreeView
        tree={makeTree()}
        rootName="kwork"
        scrollScope="test-tab"
        selectedPath={null}
        onSelectFile={vi.fn()}
        onMoveEntry={onMoveEntry}
        onUploadDrop={onUploadDrop}
      />,
    );
    const catRow = container.querySelector<HTMLElement>('[data-relpath="cat.png"]')!;

    fireEvent.drop(catRow, {
      dataTransfer: {
        types: ['application/x-kwork-tree-move'],
        files: [],
        items: [],
      } as unknown as DataTransfer,
    });

    // 非 Files payload:不上传。
    expect(onUploadDrop).not.toHaveBeenCalled();
  });
});
