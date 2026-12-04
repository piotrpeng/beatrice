// @vitest-environment jsdom
// 团队设置 → 属性：管理员能新建「多行文本」「多个链接」属性（不带选项），建完列表里类型列对上。
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { teamQueryClient } from '../../../query/client';
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'awb:alice' } }) }));
vi.mock('../../../useTeamMe', () => ({ useTeamMe: () => ({ id: 'u-alice', username: 'alice', display_name: 'alice' }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: vi.fn(async () => true) }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('../../../nav', () => ({ useTeamSpaceId: () => 's1' }));
vi.mock('../../../api', async (orig) => ({ ...(await orig<typeof import('../../../api')>()), teamApi: api }));

import { PropertiesSettings } from '../PropertiesSettings';

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const SPACE = { id: 's1', name: 'Chip', slug: 'chip', description: '', context: '', icon: '', issue_prefix: 'CHIP', settings: {} };
const member = { space_id: 's1', user_id: 'u-alice', username: 'alice', display_name: 'ALICE', role: 'admin', kind: 'human', created_at: '2026-10-01T00:00:00Z' };

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  Element.prototype.scrollIntoView ??= () => {};
  teamQueryClient.clear();
  api.get.mockReset();
  api.post.mockReset();
  api.post.mockResolvedValue({});
  let created: { name: string; type: string }[] = [];
  api.get.mockImplementation(async (path: string) => {
    if (path === '/team/v1/spaces/s1') return { ...SPACE, role: 'admin' };
    if (path === '/team/v1/spaces/s1/members') return [member];
    if (path === '/team/v1/spaces/s1/properties?include_archived=true') {
      return created.map((p, i) => ({ id: `p${i}`, space_id: 's1', name: p.name, type: p.type, description: '', position: i, archived_at: null, config: {} }));
    }
    throw new Error(`unexpected ${path}`);
  });
  api.post.mockImplementation(async (path: string, body: { name: string; type: string }) => {
    if (path === '/team/v1/spaces/s1/properties') created = [...created, { name: body.name, type: body.type }];
    return {};
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function createProperty(name: string, optionLabel: string) {
  fireEvent.click(await screen.findByRole('button', { name: 'properties.new' }));
  fireEvent.change(await screen.findByLabelText('properties.name'), { target: { value: name } });
  fireEvent.keyDown(screen.getByRole('combobox', { name: 'properties.type' }), { key: 'ArrowDown', code: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('option', { name: optionLabel }));
  fireEvent.click(screen.getByRole('button', { name: 'properties.create' }));
}

describe('PropertiesSettings: multi-line text and multi-link types', () => {
  it('creates a 多行文本 property with no options and shows the type in its row', async () => {
    render(<PropertiesSettings />);
    await createProperty('acc-备注', 'properties.types.multi_text');
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/properties', { name: 'acc-备注', description: '', type: 'multi_text' }));
    const row = await screen.findByRole('row', { name: /acc-备注/ });
    expect(row.textContent).toContain('properties.types.multi_text');
  });

  it('creates a 多个链接 property with no options and shows the type in its row', async () => {
    render(<PropertiesSettings />);
    await createProperty('acc-链接', 'properties.types.multi_url');
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/properties', { name: 'acc-链接', description: '', type: 'multi_url' }));
    const row = await screen.findByRole('row', { name: /acc-链接/ });
    expect(row.textContent).toContain('properties.types.multi_url');
  });
});
