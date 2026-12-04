import { describe, expect, it, vi } from 'vitest';

import { createKeyedIpcRouter } from '../terminalRouter';

/**
 * E7 —— preload 终端帧路由。判据（执行计划「性能结构判据」）：
 *   N 个终端、单 id 100 帧 → 只有目标 id callback 被调用 100 次，其余为 0。
 *
 * router 是纯工厂（bind 依赖注入），这里不起 electron；preload.ts 的真实接线由
 * 主 agent 验证。
 */

interface Frame {
  id: string;
  chunk: string;
}

function harness() {
  let dispatch: ((payload: unknown) => void) | null = null;
  let bindCount = 0;
  let unbindCount = 0;
  const router = createKeyedIpcRouter<Frame>({
    bind: (handler) => {
      dispatch = handler as (payload: unknown) => void;
      bindCount += 1;
      return () => {
        unbindCount += 1;
        dispatch = null;
      };
    },
    keyOf: (payload) =>
      payload && typeof payload === 'object' && typeof (payload as { id?: unknown }).id === 'string'
        ? (payload as { id: string }).id
        : null,
  });
  const fire = (payload: unknown): void => {
    dispatch?.(payload);
  };
  return { router, fire, bindCount: () => bindCount, unbindCount: () => unbindCount };
}

describe('createKeyedIpcRouter', () => {
  it('delivers a frame only to the callback registered for its id', () => {
    const { router, fire } = harness();
    const a = vi.fn();
    const b = vi.fn();
    const c = vi.fn();
    router.subscribe('tab-a', a);
    router.subscribe('tab-b', b);
    router.subscribe('tab-c', c);

    fire({ id: 'tab-b', chunk: 'x' });

    expect(b).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledWith({ id: 'tab-b', chunk: 'x' });
    expect(a).not.toHaveBeenCalled();
    expect(c).not.toHaveBeenCalled();
  });

  it('sends 100 frames of one id to that id 100 times and never to the other tabs', () => {
    const { router, fire } = harness();
    const target = vi.fn();
    const others = Array.from({ length: 11 }, (_, i) => vi.fn());
    router.subscribe('target', target);
    others.forEach((cb, i) => router.subscribe(`tab-${i}`, cb));

    for (let n = 0; n < 100; n += 1) {
      fire({ id: 'target', chunk: String(n) });
    }

    expect(target).toHaveBeenCalledTimes(100);
    for (const cb of others) expect(cb).not.toHaveBeenCalled();
  });

  it('drops frames for ids nobody subscribed', () => {
    const { router, fire } = harness();
    const a = vi.fn();
    router.subscribe('tab-a', a);

    expect(() => fire({ id: 'ghost', chunk: 'x' })).not.toThrow();
    expect(a).not.toHaveBeenCalled();
  });

  it('drops malformed frames without a usable id', () => {
    const { router, fire } = harness();
    const a = vi.fn();
    router.subscribe('tab-a', a);

    expect(() => fire(null)).not.toThrow();
    expect(() => fire({ chunk: 'no-id' })).not.toThrow();
    expect(() => fire({ id: 42, chunk: 'x' })).not.toThrow();
    expect(a).not.toHaveBeenCalled();
  });

  it('binds the channel once while any subscriber exists and unbinds after the last leaves', () => {
    const { router, fire, bindCount, unbindCount } = harness();
    const offA = router.subscribe('tab-a', vi.fn());
    const offB = router.subscribe('tab-b', vi.fn());
    expect(bindCount()).toBe(1);

    offA();
    expect(unbindCount()).toBe(0);
    offB();
    expect(unbindCount()).toBe(1);

    // 重订阅要重新绑定
    router.subscribe('tab-c', vi.fn());
    expect(bindCount()).toBe(2);
  });

  it('delivers a frame to every subscriber of the same id', () => {
    // 同一 tab 双订阅是合法状态（侧栏/底部宿主迁移的重叠瞬间、HMR 重挂载）。
    const { router, fire } = harness();
    const first = vi.fn();
    const second = vi.fn();
    const off1 = router.subscribe('tab-a', first);
    router.subscribe('tab-a', second);

    fire({ id: 'tab-a', chunk: 'x' });

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    off1();
    fire({ id: 'tab-a', chunk: 'y' });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(2);
  });

  it('stops delivering after unsubscribe and keeps other keys working', () => {
    const { router, fire } = harness();
    const a = vi.fn();
    const b = vi.fn();
    const offA = router.subscribe('tab-a', a);
    router.subscribe('tab-b', b);

    offA();
    fire({ id: 'tab-a', chunk: 'x' });
    fire({ id: 'tab-b', chunk: 'y' });

    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledTimes(1);
  });

  it('__reset drops every listener and unbinds (HMR 兜底,与 fanOut 同语义)', () => {
    const { router, fire, bindCount, unbindCount } = harness();
    router.subscribe('tab-a', vi.fn());
    router.subscribe('tab-b', vi.fn());

    router.__reset();

    expect(unbindCount()).toBe(1);
    router.subscribe('tab-c', vi.fn());
    expect(bindCount()).toBe(2);
    expect(() => fire({ id: 'tab-a', chunk: 'x' })).not.toThrow();
  });
});
