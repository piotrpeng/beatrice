// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ readBlob: vi.fn(), readProjectFile: vi.fn(), openBlob: vi.fn(), mountHtml: vi.fn(), unmountHtml: vi.fn(), get: vi.fn() }));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../../api', async (orig) => ({ ...(await orig<typeof import('../../api')>()), teamApi: api }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/components/chat/ImageLightbox', () => ({ ImageLightbox: ({ src, browserImage }: { src: string; browserImage?: boolean }) =>
  <div data-lightbox={src} data-browser-image={browserImage || undefined} /> }));
vi.mock('@/features/cc-agent/workdir-browse/FileBodyView', () => ({
  FileBodyView: ({ content, allowEdit }: { content: { content: string }; allowEdit: boolean }) =>
    <div data-editable={allowEdit}>{content.content}</div>,
}));
vi.mock('@/features/cc-agent/workdir-browse/PdfPreview', () => ({
  PdfPreview: ({ relPath }: { relPath: string }) => <div data-pdf={relPath} />,
}));

import { TeamApiError } from '../../api';
import { AttachmentPreview, previewKind } from '../AttachmentPreview';
import { AttachmentCards } from '../attachments';
import { DeliverablesSection } from '../detail/DeliverablesSection';
import { teamQueryClient } from '../../query/client';
import type { TeamAttachment } from '../types';

const file = (filename: string, content_type = '', size_bytes = 10) => ({ blob_id: `b-${filename}`, filename, content_type, size_bytes });
const encode = (s: string) => new TextEncoder().encode(s);

