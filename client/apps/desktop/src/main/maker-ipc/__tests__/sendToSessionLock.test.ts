// Modified by the Kwork project.
import { afterEach, describe, expect, it } from 'vitest';

import {
  sendToSessionLocks,
  withSendToSessionLock,
} from '../sendToSessionLock';

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('withSendToSessionLock', () => {
  afterEach(() => {
    sendToSessionLocks.clear();
  });

  it('lets a nested call on the same async chain run instead of waiting on its own lock', async () => {
    const result = await withSendToSessionLock('s1', () =>
      withSendToSessionLock('s1', async () => 'nested'),
    );
    expect(result).toBe('nested');
    // 条目在释放后的下一个微任务才从 map 删除。
    await tick(0);
    expect(sendToSessionLocks.has('s1')).toBe(false);
  });

  it('keeps cross-chain callers mutually exclusive', async () => {
    const order: string[] = [];
    const a = withSendToSessionLock('s2', async () => {
      order.push('a:start');
      await tick(20);
      order.push('a:end');
    });
    const b = withSendToSessionLock('s2', async () => {
      order.push('b');
    });
    await Promise.all([a, b]);
    expect(order).toEqual(['a:start', 'a:end', 'b']);
  });

  it('makes a background call that outlives the critical section queue behind the next holder', async () => {
    const order: string[] = [];
    let escaped!: Promise<string>;
    await withSendToSessionLock('s3', async () => {
      escaped = (async () => {
        await tick(20);
        return withSendToSessionLock('s3', async () => {
          order.push('late');
          return 'late';
        });
      })();
    });
    await withSendToSessionLock('s3', async () => {
      await tick(60);
      order.push('holder');
    });
    await expect(escaped).resolves.toBe('late');
    expect(order).toEqual(['holder', 'late']);
  });
});
