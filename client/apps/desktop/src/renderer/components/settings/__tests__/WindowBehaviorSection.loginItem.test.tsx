// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WindowBehaviorSection } from '../WindowBehaviorSection';
import type { LoginItemState } from '../../../../shared/loginItem';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/hooks/useKeepAwakeSetting', () => ({
  useKeepAwakeSetting: () => ({ keepAwake: false, setKeepAwake: vi.fn() }),
}));

vi.mock('@/hooks/useSwallowActivationClickSettings', () => ({
  useSwallowActivationClickSettings: () => ({ enabled: false, setEnabled: vi.fn() }),
}));

const label = 'settings.windowBehavior.loginItem.label';

function installWindowBehaviorApi(platform: 'darwin' | 'linux' | 'win32') {
  const getLoginItem = vi.fn(async (): Promise<LoginItemState> => ({
    available: true,
    enabled: false,
  }));
  const setLoginItem = vi.fn(async (enabled: boolean): Promise<LoginItemState> => ({
    available: true,
    enabled,
  }));
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform,
      windowBehavior: {
        getLoginItem,
        setLoginItem,
        getWindowsCloseBehavior: vi.fn(async () => 'tray' as const),
        setWindowsCloseBehavior: vi.fn(async (behavior: 'quit' | 'tray') => behavior),
      },
    } as unknown as Window['electronAPI'],
  });
  return { getLoginItem, setLoginItem };
}

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'electronAPI');
});

describe('WindowBehaviorSection 登录后自动启动', () => {
  it('Windows 默认关闭，用户显式开关后写入系统设置', async () => {
    const api = installWindowBehaviorApi('win32');
    render(<WindowBehaviorSection />);
    const toggle = screen.getByRole('switch', { name: label });
    await waitFor(() => expect(toggle.hasAttribute('disabled')).toBe(false));
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(api.setLoginItem).not.toHaveBeenCalled();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
    expect(api.setLoginItem).toHaveBeenLastCalledWith(true);
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'));
    expect(api.setLoginItem).toHaveBeenLastCalledWith(false);
  });

  it('Linux 不显示也不读取该设置', async () => {
    const api = installWindowBehaviorApi('linux');
    render(<WindowBehaviorSection />);
    expect(screen.queryByRole('switch', { name: label })).toBeNull();
    expect(api.getLoginItem).not.toHaveBeenCalled();
    await act(async () => {});
  });

  it('macOS 显示系统登录项等待审批的状态', async () => {
    const api = installWindowBehaviorApi('darwin');
    api.getLoginItem.mockResolvedValue({ available: true, enabled: false, requiresApproval: true });
    render(<WindowBehaviorSection />);
    await screen.findByText('settings.windowBehavior.loginItem.requiresApproval');
    expect(screen.getByRole('switch', { name: label }).getAttribute('aria-checked')).toBe('true');
  });

  it('开发构建下开关保持禁用，且不额外提示安装', async () => {
    const api = installWindowBehaviorApi('win32');
    api.getLoginItem.mockResolvedValue({
      available: false,
      unavailableReason: 'development',
      enabled: false,
    });
    render(<WindowBehaviorSection />);
    await act(async () => {});
    expect(screen.queryByText('settings.windowBehavior.loginItem.development')).toBeNull();
    expect(screen.getByRole('switch', { name: label }).hasAttribute('disabled')).toBe(true);
  });

  it('回到窗口时重新读取系统里的变化', async () => {
    const api = installWindowBehaviorApi('win32');
    render(<WindowBehaviorSection />);
    const toggle = screen.getByRole('switch', { name: label });
    await waitFor(() => expect(toggle.hasAttribute('disabled')).toBe(false));
    api.getLoginItem.mockResolvedValue({ available: true, enabled: true });
    fireEvent.focus(window);
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
  });

  it('读取失败时显示错误，不给出可编辑的默认值', async () => {
    const api = installWindowBehaviorApi('win32');
    api.getLoginItem.mockRejectedValue(new Error('unavailable'));
    render(<WindowBehaviorSection />);
    await screen.findByText('settings.windowBehavior.loginItem.loadFailed');
    expect(screen.getByRole('switch', { name: label }).hasAttribute('disabled')).toBe(true);
  });

  it('保存被拒后重读真实状态，并允许用户重试', async () => {
    const api = installWindowBehaviorApi('win32');
    api.setLoginItem.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] refused'));
    render(<WindowBehaviorSection />);
    const toggle = screen.getByRole('switch', { name: label });
    await waitFor(() => expect(toggle.hasAttribute('disabled')).toBe(false));
    fireEvent.click(toggle);
    await screen.findByText('settings.windowBehavior.loginItem.notApplied');
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(toggle.hasAttribute('disabled')).toBe(false);
    expect(api.getLoginItem).toHaveBeenCalledTimes(2);
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
  });

  it('保存期间锁住开关，并忽略回到窗口触发的刷新', async () => {
    const api = installWindowBehaviorApi('win32');
    let finish!: (state: LoginItemState) => void;
    api.setLoginItem.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    render(<WindowBehaviorSection />);
    const toggle = screen.getByRole('switch', { name: label });
    await waitFor(() => expect(toggle.hasAttribute('disabled')).toBe(false));
    fireEvent.click(toggle);
    expect(toggle.hasAttribute('disabled')).toBe(true);
    fireEvent.focus(window);
    fireEvent.click(toggle);
    expect(api.getLoginItem).toHaveBeenCalledTimes(1);
    expect(api.setLoginItem).toHaveBeenCalledTimes(1);
    await act(async () => finish({ available: true, enabled: true }));
    expect(toggle.getAttribute('aria-checked')).toBe('true');
  });
});