beforeEach(() => {
  Object.values(api).forEach((fn) => fn.mockReset());
  api.mountHtml.mockResolvedValue('cindy-mcp-app://00000000-0000-0000-0000-000000000000-view/resource');
  api.unmountHtml.mockResolvedValue(true);
  api.openBlob.mockResolvedValue(undefined);
  URL.createObjectURL = vi.fn(() => 'blob:acc');
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('previewKind', () => {
  it('sorts files like Multica utils/preview', () => {
    expect(previewKind('shot.PNG', '')).toBe('image');
    expect(previewKind('x', 'image/webp')).toBe('image');
    expect(previewKind('report.pdf', '')).toBe('pdf');
    expect(previewKind('page.html', '')).toBe('html');
    expect(previewKind('notes.md', '')).toBe('markdown');
    expect(previewKind('main.py', '')).toBe('text');
    expect(previewKind('pasted-text.txt', 'text/plain')).toBe('text');
    expect(previewKind('Dockerfile', '')).toBe('text');
    expect(previewKind('data', 'application/json')).toBe('text');
    expect(previewKind('clip.mp4', '')).toBe('video');
    expect(previewKind('a.zip', 'application/zip')).toBeNull();
    expect(previewKind('a.docx', '')).toBeNull();
  });
});

describe('AttachmentPreview', () => {
  it('shows text in the app, with a button to open it with the system app instead', async () => {
    api.readBlob.mockResolvedValue(encode('line 1\nline 2'));
    render(<AttachmentPreview file={file('main.py')} onClose={() => {}} />);
    await waitFor(() => expect(document.querySelector('[data-preview-text]')?.textContent).toBe('line 1\nline 2'));
    expect(api.readBlob).toHaveBeenCalledWith('b-main.py', expect.any(AbortSignal));
    fireEvent.click(screen.getByRole('button', { name: 'attachment.openExternal' }));
    expect(api.openBlob).toHaveBeenCalledWith('b-main.py', 'main.py');
  });

  it('reads project files with unknown extensions and uses the shared read-only body for text', async () => {
    const profile = { ...file('.bash_profile'), url: '/team/v1/project-resources/r/ssh/content?path=.bash_profile' };
    const binary = { ...file('archive.bin'), url: '/team/v1/project-resources/r/ssh/content?path=archive.bin' };
    api.readProjectFile.mockResolvedValueOnce(encode('export HOME_MODE=1')).mockResolvedValueOnce(encode('a\0b'));
    const { rerender } = render(<AttachmentPreview file={profile} onClose={() => {}} />);
    const content = await screen.findByText('export HOME_MODE=1');
    expect(content.getAttribute('data-editable')).toBe('false');
    rerender(<AttachmentPreview file={binary} onClose={() => {}} />);
    expect(screen.queryByText('export HOME_MODE=1')).toBeNull();
    expect(await screen.findByText('attachment.previewUnsupported')).toBeTruthy();
    expect(api.readProjectFile).toHaveBeenNthCalledWith(2, binary.url, expect.any(AbortSignal));
  });

  it('shows an access error when a project file cannot be read', async () => {
    api.readProjectFile.mockRejectedValue(new TeamApiError('forbidden', 'team_ssh_machine_forbidden', 403));
    render(<AttachmentPreview file={{ ...file('run.sh'), url: '/team/v1/project-resources/r/ssh/content?path=run.sh' }} onClose={() => {}} />);
    expect(await screen.findByText('attachment.previewAccessDenied')).toBeTruthy();
  });

  it('runs html in the isolated frame and can switch to its source', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(640);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(480);
    api.readBlob.mockResolvedValue(encode('<h1>acc</h1>'));
    render(<AttachmentPreview file={file('page.html', 'text/html')} onClose={() => {}} />);
    const frame = await waitFor(() => {
      const f = document.querySelector('[data-team-preview] iframe');
      expect(f).toBeTruthy();
      return f as HTMLIFrameElement;
    });
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    const html = api.mountHtml.mock.calls[0][0] as string;
    expect(html).toContain('<h1>acc</h1>');
    const id = /const key="__kworkHtmlFit",id="([^"]+)"/.exec(html)?.[1];
    expect(id).toBeTruthy();
    const reportWidth = (source: MessageEventSource | null, width: number, needed: number) =>
      fireEvent(window, new MessageEvent('message', { source, data: { __kworkHtmlFit: id, width, needed } }));
    reportWidth(window, 640, 1280);
    expect(frame.style.transform).toBe('');
    reportWidth(frame.contentWindow, 640, 1280);
    expect(frame.style.width).toBe('1280px');
    expect(frame.style.height).toBe('960px');
    expect(frame.style.transform).toBe('scale(0.5)');
    reportWidth(frame.contentWindow, 1280, 1400);
    expect(frame.style.transform).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'htmlBlock.source' }));
    expect(document.querySelector('[data-preview-text]')?.textContent).toBe('<h1>acc</h1>');
  });

  it('displays external images directly in the browser without a blob or project request', () => {
    const url = 'https://example.test/page?id=12';
    render(<AttachmentPreview file={{ ...file('external', 'image/*'), blob_id: '', external_image_url: url }} onClose={() => {}} />);
    expect(document.querySelector('[data-browser-image]')?.getAttribute('data-lightbox')).toBe(url);
    expect(api.readBlob).not.toHaveBeenCalled();
  });

  it('opens images in the zoomable lightbox and pdfs in pdf.js', async () => {
    api.readBlob.mockResolvedValue(encode('png'));
    const { unmount } = render(<AttachmentPreview file={file('shot.png', 'image/png')} onClose={() => {}} />);
    await waitFor(() => expect(document.querySelector('[data-lightbox="blob:acc"]')).toBeTruthy());
    unmount();
    render(<AttachmentPreview file={file('r.pdf', 'application/pdf')} onClose={() => {}} />);
    await waitFor(() => expect(document.querySelector('[data-pdf="b-r.pdf"]')).toBeTruthy());
  });

  it('falls back to "open with system app" for unknown, too large and unreadable files', async () => {
    const { unmount } = render(<AttachmentPreview file={file('a.zip', 'application/zip')} onClose={() => {}} />);
    expect(screen.getByText('attachment.previewUnsupported')).toBeTruthy();
    expect(api.readBlob).not.toHaveBeenCalled();
    unmount();
    const big = render(<AttachmentPreview file={file('huge.log', 'text/plain', 3 * 1024 * 1024)} onClose={() => {}} />);
    expect(screen.getByText('attachment.previewTooLarge')).toBeTruthy();
    expect(api.readBlob).not.toHaveBeenCalled();
    big.unmount();
    api.readBlob.mockRejectedValue(new Error('boom'));
    render(<AttachmentPreview file={file('main.py')} onClose={() => {}} />);
    await waitFor(() => expect(screen.getByText('attachment.previewFailed')).toBeTruthy());
    // 说明下面一颗、右上角一颗
    fireEvent.click(screen.getAllByRole('button', { name: 'attachment.openExternal' })[0]);
    expect(api.openBlob).toHaveBeenCalledWith('b-main.py', 'main.py');
  });

  it('产物区里的文件点开也是应用内预览，不调系统程序', async () => {
    teamQueryClient.clear();
    api.readBlob.mockResolvedValue(encode('acc-文本内容'));
    const att = { id: 'a1', blob_id: 'b1', filename: 'acc-note.txt', content_type: 'text/plain', size_bytes: 5 } as TeamAttachment;
    api.get.mockResolvedValue({ files: [{ key: 'k1', latest: att, versions: [att] }] });
    render(<DeliverablesSection issueId="i1" />);
    fireEvent.click(await screen.findByRole('button', { name: /acc-note\.txt/ }));
    await waitFor(() => expect(document.querySelector('[data-preview-text]')?.textContent).toBe('acc-文本内容'));
    expect(api.openBlob).not.toHaveBeenCalled();
    teamQueryClient.clear();
  });

  it('attachment cards open the preview instead of the system app', async () => {
    api.readBlob.mockResolvedValue(encode('hello'));
    const att = { id: 'a1', blob_id: 'b1', filename: 'notes.txt', content_type: 'text/plain', size_bytes: 5 } as TeamAttachment;
    render(<AttachmentCards attachments={[att]} />);
    fireEvent.click(screen.getByRole('button', { name: /notes\.txt/ }));
    await waitFor(() => expect(document.querySelector('[data-preview-text]')?.textContent).toBe('hello'));
    expect(api.openBlob).not.toHaveBeenCalled();
  });
});
