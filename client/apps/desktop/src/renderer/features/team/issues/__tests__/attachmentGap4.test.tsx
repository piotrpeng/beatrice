// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ readBlob: vi.fn(), openBlob: vi.fn(), saveBlob: vi.fn(), mountHtml: vi.fn(), unmountHtml: vi.fn() }));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string, o?: Record<string, unknown>) => (o && 'count' in o ? `${key}:${o.count}` : o && 'index' in o ? `${o.index}/${o.total}` : key) }),
}));
vi.mock('../../api', async (orig) => ({ ...(await orig<typeof import('../../api')>()), teamApi: api }));
vi.mock('@/lib/toast', () => ({ toast }));
vi.mock('@/components/chat/ImageLightbox', () => ({ ImageLightbox: ({ src }: { src: string }) => <div data-lightbox={src} /> }));
vi.mock('@/features/cc-agent/workdir-browse/FileBodyView', () => ({
  FileBodyView: ({ content }: { content: { content: string } }) => <div>{content.content}</div>,
}));
vi.mock('@/features/cc-agent/workdir-browse/PdfPreview', () => ({ PdfPreview: () => <div /> }));

import { AttachmentPreview, type PreviewFile } from '../AttachmentPreview';
import { AttachmentCards, PreviewSequenceProvider } from '../attachments';
import { isThumbnailable, structuredKind, THUMB_MAX_BYTES } from '../previewKind';
import { compareCells, CsvTable, JsonTree, parseDelimited, previewOf, sniffDelimiter } from '../StructuredViews';
import type { TeamAttachment } from '../types';

const encode = (s: string) => new TextEncoder().encode(s);
const att = (id: string, filename: string, content_type: string, size_bytes = 10) =>
  ({ id, blob_id: `b-${id}`, filename, content_type, size_bytes }) as TeamAttachment;
const file = (filename: string, content_type = '', size_bytes = 10): PreviewFile => ({ blob_id: `b-${filename}`, filename, content_type, size_bytes });

