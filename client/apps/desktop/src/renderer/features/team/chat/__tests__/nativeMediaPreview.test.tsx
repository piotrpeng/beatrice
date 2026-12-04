// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { teamProcessMediaUrl } from '@cindy/maker-shared/tool-process-media';
vi.mock('react-i18next', async (original) => ({
  ...await original<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));
import { TeamConversationMedia } from '../TeamConversationMedia';
import { Tooltip } from '@/components/ui/tooltip';
const read = vi.fn();
const soloIO = vi.fn();
const textFile = (text: string, fileName = 'result.html') => ({ kind: 'text', text, fileName, mimeType: 'text/plain', byteLength: new TextEncoder().encode(text).byteLength });
beforeEach(() => {
  read.mockReset(); soloIO.mockReset();
  window.electronAPI = { platform: 'win32', team: { readConversationFile: read }, maker: new Proxy({}, { get: () => soloIO }), openPath: soloIO, showItemInFolder: soloIO } as never;
});
afterEach(() => { cleanup(); vi.useRealTimers(); });
function show(url: string, onClose?: () => void) {
  return render(<Tooltip.Provider><TeamConversationMedia chatId="chat" url={url} onClose={onClose} /></Tooltip.Provider>);
}

describe('Team production file media preview', () => {
  it.each(['result.html', 'result.svg'])('opens %s as read-only Solo text payload without active DOM', async (fileName) => {
    const text = '<svg onload="window.leak()"><script>window.leak()</script></svg>\n<iframe src="https://evil.invalid"></iframe>';
    read.mockResolvedValue(textFile(text, fileName));
    const onClose = vi.fn();
    show(teamProcessMediaUrl('chat', `/workspace/${fileName}`), onClose);
    const source = await screen.findByRole('textbox', { name: fileName }) as HTMLTextAreaElement;
    expect(source.readOnly).toBe(true);
    expect(source.value).toBe(text);
    expect(document.querySelector('iframe, script, object, embed, webview')).toBeNull();
    expect(screen.queryByRole('button', { name: 'chat.lightbox.openInExplorer' })).toBeNull();
    expect(read).toHaveBeenCalledExactlyOnceWith({ chatId: 'chat', path: `/workspace/${fileName}` });
    expect(soloIO).not.toHaveBeenCalled();
    vi.useFakeTimers();
    fireEvent.click(screen.getAllByRole('button', { name: 'chat.lightbox.close' }).at(-1)!);
    act(() => vi.advanceTimersByTime(200));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('keeps ordinary inline text behind its file button until opened', async () => {
    read.mockResolvedValue(textFile('plain source', 'report.txt'));
    show('/workspace/report.txt');
    fireEvent.click(await screen.findByRole('button', { name: 'report.txt' }));
    expect((screen.getByRole('textbox', { name: 'report.txt' }) as HTMLTextAreaElement).value).toBe('plain source');
    expect(soloIO).not.toHaveBeenCalled();
  });

  it('accepts the legacy image object without kind and opens a single image lightbox', async () => {
    const dataUrl = 'data:image/png;base64,iVBORw0KGgo=';
    read.mockResolvedValue({ dataUrl, mimeType: 'image/png', byteLength: 8 });
    show(teamProcessMediaUrl('chat', '/workspace/image.png'), vi.fn());
    await waitFor(() => expect(document.querySelectorAll('img')).toHaveLength(1));
    expect(document.querySelector('img')?.getAttribute('src')).toBe(dataUrl);
    expect(document.querySelector('video, audio, iframe')).toBeNull();
    expect(soloIO).not.toHaveBeenCalled();
  });

  it.each([
    'https://evil.invalid/image.png?ticket=secret', 'http://evil.invalid/a',
    'file:///C:/secret.txt', 'xdt-file:///secret.txt', 'data:image/svg+xml;base64,PHN2Zz4=',
    'team-media://chats/other/%2Fworkspace%2Ffile.txt', 'team-media://chats/chat/%ZZ',
  ])('rejects an untrusted source without invoking either file bridge (%s)', (url) => {
    show(url);
    expect(screen.getByText('state.error')).toBeTruthy();
    expect(read).not.toHaveBeenCalled();
    expect(soloIO).not.toHaveBeenCalled();
    expect(document.querySelector('img, iframe, video, audio')).toBeNull();
    expect(document.body.textContent).not.toContain('secret');
  });

  it.each([
    { kind: 'text', text: '<script>bad</script>', fileName: 'active.html', mimeType: 'text/html', byteLength: 20 },
    { kind: 'image', dataUrl: 'data:image/svg+xml;base64,PHN2Zz4=', mimeType: 'image/svg+xml', byteLength: 5 },
    textFile('x'.repeat(1024 * 1024 + 1)),
    { ...textFile('x'.repeat(1024 * 1024 + 1)), byteLength: 1 },
  ])('rejects unsafe or oversized bridge content', async (file) => {
    read.mockResolvedValue(file);
    show('/workspace/file');
    await screen.findByText('state.error');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(document.querySelector('img, iframe, script')).toBeNull();
  });

  it('accepts exactly 1 MiB of plain text', async () => {
    const file = textFile('x'.repeat(1024 * 1024), 'limit.txt');
    read.mockResolvedValue(file);
    show('/workspace/limit.txt', vi.fn());
    expect((await screen.findByRole('textbox', { name: 'limit.txt' }) as HTMLTextAreaElement).value.length).toBe(1024 * 1024);
  });

  it('redacts bridge error paths and media tickets', async () => {
    read.mockRejectedValue(new Error('https://internal.invalid/?ticket=do-not-show /data/operators/private'));
    show('/workspace/result.txt', vi.fn());
    await screen.findByText('state.error');
    expect(document.body.textContent).not.toContain('do-not-show');
    expect(document.body.textContent).not.toContain('/data/operators/private');
  });

  it('discards an old chat-file result after the reference changes', async () => {
    let resolve!: (file: ReturnType<typeof textFile>) => void;
    read.mockReturnValueOnce(new Promise((done) => { resolve = done; })).mockResolvedValue(textFile('new source', 'new.txt'));
    const view = show('/workspace/old.txt', vi.fn());
    view.rerender(<Tooltip.Provider><TeamConversationMedia chatId="chat" url="/workspace/new.txt" onClose={() => {}} /></Tooltip.Provider>);
    await screen.findByRole('textbox', { name: 'new.txt' });
    await act(async () => resolve(textFile('private old source', 'old.txt')));
    expect(screen.queryByRole('textbox', { name: 'old.txt' })).toBeNull();
    expect((screen.getByRole('textbox', { name: 'new.txt' }) as HTMLTextAreaElement).value).toBe('new source');
  });
});
