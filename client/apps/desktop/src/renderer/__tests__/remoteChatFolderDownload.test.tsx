// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  download: vi.fn(),
  chatFetch: vi.fn(),
  getAbsPath: vi.fn(),
  context: {
    sessionId: undefined as string | undefined,
    workingDir: 'awb://acc-ws',
    origin: { kind: 'awb' } as { kind: string; remoteHostId?: string },
  },
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('@/lib/toast', () => ({
  toast: {
    success: mocks.success,
    error: mocks.error,
    warning: vi.fn(),
    loading: vi.fn(() => 'id'),
    update: vi.fn(),
    dismiss: vi.fn(),
  },
}));
vi.mock('@/components/chat/ChatSessionFileContext', () => ({ useChatSessionFile: () => mocks.context }));
vi.mock('@/features/cc-agent/embeddedSessionNavigation', () => ({
  useSidebarTargetSessionId: () => undefined,
}));
vi.mock('@/features/right-sidebar/lib/openInSidebarBrowser', () => ({
  openUrlInSidebarBrowser: vi.fn(), pathToFileUrl: vi.fn(),
}));
vi.mock('@/features/right-sidebar/lib/openInSidebarFileBrowser', () => ({
  openDirInSidebarFileBrowser: vi.fn(),
  openExternalFileInSidebarFileBrowser: vi.fn(),
  openFileInSidebarFileBrowser: vi.fn(),
}));

import { useFileChipContextMenu } from '../components/chat/useFileChipContextMenu';

function Chip({ directory }: { directory: boolean }) {
  const { onContextMenu, menu } = useFileChipContextMenu({
    fileName: directory ? 'assets' : 'a.txt',
    getAbsPath: mocks.getAbsPath,
    sidebarFileBrowserKind: directory ? 'directory' : 'file',
  });
  return <><button onContextMenu={onContextMenu}>chip</button>{menu}</>;
}

async function openMenu(directory: boolean) {
  render(<Chip directory={directory} />);
  fireEvent.contextMenu(screen.getByRole('button', { name: 'chip' }), { clientX: 10, clientY: 10 });
  await screen.findByRole('menuitem', { name: 'chat.markdownRenderer.copyFilePath' });
}

const CASES = [
  {
    label: 'awb://',
    workingDir: 'awb://acc-ws',
    origin: { kind: 'awb' },
    abs: '/data/operators/u/workspaces/acc-ws/docs/assets',
    remoteHostId: 'awb',
  },
  {
    label: 'ssh://',
    workingDir: 'ssh://web-1/srv/app',
    origin: { kind: 'ssh', remoteHostId: 'web-1' },
    abs: '/srv/app/docs/assets',
    remoteHostId: 'web-1',
  },
  {
    label: 'ssh host session',
    workingDir: '/srv/app',
    origin: { kind: 'ssh', remoteHostId: 'web-1' },
    abs: '/srv/app/docs/assets',
    remoteHostId: 'web-1',
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.download.mockResolvedValue({ ok: true, canceled: false, files: 3 });
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    fileBrowser: {
      download: mocks.download,
      chatFetch: mocks.chatFetch,
      onTransferProgress: () => () => undefined,
    },
  };
});
afterEach(() => {
  cleanup();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('remote folder chip download', () => {
  it.each(CASES)('$label folder chip packs the folder via file-browser download', async (c) => {
    mocks.context.workingDir = c.workingDir;
    mocks.context.origin = c.origin;
    mocks.getAbsPath.mockResolvedValue(c.abs);
    await openMenu(true);
    expect(screen.queryByRole('menuitem', { name: 'chat.markdownRenderer.copyFile' })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: 'ccAgent.workdirBrowse.treeMenu.download' }));
    await waitFor(() => expect(mocks.success).toHaveBeenCalledWith('ccAgent.workdirBrowse.downloadOk'));
    expect(mocks.download).toHaveBeenCalledWith(
      expect.objectContaining({ workdir: c.workingDir, relPath: 'docs/assets', remoteHostId: c.remoteHostId }),
    );
    expect(mocks.chatFetch).not.toHaveBeenCalled();
  });

  it.each(CASES)('$label file chip keeps the single-file fetch path', async (c) => {
    mocks.context.workingDir = c.workingDir;
    mocks.context.origin = c.origin;
    mocks.getAbsPath.mockResolvedValue(`${c.abs}/a.txt`);
    mocks.chatFetch.mockResolvedValue({ ok: false, code: 'NOT_FOUND' });
    await openMenu(false);
    fireEvent.click(screen.getByRole('menuitem', { name: 'chat.remoteFile.revealLocalCopy' }));
    await waitFor(() => expect(mocks.chatFetch).toHaveBeenCalled());
    expect(mocks.download).not.toHaveBeenCalled();
  });

  it('reports a download failure from main', async () => {
    mocks.context.workingDir = CASES[0].workingDir;
    mocks.context.origin = CASES[0].origin;
    mocks.getAbsPath.mockResolvedValue(CASES[0].abs);
    mocks.download.mockResolvedValue({ ok: false, message: 'boom' });
    await openMenu(true);
    fireEvent.click(screen.getByRole('menuitem', { name: 'ccAgent.workdirBrowse.treeMenu.download' }));
    await waitFor(() => expect(mocks.error).toHaveBeenCalledWith('ccAgent.workdirBrowse.downloadFailed'));
  });
});
