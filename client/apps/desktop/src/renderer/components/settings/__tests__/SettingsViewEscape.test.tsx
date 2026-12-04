/**
 * 设置页 Esc 的页面级接线（#5845）：无人认领的 Esc 退出设置；帮助面板先关，
 * 再按一次才退出设置。各分区内容与本测试无关，统一替换为空壳。
 * @vitest-environment jsdom
 */
// Modified by the Kwork project.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { HashRouter, MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DiffPanelShell } from '@/components/diff-panel/DiffPanelShell';
import { TeamApiError } from '@/features/team/api';
import { teamQueryClient } from '@/features/team/query/client';
import { spaceListOptions } from '@/features/team/query/queries';
import { SettingsView } from '../SettingsView';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  // 设置页带着团队空间那一块的模块，间接加载了 i18n 初始化
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ mode: 'local', dataOwnerId: null, user: null }),
}));
vi.mock('@/lib/useCindyVersions', () => ({
  useCindyVersions: () => ({ state: 'idle' }),
}));

const { Stub } = vi.hoisted(() => ({ Stub: () => null }));
vi.mock('../UserProfileCard', () => ({ UserProfileCard: Stub }));
vi.mock('../VoiceInputSection', () => ({ VoiceInputSection: Stub }));
vi.mock('../AppearanceSection', () => ({ AppearanceSection: Stub }));
vi.mock('../SubagentModelSection', () => ({ SubagentModelSection: Stub }));
vi.mock('../AuxiliaryModelSection', () => ({ AuxiliaryModelSection: Stub }));
vi.mock('../VisionBridgeSection', () => ({ VisionBridgeSection: Stub }));
vi.mock('../ProvidersSection', () => ({ ProvidersSection: Stub }));
vi.mock('../McpServersSection', () => ({ McpServersSection: Stub }));
vi.mock('../RemoteControlSection', () => ({ RemoteControlSection: Stub }));
vi.mock('@/features/device-link/SharedTaskDialog', () => ({ SharedTaskDialog: Stub }));
vi.mock('../NotificationSection', () => ({ NotificationSection: Stub }));
vi.mock('../WindowBehaviorSection', () => ({
  WindowBehaviorSection: Stub,
  showsWindowBehaviorSection: () => false,
}));
vi.mock('../AwbModelCatalogSection', () => ({ AwbModelCatalogSection: Stub }));
vi.mock('../ComposerSendShortcutSection', () => ({ ComposerSendShortcutSection: Stub }));
vi.mock('../SoloTaskPreferencesSection', () => ({ SoloTaskPreferencesSection: Stub }));
vi.mock('../KeyboardShortcutsSection', () => ({ KeyboardShortcutsSection: Stub }));
vi.mock('../AgentIslandSection', () => ({ AgentIslandSection: Stub }));
vi.mock('../LanguageSection', () => ({ LanguageSection: Stub }));
vi.mock('../LogoutSection', () => ({ LogoutSection: Stub }));
vi.mock('../AboutSection', () => ({ AboutSection: Stub }));
vi.mock('../WorktreeRecycleCard', () => ({ WorktreeRecycleCard: Stub }));
vi.mock('../StorageManagementCard', () => ({ StorageManagementCard: Stub }));
vi.mock('../UserPromptSection', () => ({ UserPromptSection: Stub }));
vi.mock('../MemorySection', () => ({ MemorySection: Stub }));
vi.mock('../CompactionSection', () => ({ CompactionSection: Stub }));
vi.mock('../TerminalShellSection', () => ({ TerminalShellSection: Stub }));
vi.mock('../LinkOpenSection', () => ({ LinkOpenSection: Stub }));
vi.mock('../StreamFadeSection', () => ({ StreamFadeSection: Stub }));
vi.mock('../TipsSection', () => ({ TipsSection: Stub }));
vi.mock('../ExperimentalSection', () => ({ ExperimentalSection: Stub }));
vi.mock('../GitSafetySection', () => ({ GitSafetySection: Stub }));
vi.mock('../SessionImportSection', () => ({ SessionImportSection: Stub }));
vi.mock('../AgentResourceSection', () => ({ AgentResourceSection: Stub }));
vi.mock('../CollaborationSection', () => ({ CollaborationSection: Stub }));
// This page-level test isolates section contents and exercises only Escape routing.
vi.mock('../BuiltinToolsSection', () => ({ BuiltinToolsSection: Stub }));
vi.mock('../contacts/ContactsSection', () => ({ ContactsSection: Stub }));
vi.mock('../ComputerUseSection', () => ({ ComputerUseSection: Stub }));
vi.mock('../CindyMakeSection', () => ({ CindyMakeSection: Stub }));
vi.mock('../SettingsCatalogPanel', () => ({ SettingsCatalogPanel: Stub }));
vi.mock('@/features/team/pages/settings/MembersSettings', () => ({ MembersSettings: Stub }));
vi.mock('@/features/billing/BillingPage', () => ({ BillingSettingsSection: Stub }));
vi.mock('@/features/bots/BotsGlobalSettingsSection', () => ({ BotsGlobalSettingsSection: Stub }));
vi.mock('../usage/UsageHistorySection', () => ({ UsageHistorySection: Stub }));
vi.mock('../SettingsSidebarNav', () => ({
  SettingsSidebarNav: Stub,
  NAV_ITEM_CLASS: '',
  NAV_ITEM_ACTIVE_CLASS: '',
  NAV_ITEM_IDLE_CLASS: '',
}));
vi.mock('../ImBotSection', () => ({
  ImBotSection: Stub,
  isImBotSettingsGroup: (value: unknown) => value === 'cindy' || value === 'personal',
}));
vi.mock('../HelpSection', () => ({
  HelpSection: ({ onAskHelp }: { onAskHelp: () => void }) => (
    <button type="button" onClick={onAskHelp}>
      Ask help
    </button>
  ),
}));
// 帮助面板保留真实的 DiffPanelShell：它自己在 window 上处理 Esc，正是要验证的另一位 owner。
vi.mock('../HelpAssistantPanel', () => ({
  HelpAssistantPanel: ({ open, onClose }: { open: boolean; onClose: () => void }) => (
    <DiffPanelShell open={open} onClose={onClose} ariaLabel="Help assistant" title="Help">
      <p>Help thread</p>
    </DiffPanelShell>
  ),
}));

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname + location.search}</output>;
}

