// @vitest-environment jsdom

// TextLightbox「在系统中打开」:远端脚本 / 安装包的本机缓存副本只定位不打开,
// 交给系统打开就等于在用户电脑上执行。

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

const fetchChatFileToCache = vi.fn();
vi.mock('@/lib/remoteFileOpen', () => ({
  fetchChatFileToCache: (...args: unknown[]) => fetchChatFileToCache(...args),
  chatFileErrorText: (code: string) => code,
}));

const toastInfo = vi.fn();
vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: (...args: unknown[]) => toastInfo(...args) },
}));

import { ChatSessionFileProvider } from '../ChatSessionFileContext';
import { TextLightbox } from '../TextLightbox';

const showItemInFolder = vi.fn(async () => ({ success: true }));
const openPath = vi.fn(async () => ({ success: true }));

beforeEach(() => {
  vi.clearAllMocks();
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    showItemInFolder,
    openPath,
    readTextFilePreview: vi.fn(async () => ({ success: true, data: 'hello', size: 5 })),
    fileBrowser: {
      readCached: vi.fn(async () => ({ ok: true, kind: 'text', content: 'hello' })),
      onTransferProgress: () => () => {},
    },
  };
});

function renderOversizeRemote(fileName: string) {
  const cachePath = `C:\\cache\\${fileName}`;
  fetchChatFileToCache.mockResolvedValue({ ok: true, cachePath, stale: false, size: 20 * 1024 * 1024 });
  render(
    <ChatSessionFileProvider value={{ sessionId: 'sess-1', workingDir: '/work/repo', origin: { kind: 'awb' } }}>
      <TextLightbox filePath={`/work/repo/${fileName}`} onClose={vi.fn()} />
    </ChatSessionFileProvider>,
  );
  return cachePath;
}

async function clickOpenInSystem() {
  const label = await screen.findByText('chat.textLightbox.openInSystem');
  const button = label.closest('button') as HTMLButtonElement;
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.click(button);
}

describe('TextLightbox 在系统中打开 危险文件', () => {
  it('AWB 远端脚本:只在文件夹中定位本机副本，不交给系统打开', async () => {
    const cachePath = renderOversizeRemote('acc-run.ps1');
    await clickOpenInSystem();
    await waitFor(() => expect(showItemInFolder).toHaveBeenCalledWith({ filePath: cachePath }));
    expect(openPath).not.toHaveBeenCalled();
    expect(toastInfo).toHaveBeenCalledWith('chat.remoteFile.dangerousRevealOnly');
  });

  it('AWB 远端普通文本:照旧交给系统打开本机副本', async () => {
    const cachePath = renderOversizeRemote('notes.log');
    await clickOpenInSystem();
    await waitFor(() => expect(openPath).toHaveBeenCalledWith(cachePath));
    expect(showItemInFolder).not.toHaveBeenCalled();
  });
});
