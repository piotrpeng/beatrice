// @vitest-environment jsdom
// 文件树的新建 / 改名 / 删除（对应桌面 D-16、D-2124）：右键菜单 → 行内输入 / 确认框 → 文件接口。
// 树本身（展开、刷新）由 useFileTree.test.tsx 管；这里把树和 Server 文件接口都替换掉，只看侧栏怎么调接口、怎么提示。
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { installTreeViewportStub, resetTestViewportSize, setTestViewportSize } from './treeViewportStub';

const mocks = vi.hoisted(() => ({
  api: {
    createFile: vi.fn(),
    createFolder: vi.fn(),
    deleteEntry: vi.fn(),
    renameEntry: vi.fn(),
  },
  confirm: vi.fn(),
  toast: { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn() },
  tree: null as unknown as Record<string, unknown>,
  projectFiles: { files: [], truncated: false, isLoading: false, error: null, refresh: vi.fn() },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, o?: { message?: string }) => (o?.message ? `${key}|${o.message}` : key),
    i18n: { language: 'zh-CN' },
  }),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: mocks.confirm }) }));
vi.mock('@/lib/toast', () => ({ toast: mocks.toast }));
vi.mock('@/lib/fileBrowserTransport', () => ({ fileBrowserApiFor: () => mocks.api }));
vi.mock('../hooks/useFileTree', () => ({ useFileTree: () => mocks.tree }));
vi.mock('../hooks/useGitDecorations', () => ({ useGitDecorations: () => ({ refresh: vi.fn(), statusFor: () => undefined }) }));
vi.mock('../hooks/useProjectFileList', () => ({ useProjectFileList: () => mocks.projectFiles }));
vi.mock('../hooks/useWorkdirUpload', () => ({
  useWorkdirUpload: () => ({
    uploadFiles: vi.fn(), uploadFolder: vi.fn(), uploadPaths: vi.fn(), progress: null, isUploading: false, canWriteRemote: true,
  }),
}));
vi.mock('../hooks/useWorkdirDownload', () => ({ useWorkdirDownload: () => ({ download: vi.fn(), progress: null, isDownloading: false }) }));
vi.mock('../hooks/useConfirmSwitchAwayIfDirty', () => ({ useConfirmSwitchAwayIfDirty: () => vi.fn(async () => true) }));
vi.mock('../hooks/useRevealFileInTree', () => ({ useRevealFileInTree: () => vi.fn() }));
vi.mock('../hooks/useManualRefreshFeedback', () => ({ useManualRefreshFeedback: () => ({ isRefreshing: false, run: (fn: () => Promise<void>) => fn() }) }));
vi.mock('../search/hooks/useProjectSearch', () => ({ useProjectSearch: () => ({ results: [], isSearching: false }) }));
vi.mock('../search/SearchPanel', () => ({ SearchPanel: () => null }));

import { WorkdirBrowseSidebar } from '../WorkdirBrowseSidebar';

const WORKDIR = '/work/proj';

function makeTree() {
  const dir = (relPath: string) => ({ name: relPath.split('/').pop()!, relPath, type: 'directory' as const, size: 0, mtimeMs: 1 });
  const file = (relPath: string) => ({ name: relPath.split('/').pop()!, relPath, type: 'file' as const, size: 1, mtimeMs: 1 });
  return {
    entries: new Map([
      ['', [dir('d')]],
      ['d', [file('d/inner.txt')]],
    ]),
    expanded: new Set(['', 'd']),
    loadingPaths: new Set<string>(),
    initialLoading: false,
    loadError: null,
    storeKey: `${WORKDIR}::hidden`,
    treeIdentityKey: WORKDIR,
    toggleFolder: vi.fn(),
    collapseAll: vi.fn(),
    refresh: vi.fn(async () => undefined),
    expandToPath: vi.fn(async () => undefined),
  };
}

function renderSidebar() {
  return render(
    <MemoryRouter initialEntries={['/cc-agent/s1']}>
      <WorkdirBrowseSidebar sessionId="s1" workdir={WORKDIR} displayName="proj" projectKey="p1" switchProjects={[]} />
    </MemoryRouter>,
  );
}

