// @vitest-environment jsdom
// 个人模式设置「通用」里的「个人资料」：用真的 zh-CN 文案渲染，不露出原始 key。
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import i18n from '@/i18n';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() }));

vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'awb:bob', name: 'Bob' } }) }));

import { TeamProfileFields } from '../pages/settings/TeamProfileFields';

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN');
  api.get.mockResolvedValue({ id: 'u-bob', username: 'bob', display_name: 'Bob', profile_description: '', timezone: '' });
});

afterEach(async () => {
  cleanup();
  api.get.mockReset();
  await i18n.changeLanguage('en');
});

describe('个人资料区的文案（zh-CN）', () => {
  it('标题、「关于你」「时区」都是中文，不出现原始文案 key', async () => {
    const { container } = render(<TeamProfileFields />);
    expect(await screen.findByRole('heading', { level: 2, name: '个人资料' })).toBeTruthy();
    expect(screen.getByText('关于你')).toBeTruthy();
    expect(screen.getByText('时区')).toBeTruthy();
    const text = container.textContent ?? '';
    expect(text).not.toContain('settings.teamProfile.');
    expect(text).not.toContain('settings.groups.');
  });
});
