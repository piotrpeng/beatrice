import { describe, expect, it, vi } from 'vitest';
import type { RateLimitSnapshot } from '../../usageBroadcaster';
import { createAwbCodexUsageReader } from '../awbCodexUsageReader';

const snapshot = (usedPercent: number) => ({ primary: { usedPercent }, source: 'codex-app-server' });

function setup() {
  let identity: string | null = 'marcus@codex-node';
  let changed!: () => void;
  const fetchSnapshot = vi.fn(async (_unavailable: () => void): Promise<RateLimitSnapshot | null> => snapshot(40));
  const clearSnapshot = vi.fn(async () => {});
  const readCachedSnapshot = vi.fn(async (): Promise<RateLimitSnapshot | null> => null);
  const recordSnapshot = vi.fn(async (_snapshot: RateLimitSnapshot, _isCurrent: () => boolean) => {});
  const read = createAwbCodexUsageReader({
    readIdentity: () => identity,
    onIdentityChanged: (cb) => { changed = cb; return () => {}; },
    fetchSnapshot, clearSnapshot, readCachedSnapshot, recordSnapshot, onError: vi.fn(),
  });
  return { read, fetchSnapshot, clearSnapshot, readCachedSnapshot, recordSnapshot,
    change(next: string | null) { identity = next; changed(); },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('AWB Codex quota ownership', () => {
  it('迁到只有 Claude 的节点，查询失败也不带旧 Codex 额度', async () => {
    const s = setup();
    expect(await s.read()).toEqual(snapshot(40));
    s.change('marcus@claude-node');
    s.fetchSnapshot.mockResolvedValueOnce(null);
    expect(await s.read()).toBeNull();
    expect(s.recordSnapshot).toHaveBeenCalledTimes(1);
    expect(s.clearSnapshot).toHaveBeenCalledTimes(2);
  });

  it('同节点临时失败保留成功快照，明确没有订阅则清空并广播', async () => {
    const s = setup();
    await s.read();
    s.fetchSnapshot.mockResolvedValueOnce(null);
    expect(await s.read()).toEqual(snapshot(40));
    s.fetchSnapshot.mockRejectedValueOnce(new Error('offline'));
    expect(await s.read()).toEqual(snapshot(40));
    s.fetchSnapshot.mockImplementationOnce(async (unavailable) => { unavailable(); return null; });
    expect(await s.read()).toBeNull();
    expect(s.clearSnapshot).toHaveBeenCalledTimes(2);
  });

  it('A→B→A 后旧请求仍作废，新节点不被旧 singleflight 堵住', async () => {
    const s = setup();
    const old = deferred<ReturnType<typeof snapshot>>();
    s.fetchSnapshot.mockReturnValueOnce(old.promise);
    const pending = s.read();
    await vi.waitFor(() => expect(s.fetchSnapshot).toHaveBeenCalledTimes(1));
    s.change('marcus@claude-node');
    expect(await s.read()).toEqual(snapshot(40));
    s.change('marcus@codex-node');
    s.fetchSnapshot.mockResolvedValueOnce(snapshot(55));
    expect(await s.read()).toEqual(snapshot(55));
    old.resolve(snapshot(10));
    expect(await pending).toBeNull();
    expect(s.recordSnapshot).toHaveBeenCalledTimes(2);
  });

  it('续票不清额度，换账号和登出立即清，写入守卫能识别迁移', async () => {
    const s = setup();
    await s.read();
    const guard = s.recordSnapshot.mock.calls[0][1] as () => boolean;
    expect(guard()).toBe(true);
    s.change('marcus@codex-node');
    expect(s.clearSnapshot).toHaveBeenCalledTimes(1);
    s.change('alice@codex-node');
    expect(guard()).toBe(false);
    s.change(null);
    expect(await s.read()).toBeNull();
    expect(s.clearSnapshot).toHaveBeenCalledTimes(3);
  });

  it('查询临时失败不会用旧 RPC 数值覆盖 daemon 更近的额度', async () => {
    const s = setup();
    await s.read();
    s.readCachedSnapshot.mockResolvedValue(snapshot(70));
    s.fetchSnapshot.mockResolvedValue(null);
    expect(await s.read()).toEqual(snapshot(70));
  });

  it('会话订阅推送持有创建时的身份守卫，迁移后不能写新节点额度', () => {
    const s = setup();
    const current = s.read.captureIdentity();
    expect(current()).toBe(true);
    s.change('marcus@codex-node');
    expect(current()).toBe(true);
    s.change('marcus@claude-node');
    expect(current()).toBe(false);
    s.change('marcus@codex-node');
    expect(current()).toBe(false);
  });

  it('并发消费者共享同一轮 RPC', async () => {
    const s = setup();
    const a = s.read();
    const b = s.read();
    expect(a).toBe(b);
    await Promise.all([a, b]);
    expect(s.fetchSnapshot).toHaveBeenCalledTimes(1);
  });
});
