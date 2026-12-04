// @vitest-environment jsdom
// Modified by the Kwork project.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CustomMcpConfig } from '@/../shared/customMcp';

import { McpServerDialog } from '../McpServerDialog';

const api = vi.hoisted(() => ({ create: vi.fn(), update: vi.fn(), read: vi.fn(), error: vi.fn(), success: vi.fn() }));
vi.mock('@/lib/customMcpServers', () => ({
  createCustomMcpServer: api.create,
  updateCustomMcpServer: api.update,
  readCustomMcpToken: api.read,
}));
vi.mock('@/lib/toast', () => ({ toast: { success: api.success, error: api.error } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
const initial = {
  id: 'custom_original',
  name: 'Example',
  transport: 'sse' as const,
  url: 'https://example.test/mcp',
  headers: { 'X-Test': 'value' },
};
const field = (name: string) =>
  screen.getByLabelText(`settings.mcp.fields.${name}`) as HTMLInputElement;
const save = () => screen.getByRole('button', { name: 'settings.mcp.save' });
const cancel = () => screen.getByRole('button', { name: 'settings.mcp.cancel' });
const change = (name: string, value: string) =>
  fireEvent.change(field(name), { target: { value } });
beforeEach(() => {
  vi.clearAllMocks();
  api.create.mockResolvedValue({ codexMcpRefreshed: true });
  api.update.mockResolvedValue({ codexMcpRefreshed: true });
  api.read.mockResolvedValue(null);
});
afterEach(() => {
  cleanup();
  document.querySelector('[data-ds6-trigger]')?.remove();
});

it('associates field errors and focuses the first invalid field without sending a request', async () => {
  render(<McpServerDialog onSaved={vi.fn()} onClose={vi.fn()} />);
  fireEvent.click(save());
  expect(document.activeElement).toBe(field('name'));
  for (const name of ['name', 'url']) {
    expect(field(name).getAttribute('aria-invalid')).toBe('true');
    expect(
      document.getElementById(field(name).getAttribute('aria-describedby')!)?.textContent,
    ).toContain('settings.mcp.errors.');
  }
  expect(api.create).not.toHaveBeenCalled();
  change('name', 'Example');
  change('url', 'file:///tmp/example');
  fireEvent.click(save());
  expect(document.activeElement).toBe(field('url'));
  expect(api.error).not.toHaveBeenCalled();
});

it('preserves create ID, transport, trimmed headers and raw token arguments', async () => {
  const onSaved = vi.fn();
  render(<McpServerDialog existingIds={['custom_example']} onSaved={onSaved} onClose={vi.fn()} />);
  change('name', ' Example ');
  change('url', ' https://example.test/mcp ');
  change('token', ' token ');
  // transport 走共享分段控件(review P2):role=radio 的 radiogroup,不再是独立 button。
  expect(screen.getByRole('radiogroup', { name: 'settings.mcp.fields.transport' })).toBeTruthy();
  fireEvent.click(screen.getByRole('radio', { name: 'sse' }));
  fireEvent.change(screen.getByPlaceholderText('settings.mcp.fields.headerNamePlaceholder'), {
    target: { value: ' X-Test ' },
  });
  fireEvent.change(screen.getByPlaceholderText('settings.mcp.fields.headerValuePlaceholder'), {
    target: { value: ' value ' },
  });
  fireEvent.click(save());
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(api.create).toHaveBeenCalledWith({ ...initial, id: 'custom_example-2' }, ' token ');
});

it('blocks duplicate submit, Cancel, Escape and outside only while saving, then recovers after failure', async () => {
  let fail!: (error: Error) => void;
  api.update.mockReturnValueOnce(
    new Promise((_, reject) => {
      fail = reject;
    }),
  );
  const onClose = vi.fn(),
    onSaved = vi.fn();
  render(<McpServerDialog initial={initial} onSaved={onSaved} onClose={onClose} />);
  fireEvent.click(save());
  fireEvent.click(save());
  fireEvent.click(cancel());
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  fireEvent.pointerDown(screen.getByRole('dialog').previousElementSibling!);
  expect(api.update).toHaveBeenCalledOnce();
  expect(onClose).not.toHaveBeenCalled();
  expect(save().getAttribute('aria-busy')).toBe('true');
  expect((cancel() as HTMLButtonElement).disabled).toBe(true);
  await act(async () => fail(new Error('Unavailable')));
  expect(api.error).toHaveBeenCalled();
  expect(field('name').value).toBe('Example');
  expect((cancel() as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(save());
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(api.update).toHaveBeenCalledTimes(2);
});

it('retains existing token when saved before hydration and clears only after a loaded token is emptied', async () => {
  let hydrate!: (value: string) => void;
  api.read.mockReturnValue(
    new Promise<string>((resolve) => {
      hydrate = resolve;
    }),
  );
  api.update.mockRejectedValueOnce(new Error('Retry'));
  render(<McpServerDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
  fireEvent.click(save());
  await waitFor(() => expect(api.error).toHaveBeenCalled());
  expect(api.update).toHaveBeenLastCalledWith(initial, '', false);
  await act(async () => hydrate('example-secret'));
  expect(field('token').type).toBe('password');
  fireEvent.click(screen.getByRole('button', { name: 'settings.apiKey.showKey' }));
  expect(field('token').type).toBe('text');
  change('token', '');
  fireEvent.click(save());
  await waitFor(() => expect(api.update).toHaveBeenLastCalledWith(initial, '', true));
});

it('keeps header IDs through row deletion and restores the opening control focus on close', async () => {
  const user = userEvent.setup();
  const trigger = document.createElement('button');
  trigger.dataset.ds6Trigger = 'true';
  document.body.append(trigger);
  trigger.focus();
  const { unmount } = render(<McpServerDialog onSaved={vi.fn()} onClose={vi.fn()} />);
  await waitFor(() => expect(document.activeElement).toBe(field('name')));
  fireEvent.click(screen.getByRole('button', { name: 'settings.mcp.fields.addHeader' }));
  const survivor = screen.getAllByPlaceholderText('settings.mcp.fields.headerNamePlaceholder')[1];
  const id = survivor.id;
  await user.click(screen.getByRole('button', { name: 'settings.mcp.fields.removeRow 1' }));
  expect(screen.getByPlaceholderText('settings.mcp.fields.headerNamePlaceholder').id).toBe(id);
  await waitFor(() => expect(document.activeElement).toBe(survivor));
  unmount();
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  trigger.remove();
});

it('raises secret eye and remove-row tooltips above the z-10000 modal overlay', async () => {
  const user = userEvent.setup();
  render(<McpServerDialog onSaved={vi.fn()} onClose={vi.fn()} />);
  await waitFor(() => expect(document.activeElement).toBe(field('name')));

  // Tip 经 Portal 渲染到 body,默认 z-[60] 会被 z-[10000] 模态层盖住;
  // 弹窗内必须把提示抬到 z-[10001](review P2)。本仓 @radix-ui/react-tooltip
  // 1.2.8 的 role="tooltip" 就是带 z class 的可见 Content 本身(不是套一层
  // sr-only 副本再由父节点 Popper.Content 承载可见样式),z 类直接断言在它自己
  // 的 className 上。
  const eye = screen.getByRole('button', { name: 'settings.apiKey.showKey' });
  await user.hover(eye);
  const eyeTip = await screen.findByRole('tooltip');
  expect(eyeTip.textContent).toBe('settings.apiKey.showKey');
  expect(eyeTip.className).toContain('z-[10001]');
  // 模态 open 时 Radix 会把 body 置 pointer-events:none,userEvent.unhover 的
  // 交互前检查会拒绝;直接派发 pointerleave 关闭提示(Radix 监听 pointer 事件)。
  fireEvent.pointerLeave(eye);
  await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());

  fireEvent.click(screen.getByRole('button', { name: 'settings.mcp.fields.addHeader' }));
  await user.hover(screen.getByRole('button', { name: 'settings.mcp.fields.removeRow 1' }));
  const removeTip = await screen.findByRole('tooltip');
  expect(removeTip.textContent).toBe('settings.mcp.fields.removeRow');
  expect(removeTip.className).toContain('z-[10001]');
});

describe('McpServerDialog — transport 切换字段 (stdio)', () => {
  it('默认 http:显示 URL/请求头字段,不显示命令/参数/环境变量', () => {
    render(<McpServerDialog onSaved={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByPlaceholderText('settings.mcp.fields.urlPlaceholder')).toBeTruthy();
    expect(screen.queryByPlaceholderText('settings.mcp.fields.commandPlaceholder')).toBeNull();
  });

  it('切到 stdio:显示命令/参数/环境变量,不再显示 URL/请求头', () => {
    render(<McpServerDialog onSaved={vi.fn()} onClose={vi.fn()} />);
    // transport 走共享分段控件:role=radio,不再是独立 tab button。
    fireEvent.click(screen.getByRole('radio', { name: 'stdio' }));
    expect(screen.getByPlaceholderText('settings.mcp.fields.commandPlaceholder')).toBeTruthy();
    expect(screen.getByPlaceholderText('settings.mcp.fields.argsPlaceholder')).toBeTruthy();
    expect(screen.getByText('settings.mcp.fields.commandHelp')).toBeTruthy();
    expect(screen.getByPlaceholderText('settings.mcp.fields.envNamePlaceholder')).toBeTruthy();
    expect(screen.queryByPlaceholderText('settings.mcp.fields.urlPlaceholder')).toBeNull();
    expect(screen.queryByPlaceholderText('settings.mcp.fields.headerNamePlaceholder')).toBeNull();
  });
});

describe('McpServerDialog — stdio 保存', () => {
  it('命令为空时报错,不调用 createCustomMcpServer', async () => {
    render(<McpServerDialog onSaved={vi.fn()} onClose={vi.fn()} />);
    change('name', 'Blender');
    fireEvent.click(screen.getByRole('radio', { name: 'stdio' }));
    fireEvent.click(save());
    await waitFor(() => expect(api.create).not.toHaveBeenCalled());
    expect(document.activeElement).toBe(
      screen.getByPlaceholderText('settings.mcp.fields.commandPlaceholder'),
    );
  });

  it('填好命令/多行参数/环境变量后保存,args 按行拆分、env 组装成对象', async () => {
    const onSaved = vi.fn();
    render(<McpServerDialog onSaved={onSaved} onClose={vi.fn()} />);
    change('name', 'Blender');
    fireEvent.click(screen.getByRole('radio', { name: 'stdio' }));
    fireEvent.change(screen.getByPlaceholderText('settings.mcp.fields.commandPlaceholder'), {
      target: { value: 'node' },
    });
    fireEvent.change(screen.getByPlaceholderText('settings.mcp.fields.argsPlaceholder'), {
      target: { value: 'C:\\tools\\mcp with space.js\n--verbose' },
    });
    fireEvent.change(screen.getByPlaceholderText('settings.mcp.fields.envNamePlaceholder'), {
      target: { value: 'API_KEY' },
    });
    fireEvent.change(screen.getByPlaceholderText('settings.mcp.fields.envValuePlaceholder'), {
      target: { value: 'secret' },
    });
    fireEvent.click(save());

    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1));
    const [savedConfig] = api.create.mock.calls[0] as [CustomMcpConfig, string];
    expect(savedConfig.transport).toBe('stdio');
    expect(savedConfig.command).toBe('node');
    expect(savedConfig.args).toEqual(['C:\\tools\\mcp with space.js', '--verbose']);
    expect(savedConfig.env).toEqual({ API_KEY: 'secret' });
    expect(savedConfig.url).toBeUndefined();
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  });

  it('编辑态回填已有 stdio 配置的 command/args/env', () => {
    const stdioInitial: CustomMcpConfig = {
      id: 'custom_blender',
      name: 'Blender',
      transport: 'stdio',
      command: 'uvx',
      args: ['blender-mcp', '--port', '9876'],
      env: { BLENDER_HOST: '127.0.0.1' },
    };
    render(<McpServerDialog initial={stdioInitial} onSaved={vi.fn()} onClose={vi.fn()} />);
    expect(
      (screen.getByPlaceholderText('settings.mcp.fields.commandPlaceholder') as HTMLInputElement)
        .value,
    ).toBe('uvx');
    expect(
      (screen.getByPlaceholderText('settings.mcp.fields.argsPlaceholder') as HTMLTextAreaElement)
        .value,
    ).toBe('blender-mcp\n--port\n9876');
    expect(
      (screen.getByPlaceholderText('settings.mcp.fields.envNamePlaceholder') as HTMLInputElement)
        .value,
    ).toBe('BLENDER_HOST');
  });
});


it('explains SSE support before saving', () => {
  render(<McpServerDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
  expect(screen.getByText('settings.mcp.sseClaudeOnly')).toBeTruthy();
});


it('shows deferred status when saving while Codex is busy', async () => {
  api.create.mockResolvedValue({ codexMcpRefreshed: false });
  render(<McpServerDialog onSaved={vi.fn()} onClose={vi.fn()} />);
  change('name', 'probe');
  change('url', 'https://example.test/mcp');
  fireEvent.click(save());
  await waitFor(() => expect(api.success).toHaveBeenCalledWith('settings.mcp.toast.deferred'));
});
