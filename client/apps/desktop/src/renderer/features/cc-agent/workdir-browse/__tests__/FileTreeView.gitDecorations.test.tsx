// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { FileTreeView } from '../FileTreeView';
import { installTreeViewportStub, resetTestViewportSize } from './treeViewportStub';
import type { DirEntry, UseFileTreeReturn } from '../hooks/useFileTree';
import { statusMapFromFiles, rollupFolderKinds } from '../lib/gitDecorations';

const entries: DirEntry[] = [
  { name: 'desktop-deploy-test', relPath: 'desktop-deploy-test', type: 'directory', size: 0, mtimeMs: 1 },
  { name: 'README.md', relPath: 'README.md', type: 'file', size: 10, mtimeMs: 2 },
  { name: 'AGENTS.md', relPath: 'AGENTS.md', type: 'file', size: 10, mtimeMs: 3 },
];

function makeTree(): UseFileTreeReturn {
  return {
    entries: new Map([
      ['', entries],
      [
        'desktop-deploy-test',
        [
          {
            name: 'x.py',
            relPath: 'desktop-deploy-test/x.py',
            type: 'file',
            size: 4,
            mtimeMs: 4,
          },
        ],
      ],
    ]),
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

// jsdom 无布局：不装视口替身的话虚拟器产出 0 行（见 treeViewportStub 注释）。
beforeAll(installTreeViewportStub);

afterEach(() => {
  cleanup();
  resetTestViewportSize();
});

describe('FileTreeView git decorations', () => {
  it('shows U/M letters and hides clean files in changes-only mode', () => {
    const statusByPath = statusMapFromFiles([
      { path: 'desktop-deploy-test', kind: 'untracked' },
      { path: 'README.md', kind: 'modified' },
    ]);
    const { container } = render(
      <FileTreeView
        tree={makeTree()}
        rootName="kwork"
        scrollScope="test-tab"
        selectedPath={null}
        onSelectFile={vi.fn()}
        gitStatusByPath={statusByPath}
        gitFolderKinds={rollupFolderKinds(statusByPath)}
        gitChangesOnly
      />,
    );

    expect(screen.getByText('U')).toBeTruthy();
    expect(screen.getByText('M')).toBeTruthy();
    expect(container.querySelector('[data-relpath="AGENTS.md"]')).toBeNull();
    expect(container.querySelector('[data-relpath="desktop-deploy-test"]')).toBeTruthy();
    expect(container.querySelector('[data-relpath="README.md"]')).toBeTruthy();
  });

  it('injects a deleted file that is missing from the listing', () => {
    const statusByPath = statusMapFromFiles([{ path: 'gone.ts', kind: 'deleted' }]);
    const { container } = render(
      <FileTreeView
        tree={makeTree()}
        rootName="kwork"
        scrollScope="test-tab"
        selectedPath={null}
        onSelectFile={vi.fn()}
        gitStatusByPath={statusByPath}
        gitFolderKinds={rollupFolderKinds(statusByPath)}
      />,
    );
    expect(container.querySelector('[data-relpath="gone.ts"]')).toBeTruthy();
    expect(screen.getByText('D')).toBeTruthy();
  });

  it('greys gitignored names without a letter badge', () => {
    const statusByPath = statusMapFromFiles([{ path: 'README.md', kind: 'modified' }]);
    const { container } = render(
      <FileTreeView
        tree={makeTree()}
        rootName="kwork"
        scrollScope="test-tab"
        selectedPath={null}
        onSelectFile={vi.fn()}
        gitStatusByPath={statusByPath}
        gitFolderKinds={rollupFolderKinds(statusByPath)}
        gitIgnoredPathSet={new Set(['AGENTS.md'])}
      />,
    );
    const ignored = container.querySelector('[data-relpath="AGENTS.md"]');
    expect(ignored).toBeTruthy();
    expect(ignored?.getAttribute('data-git-kind')).toBe('ignored');
    expect(ignored?.textContent ?? '').not.toContain('I');
    expect(screen.getByText('M')).toBeTruthy();
  });

  it('hides ignored files in changes-only mode', () => {
    const statusByPath = statusMapFromFiles([{ path: 'README.md', kind: 'modified' }]);
    const { container } = render(
      <FileTreeView
        tree={makeTree()}
        rootName="kwork"
        scrollScope="test-tab"
        selectedPath={null}
        onSelectFile={vi.fn()}
        gitStatusByPath={statusByPath}
        gitFolderKinds={rollupFolderKinds(statusByPath)}
        gitIgnoredPathSet={new Set(['AGENTS.md'])}
        gitChangesOnly
      />,
    );
    expect(container.querySelector('[data-relpath="AGENTS.md"]')).toBeNull();
    expect(container.querySelector('[data-relpath="README.md"]')).toBeTruthy();
  });
});
