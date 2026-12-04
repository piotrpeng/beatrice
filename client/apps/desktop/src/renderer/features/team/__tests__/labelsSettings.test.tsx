// @vitest-environment jsdom
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() }));
const confirm = vi.hoisted(() => vi.fn<(options: ConfirmOptions) => Promise<boolean>>(async () => true));
const labels = vi.hoisted(() => [
  { id: 'l1', name: 'bug', color: '#ef4444', description: '', updated_at: '2026-10-01T00:00:00Z', usage_count: 3 },
  { id: 'l2', name: 'idle', color: '#22c55e', description: '', updated_at: '2026-10-01T00:00:00Z', usage_count: 0 },
]);

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}(${Object.values(o).join(',')})` : k),
    i18n: { language: 'en' },
  }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm }) }));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));
vi.mock('../nav', () => ({ useTeamSpaceId: () => 's1' }));

import type { ConfirmOptions } from '@/components/ui/confirm-dialog-provider';
import { LabelsSettings } from '../pages/settings/LabelsSettings';
import { teamQueryClient } from '../query/client';

beforeEach(() => {
  teamQueryClient.clear();
  api.get.mockImplementation(async (path: string) => (path.includes('resource_type=issue') ? labels : []));
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('设置·标签', () => {
  it('每行显示使用数；删除确认写明会从几个任务上摘掉', async () => {
    render(<MemoryRouter><LabelsSettings /></MemoryRouter>);
    const row = (await screen.findByText('bug')).closest('tr') as HTMLElement;
    expect(within(row).getByText('labels.usageIssue(3)')).toBeTruthy();
    expect(within(screen.getByText('idle').closest('tr') as HTMLElement).getByText('labels.usageIssue(0)')).toBeTruthy();

    fireEvent.pointerDown(within(row).getByRole('button', { name: 'labels.actions(bug)' }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole('menuitem', { name: /labels\.delete/ }));
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(confirm.mock.calls[0][0]).toMatchObject({ description: 'labels.deleteConfirmDesc.issue(3)' });
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/labels/l1'));
  });

  it('新建标签弹窗有取色器，选的色值随创建一起提交', async () => {
    api.post.mockResolvedValue({});
    render(<MemoryRouter><LabelsSettings /></MemoryRouter>);
    await screen.findByText('bug');
    fireEvent.click(screen.getByRole('button', { name: /labels\.new/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('labels.name'), { target: { value: 'acc-x' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'labels.colorCustom' }));
    fireEvent.change(await screen.findByLabelText('labels.colorHex'), { target: { value: '#123ABC' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'labels.create' }));
    await waitFor(() => expect(api.post).toHaveBeenCalled());
    expect(api.post.mock.calls[0][1]).toMatchObject({ name: 'acc-x', color: '#123abc', resource_type: 'issue' });
  });
});
