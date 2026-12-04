// @vitest-environment jsdom
// Modified by the Kwork project.

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <>{children}</> : null,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuShortcut: ({ children }: { children: ReactNode }) => (
    <span aria-hidden>{children}</span>
  ),
  DropdownMenuItem: ({ children, onClick }: { children: ReactNode; onClick?: () => void }) => (
    <button type="button" onClick={onClick}>
      {children}
    </button>
  ),
}));

vi.mock('@/features/right-sidebar/lib/openInSidebarBrowser', () => ({
  openUrlInSidebarBrowser: vi.fn(async () => undefined),
  pathToFileUrl: (path: string) => `file://${path}`,
}));

vi.mock('@/features/right-sidebar/lib/openInSidebarFileBrowser', () => ({
  openDirInSidebarFileBrowser: vi.fn(async () => undefined),
  openExternalFileInSidebarFileBrowser: vi.fn(async () => undefined),
  openFileInSidebarFileBrowser: vi.fn(async () => undefined),
}));

vi.mock('@/lib/remoteFileOpen', () => ({
  copyRemoteChatFile: vi.fn(),
  downloadRemoteChatFolder: vi.fn(),
  fetchChatFileWithToasts: vi.fn(),
  openRemoteChatFile: vi.fn(async () => undefined),
  revealRemoteChatFile: vi.fn(),
}));

vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

import { SessionNavigationModeProvider } from '@/features/cc-agent/embeddedSessionNavigation';
import { openUrlInSidebarBrowser } from '@/features/right-sidebar/lib/openInSidebarBrowser';
import {
  openExternalFileInSidebarFileBrowser,
  openFileInSidebarFileBrowser,
} from '@/features/right-sidebar/lib/openInSidebarFileBrowser';
import { fetchChatFileWithToasts, openRemoteChatFile } from '@/lib/remoteFileOpen';
import { LOCAL_FILE_ORIGIN } from '@/lib/sessionFileOrigin';
import { ChatSessionFileProvider } from '../ChatSessionFileContext';
import { useFileChipContextMenu } from '../useFileChipContextMenu';
import { useOpenWithMenu } from '../useOpenWithMenu';

function ActionProbe({ html = false }: { html?: boolean }) {
  const menu = useFileChipContextMenu({
    fileName: html ? 'index.html' : 'App.tsx',
    getAbsPath: () => (html ? '/repo/src/index.html' : '/repo/src/App.tsx'),
    canOpenInBrowser: html,
    sidebarOpenSessionId: 'worker-a',
  });
  return (
    <>
      <button type="button" onClick={(event) => menu.openAt(10, 20, event.currentTarget)}>
        open-menu
      </button>
      {menu.menu}
    </>
  );
}

function ExternalFileActionProbe() {
  const menu = useFileChipContextMenu({
    fileName: 'outside.md',
    getAbsPath: () => 'C:\\tmp\\outside.md',
  });
  return (
    <>
      <button type="button" onClick={(event) => menu.openAt(10, 20, event.currentTarget)}>
        open-external-menu
      </button>
      {menu.menu}
    </>
  );
}

function LinkActionProbe() {
  const menu = useOpenWithMenu({ sessionId: 'worker-a' });
  return (
    <>
      <button type="button" onClick={() => menu.openAt(10, 20, 'https://example.com/')}>
        open-link-menu
      </button>
      {menu.menu}
    </>
  );
}

function RemoteOpenWithProbe({ path = '/remote/a.txt' }: { path?: string }) {
  const menu = useFileChipContextMenu({ fileName: path, getAbsPath: () => path });
  useEffect(() => menu.openAt(10, 20, document.body), []);
  return (
    <>
      <button type="button" onClick={(event) => menu.openAt(10, 20, event.currentTarget)}>
        reopen-remote-menu
      </button>
      {menu.menu}
    </>
  );
}

function remoteWrapper(children: ReactNode) {
  return (
    <ChatSessionFileProvider
      value={{ sessionId: 'awb-session', workingDir: 'awb://default', origin: { kind: 'awb' } }}
    >
      {children}
    </ChatSessionFileProvider>
  );
}