let urlCount = 0;
beforeEach(() => {
  Object.values(api).forEach((fn) => fn.mockReset());
  toast.error.mockReset();
  toast.success.mockReset();
  api.readBlob.mockResolvedValue(encode('x'));
  urlCount = 0;
  // 每个 blob 一个不同地址；文件名里带 broken 的图解不出来
  URL.createObjectURL = vi.fn(() => `blob:${++urlCount}`);
  URL.revokeObjectURL = vi.fn();
  class FakeImage {
    naturalWidth = 640;
    naturalHeight = 480;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    set src(url: string) {
      queueMicrotask(() => (url === 'blob:broken' ? this.onerror?.() : this.onload?.()));
    }
  }
  vi.stubGlobal('Image', FakeImage);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('kinds', () => {
  it('structuredKind only picks csv / tsv / json', () => {
    expect(structuredKind('a.csv', '')).toBe('csv');
    expect(structuredKind('a.tsv', '')).toBe('tsv');
    expect(structuredKind('a.json', '')).toBe('json');
    expect(structuredKind('x', 'application/json')).toBe('json');
    expect(structuredKind('a.txt', 'text/plain')).toBeNull();
    expect(structuredKind('a.png', 'image/png')).toBeNull();
  });
  it('only images up to the size cap get thumbnails', () => {
    expect(isThumbnailable(file('a.png', 'image/png'))).toBe(true);
    expect(isThumbnailable(file('a.png', 'image/png', THUMB_MAX_BYTES + 1))).toBe(false);
    expect(isThumbnailable(file('a.pdf', 'application/pdf'))).toBe(false);
  });
});

describe('csv parsing', () => {
  it('handles quotes, embedded delimiters / newlines, CRLF and BOM', () => {
    expect(parseDelimited('﻿a,b\r\n"x,1","he said ""hi"""\r\n"l1\nl2",z\n\n', ',')).toEqual([
      ['a', 'b'],
      ['x,1', 'he said "hi"'],
      ['l1\nl2', 'z'],
    ]);
  });
  it('sniffs ; and tab from the first line, comma on ties', () => {
    expect(sniffDelimiter('a;b;c\n1,2,3')).toBe(';');
    expect(sniffDelimiter('a\tb\n1,2')).toBe('\t');
    expect(sniffDelimiter('abc')).toBe(',');
    expect(sniffDelimiter('id;"a,b,c"')).toBe(';');
    expect(sniffDelimiter('"one,two,three";total\nvalue;1')).toBe(';');
    expect(sniffDelimiter('"first\npart, ""quoted""";total\nvalue;1')).toBe(';');
  });
  it('compares numbers as numbers and puts them before text', () => {
    expect(compareCells('9', '10')).toBeLessThan(0);
    expect(compareCells('5', 'abc')).toBeLessThan(0);
    expect(compareCells('b', 'a')).toBeGreaterThan(0);
  });
});

describe('CsvTable', () => {
  const bodyFirstColumn = () => Array.from(document.querySelectorAll('tbody tr')).map((tr) => tr.children[1].textContent);

  it('sorts by a header: ascending, descending, then back to file order; row numbers keep file positions', () => {
    render(<CsvTable text={'name,n\nx,5\ny,1\nz,9\nw,\n'} delimiter="," />);
    expect(bodyFirstColumn()).toEqual(['x', 'y', 'z', 'w']);
    fireEvent.click(screen.getByRole('button', { name: 'n' }));
    expect(bodyFirstColumn()).toEqual(['y', 'x', 'z', 'w']); // 1, 5, 9，空最后
    expect(Array.from(document.querySelectorAll('tbody tr')).map((tr) => tr.children[0].textContent)).toEqual(['2', '1', '3', '4']);
    fireEvent.click(screen.getByRole('button', { name: 'n' }));
    expect(bodyFirstColumn()).toEqual(['z', 'x', 'y', 'w']); // 降序，空仍最后
    fireEvent.click(screen.getByRole('button', { name: 'n' }));
    expect(bodyFirstColumn()).toEqual(['x', 'y', 'z', 'w']); // 回到文件顺序
    expect(screen.getByText('attachment.tableRows:4 · attachment.tableColumns:2', { exact: false })).toBeTruthy();
  });

  it('pages long files', () => {
    const text = `h\n${Array.from({ length: 450 }, (_, i) => `r${i}`).join('\n')}`;
    render(<CsvTable text={text} delimiter="," />);
    expect(document.querySelectorAll('tbody tr')).toHaveLength(200);
    fireEvent.click(screen.getByRole('button', { name: 'attachment.showMore:250' }));
    expect(document.querySelectorAll('tbody tr')).toHaveLength(400);
  });
});

describe('JsonTree', () => {
  it('opens one level under an object root, collapsed nodes preview their entries, clicking toggles', () => {
    render(<JsonTree text={JSON.stringify({ name: 'acc', list: [{ id: 1 }, { id: 2 }], nested: { deep: { x: 1 } } })} />);
    expect(screen.getByText('"acc"')).toBeTruthy();
    // list 在第一层，默认展开；它的元素（第二层）折叠并预览
    expect(screen.getByText('{ id: 1 }')).toBeTruthy();
    const nestedDeep = screen.getByRole('button', { name: /deep/ });
    expect(nestedDeep.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(nestedDeep);
    expect(nestedDeep.getAttribute('aria-expanded')).toBe('true');
  });
  it('keeps array roots collapsed, shows unparseable text raw', () => {
    const { unmount } = render(<JsonTree text={'[{"a":1}]'} />);
    expect(screen.getByRole('button', { name: /0/ }).getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByText('{ a: 1 }')).toBeTruthy();
    unmount();
    render(<JsonTree text="{oops" />);
    expect(screen.getByText('attachment.structuredParseFailed')).toBeTruthy();
    expect(document.querySelector('[data-preview-text]')?.textContent).toContain('{oops');
  });
  it('previewOf trims long containers', () => {
    expect(previewOf({ a: 1, b: [1], c: { d: 1 } })).toBe('{ a: 1, b: […], c: {…} }');
    expect(previewOf(Array.from({ length: 50 }, (_, i) => i)).endsWith('…]')).toBe(true);
  });
});

describe('AttachmentPreview', () => {
  it('draws csv as a table and switches to raw text', async () => {
    api.readBlob.mockResolvedValue(encode('a,b\n1,2'));
    render(<AttachmentPreview file={file('t.csv', 'text/csv')} onClose={() => {}} />);
    await waitFor(() => expect(document.querySelector('[data-preview-table]')).toBeTruthy());
    expect(document.querySelector('[data-preview-text]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'attachment.viewRaw' }));
    expect(document.querySelector('[data-preview-text]')?.textContent).toBe('a,b\n1,2');
  });

  it('draws json as a tree', async () => {
    api.readBlob.mockResolvedValue(encode('{"k":"v"}'));
    render(<AttachmentPreview file={file('t.json', 'application/json')} onClose={() => {}} />);
    await waitFor(() => expect(document.querySelector('[data-preview-tree]')).toBeTruthy());
  });

  it('json 预览：「原文」切回文本；不合法的 JSON 按原文显示并提示', async () => {
    api.readBlob.mockResolvedValue(encode('{"acc":{"top":11,"deep":{"leaf":4242}},"name":"acc-n"}'));
    const { unmount } = render(<AttachmentPreview file={file('tree.json', 'application/json')} onClose={() => {}} />);
    await waitFor(() => expect(document.querySelector('[data-preview-tree]')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'attachment.viewRaw' }));
    expect(document.querySelector('[data-preview-text]')?.textContent).toContain('"leaf":4242');
    unmount();
    api.readBlob.mockResolvedValue(encode('{ acc-坏的'));
    render(<AttachmentPreview file={file('bad.json', 'application/json')} onClose={() => {}} />);
    await waitFor(() => expect(screen.getByText('attachment.structuredParseFailed')).toBeTruthy());
    expect(document.querySelector('[data-preview-text]')?.textContent).toContain('acc-坏的');
  });

  it('downloads through the save dialog; cancelling says nothing, failure toasts', async () => {
    api.readBlob.mockResolvedValue(encode('hi'));
    api.saveBlob.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('boom'));
    render(<AttachmentPreview file={file('n.txt', 'text/plain')} onClose={() => {}} />);
    await waitFor(() => expect(document.querySelector('[data-preview-text]')).toBeTruthy());
    const download = screen.getByRole('button', { name: 'attachment.download' });
    fireEvent.click(download);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('attachment.downloaded'));
    expect(api.saveBlob).toHaveBeenCalledWith('b-n.txt', 'n.txt');
    fireEvent.click(download);
    await waitFor(() => expect(api.saveBlob).toHaveBeenCalledTimes(2));
    expect(toast.success).toHaveBeenCalledTimes(1);
    fireEvent.click(download);
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
  });

  it('shows previous / next with the position, disabled at the ends, and pages with the arrow keys', async () => {
    api.readBlob.mockResolvedValue(encode('hi'));
    const onNext = vi.fn();
    render(<AttachmentPreview file={file('n.txt', 'text/plain')} onClose={() => {}} sequence={{ index: 0, total: 3, onNext }} />);
    await waitFor(() => expect(document.querySelector('[data-preview-text]')).toBeTruthy());
    expect((screen.getByRole('button', { name: 'attachment.previous' }) as HTMLButtonElement).disabled).toBe(true);
    expect(document.querySelector('[data-preview-position]')?.textContent).toBe('1/3');
    fireEvent.click(screen.getByRole('button', { name: 'attachment.next' }));
    fireEvent.keyDown(document.body, { key: 'ArrowRight' });
    fireEvent.keyDown(document.body, { key: 'ArrowLeft' }); // 到头：什么也不发生
    expect(onNext).toHaveBeenCalledTimes(2);
  });
});

describe('image attachments in place', () => {
  const thumbOf = (id: string) => document.querySelector<HTMLButtonElement>(`[data-attachment-id="${id}"] button[data-thumb]`);

  it.each([true, false])('opens the big view on click with showImageFilename=%s', async (showImageFilename) => {
    render(<AttachmentCards attachments={[att('a1', 'shot.png', 'image/png')]} showImageFilename={showImageFilename} />);
    await waitFor(() => expect(thumbOf('a1')?.dataset.thumb).toBe('ready'));
    expect(thumbOf('a1')!.style.backgroundImage).toContain('blob:');
    // 缩略图画在 background-image 上，页面上的 <img> 只属于看图层
    expect(document.querySelector('img')).toBeNull();
    expect(Boolean(screen.queryByText('shot.png'))).toBe(showImageFilename);
    fireEvent.click(screen.getByRole('button', { name: 'shot.png' }));
    await waitFor(() => expect(document.querySelector('[data-lightbox^="blob:"]')).toBeTruthy());
  });

  it('falls back to the file card when the image cannot be decoded', async () => {
    URL.createObjectURL = vi.fn(() => 'blob:broken');
    render(<AttachmentCards attachments={[att('a2', 'bad.png', 'image/png')]} />);
    await waitFor(() => expect(document.querySelector('[data-attachment-id="a2"] svg')).toBeTruthy());
    expect(thumbOf('a2')).toBeNull();
    expect(screen.getByRole('button', { name: /bad\.png/ })).toBeTruthy();
  });

  it('every card has a download button, and delete stays where it was', async () => {
    api.saveBlob.mockResolvedValue(true);
    const onDelete = vi.fn();
    render(<AttachmentCards attachments={[att('a3', 'n.txt', 'text/plain')]} canDelete={() => true} onDelete={onDelete} />);
    fireEvent.click(screen.getByRole('button', { name: 'attachment.download' }));
    expect(api.saveBlob).toHaveBeenCalledWith('b-a3', 'n.txt');
    fireEvent.click(screen.getByRole('button', { name: 'attachment.delete' }));
    expect(onDelete).toHaveBeenCalled();
  });

});

describe('PreviewSequenceProvider', () => {
  it('opens any attachment in the page-wide sequence and pages across kinds', async () => {
    api.readBlob.mockImplementation(async (id: string) => encode(id === 'b-t1' ? 'first' : 'second'));
    const items = [att('t1', 'one.txt', 'text/plain'), att('z1', 'bin.zip', 'application/zip'), att('t2', 'two.txt', 'text/plain')];
    render(
      <PreviewSequenceProvider items={items}>
        <AttachmentCards attachments={[items[0]]} />
        <AttachmentCards attachments={[items[1], items[2]]} />
      </PreviewSequenceProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /one\.txt/ }));
    await waitFor(() => expect(document.querySelector('[data-preview-text]')?.textContent).toBe('first'));
    // 不能预览的 zip 不在这一串里：1 / 2
    expect(document.querySelector('[data-preview-position]')?.textContent).toBe('1/2');
    fireEvent.click(screen.getByRole('button', { name: 'attachment.next' }));
    await waitFor(() => expect(document.querySelector('[data-preview-text]')?.textContent).toBe('second'));
    expect(document.querySelector('[data-preview-position]')?.textContent).toBe('2/2');
    expect((screen.getByRole('button', { name: 'attachment.next' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'attachment.previous' }));
    await waitFor(() => expect(document.querySelector('[data-preview-text]')?.textContent).toBe('first'));
  });

  it('opens an attachment outside the sequence on its own, without paging', async () => {
    api.readBlob.mockResolvedValue(encode('solo'));
    render(
      <PreviewSequenceProvider items={[]}>
        <AttachmentCards attachments={[att('t9', 'alone.txt', 'text/plain')]} />
      </PreviewSequenceProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /alone\.txt/ }));
    await waitFor(() => expect(document.querySelector('[data-preview-text]')?.textContent).toBe('solo'));
    expect(document.querySelector('[data-preview-position]')).toBeNull();
    await act(async () => {});
  });
});
