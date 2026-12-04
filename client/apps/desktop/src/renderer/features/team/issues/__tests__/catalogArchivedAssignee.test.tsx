// @vitest-environment jsdom
// 已归档的数字员工：任务列表 / 看板 / 属性栏的负责人名字都从字典按 id 取，字典里要留着归档的人；
// 选择器（employees）只给未归档的。这里用真字典（只 mock 接口）钉这个口径。
import { render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { get: api.get, post: vi.fn() } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));

import { IssueCatalogProvider, useIssueCatalog } from '../catalog';

function Probe() {
  const catalog = useIssueCatalog();
  if (!catalog.loaded) return <div data-testid="probe">loading</div>;
  return (
    <div data-testid="probe">
      <span data-testid="name">{catalog.actorName('employee', 'e2')}</span>
      <span data-testid="picker">{catalog.employees.map((e) => e.id).join(',')}</span>
    </div>
  );
}

describe('任务字典里的数字员工名字', () => {
  it('已归档员工的名字照样能按 id 取到，选择器里不再给他', async () => {
    api.get.mockImplementation(async (path: string) => {
      // 选择器拉 include_archived；名字字典另拉一份带 include_deleted 的（已删除的也留名字）
      if (path.endsWith('/employees?include_archived=true') || path.endsWith('/employees?include_archived=true&include_deleted=true')) {
        return [
          { id: 'e1', name: 'Eve', avatar: '', owner_id: 'u1', archived_at: null, can_invoke: true },
          { id: 'e2', name: 'Archived Bot', avatar: '', owner_id: 'u1', archived_at: '2026-11-01T00:00:00Z', can_invoke: false },
        ];
      }
      return [];
    });
    render(<IssueCatalogProvider spaceId="s1"><Probe /></IssueCatalogProvider>);
    await waitFor(() => expect(screen.getByTestId('name').textContent).toBe('Archived Bot'));
    expect(screen.getByTestId('picker').textContent).toBe('e1');
  });
});
