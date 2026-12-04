// @vitest-environment jsdom
// 项目详情页的项目描述（对应桌面 D-1411）：整页上没有「编辑 / 保存」等按钮，描述区是常驻编辑器，内容重新进页还在。
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { teamQueryClient } from '../../query/client';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
}));
vi.mock('../../api', async (orig) => ({ ...(await orig<typeof import('../../api')>()), teamApi: api }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => ({ confirm: vi.fn(async () => true) }) }));
vi.mock('../../issues/IssuesView', () => ({ IssuesView: () => <div data-testid="issues-view" /> }));

import '../../comments/CommentEditor';
import { SpaceCatalogProvider } from '../../issues/catalog';
import { ProjectDetailPage } from '../ProjectDetailPage';

const PROJECT = {
  id: 'p1', space_id: 's1', title: 'Tapeout', description: '## 目标\n\n- 旧约定', icon: '🚀', status: 'in_progress', priority: 'high',
  lead_type: 'employee', lead_id: 'e1', start_date: null, due_date: null, created_at: '2026-10-01T00:00:00Z',
  issue_count: 0, cancelled_count: 0, done_count: 0, resource_count: 0,
};

function respond() {
  const routes: Record<string, unknown> = {
    '/team/v1/spaces/s1': { id: 's1', role: 'member' },
    '/team/v1/spaces/s1/members': [{ user_id: 'u1', display_name: 'Alice', kind: 'human' }],
    '/team/v1/spaces/s1/employees?include_archived=true': [{ id: 'e1', name: 'Eve' }],
    '/team/v1/spaces/s1/employees': [{ id: 'e1', name: 'Eve' }],
    '/team/v1/spaces/s1/pins': [],
    '/team/v1/spaces/s1/projects': [PROJECT],
    '/team/v1/projects/p1': PROJECT,
    '/team/v1/projects/p1/resources': [],
    '/team/v1/spaces/s1/issues?project=p1': { issues: [], total: 0 },
    '/team/v1/spaces/s1/runs?limit=500': [],
  };
  api.get.mockImplementation(async (path: string) => {
    if (path in routes) return routes[path];
    throw new Error(`unexpected ${path}`);
  });
}

beforeEach(() => {
  teamQueryClient.clear();
  localStorage.clear();
  for (const fn of Object.values(api)) fn.mockReset();
  respond();
  const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
  for (const proto of [Range.prototype, Element.prototype] as unknown as Record<string, unknown>[]) {
    proto.getClientRects ??= () => [];
    proto.getBoundingClientRect ??= () => rect;
  }
});
afterEach(cleanup);

describe('ProjectDetailPage description', () => {
  it('整页没有「编辑 / 保存 / 取消 / 编辑描述」按钮；描述是常驻编辑器，标题按 Markdown 显示', async () => {
    render(
      <MemoryRouter initialEntries={['/team/s1/projects/p1']}>
        <Routes>
          <Route path="/team/:spaceId/projects/:projectId" element={<SpaceCatalogProvider><ProjectDetailPage /></SpaceCatalogProvider>} />
        </Routes>
      </MemoryRouter>,
    );
    const editor = await screen.findByLabelText('detail.descriptionPlaceholder');
    expect(editor.getAttribute('role')).toBe('textbox');
    await waitFor(() => expect(editor.querySelector('h2')?.textContent).toBe('目标'));
    for (const name of ['编辑', '保存', '取消', '编辑描述', 'detail.edit', 'detail.save', 'detail.cancel', 'action.edit', 'action.save']) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
  });
});
