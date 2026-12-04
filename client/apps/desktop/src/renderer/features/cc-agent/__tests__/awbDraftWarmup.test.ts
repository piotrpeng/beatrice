import { describe, expect, it } from 'vitest';

import { createAwbDraftWarmupSlot } from '../awbDraftWarmup';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('AWB 草稿预热槽', () => {
  it('预热还在途就发送:等落库后才交出 id', async () => {
    const slot = createAwbDraftWarmupSlot();
    const create = deferred<string>();
    let stored = false;
    slot.start('k', () => create.promise.then((id) => ((stored = true), id)));

    const taken = slot.take('k');
    create.resolve('sid-1');

    await expect(taken).resolves.toBe('sid-1');
    expect(stored).toBe(true);
    expect(slot.busy).toBe(false);
  });

  it('参数对不上不取用,回收时拿到在途会话的 id', async () => {
    const slot = createAwbDraftWarmupSlot();
    const create = deferred<string>();
    slot.start('k', () => create.promise);

    await expect(slot.take('other')).resolves.toBeNull();
    const recycled = slot.discard();
    create.resolve('sid-2');
    await expect(recycled).resolves.toBe('sid-2');
  });

  it('预热失败:发送拿不到 id,槽清空允许重新预热', async () => {
    const slot = createAwbDraftWarmupSlot();
    const create = deferred<string>();
    slot.start('k', () => create.promise);

    const taken = slot.take('k');
    create.reject(new Error('boom'));

    await expect(taken).resolves.toBeNull();
    expect(slot.busy).toBe(false);
  });
});
