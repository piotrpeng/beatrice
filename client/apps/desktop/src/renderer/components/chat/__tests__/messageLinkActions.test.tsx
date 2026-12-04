// @vitest-environment jsdom
// Modified by the Kwork project.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Tooltip } from '@/components/ui/tooltip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  openExternal: vi.fn(async () => ({ success: true })),
  openPath: vi.fn(async () => ({ success: true })),
  writeText: vi.fn(async () => undefined),
  sidebar: vi.fn(async () => undefined),
  t: (key: string) => key,
  chatStat: vi.fn(async () => ({ verdict: 'file' })),
  chatFetch: vi.fn(async () => ({ ok: true, cachePath: '/cache/guide.md', stale: false, size: 42 })),
  readCached: vi.fn(async () => ({ ok: true, kind: 'text', content: '# Intro\n\n## 开发自测\n\nSteps' })),
  resolvePath: vi.fn(async ({ href }: { href: string }) => ({ status: 'unique', candidates: [href] })),
  readTextFilePreview: vi.fn(async () => ({ success: true, data: '# Intro\n\n## 开发自测\n\nSteps', size: 42 })),
}));
vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: mocks.t }),
}));
vi.mock('@/features/right-sidebar/lib/openInSidebarBrowser', () => ({
  openUrlInSidebarBrowser: mocks.sidebar,
  pathToFileUrl: (path: string) => `file://${path}`,
}));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { MarkdownRenderer } from '../MarkdownRenderer';
import { ChatSessionFileProvider } from '../ChatSessionFileContext';
import { UserMessageImageLink } from '../UserMessageImageLink';
import { _resetLinkOpenPreferenceForTests } from '@/hooks/useLinkOpenPreference';

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  _resetLinkOpenPreferenceForTests();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      openExternal: mocks.openExternal,
      openPath: mocks.openPath,
      resolvePath: mocks.resolvePath,
      readTextFilePreview: mocks.readTextFilePreview,
      fileBrowser: {
        chatStat: mocks.chatStat,
        chatFetch: mocks.chatFetch,
        readCached: mocks.readCached,
        onTransferProgress: () => () => {},
      },
    },
  });
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: mocks.writeText },
  });
});
afterEach(cleanup);

