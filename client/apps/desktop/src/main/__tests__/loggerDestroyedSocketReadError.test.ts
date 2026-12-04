import { describe, expect, it } from 'vitest';

import { isDestroyedSocketReadError } from '../logger';

/**
 * 1.0.0 线上闪退的真实异常形态: socket 被 destroy 后仍有字节在路上, Node 的
 * onStreamRead 拿正数 nread 去造 ErrnoException, getSystemErrorName 只收负整数。
 * 这个异常从 libuv 读回调冒出来, socket 的 'error' 监听器接不到, 直接落到
 * uncaughtException —— 放行它是为了不让一个读回调杀掉整个 App。
 */
function realOnStreamReadError(): Error {
  const err = new RangeError(
    'The value of "err" is out of range. It must be a negative integer. Received 6',
  ) as NodeJS.ErrnoException;
  err.code = 'ERR_OUT_OF_RANGE';
  err.stack = [
    'RangeError [ERR_OUT_OF_RANGE]: The value of "err" is out of range. It must be a negative integer. Received 6',
    '    at Object.getSystemErrorName (node:util:454:11)',
    '    at new ErrnoException (node:internal/errors:733:23)',
    '    at TCP.onStreamRead (node:internal/stream_base_commons:216:20)',
  ].join('\n');
  return err;
}

describe('isDestroyedSocketReadError', () => {
  it('放行 destroy 后读回调抛出的 RangeError', () => {
    expect(isDestroyedSocketReadError(realOnStreamReadError())).toBe(true);
  });

  it('不放行普通的越界读 —— 只认 code 会把一整类真 bug 静默吞掉', () => {
    let caught: unknown;
    try {
      Buffer.alloc(4).readUInt32BE(10);
    } catch (err) {
      caught = err;
    }
    expect((caught as NodeJS.ErrnoException | undefined)?.code).toBe('ERR_OUT_OF_RANGE');
    expect(isDestroyedSocketReadError(caught)).toBe(false);
  });

  it('不放行栈里含 onStreamRead 但 code 不同的异常', () => {
    const err = new Error('boom') as NodeJS.ErrnoException;
    err.code = 'ECONNRESET';
    err.stack = 'Error: boom\n    at TCP.onStreamRead (node:internal/stream_base_commons:216:20)';
    expect(isDestroyedSocketReadError(err)).toBe(false);
  });

  it('不放行非对象与无栈的值', () => {
    expect(isDestroyedSocketReadError(undefined)).toBe(false);
    expect(isDestroyedSocketReadError('ERR_OUT_OF_RANGE')).toBe(false);
    expect(isDestroyedSocketReadError({ code: 'ERR_OUT_OF_RANGE' })).toBe(false);
  });
});