function wrapper(children: ReactNode) {
  return (
    <SessionNavigationModeProvider
      mode="sidebar-embedded"
      sidebarTargetSessionId="lead-a"
    >
      <ChatSessionFileProvider
        value={{
          sessionId: 'worker-a',
          workingDir: '/repo',
          origin: LOCAL_FILE_ORIGIN,
        }}
      >
        {children}
      </ChatSessionFileProvider>
    </SessionNavigationModeProvider>
  );
}

describe('sidebar-embedded action target', () => {
  beforeEach(() => vi.clearAllMocks());

  it('opens file-browser and web-browser tabs in the visible Lead bucket', async () => {
    const { rerender } = render(wrapper(<ActionProbe />));

    fireEvent.click(screen.getByText('open-menu'));
    fireEvent.click(screen.getByText('chat.markdownRenderer.openInSidebarFileBrowser'));
    await waitFor(() =>
      expect(openFileInSidebarFileBrowser).toHaveBeenCalledWith('lead-a', 'src/App.tsx'),
    );

    rerender(wrapper(<ActionProbe html />));
    fireEvent.click(screen.getByText('open-menu'));
    fireEvent.click(screen.getByText('chat.markdownRenderer.openInSidebarBrowser'));
    await waitFor(() =>
      expect(openUrlInSidebarBrowser).toHaveBeenCalledWith(
        'lead-a',
        'file:///repo/src/index.html',
      ),
    );
  });

  it('routes link menus to the same visible Lead browser bucket', async () => {
    render(wrapper(<LinkActionProbe />));

    fireEvent.click(screen.getByText('open-link-menu'));
    fireEvent.click(screen.getByText('chat.markdownRenderer.openInSidebarBrowser'));

    await waitFor(() =>
      expect(openUrlInSidebarBrowser).toHaveBeenCalledWith('lead-a', 'https://example.com/'),
    );
  });

  it('opens a remote file with the default app through the source-aware transfer', async () => {
    Object.assign(window, { electronAPI: { openPath: vi.fn() } });
    render(remoteWrapper(<RemoteOpenWithProbe />));

    fireEvent.click(screen.getByText('chat.media.openWithApp'));
    await waitFor(() =>
      expect(openRemoteChatFile).toHaveBeenCalledWith({ kind: 'awb' }, 'awb://default', '/remote/a.txt'),
    );
    expect(window.electronAPI.openPath).not.toHaveBeenCalled();
  });

  it('does not offer the default app for remote scripts and installers', async () => {
    render(remoteWrapper(<RemoteOpenWithProbe path="/remote/run.bat" />));

    expect(screen.getByText('chat.remoteFile.revealLocalCopy')).toBeTruthy();
    expect(screen.queryByText('chat.media.openWithApp')).toBeNull();
  });

  it('opens a local file outside the workdir through the external-file preview path', async () => {
    render(wrapper(<ExternalFileActionProbe />));

    fireEvent.click(screen.getByText('open-external-menu'));
    fireEvent.click(screen.getByText('chat.markdownRenderer.openInSidebarFileBrowser'));

    await waitFor(() =>
      expect(openExternalFileInSidebarFileBrowser).toHaveBeenCalledWith(
        'lead-a',
        'C:\\tmp\\outside.md',
      ),
    );
    expect(openFileInSidebarFileBrowser).not.toHaveBeenCalled();
  });

  it('opens a remote file outside the workdir as a read-only preview of its local copy', async () => {
    vi.mocked(fetchChatFileWithToasts).mockResolvedValue('C:\\cache\\a.txt');
    render(remoteWrapper(<RemoteOpenWithProbe />));

    fireEvent.click(screen.getByText('chat.markdownRenderer.openInSidebarFileBrowser'));

    await waitFor(() =>
      expect(openExternalFileInSidebarFileBrowser).toHaveBeenCalledWith(
        'awb-session',
        'C:\\cache\\a.txt',
      ),
    );
    expect(fetchChatFileWithToasts).toHaveBeenCalledWith({ kind: 'awb' }, 'awb://default', '/remote/a.txt');
    expect(openFileInSidebarFileBrowser).not.toHaveBeenCalled();
  });
});
