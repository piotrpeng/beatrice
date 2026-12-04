// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mountHtml, unmountHtml } = vi.hoisted(() => ({ mountHtml: vi.fn(), unmountHtml: vi.fn() }));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { mountHtml, unmountHtml, get: vi.fn().mockResolvedValue([]) } }));

import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';

import { IssueCatalogProvider } from '../../issues/catalog';
import { TeamMarkdown } from '../../issues/mentions';
import { HTML_BLOCK_MAX_PX, HTML_BLOCK_MIN_PX, readHeightMessage, withHeightBridge } from '../../issues/preview';
import { fenceTitle } from '../HtmlBlock';

const FENCE = '```html title="acc 图表"\n<p id="x">hi</p>\n```';

beforeEach(() => {
  mountHtml.mockReset();
  unmountHtml.mockReset();
  let n = 0;
  mountHtml.mockImplementation(async () => `cindy-mcp-app://00000000-0000-0000-0000-00000000000${n++}-view/resource`);
  unmountHtml.mockResolvedValue(true);
});
afterEach(cleanup);

describe('```html block in Team markdown', () => {
  it('renders a titled block with a sandboxed frame hosted by main, and a source view', async () => {
    const { unmount } = render(<IssueCatalogProvider spaceId="s1"><TeamMarkdown content={`before\n\n${FENCE}\n\nafter`} /></IssueCatalogProvider>);
    const block = document.querySelector('[data-html-block]') as HTMLElement;
    expect(block).toBeTruthy();
    expect(block.textContent).toContain('acc 图表');
    const frame = await waitFor(() => {
      const f = block.querySelector('iframe');
      expect(f).toBeTruthy();
      return f as HTMLIFrameElement;
    });
    // 只给脚本、不给 same-origin（照 Multica）
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('src')).toMatch(/^cindy-mcp-app:\/\/.+-view\/resource$/);
    // 交给 main 的是带高度桥的作者 HTML
    expect(mountHtml).toHaveBeenCalledWith(expect.stringContaining('<p id="x">hi</p>'));
    expect(mountHtml.mock.calls[0][0]).toContain('__kworkHtmlBlock');

    fireEvent.click(screen.getByRole('tab', { name: 'htmlBlock.source' }));
    expect(block.querySelector('pre code')?.textContent).toBe('<p id="x">hi</p>');
    fireEvent.click(screen.getByRole('tab', { name: 'htmlBlock.preview' }));
    expect(block.querySelector('pre')).toBeNull();

    unmount();
    expect(unmountHtml).toHaveBeenCalledWith(frame.getAttribute('src'));
  });

  it('「重新加载」重新托管这段 HTML，换一个新的隔离页；看源码时不可点（照 Multica #9436）', async () => {
    render(<IssueCatalogProvider spaceId="s1"><TeamMarkdown content={FENCE} /></IssueCatalogProvider>);
    const block = document.querySelector('[data-html-block]') as HTMLElement;
    const first = await waitFor(() => {
      const f = block.querySelector('iframe');
      expect(f).toBeTruthy();
      return f!.getAttribute('src');
    });
    fireEvent.click(screen.getByRole('button', { name: 'htmlBlock.reload' }));
    await waitFor(() => expect(block.querySelector('iframe')?.getAttribute('src')).not.toBe(first));
    expect(mountHtml).toHaveBeenCalledTimes(2);
    expect(unmountHtml).toHaveBeenCalledWith(first);
    fireEvent.click(screen.getByRole('tab', { name: 'htmlBlock.source' }));
    expect((screen.getByRole('button', { name: 'htmlBlock.reload' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('全屏查看开全屏弹窗，里面同样是只给 allow-scripts 的隔离页；关掉后回到原来的块', async () => {
    render(<IssueCatalogProvider spaceId="s1"><TeamMarkdown content={FENCE} /></IssueCatalogProvider>);
    const block = document.querySelector('[data-html-block]') as HTMLElement;
    await waitFor(() => expect(block.querySelector('iframe')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'htmlBlock.fullscreen' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.querySelector('iframe')?.getAttribute('sandbox')).toBe('allow-scripts');
    fireEvent.click(within(dialog).getByRole('button', { name: 'action.close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(block.querySelector('iframe')?.getAttribute('sandbox')).toBe('allow-scripts');
  });

  it('grows the frame to the height its own document reports, within bounds', async () => {
    render(<IssueCatalogProvider spaceId="s1"><TeamMarkdown content={FENCE} /></IssueCatalogProvider>);
    const frame = await waitFor(() => {
      const f = document.querySelector('[data-html-block] iframe');
      expect(f).toBeTruthy();
      return f as HTMLIFrameElement;
    });
    expect(frame.style.height).toBe(`${HTML_BLOCK_MIN_PX}px`);
    const post = (data: unknown, source: unknown) =>
      act(() => {
        window.dispatchEvent(new MessageEvent('message', { data, source: source as Window }));
      });
    post({ __kworkHtmlBlock: 1, height: 300 }, frame.contentWindow);
    expect(frame.style.height).toBe('300px');
    // 别的窗口发来的、不带标记的都不理
    post({ __kworkHtmlBlock: 1, height: 200 }, window);
    post({ height: 200 }, frame.contentWindow);
    expect(frame.style.height).toBe('300px');
    post({ __kworkHtmlBlock: 1, height: 5000 }, frame.contentWindow);
    expect(frame.style.height).toBe(`${HTML_BLOCK_MAX_PX}px`);
  });

  it('leaves other languages as normal code blocks', () => {
    render(<IssueCatalogProvider spaceId="s1"><TeamMarkdown content={'```js\nconst a = 1;\n```'} /></IssueCatalogProvider>);
    expect(document.querySelector('[data-html-block]')).toBeNull();
    expect(document.querySelector('pre code')?.textContent).toContain('const a = 1;');
  });

  it('is off in the shared renderer unless the caller asks (Solo keeps a code block)', () => {
    render(<MarkdownRenderer workingDir="" content={FENCE} />);
    expect(document.querySelector('[data-html-block]')).toBeNull();
    expect(document.querySelector('iframe')).toBeNull();
    expect(document.querySelector('pre code')?.textContent).toContain('<p id="x">hi</p>');
    expect(mountHtml).not.toHaveBeenCalled();
  });
});

describe('html block helpers', () => {
  it('reads the fence title', () => {
    expect(fenceTitle('title="Q3 趋势"')).toBe('Q3 趋势');
    expect(fenceTitle("title='a b'")).toBe('a b');
    expect(fenceTitle('title=chart')).toBe('chart');
    expect(fenceTitle('title=""')).toBeNull();
    expect(fenceTitle(null)).toBeNull();
  });

  it('keeps a leading doctype first when inserting the height bridge', () => {
    const out = withHeightBridge('<!DOCTYPE html><html><body>x</body></html>');
    expect(out.startsWith('<!DOCTYPE html><script>')).toBe(true);
    expect(withHeightBridge('<p>x</p>').startsWith('<script>')).toBe(true);
  });

  it('only accepts its own height messages and clamps them', () => {
    expect(readHeightMessage({ __kworkHtmlBlock: 1, height: 12.2 })).toBe(13);
    expect(readHeightMessage({ __kworkHtmlBlock: 1, height: -5 })).toBe(0);
    expect(readHeightMessage({ __kworkHtmlBlock: 1, height: 1e9 })).toBe(10_000);
    expect(readHeightMessage({ height: 10 })).toBeNull();
    expect(readHeightMessage('x')).toBeNull();
  });
});
