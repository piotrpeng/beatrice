// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => (o?.names ? `${k}:${o.names}` : k) }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
const spaceState = vi.hoisted(() => ({ value: null as unknown }));
vi.mock('../spaces/useSpace', () => ({ useSpace: () => spaceState.value }));
// 各分区内容不在这里测，换成占位
vi.mock('../pages/settings/CodeSettings', () => ({ CodeSettings: () => null }));
vi.mock('../pages/settings/GeneralSettings', () => ({
  GeneralSettings: () => <div data-settings-anchor="name">name row</div>,
}));
vi.mock('../pages/settings/LabelsSettings', () => ({ LabelsSettings: () => null }));
vi.mock('../pages/settings/McpSettings', () => ({ McpSettings: () => null }));
vi.mock('../pages/settings/MembersSettings', () => ({ MembersSettings: () => null }));
vi.mock('../pages/settings/NotificationsSettings', () => ({ NotificationsSettings: () => null }));
vi.mock('../pages/settings/PreferencesSettings', () => ({ PreferencesSettings: () => null }));
vi.mock('../pages/settings/PropertiesSettings', () => ({ PropertiesSettings: () => null }));
vi.mock('../pages/settings/QuickActionsSettings', () => ({ QuickActionsSettings: () => null }));
vi.mock('../pages/settings/TemplatesSettings', () => ({ TemplatesSettings: () => null }));
vi.mock('../pages/settings/WakeupsSettings', () => ({ WakeupsSettings: () => null }));
vi.mock('../pages/settings/WorkflowsSettings', () => ({ WorkflowsSettings: () => null }));

import { teamSettingsPath, useSettingsPath, useTeamSpaceId, TeamSpaceIdContext } from '../nav';
import { buildSettingsDocs } from '../pages/settings/searchIndex';
import { resolveTeamSettingsTab, TeamSettingsNav, TeamSettingsPanel } from '../pages/settings/TeamSettingsSection';

const spaceOf = (role: string) => ({
  space: { id: 's1', name: 'Acme', icon: '', role },
  members: [
    { user_id: 'u1', role: 'owner', display_name: 'Alice', username: 'alice' },
    { user_id: 'u2', role: 'admin', display_name: '', username: 'bob' },
    { user_id: 'u3', role: 'member', display_name: 'Carol', username: 'carol' },
  ],
  myId: 'u1',
  error: null,
  refresh: () => {},
});

beforeEach(() => {
  spaceState.value = spaceOf('owner');
  Element.prototype.scrollIntoView ??= () => {};
});

afterEach(() => {
  cleanup();
});

describe('团队空间设置的地址', () => {
  it('评论和对话的设置搜索结果指向偏好设置中的各自位置', () => {
    const docs = buildSettingsDocs((key) => key, ['preferences']);
    expect(docs.slice(1).map(({ tab, anchor, label }) => [tab, anchor, label])).toEqual(expect.arrayContaining([
      ['preferences', 'sticky-comment-bar', 'teamIssues:prefs.sticky'],
      ['preferences', 'running-employee-reply', 'teamIssues:prefs.runningReply.title'],
      ['preferences', 'floating-chat', 'teamChat:floating.setting'],
    ]));
    expect(resolveTeamSettingsTab('comments')).toBe('general');
  });

  it('设置页带 space / team；分区自己的参数接在后面；认不出的分区落到第一个', () => {
    expect(teamSettingsPath('s1')).toBe('/settings?space=s1&team=general');
    expect(teamSettingsPath('s1', 'workflows', { workflow: 'w 1' })).toBe('/settings?space=s1&team=workflows&workflow=w+1');
    expect(resolveTeamSettingsTab('code')).toBe('code');
    expect(resolveTeamSettingsTab('profile')).toBe('general');
    expect(resolveTeamSettingsTab(null)).toBe('general');
  });

  it('「设置」入口：在团队空间里打开这个空间的设置，其他地方打开应用设置', () => {
    const at = (path: string) => {
      const wrapper = ({ children }: { children: ReactNode }) => (
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="team/:spaceId/*" element={children} />
            <Route path="*" element={children} />
          </Routes>
        </MemoryRouter>
      );
      return renderHook(() => useSettingsPath(), { wrapper }).result.current;
    };
    expect(at('/team/s1/issues')).toBe('/settings?space=s1&team=general');
    expect(at('/cc-agent/new')).toBe('/settings');
  });

  it('设置页里团队空间的分区从上下文拿空间 id（那里的路由没有 :spaceId）', () => {
    const wrapper = ({ children }: { children: ReactNode }) => (
      <MemoryRouter initialEntries={['/settings']}>
        <TeamSpaceIdContext.Provider value="s9">{children}</TeamSpaceIdContext.Provider>
      </MemoryRouter>
    );
    expect(renderHook(() => useTeamSpaceId(), { wrapper }).result.current).toBe('s9');
  });
});

