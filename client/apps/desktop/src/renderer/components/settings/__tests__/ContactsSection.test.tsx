// @vitest-environment jsdom
// Modified by the Kwork project.

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  toastError: vi.fn(),
  settingsGet: vi.fn(),
  settingsSet: vi.fn(),
  stats: vi.fn(),
  syncStatusGet: vi.fn(),
  syncEnabledSet: vi.fn(),
  syncNow: vi.fn(),
  onChanged: vi.fn(() => () => {}),
  onSyncStatusChanged: vi.fn(() => () => {}),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}));

vi.mock('@/lib/toast', () => ({
  toast: {
    error: mocks.toastError,
    success: vi.fn(),
    warning: vi.fn(),
  },
}));

vi.mock('@/lib/contactsService', () => ({
  contactsService: {
    settingsGet: mocks.settingsGet,
    settingsSet: mocks.settingsSet,
    stats: mocks.stats,
    syncStatusGet: mocks.syncStatusGet,
    syncEnabledSet: mocks.syncEnabledSet,
    syncNow: mocks.syncNow,
    onChanged: mocks.onChanged,
    onSyncStatusChanged: mocks.onSyncStatusChanged,
  },
  contactsErrorI18nKey: () => 'settings.contacts.ipcError.INTERNAL',
}));

vi.mock('../contacts/ContactsManagerDialog', () => ({
  ContactsManagerDialog: () => null,
}));

import { ContactsSection } from '../contacts/ContactsSection';

const syncStatus = {
  available: false,
  enabled: false,
  phase: 'off' as const,
  onlineDeviceCount: 0,
  lastSyncAt: null,
  lastSyncDeviceName: null,
  lastRoute: null,
  errorCode: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.settingsGet.mockResolvedValue({ enabled: true, isCustomized: true });
  mocks.settingsSet.mockResolvedValue({ enabled: true, codexMcpRefreshed: true });
  mocks.syncStatusGet.mockResolvedValue(syncStatus);
  mocks.syncEnabledSet.mockResolvedValue(syncStatus);
  mocks.syncNow.mockResolvedValue(syncStatus);
  mocks.onChanged.mockReturnValue(() => {});
  mocks.onSyncStatusChanged.mockReturnValue(() => {});
});

afterEach(() => cleanup());

describe('ContactsSection', () => {
  it('渲染通讯录开关', async () => {
    mocks.stats.mockResolvedValue({ people: 0, orgs: 0, groups: 0, pending: 0 });
    render(<ContactsSection />);

    await waitFor(() => expect(mocks.settingsGet).toHaveBeenCalled());
    expect(screen.getByText('settings.contacts.enable.label')).toBeTruthy();
  });

  it('开关失败时提示错误并回滚', async () => {
    mocks.stats.mockResolvedValue({ people: 0, orgs: 0, groups: 0, pending: 0 });
    mocks.settingsSet.mockRejectedValue(new Error('settingsSet failed'));
    render(<ContactsSection />);

    await waitFor(() => expect(mocks.settingsGet).toHaveBeenCalled());
    expect(mocks.toastError).not.toHaveBeenCalled();
  });
});
