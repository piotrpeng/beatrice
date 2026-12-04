// @vitest-environment jsdom

import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { getAppShortcutDefinition, type AppShortcutId } from '../../../../shared/appShortcuts';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('@/lib/appShortcutStore', () => ({
  getAppShortcutCombos: (id: AppShortcutId) => getAppShortcutDefinition(id).getDefaultCombos('win32'),
  getAppShortcutOverrides: () => ({}),
  getAppShortcutPlatform: () => 'win32',
  subscribeAppShortcuts: () => () => {},
}));
vi.mock('@/hooks/useVoiceInputSettings', () => ({ getVoiceInputSettings: () => ({ shortcut: null }) }));

import { KeyboardShortcutsSection } from '../KeyboardShortcutsSection';

function mount() {
  const setOverride = vi.fn(async () => ({ overrides: {} }));
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { appShortcuts: { setOverride, clearOverride: vi.fn(), resetAll: vi.fn(), setRecording: vi.fn() } },
  });
  render(<KeyboardShortcutsSection />);
  return setOverride;
}

const row = (label: string) => screen.getByText(label).closest('div.flex.items-center') as HTMLElement;

describe('KeyboardShortcutsSection · Team 组', () => {
  afterEach(() => Reflect.deleteProperty(window, 'electronAPI'));

  it('Team 快捷键单独一张卡片，默认组合照 Multica，跳转页默认未设置', () => {
    mount();
    const team = screen.getByRole('group', { name: 'settings.shortcuts.groups.team' });
    expect(within(team).getByText('settings.shortcuts.items.team-search.label')).toBeTruthy();
    expect(within(team).queryByText('settings.shortcuts.items.toggle-sidebar.label')).toBeNull();
    expect(within(row('settings.shortcuts.items.team-search.label')).getByText('Ctrl+K')).toBeTruthy();
    expect(within(row('settings.shortcuts.items.team-toggle-chat.label')).getByText('Ctrl+J')).toBeTruthy();
    expect(within(row('settings.shortcuts.items.team-new-issue.label')).getByText('C')).toBeTruthy();
    expect(within(row('settings.shortcuts.items.team-go-inbox.label')).getByText('settings.shortcuts.none')).toBeTruthy();
  });

  it('Team 里能单键的条目可以录单键，通用条目不行', () => {
    const setOverride = mount();
    fireEvent.click(within(row('settings.shortcuts.items.team-go-inbox.label')).getByTitle('settings.shortcuts.edit'));
    fireEvent.keyDown(window, { key: 'g', code: 'KeyG' });
    expect(setOverride).toHaveBeenCalledWith('team-go-inbox', expect.objectContaining({ code: 'KeyG', ctrl: false }));

    fireEvent.click(within(row('settings.shortcuts.items.toggle-sidebar.label')).getByTitle('settings.shortcuts.edit'));
    fireEvent.keyDown(window, { key: 'g', code: 'KeyG' });
    expect(setOverride).toHaveBeenCalledTimes(1);
    expect(within(row('settings.shortcuts.items.toggle-sidebar.label')).getByText('settings.shortcuts.errors.notBindable')).toBeTruthy();
  });

  it('Team 的新建任务可以改成 N，改绑按的键写进设置', () => {
    const setOverride = mount();
    fireEvent.click(within(row('settings.shortcuts.items.team-new-issue.label')).getByTitle('settings.shortcuts.edit'));
    fireEvent.keyDown(window, { key: 'n', code: 'KeyN' });
    expect(setOverride).toHaveBeenCalledWith('team-new-issue', expect.objectContaining({ code: 'KeyN', ctrl: false }));
  });

  it('Team 条目改绑到通用快捷键占着的组合报冲突', () => {
    const setOverride = mount();
    fireEvent.click(within(row('settings.shortcuts.items.team-go-back.label')).getByTitle('settings.shortcuts.edit'));
    fireEvent.keyDown(window, { key: 'b', code: 'KeyB', ctrlKey: true });
    expect(setOverride).not.toHaveBeenCalled();
    expect(within(row('settings.shortcuts.items.team-go-back.label')).getByText('settings.shortcuts.errors.conflict')).toBeTruthy();
  });
});