describe('设置页左栏的团队空间那一块', () => {
  const renderNav = (active: string | null, onSelect = vi.fn()) => {
    render(<TeamSettingsNav spaceId="s1" active={active} onSelect={onSelect} />);
    return { block: screen.getByRole('group', { name: 'settings.groups.workspace' }), onSelect };
  };

  it('组头是空间名；小组依次是任务与工作流、个人、连接（没有个人资料）；当前项高亮，点一项交给上层切换', () => {
    const { block, onSelect } = renderNav('code');
    expect(block.firstElementChild!.textContent).toContain('Acme');
    expect(within(block).getAllByRole('group').map((g) => g.getAttribute('aria-label'))).toEqual([
      'settings.groups.issues',
      'settings.groups.personal',
      'settings.groups.connections',
    ]);
    expect(within(block).queryByRole('button', { name: 'settings.profile' })).toBeNull();
    expect(within(block).getByRole('button', { name: 'settings.code' }).getAttribute('aria-current')).toBe('page');
    fireEvent.click(within(block).getByRole('button', { name: 'settings.members' }));
    expect(onSelect).toHaveBeenCalledWith('members');
  });

  it('选的是应用设置时没有高亮项', () => {
    const { block } = renderNav(null);
    expect(block.querySelector('[aria-current="page"]')).toBeNull();
  });

  it('普通成员：只有所有者 / 管理员能改的分区打锁；所有者、管理员和空间还没取到时都没有锁', async () => {
    const lockTip = async (block: HTMLElement, tab: string) => {
      const button = within(block).getByRole('button', { name: `settings.${tab}` });
      fireEvent.focus(button);
      const tip = screen.queryByRole('tooltip') ?? (await screen.findByRole('tooltip', {}, { timeout: 300 }).catch(() => null));
      fireEvent.blur(button);
      return tip?.textContent ?? null;
    };
    spaceState.value = spaceOf('member');
    let { block } = renderNav('general');
    for (const tab of ['general', 'members', 'templates', 'properties', 'code', 'mcp']) expect(await lockTip(block, tab)).toBe('settings.adminOnly');
    for (const tab of ['labels', 'preferences', 'workflows']) expect(await lockTip(block, tab)).toBeNull();
    for (const value of [spaceOf('owner'), spaceOf('admin'), { ...spaceOf('member'), space: null }]) {
      cleanup();
      spaceState.value = value;
      ({ block } = renderNav('general'));
      expect(await lockTip(block, 'general')).toBeNull();
    }
  });
});

describe('团队空间分区的内容', () => {
  it('普通成员打开只有管理员能改的分区有提示卡并列出该找谁，其他分区没有', () => {
    spaceState.value = spaceOf('member');
    render(<TeamSettingsPanel spaceId="s1" tab="general" jump={null} />);
    const note = screen.getByRole('note', { name: 'settings.readOnly.title' });
    expect(note.textContent).toContain('settings.readOnly.contact:Alice' + 'settings.readOnly.separator' + 'bob');
    cleanup();
    render(<TeamSettingsPanel spaceId="s1" tab="labels" jump={null} />);
    expect(screen.queryByRole('note')).toBeNull();
    expect(screen.getByRole('heading', { level: 2, name: 'settings.labels' })).toBeTruthy();
  });

  it('搜索选中的设置行滚进视野并闪一下，1.6 秒后消失', async () => {
    vi.useFakeTimers();
    try {
      render(<TeamSettingsPanel spaceId="s1" tab="general" jump={{ anchor: 'name', n: 1 }} />);
      const row = document.querySelector('[data-settings-anchor="name"]')!;
      expect(row.getAttribute('data-flash')).toBe('true');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1700);
      });
      expect(row.getAttribute('data-flash')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
