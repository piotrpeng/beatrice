// @vitest-environment jsdom

/**
 * 回归:「保持电脑唤醒」在 AWB 产品模式下必须藏掉整行、且不再触碰 deviceLink IPC。
 *
 * keepAwake 的读写通道住在 device-link,产品模式编译 flavor 不装载其 runtime 与 IPC
 * (preload 的 `disabledDeviceLink.setKeepAwake` 会抛错)。历史缺陷是这一行漏了门禁,
 * 用户点下去乐观置亮后被 reject 弹回 + toast 报错,即「开关打不开」。
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

// Radix Switch 在 jsdom 需要指针事件;这里换成等价的可点击替身,保留 aria 语义。
vi.mock('@/components/ui/switch', () => ({
  Switch: (props: {
    checked: boolean;
    onCheckedChange: (next: boolean) => void;
    ['aria-label']?: string;
  }) => (
    <button
      type="button"
      role="switch"
      aria-checked={props.checked}
      aria-label={props['aria-label']}
      onClick={() => props.onCheckedChange(!props.checked)}
    />
  ),
}));

import {
  WindowBehaviorSection,
  showsWindowBehaviorSection,
} from '../WindowBehaviorSection';

const KEEP_AWAKE_NAME = 'settings.devices.keepAwake';

const prevProductMode = process.env.AWB_PRODUCT_MODE;

function installElectronApi(options: { platform: string; keepAwake: boolean }) {
  let current = options.keepAwake;
  const getState = vi.fn(async () => ({
    remoteControlEnabled: false,
    keepAwake: current,
    linkStatus: 'stopped' as const,
    connectionIssue: null,
    standby: false,
    controlledBy: [],
    revokedControllers: [],
    disabledControlDeviceIds: [],
    unresponsiveDeviceIds: [],
  }));
  const setKeepAwake = vi.fn(async (next: boolean) => {
    current = next;
    return { keepAwake: next };
  });

  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform: options.platform,
      deviceLink: {
        getState,
        setKeepAwake,
        onKeepAwakeChanged: vi.fn(() => () => {}),
      },
      windowBehavior: {
        getWindowsCloseBehavior: vi.fn(async () => null),
        setWindowsCloseBehavior: vi.fn(async () => {}),
        setSwallowActivationClick: vi.fn(async () => {}),
      },
    } as unknown as Window['electronAPI'],
  });

  return { getState, setKeepAwake };
}

describe('WindowBehaviorSection AWB 门禁', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    Reflect.deleteProperty(window, 'electronAPI');
    if (prevProductMode === undefined) delete process.env.AWB_PRODUCT_MODE;
    else process.env.AWB_PRODUCT_MODE = prevProductMode;
  });

  it('产品模式不渲染 keepAwake 行,也不碰 deviceLink IPC', async () => {
    process.env.AWB_PRODUCT_MODE = '1';
    const api = installElectronApi({ platform: 'win32', keepAwake: false });

    render(<WindowBehaviorSection />);

    expect(screen.queryByRole('switch', { name: KEEP_AWAKE_NAME })).toBeNull();
    // 不渲染就不该对着没有该 IPC 的 main 发请求。
    expect(api.getState).not.toHaveBeenCalled();
    expect(api.setKeepAwake).not.toHaveBeenCalled();
  });

  it('产品模式保留 Windows 关闭行为,该行是桌面窗口行为、与 AWB 工作区无关', async () => {
    process.env.AWB_PRODUCT_MODE = '1';
    installElectronApi({ platform: 'win32', keepAwake: false });

    render(<WindowBehaviorSection />);

    expect(screen.getByText('settings.windowBehavior.closeBehavior.label')).toBeTruthy();
    // 点击透传开关(mac/win)也在。
    expect(
      screen.getByRole('switch', { name: 'settings.windowBehavior.swallowActivationClickAria' }),
    ).toBeTruthy();
  });

  it('非产品模式照常渲染并回显 / 写入 keepAwake', async () => {
    process.env.AWB_PRODUCT_MODE = '0';
    const api = installElectronApi({ platform: 'win32', keepAwake: true });

    render(<WindowBehaviorSection />);

    const sw = await waitFor(() => screen.getByRole('switch', { name: KEEP_AWAKE_NAME }));
    await waitFor(() => {
      expect(api.getState).toHaveBeenCalled();
    });
    expect(sw.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(sw);
    await waitFor(() => {
      expect(api.setKeepAwake).toHaveBeenCalledWith(false);
    });
  });
});

describe('showsWindowBehaviorSection 空节收口', () => {
  afterEach(() => {
    Reflect.deleteProperty(window, 'electronAPI');
    if (prevProductMode === undefined) delete process.env.AWB_PRODUCT_MODE;
    else process.env.AWB_PRODUCT_MODE = prevProductMode;
  });

  it('产品模式 + Linux:三项全无,整节不渲染', () => {
    process.env.AWB_PRODUCT_MODE = '1';
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { platform: 'linux' } as unknown as Window['electronAPI'],
    });

    expect(showsWindowBehaviorSection()).toBe(false);
  });

  it('产品模式 + Windows:仍有窗口行为行,整节保留', () => {
    process.env.AWB_PRODUCT_MODE = '1';
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { platform: 'win32' } as unknown as Window['electronAPI'],
    });

    expect(showsWindowBehaviorSection()).toBe(true);
  });

  it('非产品模式:keepAwake 跨平台常驻,整节保留', () => {
    process.env.AWB_PRODUCT_MODE = '0';
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { platform: 'linux' } as unknown as Window['electronAPI'],
    });

    expect(showsWindowBehaviorSection()).toBe(true);
  });
});
