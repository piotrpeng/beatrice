// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { teamQueryClient } from '../query/client';
import { createRealtimeSync } from '../query/realtime';

const api = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn(),
  saveProjectFile: vi.fn(async () => true), uploadToSharedFolder: vi.fn(async () => ({ uploaded: 2, skippedDirs: [] })),
}));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => (o ? `${k}:${JSON.stringify(o)}` : k), i18n: { language: 'zh-CN' } }),
}));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));
const confirmFn = vi.hoisted(() => vi.fn(async () => true));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => ({ confirm: confirmFn }) }));
const previewed = vi.hoisted(() => ({ current: null as null | Record<string, unknown> }));
vi.mock('../issues/attachments', () => ({
  AttachmentPreviewLayer: (props: Record<string, unknown>) => {
    previewed.current = props;
    return <div data-testid="preview">{(props.file as { filename: string }).filename}</div>;
  },
}));

import { ProjectFilesPage } from '../pages/ProjectFilesPage';

const SHARED = { id: 'rs', project_id: 'p1', kind: 'awb', ref: { source: 'shared' }, label: '', position: 0 };
const GIT = { id: 'rg', project_id: 'p1', kind: 'awb', ref: { source: 'git', git_url: 'http://gitlab.x/grp/app.git' }, label: '', position: 1 };
const SSH = { id: 'rh', project_id: 'p1', kind: 'ssh', ref: { host_id: 'eda1', dir: '/data/chip' }, label: '', position: 2 };

function Where() {
  const { pathname, search } = useLocation();
  return <div data-testid="where">{pathname + search}</div>;
}

function respond(listings: Record<string, unknown>, resources: unknown[] = [SHARED, GIT, SSH]) {
  const routes: Record<string, unknown> = {
    '/team/v1/spaces/s1': { id: 's1', role: 'member' },
    '/team/v1/spaces/s1/members': [{ user_id: 'u1', display_name: 'Alice', kind: 'human' }],
    '/team/v1/spaces/s1/employees': [{ id: 'e1', name: 'Eve' }],
    '/team/v1/spaces/s1/employees?include_archived=true': [{ id: 'e1', name: 'Eve' }],
    '/team/v1/spaces/s1/squads': [],
    '/team/v1/projects/p1': { id: 'p1', title: 'Tapeout' },
    '/team/v1/projects/p1/resources': resources,
    ...listings,
  };
  api.get.mockImplementation(async (path: string) => {
    if (path in routes) return routes[path];
    throw new Error(`unexpected ${path}`);
  });
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/team/:spaceId/projects/:projectId/files" element={<ProjectFilesPage />} />
        <Route path="*" element={null} />
      </Routes>
      <Where />
    </MemoryRouter>,
  );
}

const TOP = {
  entries: [
    { path: '报价', name: '报价', kind: 'dir', size_bytes: 10, item_count: 2, updated_at: '' },
    { path: 'a.md', name: 'a.md', kind: 'file', size_bytes: 12, updated_by_type: 'employee', updated_by_id: 'e1', issue_id: 'i1', updated_at: '2026-11-01T00:00:00Z' },
    { path: 'b（Eve 的版本）.md', name: 'b（Eve 的版本）.md', kind: 'file', size_bytes: 3, conflict_of: 'b.md', updated_by_type: 'employee', updated_by_id: 'e1', updated_at: '' },
  ],
};

beforeEach(() => {
  teamQueryClient.clear();
  previewed.current = null;
  for (const fn of Object.values(api)) fn.mockClear();
  Object.assign(window, {
    electronAPI: {
      getFilePath: (f: File) => `C:\\in\\${f.name}`,
      showOpenDirectoryDialog: vi.fn(async () => ({ canceled: false, path: 'C:\\work\\docs' })),
      dialog: { showOpenFile: vi.fn(async () => ({ success: true, path: 'C:\\x.txt', paths: ['C:\\x.txt', 'C:\\y.txt'] })) },
    },
  });
});
afterEach(cleanup);