function renderSettings(entry: string) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/settings" element={<SettingsView />} />
        <Route path="/" element={<p>Home</p>} />
      </Routes>
      <LocationProbe />
    </MemoryRouter>,
  );
}

function pressEscape() {
  act(() => {
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
  });
}

const location = () => screen.getByTestId('location').textContent;

beforeEach(() => {
  vi.stubGlobal('electronAPI', { platform: 'darwin', appVersion: '1.0.0' });
  // jsdom 没有元素滚动；设置页切分区时会把内容列滚回顶部。
  Element.prototype.scrollTo = () => {};
});

afterEach(() => {
  vi.unstubAllGlobals();
  teamQueryClient.clear();
});

describe('SettingsView Escape', () => {
  it('leaves Settings on an unclaimed Escape, like the Back button', () => {
    renderSettings('/settings');

    pressEscape();
    expect(location()).toBe('/');
    expect(screen.getByText('Home')).toBeTruthy();
  });

  it('closes the Help panel before leaving Settings', () => {
    renderSettings('/settings?tab=help');
    fireEvent.click(screen.getByRole('button', { name: 'Ask help' }));
    expect(
      screen.getByRole('complementary', { name: 'Help assistant' }).getAttribute('aria-hidden'),
    ).not.toBe('true');

    pressEscape();
    expect(location()).toBe('/settings?tab=help');

    pressEscape();
    expect(location()).toBe('/');
  });
});

it('clears the team parameters on cold opening settings for a deleted workspace', async () => {
  const request = vi.fn((_method: string, path: string) => {
    if (path === '/team/v1/spaces/tsp_deleted') {
      return Promise.reject(new TeamApiError('Team space not found', 'team_space_not_found', 404));
    }
    return Promise.resolve([]);
  });
  vi.stubGlobal('electronAPI', { platform: 'darwin', appVersion: '1.0.0', team: { request } });
  teamQueryClient.clear();
  const originalHash = window.location.hash;
  window.location.hash = '/settings?space=tsp_deleted&team=members';
  const view = render(
    <HashRouter>
      <Routes>
        <Route path="/settings" element={<SettingsView />} />
      </Routes>
    </HashRouter>,
  );
  try {
    await waitFor(() => expect(window.location.hash).toBe('#/settings'));
    expect(request).toHaveBeenCalledWith('GET', '/team/v1/spaces/tsp_deleted', undefined);
  } finally {
    view.unmount();
    window.location.hash = originalHash;
    teamQueryClient.clear();
  }
});

it('keeps the settings link for a valid workspace missing from the cached workspace list', async () => {
  teamQueryClient.setQueryData(spaceListOptions().queryKey, []);
  const request = vi.fn((_method: string, path: string) => Promise.resolve(
    path === '/team/v1/spaces/tsp_live' ? { id: 'tsp_live', name: 'Live space', role: 'owner' } : [],
  ));
  vi.stubGlobal('electronAPI', { platform: 'darwin', appVersion: '1.0.0', team: { request } });
  const url = '/settings?space=tsp_live&team=members';
  renderSettings(url);

  await waitFor(() => expect(document.querySelector('[data-team-settings-nav] [aria-current="page"]')).toBeTruthy());
  expect(location()).toBe(url);
});
