/**
 * AWB 产品模式下设置页的隐藏清单（docs/guides/AWB-隐藏清单.md「设置页」）：隐藏的 tab 不进 tab 列表、
 * 旧深链落到可见的页，隐藏的分区不渲染。各分区内容用带 testid 的壳替换，只验 SettingsView 的门禁接线。
 * @vitest-environment jsdom
 */
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SettingsView } from '../SettingsView';

const probe = vi.hoisted(() => ({ tabIds: [] as string[] }));
const mark = vi.hoisted(() => (id: string) => () => <div data-testid={id} />);

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ mode: 'local', dataOwnerId: null, user: null }),
}));
vi.mock('@/lib/useCindyVersions', () => ({ useCindyVersions: () => ({ state: 'idle' }) }));

vi.mock('../UserProfileCard', () => ({ UserProfileCard: mark('user-profile') }));
vi.mock('../AgentResourceSection', () => ({ AgentResourceSection: mark('agent-resource') }));
vi.mock('../GitSafetySection', () => ({ GitSafetySection: mark('git-safety') }));
vi.mock('../ExperimentalSection', () => ({ ExperimentalSection: mark('experimental') }));
vi.mock('../contacts/ContactsSection', () => ({ ContactsSection: mark('contacts') }));
vi.mock('../TerminalShellSection', () => ({ TerminalShellSection: mark('terminal-shell') }));
vi.mock('../UserPromptSection', () => ({ UserPromptSection: mark('user-prompt') }));
vi.mock('../RemoteControlSection', () => ({ RemoteControlSection: mark('remote-control-body') }));
vi.mock('../BuiltinToolsSection', () => ({ BuiltinToolsSection: mark('builtin-tools-body') }));
vi.mock('../AboutSection', () => ({ AboutSection: mark('about-body') }));
vi.mock('../SettingsSidebarNav', () => ({
  SettingsSidebarNav: ({ tabIds }: { tabIds: string[] }) => {
    probe.tabIds = tabIds;
    return null;
  },
}));

// 其余分区统一替换为空壳：这里只关心 SettingsView 自己的门禁。
vi.mock('../VoiceInputSection', () => ({ VoiceInputSection: () => null }));
vi.mock('../AppearanceSection', () => ({ AppearanceSection: () => null }));
vi.mock('../SubagentModelSection', () => ({ SubagentModelSection: () => null }));
vi.mock('../AuxiliaryModelSection', () => ({ AuxiliaryModelSection: () => null }));
vi.mock('../VisionBridgeSection', () => ({ VisionBridgeSection: () => null }));
vi.mock('../ProvidersSection', () => ({ ProvidersSection: () => null }));
vi.mock('../McpServersSection', () => ({ McpServersSection: () => null }));
vi.mock('../NotificationSection', () => ({ NotificationSection: () => null }));
vi.mock('../AwbModelCatalogSection', () => ({ AwbModelCatalogSection: () => null }));
vi.mock('../ComposerSendShortcutSection', () => ({ ComposerSendShortcutSection: () => null }));
vi.mock('../SoloTaskPreferencesSection', () => ({ SoloTaskPreferencesSection: () => null }));
vi.mock('../KeyboardShortcutsSection', () => ({ KeyboardShortcutsSection: () => null }));
vi.mock('../AgentIslandSection', () => ({ AgentIslandSection: () => null }));
vi.mock('../LanguageSection', () => ({ LanguageSection: () => null }));
vi.mock('../LogoutSection', () => ({ LogoutSection: () => null }));
vi.mock('../WorktreeRecycleCard', () => ({ WorktreeRecycleCard: () => null }));
vi.mock('../StorageManagementCard', () => ({ StorageManagementCard: () => null }));
vi.mock('../MemorySection', () => ({ MemorySection: () => null }));
vi.mock('../CompactionSection', () => ({ CompactionSection: () => null }));
vi.mock('../LinkOpenSection', () => ({ LinkOpenSection: () => null }));
vi.mock('../StreamFadeSection', () => ({ StreamFadeSection: () => null }));
vi.mock('../TipsSection', () => ({ TipsSection: () => null }));
vi.mock('../CollaborationSection', () => ({ CollaborationSection: () => null }));
vi.mock('../SessionImportSection', () => ({ SessionImportSection: () => null }));
vi.mock('../ComputerUseSection', () => ({ ComputerUseSection: () => null }));
vi.mock('../CindyMakeSection', () => ({ CindyMakeSection: () => null }));
vi.mock('../SettingsCatalogPanel', () => ({ SettingsCatalogPanel: () => null }));
vi.mock('../QuotaRetrySection', () => ({ QuotaRetrySection: () => null }));
vi.mock('../TeamProfileFields', () => ({ TeamProfileFields: () => null }));
vi.mock('../DiffPanelShell', () => ({ DiffPanelShell: () => null }));
vi.mock('../ImBotSection', () => ({ ImBotSection: () => null, isImBotSettingsGroup: () => false }));
vi.mock('../HelpSection', () => ({ HelpSection: () => null }));
vi.mock('@/features/device-link/SharedTaskDialog', () => ({ SharedTaskDialog: () => null }));
vi.mock('@/features/billing/BillingPage', () => ({ BillingSettingsSection: () => null }));
vi.mock('@/features/bots/BotsGlobalSettingsSection', () => ({ BotsGlobalSettingsSection: () => null }));
vi.mock('../usage/UsageHistorySection', () => ({ UsageHistorySection: () => null }));
vi.mock('../WindowBehaviorSection', () => ({ WindowBehaviorSection: () => null, showsWindowBehaviorSection: () => false }));
vi.mock('../HelpAssistantPanel', () => ({ HelpAssistantPanel: () => null }));

