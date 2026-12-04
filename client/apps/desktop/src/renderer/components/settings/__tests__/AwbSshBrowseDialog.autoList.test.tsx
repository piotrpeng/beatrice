// @vitest-environment jsdom
/**
 * AwbSshBrowseDialog 打开即列目录。
 *
 * 回归的是「打开弹窗那一次渲染里 hostId 还是旧值」这件事:listDir 一旦改回读渲染
 * 闭包的 hostId,打开时的请求会在 `if (!hostId) return` 处被吞掉,而 effect 依赖
 * [open, host?.id] 不再变化,于是一个请求都不发 —— 用户看到空目录,手点刷新才出来。
 * 所以每条用例断言的都是「某个入口下 ssh_fs_list 是否带着正确 host 被调用」,不是
 * 只断言界面渲染。
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AwbSshBrowseDialog } from '../AwbSshBrowseDialog';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

const hostOne = { id: 'web-1', host: '10.0.0.1', port: 22, user: 'ubuntu', projects: [] };
const hostTwo = { id: 'web-2', host: '10.0.0.2', port: 22, user: 'root', projects: [] };

/** 每个主机回一个可区分的路径,便于断言请求确实打到了那台主机。 */
function installRpc() {
  const rpc = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method !== 'ssh_fs_list') return { result: {} };
    const home = params?.host === 'web-2' ? '/root' : '/home/ubuntu';
    return {
      result: {
        path: home,
        entries: [
          { name: 'projects', type: 'dir' },
          { name: 'notes.txt', type: 'file' },
        ],
      },
    };
  });
  (window as unknown as { electronAPI: unknown }).electronAPI = { awb: { rpc } };
  return rpc;
}

function listCalls(rpc: ReturnType<typeof installRpc>) {
  return rpc.mock.calls
    .filter(([method]) => method === 'ssh_fs_list')
    .map(([, params]) => params as { host: string; path: string });
}

const noop = () => {};

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  Element.prototype.scrollIntoView ??= () => {};
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('AwbSshBrowseDialog 打开即列目录', () => {
  it('设置页按行打开:打开那一次就带 host 列出 ~ 下的目录', async () => {
    const rpc = installRpc();
    const { rerender } = render(
      <AwbSshBrowseDialog open={false} host={null} onOpenChange={noop} onAdded={noop} />,
    );

    rerender(<AwbSshBrowseDialog open host={hostOne} onOpenChange={noop} onAdded={noop} />);

    await waitFor(() => expect(listCalls(rpc)).toEqual([{ host: 'web-1', path: '~' }]));
    // 列到的目录要真的渲染出来,而不是只把请求发出去。
    expect(await screen.findByText('projects')).toBeTruthy();
    // 文件不入目录列表(浏览的是目录)。
    expect(screen.queryByText('notes.txt')).toBeNull();
  });

  it('新会话入口只有一台主机:没有可选的余地,打开直接列该台', async () => {
    const rpc = installRpc();
    const { rerender } = render(
      <AwbSshBrowseDialog open={false} host={null} hosts={[hostOne]} onOpenChange={noop} onAdded={noop} />,
    );

    rerender(
      <AwbSshBrowseDialog open host={null} hosts={[hostOne]} onOpenChange={noop} onAdded={noop} />,
    );

    await waitFor(() => expect(listCalls(rpc)).toEqual([{ host: 'web-1', path: '~' }]));
  });

  it('新会话入口多台主机:未选不发请求,选完立刻列那台', async () => {
    const rpc = installRpc();
    const { rerender } = render(
      <AwbSshBrowseDialog
        open={false}
        host={null}
        hosts={[hostOne, hostTwo]}
        onOpenChange={noop}
        onAdded={noop}
      />,
    );

    rerender(
      <AwbSshBrowseDialog
        open
        host={null}
        hosts={[hostOne, hostTwo]}
        onOpenChange={noop}
        onAdded={noop}
      />,
    );

    // 停在「先选主机」态,不该替用户猜一台。
    expect(listCalls(rpc)).toEqual([]);
    expect(screen.getByText('settings.remoteControl.awbHosts.browseDialog.pickHostFirst')).toBeTruthy();

    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'ArrowDown', code: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: 'web-2' }));

    await waitFor(() => expect(listCalls(rpc)).toEqual([{ host: 'web-2', path: '~' }]));
    expect(await screen.findByText('projects')).toBeTruthy();
  });

  it('刷新按钮重列当前目录,不退回家目录', async () => {
    const rpc = installRpc();
    render(<AwbSshBrowseDialog open host={hostOne} onOpenChange={noop} onAdded={noop} />);
    await waitFor(() => expect(listCalls(rpc)).toEqual([{ host: 'web-1', path: '~' }]));

    fireEvent.click(
      screen.getByRole('button', {
        name: 'settings.remoteControl.awbHosts.browseDialog.refresh',
      }),
    );

    await waitFor(() =>
      expect(listCalls(rpc)).toEqual([
        { host: 'web-1', path: '~' },
        { host: 'web-1', path: '/home/ubuntu' },
      ]),
    );
  });
});
