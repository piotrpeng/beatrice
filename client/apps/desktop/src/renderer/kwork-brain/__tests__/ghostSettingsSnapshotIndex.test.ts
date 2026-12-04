// @vitest-environment jsdom
/**
 * ghostSettingsSnapshot 的 metadata index（E11b）：
 *
 * 旧实现在每次 save 时全量遍历 localStorage（逐 key getItem + JSON.parse）
 * 去凑总量预算。这里验证:索引 hydrate 一次,save/remove/storage event 增量
 * 维护,重复 save 不再全扫 localStorage。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __resetGhostSettingsSnapshotCacheForTest,
  GHOST_SETTINGS_LAYOUT_REVISION,
  loadGhostSettingsSnapshot,
  pruneGhostSettingsSnapshots,
  saveGhostSettingsSnapshot,
  type GhostSettingsSnapshot,
} from '../ghostSettingsSnapshot';

function makeSnapshot(overrides: Partial<GhostSettingsSnapshot> = {}): GhostSettingsSnapshot {
  return {
    dataUrl: 'data:image/png;base64,abc',
    width: 1200,
    height: 240,
    dpr: 2,
    themeCss: ':root { --surface: #111; }',
    version: '1.1.1',
    layoutRevision: GHOST_SETTINGS_LAYOUT_REVISION,
    capturedAt: Date.now(),
    ...overrides,
  };
}

beforeEach(() => {
  localStorage.clear();
  __resetGhostSettingsSnapshotCacheForTest();
});

describe('metadata index 增量维护', () => {
  it('重复 save 不全扫 localStorage: 除首次 hydrate 外, 重复 save 零新增读取', () => {
    // 先放 30 条无关键值,撑大 localStorage 遍历面。
    for (let i = 0; i < 30; i++) localStorage.setItem(`other.key.${i}`, `v${i}`);
    saveGhostSettingsSnapshot('g0', makeSnapshot({ capturedAt: 1000 }));
    __resetGhostSettingsSnapshotCacheForTest(); // 首次使用时 hydrate 一次

    const getItemSpy = vi.spyOn(Storage.prototype, 'getItem');
    try {
      // 同一 id 连续保存多次:首次 save 触发一次 hydrate(读本条),之后
      // 索引已知道其它条目的体积,不应再逐条重读。
      for (let i = 0; i < 5; i++) {
        saveGhostSettingsSnapshot('g0', makeSnapshot({ capturedAt: 2000 + i }));
      }
      const ghostReads = getItemSpy.mock.calls.filter(([k]) =>
        String(k).startsWith('ghostSettings.snapshot.'),
      );
      expect(ghostReads).toHaveLength(1); // 只有 hydrate 那一次
      // 非本模块的 key 也不该被读(没有全量遍历 localStorage 的动作)。
      expect(getItemSpy.mock.calls.filter(([k]) => String(k).startsWith('other.key.'))).toHaveLength(0);
    } finally {
      getItemSpy.mockRestore();
    }
  });

  it('索引生效: 总量预算照常淘汰最旧, 数据与旧实现一致', () => {
    const big = (tag: string) => `data:image/png;base64,${tag.repeat(390_000)}`;
    for (let i = 0; i < 5; i++) {
      saveGhostSettingsSnapshot(`g${i}`, makeSnapshot({ dataUrl: big('a'), capturedAt: 1000 + i }));
    }
    saveGhostSettingsSnapshot('gNew', makeSnapshot({ dataUrl: big('b'), capturedAt: 9999 }));
    expect(localStorage.getItem('ghostSettings.snapshot.gNew')).toBeTruthy();
    expect(localStorage.getItem('ghostSettings.snapshot.g0')).toBeNull();
    let total = 0;
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)!;
      if (key.startsWith('ghostSettings.snapshot.')) total += localStorage.getItem(key)!.length;
    }
    expect(total).toBeLessThanOrEqual(2_000_000);
  });

  it('storage event 增量同步: 别的窗口写入的快照被索引吸收', () => {
    // 本窗口先 save 一条,索引就绪。
    saveGhostSettingsSnapshot('mine', makeSnapshot({ capturedAt: 1000 }));
    // 模拟另一窗口写入(带 newValue,与真实 StorageEvent 同形)。
    const serialized = JSON.stringify(
      makeSnapshot({ capturedAt: 2000, dataUrl: 'data:image/png;base64,xyz' }),
    );
    localStorage.setItem('ghostSettings.snapshot.otherWindow', serialized);
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: 'ghostSettings.snapshot.otherWindow',
        newValue: serialized,
        storageArea: localStorage,
      }),
    );
    // 索引已知道新条目,prune 时会被视为孤儿清理。
    pruneGhostSettingsSnapshots(['mine']);
    expect(localStorage.getItem('ghostSettings.snapshot.otherWindow')).toBeNull();
    expect(localStorage.getItem('ghostSettings.snapshot.mine')).toBeTruthy();
  });

  it('storage event 的 removeItem 同步: 被删条目不再计入预算(边界对账)', () => {
    // 体积对账:total_without_peer ∈ (2M - 41, 2M] —— 若 peer 的 41 字节仍被计入,
    // 总量越过预算,最旧的 mine 与 big1 会被错误淘汰;索引正确时谁都不淘汰。
    const big = (n: number) => `data:image/png;base64,${'b'.repeat(n)}`;
    saveGhostSettingsSnapshot('mine', makeSnapshot({ capturedAt: 1000 })); // ~41 字节
    localStorage.setItem(
      'ghostSettings.snapshot.peer',
      JSON.stringify(makeSnapshot({ capturedAt: 1500 })),
    );
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: 'ghostSettings.snapshot.peer',
        newValue: JSON.stringify(makeSnapshot({ capturedAt: 1500 })),
        storageArea: localStorage,
      }),
    );
    localStorage.removeItem('ghostSettings.snapshot.peer');
    window.dispatchEvent(
      new StorageEvent('storage', { key: 'ghostSettings.snapshot.peer', storageArea: localStorage }),
    );

    const BIG_LEN = 395_000; // < MAX_PERSIST_CHARS,每条 serialized = 395_174
    for (let i = 0; i < 5; i++) {
      saveGhostSettingsSnapshot(
        `big${i}`,
        makeSnapshot({ dataUrl: big(BIG_LEN), capturedAt: 3000 + i }),
      );
    }
    // 填充条:把总量推到预算边界内 peer 体积(177)宽的窗口。
    saveGhostSettingsSnapshot(
      'filler',
      makeSnapshot({ dataUrl: big(23_700), capturedAt: 9000 }),
    );

    // 索引正确(已去掉 peer):总量在预算内,mine 与 big1 都活下来。
    expect(localStorage.getItem('ghostSettings.snapshot.mine')).toBeTruthy();
    expect(localStorage.getItem('ghostSettings.snapshot.big0')).toBeTruthy();
    let total = 0;
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)!;
      if (key.startsWith('ghostSettings.snapshot.')) total += localStorage.getItem(key)!.length;
    }
    expect(total).toBeLessThanOrEqual(2_000_000);
  });
});