function renderSettings(entry: string) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/settings" element={<SettingsView />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.stubGlobal('electronAPI', { platform: 'darwin', appVersion: '1.0.0' });
  Element.prototype.scrollTo = () => {};
  probe.tabIds = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('AWB 产品模式的设置页隐藏清单', () => {
  it('tab 列表里没有 IM 机器人、语音输入、用量和计费（云计费面）', () => {
    renderSettings('/settings?tab=general');
    expect(probe.tabIds.length).toBeGreaterThan(0);
    expect(probe.tabIds).not.toContain('im-bot');
    expect(probe.tabIds).not.toContain('voice-input');
    expect(probe.tabIds).not.toContain('billing');
    expect(probe.tabIds).not.toContain('agent-island');
    // 正向对照：可见的 tab 还在
    expect(probe.tabIds).toContain('general');
    expect(probe.tabIds).toContain('usage');
  });

  it('通用页不渲染 Agent 资源占用、Git 安全保存点、实验性功能，但保留用户资料', () => {
    renderSettings('/settings?tab=general');
    expect(screen.getByTestId('user-profile')).toBeTruthy();
    expect(screen.queryByTestId('agent-resource')).toBeNull();
    expect(screen.queryByTestId('git-safety')).toBeNull();
    expect(screen.queryByTestId('experimental')).toBeNull();
  });

  it('个性化页不渲染智能通讯录和默认终端 shell', () => {
    renderSettings('/settings?tab=personalization');
    expect(screen.getByTestId('user-prompt')).toBeTruthy();
    expect(screen.queryByTestId('contacts')).toBeNull();
    expect(screen.queryByTestId('terminal-shell')).toBeNull();
  });

  it('旧深链 ?tab=im-bot 落到远程控制，?tab=billing 落到用量历史', () => {
    const island = renderSettings('/settings?tab=agent-island');
    expect(document.getElementById('settings-panel-agent-island')).toBeNull();
    expect(document.getElementById('settings-panel-general')).not.toBeNull();
    island.unmount();
    const first = renderSettings('/settings?tab=im-bot');
    expect(document.getElementById('settings-panel-im-bot')).toBeNull();
    expect(document.getElementById('settings-panel-remote-control')).not.toBeNull();
    first.unmount();

    renderSettings('/settings?tab=billing');
    expect(document.getElementById('settings-panel-billing')).toBeNull();
    expect(document.getElementById('settings-panel-usage')).not.toBeNull();
  });
});
