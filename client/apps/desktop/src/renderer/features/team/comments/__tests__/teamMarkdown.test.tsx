// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as commentCache from '@/components/chat/commentMarkdownCache';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('../../api', async (orig) => {
  const m = await orig<typeof import('../../api')>();
  return { ...m, teamApi: { ...m.teamApi, get: vi.fn().mockResolvedValue([]) } };
});
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/components/chat/ImageLightbox', () => ({ ImageLightbox: ({ src }: { src: string }) => <div data-lightbox={src} /> }));

import { IssueCatalogProvider } from '../../issues/catalog';
import { collectIssuePreviewSequence } from '../../issues/markdownMedia';
import { TeamMarkdown } from '../../issues/mentions';
import type { TeamComment, TimelineAttachment } from '../../issues/types';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('TeamMarkdown (real MarkdownRenderer)', () => {
  it('keeps historical images in comment order before and after loading older comments', () => {
    const image = (id: string, comment_id: string | null, comment_created_at: string | null,
      comment_content: string | null = null): TimelineAttachment => ({
      id, blob_id: id, comment_id, comment_created_at, comment_content, issue_id: 'i1',
      filename: `${id}.png`, content_type: 'image/png', size_bytes: 1,
      uploader_type: 'member', uploader_id: 'u1', created_at: '2026-11-19T16:00:00Z', embedded: true,
    });
    const descriptionImage = image('description', null, null);
    const old = image('old', 'c1', '2026-11-19T11:00:00Z',
      '<img alt="first" src="attachment://old-second">\n\n![second][image]\n\n[image]: attachment://old');
    const oldSecond = image('old-second', 'c1', old.comment_created_at);
    const removedFromBody = image('removed-from-body', 'c1', old.comment_created_at);
    const attachmentCard = { ...image('attachment-card', 'c1', old.comment_created_at), embedded: false };
    const recent = image('recent', 'c2', '2026-11-19T12:00:00Z', '![Recent](attachment://recent)');
    const oldAttachments = [old, oldSecond, removedFromBody, attachmentCard];
    const inventory = [descriptionImage, ...oldAttachments, recent];
    const entry = (first: TimelineAttachment, attachments: TimelineAttachment[]) => ({
      id: first.comment_id!, created_at: first.comment_created_at!, content: first.comment_content!, attachments,
    }) as unknown as TeamComment;
    const description = { content: '![Cover](attachment://description)', attachments: [descriptionImage] };
    const ids = (comments: TeamComment[]) => collectIssuePreviewSequence(description, comments, inventory).map((file) => file.blob_id);
    const expected = ['description', 'old-second', 'old', 'attachment-card', 'removed-from-body', 'recent'];
    expect(ids([entry(recent, [recent])])).toEqual(expected);
    expect(ids([entry(old, oldAttachments), entry(recent, [recent])])).toEqual(expected);
  });

  it('renders structured mentions as chips and leaves escaped annotation quotes as text', () => {
    render(
      <IssueCatalogProvider spaceId="s1"><TeamMarkdown content={'> &#91;@Eve&#93;&#40;mention&#58;//employee/e1&#41;\n\nnote\n\n---\n\nping [@Eve](mention://employee/e1) and [ACM-2](mention://issue/i2)'} /></IssueCatalogProvider>,
    );
    const chips = [...document.querySelectorAll('[data-mention]')].map((el) => `${el.getAttribute('data-mention')}:${el.textContent}`);
    expect(chips).toEqual(['employee:@Eve', 'issue:ACM-2']);
    expect(screen.getByText('[@Eve](mention://employee/e1)')).toBeTruthy();
    expect(document.querySelector('hr')).toBeTruthy();
  });

  it('shows a single newline as a line break (old plain-text multi-line messages keep their lines); code is untouched', () => {
    const { container } = render(<IssueCatalogProvider spaceId="s1"><TeamMarkdown content={'第一行\n第二行\n\n```\na\nb\n```\n\n`x`'} /></IssueCatalogProvider>);
    const p = container.querySelector('p') as HTMLElement;
    expect(p.querySelectorAll('br')).toHaveLength(1);
    expect(p.textContent?.replace(/\s/g, '')).toBe('第一行第二行');
    const code = container.querySelector('pre');
    expect(code?.querySelector('br')).toBeNull();
    expect(code?.textContent).toContain('a\nb');
  });

  it('reuses the rendered tree across comment mounts, preserving code and mentions and respecting edits and account switches', () => {
    const options = vi.spyOn(commentCache, 'commentMarkdownOptions');
    const content = '复核材料。'.repeat(300)
      + '\n\n[@Eve](mention://employee/e1)\n\n```ts\nconst value = 1;\n```';
    const mount = (text: string) => render(
      <IssueCatalogProvider spaceId="s1"><TeamMarkdown content={text} cacheStaticComment /></IssueCatalogProvider>,
    );
    const used = () => options.mock.results.at(-1)?.value.source;
    try {
      setDataOwnerGeneration('alice');
      const first = mount(content);
      expect(first.container.querySelector('pre')?.textContent).toContain('const value = 1;');
      expect(first.container.querySelector('[data-mention]')?.textContent).toBe('@Eve');
      expect(used()).not.toBe('');
      first.unmount();

      const reopened = mount(content);
      expect(used()).toBe('');
      expect(reopened.container.querySelector('pre')?.textContent).toContain('const value = 1;');
      expect(reopened.container.querySelector('[data-mention]')?.textContent).toBe('@Eve');
      reopened.unmount();

      const edited = mount(content.replace('value = 1', 'value = 2'));
      expect(used()).not.toBe('');
      expect(edited.container.querySelector('pre')?.textContent).toContain('const value = 2;');
      edited.unmount();

      setDataOwnerGeneration('bob');
      mount(content);
      expect(used()).not.toBe('');
    } finally {
      options.mockRestore();
      setDataOwnerGeneration(null);
    }
  });

  it('opens Markdown, HTML and referenced images in the order the reader sees them', async () => {
    const content = [
      '![first](https://example.test/first.png)',
      '<img src="https://example.test/photo?x=1&amp;y=2" alt="second">',
      '![third][image]',
      '',
      '[image]: https://example.test/third.png',
      '',
      '`<img src="https://example.test/in-code.png">`',
      '<!-- <img src="https://example.test/in-comment.png"> -->',
    ].join('\n');
    render(<IssueCatalogProvider spaceId="s1"><TeamMarkdown content={content} /></IssueCatalogProvider>);
    expect(screen.getAllByRole('img').map((image) => image.getAttribute('alt'))).toEqual(['first', 'second', 'third']);
    fireEvent.click(screen.getByRole('img', { name: 'second' }));
    await waitFor(() => expect(document.querySelector('[data-lightbox]')?.getAttribute('data-lightbox')).toBe('https://example.test/photo?x=1&y=2'));
    fireEvent.click(screen.getByRole('button', { name: 'attachment.next' }));
    await waitFor(() => expect(document.querySelector('[data-lightbox]')?.getAttribute('data-lightbox')).toBe('https://example.test/third.png'));
    expect((screen.getByRole('button', { name: 'attachment.next' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'attachment.previous' }));
    fireEvent.click(screen.getByRole('button', { name: 'attachment.previous' }));
    await waitFor(() => expect(document.querySelector('[data-lightbox]')?.getAttribute('data-lightbox')).toBe('https://example.test/first.png'));
  });

  it('reserves the declared box and defers the browser request until the image is visible', () => {
    let onVisible: IntersectionObserverCallback | undefined;
    class ImageObserver {
      constructor(callback: IntersectionObserverCallback) { onVisible = callback; }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal('IntersectionObserver', ImageObserver);
    const image = '<img src="https://example.test/wide" alt="wide" width="1200" height="600">';
    const { container } = render(<IssueCatalogProvider spaceId="s1"><TeamMarkdown content={image} compactImages /></IssueCatalogProvider>);
    const placeholder = container.querySelector<HTMLElement>('[data-team-image-layout="thumbnail"]');
    expect(placeholder?.style.width).toBe('224px');
    expect(placeholder?.style.aspectRatio).toBe('2 / 1');
    expect(screen.queryByRole('img', { name: 'wide' })).toBeNull();
    act(() => onVisible!([{ isIntersecting: true }] as IntersectionObserverEntry[], {} as IntersectionObserver));
    const loaded = screen.getByRole('img', { name: 'wide' });
    expect(loaded.getAttribute('src')).toBe('https://example.test/wide');
    expect(loaded.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(loaded.getAttribute('width')).toBe('1200');
    expect(loaded.getAttribute('height')).toBe('600');
  });
});

describe('评论里的表格', () => {
  it('展开后可排序、筛选，复制为 CSV / Markdown', () => {
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const table = '| 名称 | 数量 |\n| --- | --- |\n| acc-b | 10 |\n| acc-a | 9 |\n| acc-c |  |\n| acc-d | 2 |';
    render(<IssueCatalogProvider spaceId="s1"><TeamMarkdown content={table} /></IssueCatalogProvider>);
    fireEvent.click(screen.getByLabelText('chat.markdownTable.expand'));
    const dialog = screen.getByRole('dialog');
    const names = () => within(dialog).getAllByRole('row').slice(1).map((r) => r.children[1].textContent);
    expect(names()).toEqual(['acc-b', 'acc-a', 'acc-c', 'acc-d']);
    fireEvent.click(within(dialog).getByText('数量'));
    expect(names()).toEqual(['acc-d', 'acc-a', 'acc-b', 'acc-c']);
    fireEvent.change(within(dialog).getByRole('searchbox'), { target: { value: 'ACC-A' } });
    expect(names()).toEqual(['acc-a']);
    fireEvent.click(within(dialog).getByLabelText('chat.markdownTable.clearFilter'));
    expect(names()).toHaveLength(4);
    fireEvent.click(within(dialog).getByText('chat.markdownTable.copyCsv'));
    expect(writeText.mock.calls.at(-1)?.[0]).toContain('acc-b,10');
    fireEvent.click(within(dialog).getByText('chat.markdownTable.copyMarkdown'));
    expect(writeText.mock.calls.at(-1)?.[0]).toContain('| acc-b | 10 |');
  });
});