/** 右键一行 → 点菜单项 */
async function menu(relPath: string, item: string) {
  const row = document.querySelector<HTMLElement>(`[data-relpath="${relPath}"]`)!;
  fireEvent.contextMenu(row);
  fireEvent.click(await screen.findByText(item));
}

beforeAll(installTreeViewportStub);
beforeEach(() => {
  setTestViewportSize(600);
  mocks.tree = makeTree();
  for (const fn of [...Object.values(mocks.api), mocks.confirm, ...Object.values(mocks.toast)]) fn.mockReset();
  mocks.api.createFile.mockResolvedValue({ ok: true });
  mocks.api.createFolder.mockResolvedValue({ ok: true });
  mocks.api.deleteEntry.mockResolvedValue({ ok: true });
  mocks.api.renameEntry.mockResolvedValue({ ok: true });
  mocks.confirm.mockResolvedValue(true);
});
afterEach(() => {
  cleanup();
  resetTestViewportSize();
});

describe('workdir sidebar file operations', () => {
  it('文件夹右键新建文件：行内输入回车后调 createFile，相对路径落在这个文件夹下', async () => {
    renderSidebar();
    await menu('d', 'ccAgent.workdirBrowse.treeMenu.newFile');
    const input = await waitFor(() => {
      const el = document.activeElement as HTMLInputElement;
      expect(el.tagName).toBe('INPUT');
      return el;
    });
    fireEvent.change(input, { target: { value: 'created.txt' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(mocks.api.createFile).toHaveBeenCalledWith({ workdir: WORKDIR, remoteHostId: null, relPath: 'd/created.txt' }));
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  it('改名：行内输入回车后调 renameEntry，from / to 都是同一文件夹下的相对路径', async () => {
    renderSidebar();
    await menu('d/inner.txt', 'ccAgent.workdirBrowse.treeMenu.rename');
    const input = await waitFor(() => {
      const el = document.activeElement as HTMLInputElement;
      expect(el.tagName).toBe('INPUT');
      return el;
    });
    fireEvent.change(input, { target: { value: 'renamed.txt' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() =>
      expect(mocks.api.renameEntry).toHaveBeenCalledWith({ workdir: WORKDIR, remoteHostId: null, fromRel: 'd/inner.txt', toRel: 'd/renamed.txt' }),
    );
  });

  it('删除：先弹确认，确认后调 deleteEntry 并刷新树；取消则不调接口', async () => {
    renderSidebar();
    await menu('d/inner.txt', 'ccAgent.workdirBrowse.treeMenu.deleteFile');
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mocks.api.deleteEntry).toHaveBeenCalledWith({ workdir: WORKDIR, remoteHostId: null, relPath: 'd/inner.txt' }));
    expect(mocks.tree.refresh).toHaveBeenCalled();

    mocks.confirm.mockResolvedValueOnce(false);
    mocks.api.deleteEntry.mockClear();
    await menu('d/inner.txt', 'ccAgent.workdirBrowse.treeMenu.deleteFile');
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(2));
    expect(mocks.api.deleteEntry).not.toHaveBeenCalled();
  });

  it('新建文件撞名：服务端拒绝后提示失败原因，不再发任何写接口（原文件不被覆盖）', async () => {
    mocks.api.createFile.mockResolvedValueOnce({ ok: false, message: 'File already exists' });
    renderSidebar();
    await menu('d', 'ccAgent.workdirBrowse.treeMenu.newFile');
    const input = await waitFor(() => {
      const el = document.activeElement as HTMLInputElement;
      expect(el.tagName).toBe('INPUT');
      return el;
    });
    fireEvent.change(input, { target: { value: 'inner.txt' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith('ccAgent.workdirBrowse.createFailed|File already exists'));
    expect(mocks.api.createFile).toHaveBeenCalledTimes(1);
    expect(mocks.api.createFile).toHaveBeenCalledWith({ workdir: WORKDIR, remoteHostId: null, relPath: 'd/inner.txt' });
    expect(mocks.api.createFolder).not.toHaveBeenCalled();
    expect(mocks.api.renameEntry).not.toHaveBeenCalled();
    expect(mocks.api.deleteEntry).not.toHaveBeenCalled();
  });
});
