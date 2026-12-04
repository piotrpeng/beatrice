// @vitest-environment jsdom

/**
 * contextUsageNotice —— 「上下文占用偏高，建议另起任务」这条一次性告知的按任务记账。
 *
 * 与 xUsageNotice / inheritedSubscriptionNotice 同形态，但按 sessionId 记账：同一任务被
 * 反复提醒等于噪音，点一次 X 就不再出。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  acknowledgeContextUsageNotice,
  getAcknowledgedContextUsageNotices,
  isContextUsageNoticeAcknowledged,
  resetContextUsageNoticeMemoryState,
} from '@/state/contextUsageNotice';

const STORAGE_KEY = 'contextUsageNotice.acknowledgedSessionIds';

describe('contextUsageNotice', () => {
  beforeEach(() => {
    localStorage.clear();
    resetContextUsageNoticeMemoryState();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    resetContextUsageNoticeMemoryState();
  });

  it('点过的任务判已读, 没点过的不判', () => {
    const snap = getAcknowledgedContextUsageNotices();
    expect(isContextUsageNoticeAcknowledged(snap, 'sess-1')).toBe(false);
    acknowledgeContextUsageNotice('sess-1');
    expect(isContextUsageNoticeAcknowledged(getAcknowledgedContextUsageNotices(), 'sess-1')).toBe(true);
    // 按 sessionId 记账:另一个任务有自己的提醒
    expect(isContextUsageNoticeAcknowledged(getAcknowledgedContextUsageNotices(), 'sess-2')).toBe(
      false,
    );
  });

  it('多个任务累积而不是互相覆盖', () => {
    acknowledgeContextUsageNotice('sess-1');
    acknowledgeContextUsageNotice('sess-2');
    const snap = getAcknowledgedContextUsageNotices();
    expect(isContextUsageNoticeAcknowledged(snap, 'sess-1')).toBe(true);
    expect(isContextUsageNoticeAcknowledged(snap, 'sess-2')).toBe(true);
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]')).toHaveLength(2);
  });

  it('坏数据按「没读过」处理, 不抛错', () => {
    for (const bad of ['not json', '{"a":1}', '42', '"sess-1"']) {
      localStorage.setItem(STORAGE_KEY, bad);
      // 重新 hydrate, 让坏数据真的走一次读入路径(而不是命中上一轮的缓存快照)。
      resetContextUsageNoticeMemoryState();
      expect(() => getAcknowledgedContextUsageNotices()).not.toThrow();
      expect(isContextUsageNoticeAcknowledged(getAcknowledgedContextUsageNotices(), 'sess-1')).toBe(
        false,
      );
    }
  });

  it('快照稳定且与插入顺序无关(useSyncExternalStore 依赖它按引用比对)', () => {
    acknowledgeContextUsageNotice('b');
    acknowledgeContextUsageNotice('a');
    const snap1 = getAcknowledgedContextUsageNotices();
    expect(getAcknowledgedContextUsageNotices()).toBe(snap1);
    expect(snap1).toBe(getAcknowledgedContextUsageNotices());
  });

  it('连续读取只 hydrate 一次: getSnapshot 不再每次 getItem+parse+sort', () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(['a', 'b']));
    const getItemSpy = vi.spyOn(Storage.prototype, 'getItem');
    // spy 之后再 hydrate, 让读入发生在计数窗口内。
    resetContextUsageNoticeMemoryState();
    expect(getAcknowledgedContextUsageNotices()).not.toBe('');
    for (let i = 0; i < 20; i++) {
      getAcknowledgedContextUsageNotices();
      isContextUsageNoticeAcknowledged(getAcknowledgedContextUsageNotices(), 'a');
    }
    expect(getItemSpy).toHaveBeenCalledTimes(1);
  });

  it('旧超长列表读入时原序去重后截断到 100, 不报错', () => {
    const ids: string[] = [];
    for (let i = 0; i < 150; i++) ids.push(`old-${i}`);
    ids.push('old-0', 'old-1'); // 重复项
    localStorage.setItem(STORAGE_KEY, JSON.stringify(ids));
    resetContextUsageNoticeMemoryState();
    const snap = getAcknowledgedContextUsageNotices();
    expect(snap.split(',')).toHaveLength(100);
    expect(isContextUsageNoticeAcknowledged(snap, 'old-0')).toBe(false); // 最旧的被淘汰
    expect(isContextUsageNoticeAcknowledged(snap, 'old-149')).toBe(true);
    expect(isContextUsageNoticeAcknowledged(snap, 'old-50')).toBe(true); // 保留最近的 100 个
  });

  it('已读记录到达 100 条后新增时淘汰最旧', () => {
    for (let i = 0; i < 100; i++) acknowledgeContextUsageNotice(`task-${i}`);
    acknowledgeContextUsageNotice('task-100');
    const snap = getAcknowledgedContextUsageNotices();
    const stored: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
    expect(Array.isArray(stored) && stored).toHaveLength(100);
    expect(isContextUsageNoticeAcknowledged(snap, 'task-0')).toBe(false);
    expect(isContextUsageNoticeAcknowledged(snap, 'task-1')).toBe(true);
    expect(isContextUsageNoticeAcknowledged(snap, 'task-100')).toBe(true);
  });

  it('localStorage 一直写不进去时, 多个任务在内存兜底里累积而不是互相覆盖', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded');
    });
    acknowledgeContextUsageNotice('sess-1');
    acknowledgeContextUsageNotice('sess-2');
    const snap = getAcknowledgedContextUsageNotices();
    expect(isContextUsageNoticeAcknowledged(snap, 'sess-1')).toBe(true);
    expect(isContextUsageNoticeAcknowledged(snap, 'sess-2')).toBe(true);
  });

  it('写成功后不留内存态: 别人清掉 key 之后本窗口跟着回到未读(storage event 重载)', () => {
    acknowledgeContextUsageNotice('sess-1');
    expect(isContextUsageNoticeAcknowledged(getAcknowledgedContextUsageNotices(), 'sess-1')).toBe(
      true,
    );
    localStorage.clear();
    // hydrate 一次之后, 本窗口观察别人的改写靠 storage event(跨窗口约定)。
    window.dispatchEvent(
      new StorageEvent('storage', { key: STORAGE_KEY, storageArea: localStorage }),
    );
    expect(isContextUsageNoticeAcknowledged(getAcknowledgedContextUsageNotices(), 'sess-1')).toBe(
      false,
    );
  });

  it('storage event 载入别人的新已读记录, 并收敛到 100 条上限', () => {
    acknowledgeContextUsageNotice('mine');
    const other: string[] = [];
    for (let i = 0; i < 120; i++) other.push(`other-${i}`);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(other));
    window.dispatchEvent(
      new StorageEvent('storage', { key: STORAGE_KEY, storageArea: localStorage }),
    );
    const snap = getAcknowledgedContextUsageNotices();
    expect(isContextUsageNoticeAcknowledged(snap, 'other-119')).toBe(true);
    expect(snap.split(',')).toHaveLength(100); // 旧超长数据读入不报错, 截断收敛
    expect(isContextUsageNoticeAcknowledged(snap, 'other-19')).toBe(false);
  });
});
