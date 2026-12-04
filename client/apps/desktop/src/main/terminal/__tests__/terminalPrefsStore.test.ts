/**
 * 终端偏好的缺省值。
 *
 * 这里只钉一件事：**没存过偏好时停靠在底部**。改这个缺省等于改用户第一次点终端
 * 图标看到的东西，而它是"悄悄改错"的典型 —— 没有测试的话，把 `'bottom'` 打回
 * `'sidebar'` 不会让任何用例变红，只会让默认行为回到旧样子。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const backing = vi.hoisted(() => ({ values: {} as Record<string, unknown> }));

vi.mock('electron-store', () => ({
  default: class MockStore {
    get(key: string, fallback: unknown) {
      return key in backing.values ? backing.values[key] : fallback;
    }

    set(key: string, value: unknown) {
      backing.values[key] = value;
    }
  },
}));

async function loadStore() {
  vi.resetModules();
  return import('../terminalPrefsStore.js');
}

beforeEach(() => {
  backing.values = {};
});

describe('terminal dock preference', () => {
  it('defaults to the bottom panel when nothing has been persisted', async () => {
    const store = await loadStore();
    expect(store.getTerminalDock()).toBe('bottom');
  });

  it('returns a persisted choice instead of the default', async () => {
    backing.values.dock = 'sidebar';
    const store = await loadStore();
    expect(store.getTerminalDock()).toBe('sidebar');
  });

  it('falls back to the bottom panel for a value that is not a valid dock', async () => {
    // 手工改过 JSON / 旧版本写进别的值时不能让读到的东西穿出去。
    backing.values.dock = 'floating';
    const store = await loadStore();
    expect(store.getTerminalDock()).toBe('bottom');
  });

  it('persists a valid dock and rejects an invalid one', async () => {
    const store = await loadStore();
    store.setTerminalDock('sidebar');
    expect(backing.values.dock).toBe('sidebar');
    expect(() => store.setTerminalDock('floating' as never)).toThrow(/invalid terminal dock/);
  });
});
