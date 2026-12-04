// @vitest-environment jsdom

// TextLightbox 工具栏的「定位」按钮:远端会话(workdir 内文件)走侧边栏文件
// 浏览器,本地会话仍走系统资源管理器。

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));

vi.mock('@/components/ui/tooltip', () => ({
  Tooltip: {
    Root: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    Trigger: ({ children }: { children: ReactNode }) => <>{children}</>,
    Content: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  },
}));

vi.mock('@/components/markdown/PlaintextEditor', () => ({
  PlaintextEditor: () => <div data-testid="plaintext-editor" />,
}));

vi.mock('../MarkdownRenderer', () => ({
  MarkdownRenderer: () => <div />,
}));

vi.mock('@/features/right-sidebar/lib/openInSidebarFileBrowser', () => ({
  openFileInSidebarFileBrowser: vi.fn(async () => undefined),
}));

vi.mock('@/lib/remoteFileOpen', () => ({
  fetchChatFileToCache: vi.fn(async () => ({
    ok: true,
    cachePath: 'C:\\cache\\host-exec.ts',
    stale: false,
    size: 100,
  })),
  chatFileErrorText: (code: string) => code,
}));

vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

import { openFileInSidebarFileBrowser } from '@/features/right-sidebar/lib/openInSidebarFileBrowser';
import { LOCAL_FILE_ORIGIN } from '@/lib/sessionFileOrigin';
import { ChatSessionFileProvider } from '../ChatSessionFileContext';
import { TextLightbox } from '../TextLightbox';

const showItemInFolder = vi.fn(async () => ({ success: true }));

beforeEach(() => {
  vi.clearAllMocks();
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    showItemInFolder,
    openPath: vi.fn(async () => ({ success: true })),
    readTextFilePreview: vi.fn(async () => ({ success: true, data: 'hello', size: 5 })),
    fileBrowser: {
      readCached: vi.fn(async () => ({ ok: true, kind: 'text', content: 'hello' })),
      onTransferProgress: () => () => {},
    },
  };
});

function clickRevealButton(tipKey: string) {
  const row = screen.getByText(tipKey).closest('div');
  const button = row?.querySelector('button');
  expect(button).toBeTruthy();
  fireEvent.click(button as HTMLButtonElement);
}

describe('TextLightbox 定位按钮', () => {
  it('AWB 远端会话:定位到侧边栏文件浏览器并关闭 lightbox', async () => {
    const onClose = vi.fn();
    render(
      <ChatSessionFileProvider
        value={{ sessionId: 'sess-1', workingDir: '/work/repo', origin: { kind: 'awb' } }}
      >
        <TextLightbox filePath="/work/repo/src/host-exec.ts" onClose={onClose} />
      </ChatSessionFileProvider>,
    );

    await waitFor(() => screen.getByText('chat.remoteFile.revealInSidebarBrowser'));
    clickRevealButton('chat.remoteFile.revealInSidebarBrowser');

    await waitFor(() =>
      expect(openFileInSidebarFileBrowser).toHaveBeenCalledWith('sess-1', 'src/host-exec.ts'),
    );
    expect(showItemInFolder).not.toHaveBeenCalled();
    // 关闭有 200ms 淡出延时(F6 焦点回归),等它落地。
    await waitFor(() => expect(onClose).toHaveBeenCalled(), { timeout: 1000 });
  });

  it('本地会话:仍走系统资源管理器', async () => {
    render(
      <ChatSessionFileProvider
        value={{ sessionId: 'sess-1', workingDir: '/work/repo', origin: LOCAL_FILE_ORIGIN }}
      >
        <TextLightbox filePath="/work/repo/src/host-exec.ts" onClose={vi.fn()} />
      </ChatSessionFileProvider>,
    );

    await waitFor(() => screen.getByText('chat.lightbox.openInExplorer'));
    clickRevealButton('chat.lightbox.openInExplorer');

    await waitFor(() =>
      expect(showItemInFolder).toHaveBeenCalledWith({ filePath: '/work/repo/src/host-exec.ts' }),
    );
    expect(openFileInSidebarFileBrowser).not.toHaveBeenCalled();
  });
});
