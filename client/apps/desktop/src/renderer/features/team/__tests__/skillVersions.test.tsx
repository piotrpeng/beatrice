// @vitest-environment jsdom
/** 第 29 项：Skill 版本史（快照差异、保存带 expected_version、冲突提示、历史与恢复）。 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn(), upload: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}${JSON.stringify(o)}` : k),
    i18n: { language: 'zh-CN' },
  }),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'awb:alice' } }) }));
vi.mock('../useTeamMe', () => ({ useTeamMe: () => ({ id: 'u-alice', username: 'alice', display_name: 'alice' }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(async () => true), confirmThree: vi.fn(async () => 'cancel') }),
}));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('@/components/chat/DiffView', () => ({
  DiffView: ({ oldString, newString }: { oldString: string; newString: string }) => <pre>{`${oldString}=>${newString}`}</pre>,
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../events', () => ({ useTeamEvents: () => {} }));
vi.mock('../nav', async (orig) => ({ ...(await orig<typeof import('../nav')>()), useTeamSpaceId: () => 's1' }));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));

import { TeamApiError } from '../api';
import { SpaceCatalogProvider } from '../issues/catalog';
import { teamQueryClient } from '../query/client';
import { SkillDetailPage } from '../pages/SkillDetailPage';
import { formatBytes, snapshotChanges, versionConflictOf } from '../skills/skills';

const DETAIL = {
  id: 'sk1', space_id: 's1', name: 'review', description: 'Review code', origin: null, created_by: 'u-alice',
  created_by_name: 'Alice', created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-02T00:00:00Z', version: 3,
  employee_count: 0, can_manage: true, labels: [], content: '# v3', files: [{ id: 'f1', path: 'a.md', content: 'A', size: 1 }],
  employees: [],
};
const V1 = {
  skill_id: 'sk1', version: 1, name: 'review', description: 'Review code', created_by_type: 'member', created_by_id: 'u',
  created_by_name: 'Alice', run_id: null, restored_from_version: null, created_at: '2026-10-01T00:00:00Z',
  content_size: 4, file_count: 0, content: '# v1', files: [],
};
const VERSIONS = [
  { ...V1, version: 3, created_by_type: 'employee', created_by_name: 'Eve' },
  { ...V1, version: 2 },
  { ...V1, created_by_type: 'system', created_by_name: '' },
];

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  teamQueryClient.clear();
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  for (const fn of Object.values(api)) fn.mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('snapshotChanges', () => {
  it('lists changed meta and files, SKILL.md first, unchanged files skipped', () => {
    const from = { name: 'a', description: 'd', content: 'x', files: [{ path: 'z.md', content: '1' }, { path: 'same', content: 's' }] };
    const to = { name: 'b', description: 'd', content: 'y', files: [{ path: 'b.md', content: '2' }, { path: 'same', content: 's' }] };
    expect(snapshotChanges(from, to)).toEqual({
      meta: [{ field: 'name', before: 'a', after: 'b' }],
      files: [
        { path: 'SKILL.md', kind: 'changed', before: 'x', after: 'y' },
        { path: 'b.md', kind: 'added', before: '', after: '2' },
        { path: 'z.md', kind: 'removed', before: '1', after: '' },
      ],
    });
    expect(snapshotChanges(to, to)).toEqual({ meta: [], files: [] });
  });

  it('reads the current version out of a conflict error only', () => {
    expect(versionConflictOf(new TeamApiError('x', 'skill_version_conflict', 409, { current_version: 7 }))).toBe(7);
    expect(versionConflictOf(new TeamApiError('x', 'team_skill_name_taken', 409))).toBeNull();
    expect(formatBytes(10)).toBe('10 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
  });
});

function renderDetail() {
  const router = createMemoryRouter([{ path: '/team/:spaceId/skills/:skillId', element: <SpaceCatalogProvider><SkillDetailPage /></SpaceCatalogProvider> }],
    { initialEntries: ['/team/s1/skills/sk1'] });
  render(<RouterProvider router={router} />);
}

describe('SkillDetailPage versions', () => {
  it('saves with the version editing started from and offers a reload on conflict', async () => {
    api.get.mockImplementation(async (path: string) => (path === '/team/v1/skills/sk1' ? DETAIL : []));
    api.put.mockRejectedValueOnce(new TeamApiError('x', 'skill_version_conflict', 409, { current_version: 4 }));
    renderDetail();
    fireEvent.click(await screen.findByRole('radio', { name: 'detail.raw' }));
    fireEvent.change(screen.getByLabelText('SKILL.md'), { target: { value: '# mine' } });
    fireEvent.click(screen.getByText('detail.save'));
    await waitFor(() => expect(api.put).toHaveBeenCalledWith('/team/v1/skills/sk1', { content: '# mine', expected_version: 3 }));
    expect(await screen.findByText(/history\.conflict\{"version":4\}/)).toBeTruthy();
    expect((screen.getByLabelText('SKILL.md') as HTMLTextAreaElement).value).toBe('# mine');  // 草稿还在，可以先复制

    api.get.mockClear();
    fireEvent.click(screen.getByText('history.reload'));
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/team/v1/skills/sk1'));
    expect(screen.queryByText(/history\.conflict/)).toBeNull();
  });

  it('保存还没返回时接着改的内容不会被清掉，下次按保存后的新版本号存', async () => {
    api.get.mockImplementation(async (path: string) => (path === '/team/v1/skills/sk1' ? DETAIL : []));
    let answer!: (v: unknown) => void;
    api.put.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    renderDetail();
    fireEvent.click(await screen.findByRole('radio', { name: 'detail.raw' }));
    const box = () => screen.getByLabelText('SKILL.md') as HTMLTextAreaElement;
    fireEvent.change(box(), { target: { value: '# A' } });
    fireEvent.click(screen.getByText('detail.save'));
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));
    fireEvent.change(box(), { target: { value: '# A 再补一句' } });
    answer({ ...DETAIL, version: 4, content: '# A' });
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(box().value).toBe('# A 再补一句'));
    api.put.mockResolvedValueOnce({ ...DETAIL, version: 5, content: '# A 再补一句' });
    fireEvent.click(screen.getByText('detail.save'));
    await waitFor(() => expect(api.put).toHaveBeenLastCalledWith('/team/v1/skills/sk1', { content: '# A 再补一句', expected_version: 4 }));
  });

  it('别人刚改过时保存被拒：草稿留在框里；重新载入后框里是服务端上别人的内容', async () => {
    let serverContent = '# 别人的修改';
    api.get.mockImplementation(async (path: string) => (path === '/team/v1/skills/sk1' ? { ...DETAIL, content: serverContent } : []));
    api.put.mockRejectedValueOnce(new TeamApiError('x', 'skill_version_conflict', 409, { current_version: 4 }));
    renderDetail();
    fireEvent.click(await screen.findByRole('radio', { name: 'detail.raw' }));
    fireEvent.change(screen.getByLabelText('SKILL.md'), { target: { value: '# 我的修改' } });
    fireEvent.click(screen.getByText('detail.save'));
    expect(await screen.findByText(/history\.conflict\{"version":4\}/)).toBeTruthy();
    expect((screen.getByLabelText('SKILL.md') as HTMLTextAreaElement).value).toBe('# 我的修改');

    fireEvent.click(screen.getByText('history.reload'));
    await waitFor(() => expect((screen.getByLabelText('SKILL.md') as HTMLTextAreaElement).value).toBe('# 别人的修改'));
    expect(screen.queryByText(/history\.conflict/)).toBeNull();
  });

  it('shows history with a diff to the current version and restores after an in-page confirm', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/skills/sk1') return DETAIL;
      if (path === '/team/v1/skills/sk1/versions') return VERSIONS;
      if (path === '/team/v1/skills/sk1/versions/2') return { ...V1, version: 2 };
      return [];
    });
    api.post.mockResolvedValue({ ...DETAIL, version: 4, content: '# v1', files: [] });
    renderDetail();
    fireEvent.click(await screen.findByText('history.open'));
    // 默认选上一版（第 2 版），和当前比
    expect(await screen.findByText('history.compare{"version":2,"current":3}')).toBeTruthy();
    expect(await screen.findByText('# v1=># v3')).toBeTruthy();  // SKILL.md 的差异
    expect(screen.getByText('=>A')).toBeTruthy();  // a.md 是之后新增的
    expect(screen.getByText('history.byEmployee{"name":"Eve"}', { exact: false })).toBeTruthy();
    expect(screen.getByText('history.byLegacy', { exact: false })).toBeTruthy();

    fireEvent.click(screen.getByText('history.restore'));
    expect(api.post).not.toHaveBeenCalled();  // 先在页面内确认
    expect(screen.getByText('history.confirm{"version":2,"next":4,"current":3}')).toBeTruthy();
    fireEvent.click(screen.getByText('history.restoreConfirm'));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/skills/sk1/versions/2/restore', { expected_version: 3 }));
  });
});
