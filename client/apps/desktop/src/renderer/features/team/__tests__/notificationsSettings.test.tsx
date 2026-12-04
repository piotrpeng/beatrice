// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';

const api = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));

vi.mock('react-i18next', async (orig) => ({
  ...(await orig<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));
vi.mock('../nav', () => ({ useTeamSpaceId: () => 's1' }));

import { NotificationsSettings } from '../pages/settings/NotificationsSettings';
import { teamQueryClient } from '../query/client';

beforeEach(() => {
  Element.prototype.scrollIntoView ??= () => {};
  teamQueryClient.clear();
  api.get.mockReset();
  api.put.mockReset();
  api.put.mockResolvedValue({});
});
afterEach(cleanup);

describe('设置·通知', () => {
  it('取不到设置时显示失败态、开关禁用，不拿空设置当全开', async () => {
    api.get.mockRejectedValue(new Error('boom'));
    render(<MemoryRouter><NotificationsSettings /></MemoryRouter>);
    await screen.findByRole('button', { name: 'state.retry' }, { timeout: 4000 });
    expect(screen.getByRole('switch', { name: 'settings.groups.comments.label' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('combobox', { name: 'settings.others_issues.label' })).toHaveProperty('disabled', true);
    expect(api.put).not.toHaveBeenCalled();
  });

  it('切换一项时保留已有的其他静音项（PUT 是整份覆盖）', async () => {
    api.get.mockResolvedValue({ preferences: { mentions: 'muted' } });
    render(<MemoryRouter><NotificationsSettings /></MemoryRouter>);
    const comments = await screen.findByRole('switch', { name: 'settings.groups.comments.label' });
    await waitFor(() => expect(comments).toHaveProperty('disabled', false));
    fireEvent.click(comments);
    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith('/team/v1/spaces/s1/notification-preferences', {
        preferences: { mentions: 'muted', comments: 'muted' },
      }),
    );
  });

  it('默认接收关键更新并启用自动归档，可以分别调整', async () => {
    api.get.mockResolvedValue({ preferences: {} });
    render(<MemoryRouter><NotificationsSettings /></MemoryRouter>);
    const tier = await screen.findByRole('combobox', { name: 'settings.others_issues.label' });
    const auto = screen.getByRole('switch', { name: 'settings.leaving.auto_archive' });
    await waitFor(() => expect(tier).toHaveProperty('disabled', false));
    expect(tier.textContent).toBe('settings.others_issues.key_updates');
    expect(auto.getAttribute('aria-checked')).toBe('true');
    fireEvent.keyDown(tier, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('option', { name: 'settings.others_issues.all' }));
    await waitFor(() => expect(tier.textContent).toBe('settings.others_issues.all'));
    fireEvent.click(auto);
    await waitFor(() => expect(api.put).toHaveBeenLastCalledWith('/team/v1/spaces/s1/notification-preferences', {
      preferences: { others_issues: 'all', auto_archive_completed: 'muted' },
    }));
    fireEvent.keyDown(tier, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('option', { name: 'settings.others_issues.key_updates' }));
    await waitFor(() => expect(api.put).toHaveBeenLastCalledWith('/team/v1/spaces/s1/notification-preferences', {
      preferences: { auto_archive_completed: 'muted' },
    }));
  });
});
