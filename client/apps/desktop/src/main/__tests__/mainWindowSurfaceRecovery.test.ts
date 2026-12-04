/**
 * mainWindowSurfaceRecovery.test.ts
 * ---------------------------------------------------------------------------
 * Windows「整窗只剩底色、且不自愈」的白屏/黑屏防护。
 *
 * 两条防线各自的判据：
 *   1. isWindowOnScreen —— 窗口是否真在屏幕上（可见 + 未最小化，两个都要判）；
 *   2. forceSurfaceReembed —— 用最小几何变化逼合成器重新嵌入画面。
 * 以及 bootstrap-electron 里的接线契约（不可见时不碰节流、还原时对齐并补重嵌入）。
 */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { forceSurfaceReembed, isWindowOnScreen, SURFACE_REEMBED_RESTORE_DELAY_MS } from '../mainWindowSurfaceRecovery';

const bootstrapSource = readFileSync(
  resolve(__dirname, '..', 'bootstrap-electron.ts'),
  'utf8',
).replace(/\r\n?/g, '\n');

/** 造一个可控的窗口面。 */
function makeWindow(overrides: Partial<Record<string, unknown>> = {}) {
  const bounds = { x: 100, y: 200, width: 1280, height: 800 };
  return {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    isMaximized: () => false,
    isFullScreen: () => false,
    getBounds: () => ({ ...bounds }),
    setBounds: vi.fn(),
    ...overrides,
  };
}

describe('isWindowOnScreen', () => {
  it('可见且未最小化才算在屏幕上', () => {
    expect(isWindowOnScreen({ isVisible: () => true, isMinimized: () => false })).toBe(true);
  });

  it('隐藏时不算在屏幕上', () => {
    expect(isWindowOnScreen({ isVisible: () => false, isMinimized: () => false })).toBe(false);
  });

  it('最小化时不算在屏幕上', () => {
    expect(isWindowOnScreen({ isVisible: () => true, isMinimized: () => true })).toBe(false);
  });

  it('置顶窗口最小化后 isVisible 可能仍为 true，只看可见性会漏 —— 必须并上最小化', () => {
    // 本机实测：置顶窗口 minimize() 后 isVisible() 仍返回 true。
    expect(isWindowOnScreen({ isVisible: () => true, isMinimized: () => true })).toBe(false);
  });
});

describe('forceSurfaceReembed', () => {
  it('用 1px 高度变化再还原原尺寸，逼一次 surface 重新嵌入', () => {
    const win = makeWindow();
    const scheduled: Array<() => void> = [];
    expect(forceSurfaceReembed(win as never, { schedule: (fn) => scheduled.push(fn) })).toBe(true);
    // 第一步立即生效：增 1px（加方向不会撞 minHeight 被夹回）
    expect(win.setBounds).toHaveBeenCalledTimes(1);
    expect(win.setBounds).toHaveBeenNthCalledWith(1, { x: 100, y: 200, width: 1280, height: 801 });
    // 第二步延后到下一个宏任务：还原原尺寸
    expect(scheduled).toHaveLength(1);
    expect(win.setBounds).toHaveBeenCalledTimes(1);
    scheduled[0]();
    expect(win.setBounds).toHaveBeenNthCalledWith(2, { x: 100, y: 200, width: 1280, height: 800 });
  });

  it('两步之间必须跨一次宏任务 —— 同帧内两次 setBounds 会被合并掉，等于白嵌', () => {
    expect(SURFACE_REEMBED_RESTORE_DELAY_MS).toBeGreaterThanOrEqual(16);
    const win = makeWindow();
    const scheduled: Array<() => void> = [];
    forceSurfaceReembed(win as never, { schedule: (fn) => scheduled.push(fn) });
    expect(scheduled).toHaveLength(1);
  });

  it('还原的那次设回原值，窗口状态持久化记到的仍是原尺寸', () => {
    const win = makeWindow();
    const scheduled: Array<() => void> = [];
    forceSurfaceReembed(win as never, { schedule: (fn) => scheduled.push(fn) });
    scheduled[0]();
    const [, restoreCall] = win.setBounds.mock.calls;
    expect(restoreCall[0]).toEqual({ x: 100, y: 200, width: 1280, height: 800 });
  });

  it('延后那步执行前窗口已销毁则不碰它', () => {
    let destroyed = false;
    const win = makeWindow({ isDestroyed: () => destroyed });
    const scheduled: Array<() => void> = [];
    forceSurfaceReembed(win as never, { schedule: (fn) => scheduled.push(fn) });
    destroyed = true;
    scheduled[0]();
    expect(win.setBounds).toHaveBeenCalledTimes(1);
  });

  it('窗口贴住 minHeight 时用加方向，净变化不为零', () => {
    // 主窗 minHeight 是 600：往「缩」的方向做 1px 变化会被 Electron 夹回去，白嵌一次。
    const win = makeWindow({ getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }) });
    const scheduled: Array<() => void> = [];
    forceSurfaceReembed(win as never, { schedule: (fn) => scheduled.push(fn) });
    const [first] = win.setBounds.mock.calls;
    expect(first[0].height).toBeGreaterThan(600);
  });

  it('最大化时不动尺寸（setBounds 会把它取消最大化）', () => {
    const win = makeWindow({ isMaximized: () => true });
    expect(forceSurfaceReembed(win as never)).toBe(false);
    expect(win.setBounds).not.toHaveBeenCalled();
  });

  it('全屏时不动尺寸', () => {
    const win = makeWindow({ isFullScreen: () => true });
    expect(forceSurfaceReembed(win as never)).toBe(false);
    expect(win.setBounds).not.toHaveBeenCalled();
  });

  it('窗口已销毁时不碰它', () => {
    const win = makeWindow({ isDestroyed: () => true });
    expect(forceSurfaceReembed(win as never)).toBe(false);
    expect(win.setBounds).not.toHaveBeenCalled();
  });
});

describe('bootstrap-electron 的接线契约', () => {
  it('窗口不在屏幕上时不调用 Electron 的节流开关（掐掉缺陷路径）', () => {
    // 这是本次修复的核心：setBackgroundThrottling 之前必须先过 isWindowOnScreen。
    expect(bootstrapSource).toContain('if (!isWindowOnScreen(win)) {');
    expect(bootstrapSource).toContain('mainWindowSurfaceRecoveryPending = true;');
    // 期望值与「已落地值」分开记账，否则窗口回来时没有差异可对齐。
    expect(bootstrapSource).toContain('let mainWindowBackgroundThrottlingApplied = true;');
    expect(bootstrapSource).toContain(
      'if (mainWindowBackgroundThrottlingApplied === mainWindowBackgroundThrottlingAllowed) return;',
    );
  });

  it('还原路径上对齐节流并补一次 surface 重嵌入', () => {
    expect(bootstrapSource).toContain('function installMainWindowSurfaceRecovery(win: BrowserWindow): void {');
    expect(bootstrapSource).toContain('installMainWindowSurfaceRecovery(mainWindow);');
    expect(bootstrapSource).toContain('forceSurfaceReembed(win);');
    // show 与 restore 两路都要接：最小化恢复走 restore，hide 恢复走 show。
    expect(bootstrapSource).toContain("win.on('show', reconcile);");
    expect(bootstrapSource).toContain("win.on('restore', reconcile);");
  });

  it('不用 webContents.invalidate —— 被丢的是合成器那一帧，重绘救不回来', () => {
    expect(bootstrapSource).not.toContain('webContents.invalidate');
  });
});
