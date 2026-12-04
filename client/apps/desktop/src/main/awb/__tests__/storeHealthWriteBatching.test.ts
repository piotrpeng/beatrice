/**
 * storeHealthWriteBatching.test.ts — E10 健康标记写盘合并。
 *
 * 判据（冻结决策）：
 *   1. 100 次 markAwbOk / markAwbError 落在 1 秒合并窗口内时，实际写盘次数有界
 *      （每窗口一次），且最终文件内容与最后一次标记一致；
 *   2. 凭证路径（save / clear / logout）立即 durable —— 写盘计数 +1，零延迟；
 *   3. 凭证代次防乱序：合并窗口挂起期间换号，旧 health 的迟写绝不覆盖新 profile；
 *   4. quit flush：退出路径同步冲掉挂起的 health 写。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AwbConnectionState } from '../store';

type WriteLog = Array<{ path: string; contents: string }>;

const h = vi.hoisted(() => ({
  writes: [] as WriteLog,
}));

vi.mock('electron', () => ({
  app: { getPath: () => 'C:\\tmp', on: vi.fn() },
}));

vi.mock('../../utils/atomicWriteFile', async () => {
  const actual = await vi.importActual<typeof import('../../utils/atomicWriteFile')>(
    '../../utils/atomicWriteFile',
  );
  return {
    ...actual,
    atomicWriteFileSync: (filePath: string, contents: string): void => {
      h.writes.push({ path: filePath, contents });
    },
  };
});

vi.mock('../controlPlaneUrl', async () => {
  const actual = await vi.importActual<typeof import('../controlPlaneUrl')>('../controlPlaneUrl');
  return {
    ...actual,
    bakedInAwbControlPlaneUrl: () => 'http://baked-in.example.test',
  };
});

import {
  __testing,
  bumpAwbCredentialsGeneration,
  clearAwbSessionCredentials,
  markAwbError,
  markAwbOk,
  saveAwbSessionCredentials,
  type AwbSessionCredentials,
} from '../store';

const baseCredentials: AwbSessionCredentials = {
  user: 'user-1',
  operator: 'alice',
  displayName: 'Alice',
  nodeId: 'node-a',
  nodeUrl: 'https://node-a.example',
  nodeAccessToken: 'node-secret-a',
  nodeExpiresAt: 200,
};

/** 写盘计数（只统计 awb-session.json 的写，不区分 temp/bak —— mock 层就是主文件写）。 */
function writeCount(): number {
  return h.writes.length;
}

function lastWrittenState(): AwbConnectionState {
  const last = h.writes.at(-1);
  if (!last) throw new Error('no write recorded');
  return JSON.parse(last.contents) as AwbConnectionState;
}

beforeEach(() => {
  h.writes.length = 0;
  vi.useFakeTimers();
  __testing.resetCache();
  __testing.resetHealthWriterForTest();
  // 让每次用例从「未配置」的干净状态开始（save 会立即 durable）。
  clearAwbSessionCredentials();
  h.writes.length = 0;
});

describe('AWB health marker write batching (E10)', () => {
  it('caps 100 health markers to a bounded number of disk writes and keeps the final value', async () => {
    saveAwbSessionCredentials(baseCredentials);
    const baseline = writeCount();

    for (let i = 0; i < 100; i += 1) {
      if (i % 2 === 0) markAwbOk();
      else markAwbError(`boom ${i}`);
    }

    // 1 秒合并窗口内不落盘（异步 writer 稍后合并成一次写）。
    expect(writeCount()).toBe(baseline);

    await vi.runAllTimersAsync();

    // 100 次标记合并后有界：允许窗口边界上的极少数额外写，但必须远小于 100。
    const healthWrites = writeCount() - baseline;
    expect(healthWrites).toBeGreaterThan(0);
    expect(healthWrites).toBeLessThanOrEqual(3);

    // 最终值正确：最后一次是 error 标记（i=99）。
    const final = lastWrittenState();
    expect(final.lastError).toBe('boom 99');
    expect(final.profile?.operator).toBe('alice');
  });

  it('keeps the snapshot return value immediate even though the disk write is deferred', () => {
    saveAwbSessionCredentials(baseCredentials);
    const snap = markAwbOk();
    expect(snap.lastOkAt).not.toBeNull();
    expect(snap.lastError).toBeNull();
    const errSnap = markAwbError('down');
    expect(errSnap.lastError).toBe('down');
  });

  it('persists credentials synchronously with zero debounce', () => {
    saveAwbSessionCredentials(baseCredentials);
    const afterSave = writeCount();
    expect(afterSave).toBeGreaterThan(0);
    expect(lastWrittenState().profile?.nodeAccessToken).toBe('node-secret-a');

    clearAwbSessionCredentials();
    // 登出立即 durable：+1 次写，不进合并窗口。
    expect(writeCount()).toBe(afterSave + 1);
    expect(lastWrittenState().profile).toBeNull();
  });

  it('never lets a stale health write scheduled before a credential change clobber the new profile', async () => {
    saveAwbSessionCredentials(baseCredentials);
    markAwbOk();
    // 凭证变化（换号）：立即 durable，代次 +1。
    saveAwbSessionCredentials({ ...baseCredentials, operator: 'bob', nodeId: 'node-b' });
    const baseline = writeCount();

    // 换号前安排的 health 写现在才到点 —— 它拿到的必须是新状态（或被代次丢弃），
    // 绝不能把 bob 的 profile 覆盖回 alice。
    await vi.runAllTimersAsync();

    for (const w of h.writes.slice(baseline)) {
      const state = JSON.parse(w.contents) as AwbConnectionState;
      expect(state.profile?.operator).toBe('bob');
    }
  });

  it('still persists a health error message after the credentials generation advanced', async () => {
    // 代次保护只拦「旧 health 覆盖新 profile」；健康标记本身在任何代次下都要能落盘。
    saveAwbSessionCredentials(baseCredentials);
    bumpAwbCredentialsGeneration();
    markAwbError('still reported');
    await vi.runAllTimersAsync();
    expect(lastWrittenState().lastError).toBe('still reported');
    expect(lastWrittenState().profile?.operator).toBe('alice');
  });

  it('flushes a pending health write synchronously on quit', () => {
    saveAwbSessionCredentials(baseCredentials);
    const baseline = writeCount();
    markAwbOk();
    expect(writeCount()).toBe(baseline);
    __testing.flushPendingHealthWriteForTest();
    expect(writeCount()).toBe(baseline + 1);
    expect(lastWrittenState().lastOkAt).not.toBeNull();
  });
});
