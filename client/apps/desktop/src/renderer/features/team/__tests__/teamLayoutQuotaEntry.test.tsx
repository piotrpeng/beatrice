// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { teamQueryClient } from '../query/client';

const { get, put, del } = vi.hoisted(() => ({
  get: vi.fn(),
  del: vi.fn(async () => ({})),
  put: vi.fn(async () => []),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: 'u1', user: null }) }));
vi.mock('@/components/title-bar/MenuButton', () => ({ MenuButton: () => null }));
vi.mock('@/components/title-bar/WindowControls', () => ({ WindowControls: () => null }));
vi.mock('@/components/sidebar/UserInfoSection', () => ({ UserInfoSection: () => null }));
vi.mock('@/components/sidebar/UpdateBanner', () => ({ UpdateBanner: () => null }));
vi.mock('@/components/UpdateNoticeDialog', () => ({ UpdateNoticeDialog: () => null }));
vi.mock('@/hooks/useUpdateNotice', () => ({
  useUpdateNotice: () => ({
    open: false, mode: 'list', releaseNotes: null, allVersions: [], loadVersion: vi.fn(),
    dismiss: vi.fn(), onOpen: vi.fn(), onOpenVersion: vi.fn(),
  }),
}));
vi.mock('@/components/sidebar/SidebarQuotaEntry', () => ({
  SidebarQuotaEntry: () => <div data-testid="sidebar-quota-entry" />,
}));
vi.mock('@/components/sidebar/SortableList', () => ({
  SortableList: ({ items, getId, renderItem }: {
    items: unknown[]; getId: (t: unknown) => string; renderItem: (t: unknown, i: number) => React.ReactNode;
  }) => <div>{items.map((it, i) => <div key={getId(it)}>{renderItem(it, i)}</div>)}</div>,
}));
vi.mock('../issues/catalog', () => ({ SpaceCatalogProvider: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('../issues/CreateIssueDialog', () => ({ CreateIssueDialog: () => null }));
vi.mock('@/hooks/useTheme', () => ({ useTheme: () => ({ theme: 'system', setTheme: () => {} }) }));
vi.mock('../TeamDeepLinkHost', () => ({ TeamDeepLinkHost: () => null }));
vi.mock('../spaces/shareLinkJoin', () => ({ usePasteShareLink: () => vi.fn(async () => undefined) }));
vi.mock('../api', () => ({ teamApi: { get, put, del } }));
vi.mock('../events', () => ({ useTeamEvents: () => {} }));

import { TeamLayout } from '../TeamLayout';

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function Where() {
  return <div data-testid="where">{useLocation().pathname}</div>;
}

beforeEach(() => {
  teamQueryClient.clear();
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  Element.prototype.scrollIntoView ??= () => {};
  localStorage.clear();
  get.mockReset();
  // 任何接口都回空：这里只看 TeamLayout 的壳里有没有挂额度入口
  get.mockImplementation(async (path: string) =>
    path === '/team/v1/spaces' ? [{ id: 's1', name: 'Chip', slug: 'chip', role: 'owner', issue_prefix: 'CHIP' }] : [],
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('TeamLayout 的底部快捷栏', () => {
  it('宽窗口任务页把额度和快捷对话挂在同一条底栏', async () => {
    render(
      <MemoryRouter initialEntries={['/team/s1/issues']}>
        <Routes>
          <Route path="/team/:spaceId" element={<TeamLayout />}>
            <Route path="*" element={<Where />} />
          </Route>
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByTestId('where')).toBeTruthy());
    const footer = screen.getByTestId('quick-chat-bar');
    expect(footer.contains(screen.getByTestId('sidebar-quota-entry'))).toBe(true);
    expect(footer.contains(screen.getByRole('button', { name: 'quickChat.ask' }))).toBe(true);
    expect(screen.queryByRole('button', { name: 'quickChat.recent' })).toBeNull();
    expect(document.querySelector('[data-floating-chat="fab"]')).toBeNull();
  });
});
