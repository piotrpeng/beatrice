// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}(${Object.values(o).join(',')})` : k),
    i18n: { language: 'en' },
  }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'awb:bob', name: 'Bob' } }) }));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));

import { localTimezone } from '../autopilots/autopilotData';
import { TeamProfileFields } from '../pages/settings/TeamProfileFields';
import { setPreferredTimezone, systemTimezone, teamTimezone } from '../timezone';
import { dayKeys } from '../usage/model';
import { formatTime } from '../wakeups/model';

afterEach(() => {
  cleanup();
  setPreferredTimezone('');
  vi.clearAllMocks();
});

describe('时区偏好（照 Multica useViewingTimezone）', () => {
  it('没选跟随系统；选了就用于唤醒时间、用量分天和新建自动化的默认时区', () => {
    expect(teamTimezone()).toBe(systemTimezone());
    // 2026-10-27 20:30Z：东京已是 28 日 05:30，洛杉矶还是 27 日 13:30
    const now = new Date('2026-10-27T20:30:00Z');
    setPreferredTimezone('Asia/Tokyo');
    expect(teamTimezone()).toBe('Asia/Tokyo');
    expect(localTimezone()).toBe('Asia/Tokyo');
    expect(dayKeys(2, now)).toEqual(['2026-10-27', '2026-10-28']);
    vi.useFakeTimers({ now });
    try {
      expect(formatTime('2026-10-27T21:00:00Z', 'en-GB')).toBe('06:00');
      setPreferredTimezone('America/Los_Angeles');
      expect(dayKeys(2, now)).toEqual(['2026-10-26', '2026-10-27']);
      expect(formatTime('2026-10-27T21:00:00Z', 'en-GB')).toBe('14:00');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('TeamProfileFields（设置·通用资料卡下面的「关于你」和时区）', () => {
  // 放在最前：useTeamMe 按账号缓存，取成功之后同一账号就一直有资料
  it('取不到 Team 的个人资料时整节不显示', async () => {
    api.get.mockRejectedValue(new Error('offline'));
    const { container } = render(<TeamProfileFields />);
    await waitFor(() => expect(api.get).toHaveBeenCalled());
    expect(container.innerHTML).toBe('');
  });  it('「关于你」失焦保存、超 2000 字不保存；时区选了就存，偏好跟着变', async () => {
    api.get.mockResolvedValue({ id: 'u-bob', username: 'bob', display_name: 'Bob', profile_description: '', timezone: '' });
    api.patch.mockImplementation(async (_p: string, body: Record<string, string>) => ({
      id: 'u-bob', username: 'bob', display_name: 'Bob', profile_description: '', timezone: '', ...body,
    }));
    render(<TeamProfileFields />);
    const box = await screen.findByLabelText('settings.teamProfile.about');
    fireEvent.change(box, { target: { value: 'x'.repeat(2001) } });
    fireEvent.blur(box);
    expect(screen.getByText('settings.teamProfile.tooLong(2000,2001)')).toBeTruthy();
    expect(api.patch).not.toHaveBeenCalled();
    fireEvent.change(box, { target: { value: 'Backend engineer.' } });
    fireEvent.blur(box);
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/me', { profile_description: 'Backend engineer.' }));

    fireEvent.click(screen.getByRole('button', { name: 'settings.teamProfile.timezone' }));
    fireEvent.click(await screen.findByText(/Asia\/Tokyo/));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/me', { timezone: 'Asia/Tokyo' }));
    expect(teamTimezone()).toBe('Asia/Tokyo');
  });



  it('时区改回「跟随系统」：存成空，偏好和新建自动化默认都回到本机时区', async () => {
    api.get.mockResolvedValue({ id: 'u-bob', username: 'bob', display_name: 'Bob', profile_description: 'Backend engineer.', timezone: 'Asia/Tokyo' });
    api.patch.mockImplementation(async (_p: string, body: Record<string, string>) => ({
      id: 'u-bob', username: 'bob', display_name: 'Bob', profile_description: 'Backend engineer.', timezone: '', ...body,
    }));
    render(<TeamProfileFields />);
    fireEvent.click(await screen.findByRole('button', { name: 'settings.teamProfile.timezone' }));
    fireEvent.click(await screen.findByText(/settings\.teamProfile\.timezoneSystem/));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/me', { timezone: '' }));
    expect(teamTimezone()).toBe(systemTimezone());
    expect(localTimezone()).toBe(systemTimezone());
  });
});
