// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), del: vi.fn(), patch: vi.fn(), openBlob: vi.fn(), readBlob: vi.fn(), readBlobThumbnail: vi.fn() }));
const nav = vi.hoisted(() => vi.fn());

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}|${Object.values(o).join('|')}` : k),
    i18n: { language: 'en' },
  }),
}));
vi.mock('react-router-dom', async (orig) => ({ ...(await orig<typeof import('react-router-dom')>()), useNavigate: () => nav }));
vi.mock('../../api', async (orig) => ({ ...(await orig<typeof import('../../api')>()), teamApi: api }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/chat/ImageLightbox', () => ({ ImageLightbox: () => null }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('../catalog', async (orig) => ({
  ...(await orig<typeof import('../catalog')>()),
  useIssueCatalog: () => ({
    actorAvatar: () => undefined,
    status: () => undefined,
    actorName: (t: string, id: string) => (t === 'member' && id === 'u1' ? 'Alice' : ''),
  }),
}));

import { teamQueryClient } from '../../query/client';
import { TeamApiError } from '../../api';
import { DeliverablesSection } from '../detail/DeliverablesSection';
import { DuplicatesSection, MarkDuplicateDialog } from '../detail/DuplicatesSection';
import type { TeamIssue } from '../types';

const issue = (id: string, n: number, title: string, over: Partial<TeamIssue> = {}) =>
  ({ id, space_id: 's1', identifier: `ACM-${n}`, title, status: 'todo', status_category: 'unstarted',
     creator_type: 'member', creator_id: 'u1', revision: 1, ...over }) as TeamIssue;
const ME = issue('i1', 1, 'Me');

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  teamQueryClient.clear();
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  for (const fn of [...Object.values(api), nav]) fn.mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const wrap = (ui: React.ReactElement) => render(<MemoryRouter>{ui}</MemoryRouter>);

describe('DuplicatesSection', () => {
  it('shows the original with an unmark action', async () => {
    api.get.mockResolvedValue({ duplicate_of: issue('i9', 9, 'Original', { status: 'done', status_category: 'done' }), duplicates: [] });
    const onChange = vi.fn();
    wrap(<DuplicatesSection issue={{ ...ME, status: 'cancelled' }} onChange={onChange} />);
    const row = await screen.findByTestId('duplicate-of');
    expect(within(row).getByText('Original')).toBeTruthy();
    expect(screen.queryByText('relations.markDuplicate')).toBeNull();
    fireEvent.click(within(row).getByText('relations.unmark'));
    expect(onChange).toHaveBeenCalledWith({ status: 'todo' });
  });

  it('lists duplicates of this issue with the reporter', async () => {
    api.get.mockResolvedValue({ duplicate_of: null, duplicates: [issue('i5', 5, 'Same bug', { status: 'cancelled' })] });
    wrap(<DuplicatesSection issue={ME} onChange={vi.fn()} />);
    expect(await screen.findByText('Same bug')).toBeTruthy();
    expect(screen.getByText('A')).toBeTruthy(); // Alice 的头像
    expect(screen.queryByText('relations.markDuplicate')).toBeNull();
  });

  it('renders nothing when the issue is neither a duplicate nor has duplicates', async () => {
    api.get.mockResolvedValue({ duplicate_of: null, duplicates: [] });
    const { container } = wrap(<DuplicatesSection issue={ME} onChange={vi.fn()} />);
    await waitFor(() => expect(api.get).toHaveBeenCalled());
    expect(container.querySelector('section')).toBeNull();
  });
});

describe('MarkDuplicateDialog', () => {
  it('picks the original from search, leaving out this issue and issues that are duplicates themselves', async () => {
    api.get.mockResolvedValue({
      issues: [ME, issue('i7', 7, 'Seven'), issue('i8', 8, 'Eight', { status: 'cancelled', duplicate_of: { id: 'i7', identifier: 'ACM-7', title: 'Seven', status: 'todo' } })],
    });
    const onPick = vi.fn();
    const onOpenChange = vi.fn();
    wrap(<MarkDuplicateDialog issue={ME} open onOpenChange={onOpenChange} onPick={onPick} />);
    const option = await screen.findByRole('option', { name: /Seven/ });
    expect(screen.queryByRole('option', { name: /Eight/ })).toBeNull();
    expect(screen.queryByRole('option', { name: /Me/ })).toBeNull();
    fireEvent.click(option);
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ id: 'i7' }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

describe('DeliverablesSection', () => {
  function imageDecode(brokenThumbnail = false) {
    const createObjectURL = vi.fn(() => 'blob:deliverable');
    if (brokenThumbnail) createObjectURL.mockReturnValueOnce('blob:broken');
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = createObjectURL;
      static revokeObjectURL = vi.fn();
    });
    vi.stubGlobal('Image', class {
      naturalWidth = 640;
      naturalHeight = 480;
      onload?: () => void;
      onerror?: () => void;
      set src(url: string) { queueMicrotask(() => url === 'blob:broken' ? this.onerror?.() : this.onload?.()); }
    });
  }

  it('loads the deliverable thumbnail and only reads the original when opened', async () => {
    imageDecode();
    const image = { id: 'photo', blob_id: 'b-photo', filename: 'photo.png', size_bytes: 9_000_000, content_type: 'image/png', created_at: '' };
    api.get.mockResolvedValue({ files: [{ key: 'photo', latest: image, versions: [image], has_thumbnail: true }] });
    api.readBlobThumbnail.mockResolvedValue(new Uint8Array([1]));
    api.readBlob.mockResolvedValue(new Uint8Array([2]));
    wrap(<DeliverablesSection issueId="i1" />);

    const tile = await screen.findByRole('button', { name: 'photo.png' });
    await waitFor(() => expect(tile.getAttribute('data-thumb')).toBe('ready'));
    expect(api.readBlobThumbnail).toHaveBeenCalledWith('b-photo', expect.any(AbortSignal));
    expect(api.readBlob).not.toHaveBeenCalled();

    fireEvent.click(tile);
    await waitFor(() => expect(api.readBlob).toHaveBeenCalledWith('b-photo', expect.any(AbortSignal)));
  });

  it.each([
    ['team_thumbnail_unavailable', 'b-unavailable', 'ready'],
    ['team_blob_not_found', 'b-restricted', 'failed'],
    ['team_space_not_found', 'b-left-space', 'failed'],
    ['decode failure', 'b-undecodable', 'ready'],
  ])('falls back to the original for thumbnail failures within the same permission (%s)', async (code, blobId, state) => {
    imageDecode(code === 'decode failure');
    const image = { id: 'fallback', blob_id: blobId, filename: 'fallback.png', size_bytes: 1_000_000, content_type: 'image/png', created_at: '' };
    api.get.mockResolvedValue({ files: [{ key: 'fallback', latest: image, versions: [image], has_thumbnail: true }] });
    if (code === 'decode failure') api.readBlobThumbnail.mockResolvedValue(new Uint8Array([1]));
    else api.readBlobThumbnail.mockRejectedValue(new TeamApiError('Cannot read thumbnail', code, 404));
    api.readBlob.mockResolvedValue(new Uint8Array([2]));
    wrap(<DeliverablesSection issueId="i1" />);

    const tile = await screen.findByRole('button', { name: 'fallback.png' });
    await waitFor(() => expect(tile.getAttribute('data-thumb')).toBe(state));
    expect(api.readBlob).toHaveBeenCalledTimes(state === 'ready' ? 1 : 0);
  });

  it('summarizes recent files and filters the full overview by type and source comment', async () => {
    const onLocate = vi.fn();
    const upload = (filename: string, content_type: string, comment_id: string) => {
      const latest = {
        id: filename, blob_id: filename, filename, content_type, comment_id,
        size_bytes: 9_000_000, created_at: '', uploader_type: 'member', uploader_id: 'u1',
      };
      return { key: filename, latest, versions: [latest], has_thumbnail: false };
    };
    api.get.mockResolvedValue({
      files: [
        ...[5, 4, 3, 2, 1].map((n) => upload(`photo-${n}.png`, 'image/png', 'c1')),
        ...[5, 4, 3, 2, 1].map((n) => upload(`notes-${n}.txt`, 'text/plain', 'c2')),
        upload('movie.mp4', 'video/mp4', 'c3'),
        upload('archive.zip', 'application/zip', 'c4'),
      ],
    });
    wrap(<DeliverablesSection issueId="i1" identifier="ACM-1" onLocate={onLocate} />);

    const sidebar = await screen.findByRole('region', { name: 'deliverables.title' });
    expect(within(sidebar).getAllByRole('button', { name: /photo-/ })).toHaveLength(3);
    expect(within(sidebar).getAllByRole('button', { name: /notes-/ })).toHaveLength(4);
    expect(within(sidebar).queryByRole('button', { name: /photo-1/ })).toBeNull();
    expect(within(sidebar).queryByRole('button', { name: /notes-1/ })).toBeNull();

    fireEvent.click(within(sidebar).getByRole('button', { name: 'deliverables.viewAll|12' }));
    const overview = await screen.findByRole('dialog', { name: 'deliverables.overviewTitle|ACM-1' });
    expect(within(overview).getByRole('button', { name: /photo-1/ })).toBeTruthy();
    expect(within(overview).getByRole('button', { name: /notes-1/ })).toBeTruthy();
    expect(within(overview).getAllByRole('button', { name: 'deliverables.locateComment' })).toHaveLength(4);
    fireEvent.click(within(overview).getByRole('button', { name: /^deliverables.filters.video/ }));
    expect(within(overview).getByRole('button', { name: /movie.mp4/ })).toBeTruthy();
    expect(within(overview).queryByRole('button', { name: /notes-1/ })).toBeNull();
    fireEvent.click(within(overview).getByRole('button', { name: 'deliverables.locateComment' }));
    expect(onLocate).toHaveBeenCalledWith('c3');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('renders nothing when there are no deliverables', async () => {
    api.get.mockResolvedValue({ files: [] });
    const { container } = wrap(<DeliverablesSection issueId="i1" />);
    await waitFor(() => expect(api.get).toHaveBeenCalled());
    expect(container.querySelector('section')).toBeNull();
  });

  it('lists the latest version of each file', async () => {
    const att = (id: string, name: string) => ({ id, blob_id: `b-${id}`, filename: name, size_bytes: 2048, content_type: 'text/plain', created_at: '' });
    api.get.mockResolvedValue({
      files: [{ key: 'k1', latest: att('a2', 'report.md'), versions: [att('a1', 'report.md'), att('a2', 'report.md')], has_thumbnail: false }],
    });
    api.openBlob.mockResolvedValue(undefined);
    api.readBlob.mockResolvedValue(new TextEncoder().encode('# acc'));
    wrap(<DeliverablesSection issueId="i1" />);
    // 点文件是应用内预览最新版，右上角「用系统程序打开」才交给系统
    fireEvent.click(await screen.findByText('report.md'));
    await waitFor(() => expect(api.readBlob).toHaveBeenCalledWith('b-a2', expect.any(AbortSignal)));
    expect(api.openBlob).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'attachment.openExternal' }));
    expect(api.openBlob).toHaveBeenCalledWith('b-a2', 'report.md');
    fireEvent.click(screen.getByRole('button', { name: 'action.close' }));
    expect(screen.getByText('deliverables.version|2')).toBeTruthy();
  });

  it('folds from its header', async () => {
    const att = { id: 'a1', blob_id: 'b-a1', filename: 'a.zip', size_bytes: 10, content_type: 'application/zip', created_at: '' };
    api.get.mockResolvedValue({ files: [{ key: 'k', latest: att, versions: [att], has_thumbnail: false }] });
    wrap(<DeliverablesSection issueId="i1" />);
    expect(await screen.findByText('a.zip')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /deliverables.title/ }));
    expect(screen.queryByText('a.zip')).toBeNull();
  });
});