describe('ProjectFilesPage', () => {
  it('lists the shared folder: folders first, who changed it, conflict copies, then walks into a folder', async () => {
    respond({
      '/team/v1/project-resources/rs/files?path=': TOP,
      '/team/v1/project-resources/rs/files?path=%E6%8A%A5%E4%BB%B7': { entries: [{ path: '报价/q1.xlsx', name: 'q1.xlsx', kind: 'file', size_bytes: 5 }] },
    });
    renderAt('/team/s1/projects/p1/files');
    const rows = await screen.findAllByTestId('project-file');
    expect(rows.map((r) => within(r).getAllByRole('button')[0].textContent)).toEqual(['报价', 'a.md', 'b（Eve 的版本）.mdfiles.conflictCopy']);
    expect(within(rows[0]).getByText('files.items:{"count":2}')).toBeTruthy();
    expect(within(rows[1]).getByText(/Eve/)).toBeTruthy();
    expect(within(rows[1]).getByText('files.inIssue')).toBeTruthy();
    expect(within(rows[2]).getByText('files.conflictCopy')).toBeTruthy();
    fireEvent.click(within(rows[0]).getByText('报价'));
    expect(await screen.findByText('q1.xlsx')).toBeTruthy();
    expect(screen.getByTestId('where').textContent).toBe('/team/s1/projects/p1/files?path=%E6%8A%A5%E4%BB%B7');
    // 实时事件：别人改了这个共享文件夹就重取
    const calls = api.get.mock.calls.length;
    const sync = createRealtimeSync(teamQueryClient);
    try {
      sync.handle({ type: 'project_files:changed', space_id: 's1', payload: { resource_id: 'rs' } });
      await waitFor(() => expect(api.get.mock.calls.length).toBeGreaterThan(calls));
    } finally {
      sync.dispose();
    }
  });

  it('refreshes a previously loaded shared folder after edits that arrive while the page is closed', async () => {
    const root = '/team/v1/project-resources/rs/files?path=';
    const route = '/team/s1/projects/p1/files';
    respond({ [root]: TOP });
    const page = renderAt(route);
    expect(await screen.findByText('a.md')).toBeTruthy();
    page.unmount();
    respond({ [root]: { entries: [{ path: 'new.md', name: 'new.md', kind: 'file', size_bytes: 1 }] } });
    const sync = createRealtimeSync(teamQueryClient);
    try {
      sync.handle({ type: 'project_files:changed', space_id: 's1', payload: { resource_id: 'rs' } });
      await waitFor(() => expect(teamQueryClient.getQueryState(['project-files', 'rs', ''])?.isInvalidated).toBe(true));
      expect(api.get.mock.calls.filter(([path]) => path === root)).toHaveLength(1);
      renderAt(route);
      expect(await screen.findByText('new.md')).toBeTruthy();
    } finally {
      sync.dispose();
    }
  });

  it('opens a file in the attachment preview with the files of the folder as a sequence', async () => {
    respond({ '/team/v1/project-resources/rs/files?path=': TOP });
    renderAt('/team/s1/projects/p1/files');
    fireEvent.click(await screen.findByText('a.md'));
    expect((await screen.findByTestId('preview')).textContent).toBe('a.md');
    expect(previewed.current?.file).toMatchObject({ url: '/team/v1/project-resources/rs/files/content?path=a.md', filename: 'a.md' });
    expect(previewed.current?.sequence).toMatchObject({ index: 0, total: 2 });
  });

  it('uploads files, folders and drops into the current folder', async () => {
    respond({ '/team/v1/project-resources/rs/files?path=': TOP });
    renderAt('/team/s1/projects/p1/files');
    const list = await screen.findByTestId('project-files');
    // 文件、文件夹同一个「上传」入口，下拉里选
    const openUpload = async () => {
      const button = screen.getByRole('button', { name: /files.upload$/ });
      fireEvent.pointerDown(button, { button: 0, pointerType: 'mouse' });
      if (button.getAttribute('aria-expanded') !== 'true') fireEvent.keyDown(button, { key: 'Enter' });
    };
    expect(screen.queryByText('files.uploadFiles')).toBeNull();
    await openUpload();
    fireEvent.click(await screen.findByRole('menuitem', { name: /files.uploadFiles/ }));
    await waitFor(() => expect(api.uploadToSharedFolder).toHaveBeenCalledWith('rs', '', ['C:\\x.txt', 'C:\\y.txt']));
    await openUpload();
    fireEvent.click(await screen.findByRole('menuitem', { name: /files.uploadFolder/ }));
    await waitFor(() => expect(api.uploadToSharedFolder).toHaveBeenCalledWith('rs', '', ['C:\\work\\docs']));
    const file = new File(['x'], 'dropped.txt');
    fireEvent.drop(list, { dataTransfer: { files: [file] } });
    await waitFor(() => expect(api.uploadToSharedFolder).toHaveBeenCalledWith('rs', '', ['C:\\in\\dropped.txt']));
  });

  it('row menu: download a folder as zip, delete after confirming', async () => {
    respond({ '/team/v1/project-resources/rs/files?path=': TOP });
    api.del.mockResolvedValue({});
    renderAt('/team/s1/projects/p1/files');
    const rows = await screen.findAllByTestId('project-file');
    const menu = within(rows[0]).getByRole('button', { name: /files.actions/ });
    fireEvent.pointerDown(menu, { button: 0, pointerType: 'mouse' });
    if (menu.getAttribute('aria-expanded') !== 'true') fireEvent.keyDown(menu, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: /files.downloadZip/ }));
    await waitFor(() => expect(api.saveProjectFile).toHaveBeenCalledWith('/team/v1/project-resources/rs/files/archive?path=%E6%8A%A5%E4%BB%B7', '报价.zip'));
    const menu2 = within(rows[1]).getByRole('button', { name: /files.actions/ });
    fireEvent.pointerDown(menu2, { button: 0, pointerType: 'mouse' });
    if (menu2.getAttribute('aria-expanded') !== 'true') fireEvent.keyDown(menu2, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: /files.delete/ }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/project-resources/rs/files?path=a.md'));
    expect(confirmFn).toHaveBeenCalled();
  });

  it.each([['rg', 'git'], ['rh', 'ssh']])('downloads read-only entries directly from %s', async (resource, kind) => {
    const base = `/team/v1/project-resources/${resource}/${kind}`;
    respond({ [`${base}/tree?path=`]: { entries: [
      { path: 'reports', name: 'reports', kind: 'dir' },
      { path: 'note.txt', name: 'note.txt', kind: 'file' },
    ] } });
    renderAt(`/team/s1/projects/p1/files?resource=${resource}`);
    fireEvent.click(await screen.findByRole('button', { name: 'files.downloadZip' }));
    await waitFor(() => expect(api.saveProjectFile).toHaveBeenCalledWith(`${base}/archive?path=reports`, 'reports.zip', expect.objectContaining({ signal: expect.any(AbortSignal) })));
    fireEvent.click(screen.getByRole('button', { name: 'files.download' }));
    await waitFor(() => expect(api.saveProjectFile).toHaveBeenCalledWith(`${base}/content?path=note.txt`, 'note.txt', expect.objectContaining({ signal: expect.any(AbortSignal) })));
    expect(screen.queryByRole('button', { name: /files.actions/ })).toBeNull();
  });

  it('git sizes arrive after the list and are reused by blob ID in another directory', async () => {
    const base = '/team/v1/project-resources/rg/git';
    let finishSizes!: (value: { sizes: Record<string, number> }) => void;
    api.post.mockImplementationOnce(() => new Promise((resolve) => { finishSizes = resolve; }));
    respond({
      [`${base}/tree?path=`]: {
        entries: [
          { path: 'docs', name: 'docs', kind: 'dir' },
          { path: 'README.md', name: 'README.md', kind: 'file', blob_oid: 'readme' },
          { path: 'empty.txt', name: 'empty.txt', kind: 'file', blob_oid: 'empty' },
          { path: 'unknown.txt', name: 'unknown.txt', kind: 'file', blob_oid: 'unknown' },
        ],
      },
      [`${base}/tree?path=docs`]: {
        entries: [{ path: 'docs/copy.md', name: 'copy.md', kind: 'file', blob_oid: 'readme' }],
      },
    });
    renderAt('/team/s1/projects/p1/files?resource=rg');
    const rows = await screen.findAllByTestId('project-file');
    expect(within(rows[1]).getByText('—')).toBeTruthy();
    expect(api.post).toHaveBeenCalledWith(`${base}/sizes`, { paths: ['README.md', 'empty.txt', 'unknown.txt'] });
    expect(screen.queryByRole('button', { name: /files.upload$/ })).toBeNull();
    fireEvent.click(screen.getByText('README.md'));
    expect(previewed.current?.file).toMatchObject({ url: `${base}/content?path=README.md` });
    await act(async () => { finishSizes({ sizes: { readme: 2048, empty: 0 } }); });
    expect(within(rows[1]).getByText('2.0 KB')).toBeTruthy();
    expect(within(rows[2]).getByText('0 B')).toBeTruthy();
    expect(within(rows[3]).getByText('—')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'docs' }));
    expect(await screen.findByText('copy.md')).toBeTruthy();
    expect(screen.getByText('2.0 KB')).toBeTruthy();
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it('fills the visible Git rows before requesting the remaining rows', async () => {
    let deliver!: IntersectionObserverCallback;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: IntersectionObserverCallback) { deliver = callback; }
      observe() {}
      disconnect() {}
    });
    const base = '/team/v1/project-resources/rg/git';
    let finishVisible!: (value: { sizes: Record<string, number> }) => void;
    api.post.mockImplementationOnce(() => new Promise((resolve) => { finishVisible = resolve; }));
    api.post.mockImplementationOnce(() => new Promise(() => {}));
    respond({
      [`${base}/tree?path=`]: { entries: [
        { path: 'above.txt', name: 'above.txt', kind: 'file', blob_oid: 'above' },
        { path: 'visible.txt', name: 'visible.txt', kind: 'file', blob_oid: 'visible' },
      ] },
    });
    const page = renderAt('/team/s1/projects/p1/files?resource=rg');
    try {
      const rows = await screen.findAllByTestId('project-file');
      expect(api.post).not.toHaveBeenCalled();
      const rect = rows[1].getBoundingClientRect();
      act(() => deliver([{
        target: rows[1], isIntersecting: true, intersectionRatio: 1,
        boundingClientRect: rect, intersectionRect: rect, rootBounds: null, time: 0,
      }], {} as IntersectionObserver));
      expect(api.post).toHaveBeenNthCalledWith(1, `${base}/sizes`, { paths: ['visible.txt'] });
      await act(async () => { finishVisible({ sizes: { visible: 7 } }); });
      expect(within(rows[1]).getByText('7 B')).toBeTruthy();
      expect(within(rows[0]).getByText('—')).toBeTruthy();
      expect(api.post).toHaveBeenNthCalledWith(2, `${base}/sizes`, { paths: ['above.txt'] });
    } finally {
      page.unmount();
      vi.unstubAllGlobals();
    }
  });

  it('opens another Git directory while sizes are pending and ignores the stale response', async () => {
    const base = '/team/v1/project-resources/rg/git';
    let finishRoot!: (value: { sizes: Record<string, number> }) => void;
    api.post.mockImplementationOnce(() => new Promise((resolve) => { finishRoot = resolve; }));
    api.post.mockResolvedValueOnce({ sizes: { child: 8 } });
    respond({
      [`${base}/tree?path=`]: {
        entries: [
          { path: 'docs', name: 'docs', kind: 'dir' },
          { path: 'a.md', name: 'a.md', kind: 'file', blob_oid: 'root' },
        ],
      },
      [`${base}/tree?path=docs`]: {
        entries: [{ path: 'docs/a.md', name: 'a.md', kind: 'file', blob_oid: 'child' }],
      },
    });
    renderAt('/team/s1/projects/p1/files?resource=rg');
    fireEvent.click(await screen.findByRole('button', { name: 'docs' }));
    expect(await screen.findByText('8 B')).toBeTruthy();
    await act(async () => { finishRoot({ sizes: { root: 100 } }); });
    expect(screen.getByText('8 B')).toBeTruthy();
    expect(screen.queryByText('100 B')).toBeNull();
  });

  it('browses a project SSH folder and previews its file through the read-only route', async () => {
    const base = '/team/v1/project-resources/rh/ssh';
    respond({
      [`${base}/tree?path=`]: { entries: [{ path: 'logs', name: 'logs', kind: 'dir' }] },
      [`${base}/tree?path=logs`]: { entries: [{ path: 'logs/report.txt', name: 'report.txt', kind: 'file' }] },
    });
    renderAt('/team/s1/projects/p1/files?resource=rh');
    fireEvent.click(await screen.findByRole('button', { name: 'logs' }));
    fireEvent.click(await screen.findByRole('button', { name: 'report.txt' }));
    expect(previewed.current?.file).toMatchObject({ url: `${base}/content?path=logs%2Freport.txt` });
    expect(screen.queryByRole('button', { name: /files.upload$/ })).toBeNull();
  });
});
