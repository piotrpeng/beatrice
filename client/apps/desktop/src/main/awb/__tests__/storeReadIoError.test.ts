/**
 * readRaw() 的 catch 分两类:
 *   - 读文件的 I/O 错误(EBUSY/EPERM/EACCES/EMFILE 等):不删文件、不缓存空状态,
 *     下次调用重读,只记 warn。
 *   - JSON 解析失败 / 字段校验不过:文件内容确实不可用,删文件、记 warn。
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const userDataDir = mkdtempSync(join(tmpdir(), 'awb-store-read-io-error-'));

vi.mock('electron', () => ({
  app: { getPath: () => userDataDir, on: vi.fn() },
}));

const warn = vi.hoisted(() => vi.fn());
vi.mock('../../logger.js', () => ({
  createLogger: () => ({
    info: vi.fn(),
    debug: vi.fn(),
    warn,
    error: vi.fn(),
  }),
}));

// 只劫持 readFileSync,一次性抛出注入的错误后自动恢复——其余 fs 调用
// (existsSync / writeFileSync / rmSync / atomicWriteFileSync 内部用到的)照旧走真实文件系统。
const nextReadFileSyncError = vi.hoisted(() => ({ current: null as NodeJS.ErrnoException | null }));
vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  const readFileSync = ((...args: Parameters<typeof actual.readFileSync>) => {
    if (nextReadFileSyncError.current) {
      const err = nextReadFileSyncError.current;
      nextReadFileSyncError.current = null;
      throw err;
    }
    return (actual.readFileSync as (...a: unknown[]) => unknown)(...args);
  }) as typeof actual.readFileSync;
  return { ...actual, readFileSync, default: { ...actual, readFileSync } };
});

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

import { __testing, readAwbSessionCredentials, saveAwbSessionCredentials } from '../store.js';

const credentials = {
  user: 'user-1',
  operator: 'alice',
  displayName: 'Alice',
  nodeId: 'node-a',
  nodeUrl: 'https://node-a.example',
  nodeAccessToken: 'node-secret-a',
  nodeExpiresAt: Date.now() + 900_000,
};

const sessionFile = join(userDataDir, 'awb-session.json');

beforeEach(() => {
  __testing.resetCache();
  warn.mockClear();
  nextReadFileSyncError.current = null;
  if (existsSync(sessionFile)) rmSync(sessionFile, { force: true });
});

afterAll(() => {
  rmSync(userDataDir, { recursive: true, force: true });
});

describe('readRaw I/O 错误 vs 内容损坏', () => {
  it('瞬时 I/O 错误(EBUSY)不删文件、不缓存空状态,下次调用重读', () => {
    saveAwbSessionCredentials(credentials);
    expect(existsSync(sessionFile)).toBe(true);
    const onDiskBefore = readFileSync(sessionFile, 'utf8');
    __testing.resetCache();

    const err = new Error('resource busy or locked') as NodeJS.ErrnoException;
    err.code = 'EBUSY';
    nextReadFileSyncError.current = err;

    // 命中 I/O 错误的这次调用看到空状态,但不应该删文件、也不应该缓存。
    expect(readAwbSessionCredentials()).toBeNull();
    expect(existsSync(sessionFile)).toBe(true);
    expect(readFileSync(sessionFile, 'utf8')).toBe(onDiskBefore);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('I/O'),
      expect.objectContaining({ code: 'EBUSY' }),
    );

    // 下次调用重新读盘(没有残留的注入错误),凭证还在。
    const restored = readAwbSessionCredentials();
    expect(restored?.operator).toBe('alice');
  });

  it('JSON 解析失败:删文件、记 warn、返回空状态', () => {
    writeFileSync(sessionFile, '{not json');
    __testing.resetCache();

    expect(readAwbSessionCredentials()).toBeNull();
    expect(existsSync(sessionFile)).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      'awb-session.json invalid; credentials reset',
      expect.objectContaining({ reason: expect.any(String) }),
    );
  });

  it('字段校验失败(缺 nodeAccessToken):删文件、记 warn', () => {
    writeFileSync(
      sessionFile,
      JSON.stringify({
        profile: {
          user: 'user-1',
          operator: 'alice',
          displayName: 'Alice',
          nodeId: 'node-a',
          nodeUrl: 'https://node-a.example',
          // nodeAccessToken 缺失
          nodeExpiresAt: Date.now() + 900_000,
        },
        lastControlPlaneUrl: null,
        legacyRecoveryControlPlaneUrl: null,
        lastOkAt: null,
        lastError: null,
      }),
    );
    __testing.resetCache();

    expect(readAwbSessionCredentials()).toBeNull();
    expect(existsSync(sessionFile)).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      'awb-session.json invalid; credentials reset',
      expect.objectContaining({ reason: expect.stringContaining('nodeAccessToken') }),
    );
  });
});