describe('message link entry points', () => {
  it('uses the same preference and Shift override for assistant Markdown URLs', async () => {
    render(
      <MarkdownRenderer
        content="[Preview](http://localhost:3000)"
        currentSessionId="task"
        workingDir="/workspace"
      />,
    );
    const link = screen.getByRole('link', { name: 'Preview' });
    fireEvent.click(link);
    await waitFor(() =>
      expect(mocks.sidebar).toHaveBeenCalledWith('task', 'http://localhost:3000'),
    );
    fireEvent.click(link, { shiftKey: true });
    await waitFor(() => expect(mocks.openExternal).toHaveBeenCalledWith('http://localhost:3000'));
    expect(mocks.sidebar).toHaveBeenCalledOnce();
  });

  it('copies assistant URLs from a keyboard menu even without a task context', async () => {
    render(<MarkdownRenderer content="[Website](https://example.com)" workingDir="/workspace" />);
    fireEvent.keyDown(screen.getByRole('link', { name: 'Website' }), {
      key: 'F10',
      shiftKey: true,
    });
    fireEvent.click(
      await screen.findByRole('menuitem', { name: 'chat.markdownRenderer.copyLink' }),
    );
    await waitFor(() => expect(mocks.writeText).toHaveBeenCalledWith('https://example.com'));
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  it('provides a copy menu for in-message heading anchors', async () => {
    render(<MarkdownRenderer content="[Details](#details)" workingDir="/workspace" />);
    fireEvent.contextMenu(screen.getByRole('link', { name: 'Details' }));
    fireEvent.click(
      await screen.findByRole('menuitem', { name: 'chat.markdownRenderer.copyLink' }),
    );
    await waitFor(() => expect(mocks.writeText).toHaveBeenCalledWith('#details'));
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  it.each([
    ['开发自测', 480],
    [encodeURIComponent('开发自测'), 480],
    ['missing-heading', 0],
  ])('opens a Markdown file with fragment %s and scrolls when the heading exists', async (fragment, scrollTop) => {
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, this.id === '开发自测' ? 480 : 0, 100, 20);
    });
    try {
      render(
        <Tooltip.Provider>
          <MarkdownRenderer content={`[Guide](/workspace/file-anchor.md#${fragment})`} workingDir="/workspace" />
        </Tooltip.Provider>,
      );
      fireEvent.click(screen.getByRole('link', { name: 'Guide' }));
      const heading = await screen.findByRole('heading', { name: '开发自测' });
      await waitFor(() => expect(heading.closest('.overflow-y-auto')?.scrollTop).toBe(scrollTop));
      expect(mocks.resolvePath).toHaveBeenCalledWith(expect.objectContaining({ href: '/workspace/file-anchor.md' }));
      expect(mocks.readTextFilePreview).toHaveBeenCalledWith({ filePath: '/workspace/file-anchor.md' });
    } finally {
      rect.mockRestore();
    }
  });

  it.each([
    [{ kind: 'awb' } as const, 'awb'],
    [{ kind: 'ssh', remoteHostId: 'test-host' } as const, 'test-host'],
  ])('fetches only the file path in a remote workspace %#', async (origin, remoteHostId) => {
    const absPath = `/workspace/${remoteHostId}.md`;
    render(
      <Tooltip.Provider>
        <ChatSessionFileProvider value={{ sessionId: 'remote', workingDir: '/workspace', origin }}>
          <MarkdownRenderer content={`[Guide](${absPath}#intro)`} workingDir="/workspace" />
        </ChatSessionFileProvider>
      </Tooltip.Provider>,
    );
    fireEvent.click(screen.getByRole('link', { name: 'Guide' }));
    expect(await screen.findByRole('heading', { name: 'Intro' })).toBeTruthy();
    expect(mocks.chatStat).toHaveBeenCalledWith(expect.objectContaining({ absPath }));
    expect(mocks.chatFetch).toHaveBeenCalledWith(expect.objectContaining({
      absPath,
      origin: { kind: 'ssh', remoteHostId },
    }));
    expect(mocks.readTextFilePreview).not.toHaveBeenCalled();
  });

  it('keeps workspace file links disabled on shared Team Markdown', () => {
    render(
      <ChatSessionFileProvider value={{ sessionId: 'team', workingDir: '/workspace', origin: { kind: 'awb' } }}>
        <MarkdownRenderer content="[Guide](/workspace/file-anchor.md#intro)" workingDir="/workspace" allowPrivilegedLinks={false} />
      </ChatSessionFileProvider>,
    );
    expect(screen.queryByRole('link', { name: 'Guide' })).toBeNull();
    expect(mocks.resolvePath).not.toHaveBeenCalled();
  });

  it('gives bare user image paths preview, separate-open and path-copy actions', async () => {
    const preview = vi.fn();
    render(<UserMessageImageLink path="/images/example.png" onOpen={preview} />);
    const link = screen.getByRole('button', { name: '/images/example.png' });
    fireEvent.click(link);
    expect(preview).toHaveBeenCalledOnce();
    fireEvent.click(link, { shiftKey: true });
    await waitFor(() => expect(mocks.openPath).toHaveBeenCalledWith('/images/example.png'));
    fireEvent.keyDown(link, { key: 'ContextMenu' });
    fireEvent.click(
      await screen.findByRole('menuitem', { name: 'chat.markdownRenderer.copyFilePath' }),
    );
    await waitFor(() => expect(mocks.writeText).toHaveBeenCalledWith('/images/example.png'));
  });
});
