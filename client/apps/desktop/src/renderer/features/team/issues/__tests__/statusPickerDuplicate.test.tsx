// @vitest-environment jsdom
// 状态选择器底部的「标为重复…」入口：点了关掉菜单、交给调用方开标记弹窗；已是重复时改叫「更改原任务…」。
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
const STATUSES = [
  { id: '1', key: 'todo', name: 'Todo', category: 'unstarted', color: '#999', position: 1, is_system: true, archived_at: null },
];
vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
    spaceId: 's1',
    statuses: STATUSES,
    labels: [],
    properties: [],
    members: [],
    employees: [],
    squads: [],
    projects: [],
    loaded: true,
    me: null,
    refresh: () => {},
    status: (k: string) => STATUSES.find((s) => s.key === k),
    actorName: () => '',
    actorAvatar: () => undefined,
  }),
}));
vi.mock('../../workflows/useIssueStatuses', () => ({
  useIssueStatuses: () => ({ loaded: true, statuses: STATUSES, workflow: null, handlerLabel: () => '', handlerLabelFor: () => '' }),
}));

import { StatusPicker } from '../pickers';

afterEach(cleanup);

describe('状态选择器底部的「标为重复」', () => {
  it('点「标为重复…」交给调用方并收起菜单；已是重复时写「更改原任务…」', async () => {
    const onMarkDuplicate = vi.fn();
    const { rerender } = render(
      <StatusPicker value="todo" onChange={() => {}} onMarkDuplicate={onMarkDuplicate} trigger={<button type="button">status-trigger</button>} />,
    );
    fireEvent.click(screen.getByText('status-trigger'));
    fireEvent.click(await screen.findByRole('button', { name: 'relations.markDuplicate' }));
    await waitFor(() => expect(onMarkDuplicate).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button', { name: 'relations.markDuplicate' })).toBeNull();

    rerender(
      <StatusPicker value="todo" onChange={() => {}} onMarkDuplicate={onMarkDuplicate} isDuplicate trigger={<button type="button">status-trigger</button>} />,
    );
    fireEvent.click(screen.getByText('status-trigger'));
    expect(await screen.findByRole('button', { name: 'relations.changeOriginal' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'relations.markDuplicate' })).toBeNull();
  });
});
