// @vitest-environment jsdom
// 设置 → 工具 → 外部 MCP：新增一个远程 MCP，保存后列表里出现，切走再回来仍在（对应桌面 D-21）。
// 存到哪儿、能不能被调用由 lab 覆盖；这里只看列表与弹窗的交互。
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CustomMcpConfig } from '@/../shared/customMcp';

const store = vi.hoisted(() => ({ servers: [] as CustomMcpConfig[] }));
const api = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: vi.fn(async () => true) }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/customMcpServers', () => ({
  listCustomMcpServers: api.list,
  createCustomMcpServer: api.create,
  updateCustomMcpServer: vi.fn(),
  deleteCustomMcpServer: vi.fn(),
  readCustomMcpToken: vi.fn(async () => null),
}));

import { McpServersSection } from '../McpServersSection';

beforeEach(() => {
  store.servers = [];
  api.list.mockReset();
  api.create.mockReset();
  api.list.mockImplementation(async () => store.servers.map((s) => ({ ...s })));
  api.create.mockImplementation(async (config: CustomMcpConfig) => {
    store.servers = [...store.servers, config];
    return { codexMcpRefreshed: true };
  });
  (window as unknown as { electronAPI: unknown }).electronAPI = { maker: { onMcpChanged: () => () => {} } };
});
afterEach(cleanup);

describe('settings MCP list', () => {
  it('新增远程 MCP 保存后列表里出现这一行；切走再回来仍在', async () => {
    const view = render(<McpServersSection />);
    fireEvent.click(await screen.findByText('settings.mcp.addCustom.title'));

    fireEvent.change(screen.getByLabelText('settings.mcp.fields.name'), { target: { value: 'acc-mcp' } });
    fireEvent.change(screen.getByLabelText('settings.mcp.fields.url'), { target: { value: 'http://127.0.0.1:9/acc-mcp' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.mcp.save' }));

    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1));
    expect(api.create.mock.calls[0][0]).toMatchObject({ name: 'acc-mcp', url: 'http://127.0.0.1:9/acc-mcp' });
    expect(await screen.findByText('acc-mcp')).toBeTruthy();
    expect(screen.getByText('http://127.0.0.1:9/acc-mcp')).toBeTruthy();

    // 切走再回来：列表重新拉取，还是这一行
    view.unmount();
    render(<McpServersSection />);
    expect(await screen.findByText('acc-mcp')).toBeTruthy();
  });
});
