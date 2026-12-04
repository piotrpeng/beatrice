/**
 * 送往自建 Server 的锁。
 *
 * 重点三条：
 *  - **载荷形状**：原始时间戳作为普通字段携带（服务端另记 receivedAt，不覆盖它，否则崩溃
 *    时间线失真）；每条都带 uploadCode。
 *  - **部分成功算失败**：调用方靠「确实传成功且非空」才清除待补传标记，部分成功当成功会让
 *    剩下的记录永远补不上。
 *  - **单批超时**：RPC 通道自己不带超时，挂死的连接必须被这一层判失败，不能把上报卡住。
 */
// Modified by the Kwork project.
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BATCH_TIMEOUT_MS, MAX_BATCH_BYTES, MAX_LOGS_PER_BATCH } from '../limits';
import { sendLogs, splitBatches, toWireTags, type LogUploadBatch } from '../logSink';
import type { LogUploadMeta, LogUploadTarget, UploadRecord } from '../types';

const TARGET: LogUploadTarget = {
  serverUrl: 'https://node.example.com',
  operator: 'marcus',
};

const META: LogUploadMeta = {
  uploadCode: 'ABCD-2345',
  userId: 'user-1',
  deviceId: 'device-1',
  appVersion: '1.2.3',
  region: 'cn',
  platform: 'darwin',
  arch: 'arm64',
  osVersion: '24.6.0',
  uiLanguage: 'zh-CN',
  reason: 'manual',
};

function record(i: number, msg = `line ${i}`): UploadRecord {
  return {
    ts: `2026-08-04T10:00:${String(i % 60).padStart(2, '0')}.000+08:00`,
    level: 'info',
    src: 'main',
    scope: 'lifecycle',
    msg,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('toWireTags', () => {
  it('带上排障需要的全部维度', () => {
    expect(toWireTags(META)).toMatchObject({
      uploadCode: 'ABCD-2345',
      userId: 'user-1',
      deviceId: 'device-1',
      appVersion: '1.2.3',
      region: 'cn',
      platform: 'darwin',
      arch: 'arm64',
      osVersion: '24.6.0',
      uiLanguage: 'zh-CN',
      reason: 'manual',
    });
  });

  it('未登录时不写 userId（显式空串会让后台的有值/无值判断变复杂）', () => {
    expect(toWireTags({ ...META, userId: '' })).not.toHaveProperty('userId');
  });

  it('崩溃路径带 crashToken 与 crashAtMs（把即时与补传两次归组）', () => {
    const tags = toWireTags({
      ...META,
      reason: 'crash-backfill',
      crashToken: 'deadbeef',
      crashAtMs: 1_775_000_000_000,
    });
    expect(tags.crashToken).toBe('deadbeef');
    expect(tags.crashAtMs).toBe(1_775_000_000_000);
  });
});

describe('splitBatches', () => {
  it('条数上限切批', () => {
    const records = Array.from({ length: MAX_LOGS_PER_BATCH * 2 + 3 }, (_, i) => record(i));
    const batches = splitBatches(records, META.uploadCode);
    expect(batches).toHaveLength(3);
    expect(batches[0]).toHaveLength(MAX_LOGS_PER_BATCH);
    expect(batches[2]).toHaveLength(3);
  });

  it('字节上限切批（单条很大时批变小）', () => {
    const big = 'x'.repeat(400 * 1024);
    const records = [record(1, big), record(2, big), record(3, big), record(4, big)];
    const batches = splitBatches(records, META.uploadCode);
    expect(batches.length).toBeGreaterThan(1);
  });

  it('每条记录都带 uploadCode（不依赖 __tags__ 的服务端索引配置）', () => {
    const batches = splitBatches([record(1)], META.uploadCode);
    expect(batches[0][0].uploadCode).toBe(META.uploadCode);
  });

  it('原始时间戳作为普通字段携带，不被上报时刻覆盖', () => {
    const batches = splitBatches([record(7)], META.uploadCode);
    expect(batches[0][0].ts).toBe('2026-08-04T10:00:07.000+08:00');
  });

  it('空输入 ⇒ 空批次列表', () => {
    expect(splitBatches([], META.uploadCode)).toEqual([]);
  });

  /**
   * 2026-08-04 review P2 的回归锁：原先按 `JSON.stringify(log).length`（UTF-16 码元数）算
   * 预算，中文一个字符算 1 而实际 3 字节——**低估**，会让批在编码后超过服务端上限被整批拒收。
   */
  it('⚠️ 中文正文按 UTF-8 字节算预算：编码后的真实 body 不超过上限', () => {
    // 30 万个中文字符 ≈ 90 万 UTF-8 字节,但只有 30 万 UTF-16 码元 —— 按码元算会判成一批。
    const cjk = '中'.repeat(300 * 1024);
    const batches = splitBatches([record(1, cjk), record(2, cjk)], META.uploadCode);
    for (const batch of batches) {
      const body = JSON.stringify({ meta: toWireTags(META), logs: batch });
      expect(Buffer.byteLength(body, 'utf8')).toBeLessThanOrEqual(MAX_BATCH_BYTES);
    }
  });

  it('emoji（代理对）同样按字节算', () => {
    const emoji = '🙂'.repeat(200 * 1024); // 2 码元 / 4 字节
    const batches = splitBatches([record(1, emoji)], META.uploadCode);
    expect(batches).toHaveLength(1);
    expect(
      Buffer.byteLength(JSON.stringify(batches[0]), 'utf8'),
    ).toBeGreaterThan(JSON.stringify(batches[0]).length);
  });
});

describe('sendLogs', () => {
  it('全部批次成功 ⇒ ok', async () => {
    const sendBatch = vi.fn(async () => undefined);
    const records = Array.from({ length: MAX_LOGS_PER_BATCH + 1 }, (_, i) => record(i));

    const result = await sendLogs({ sendBatch }, TARGET, META, records);

    expect(result).toEqual({ ok: true, batches: 2, records: MAX_LOGS_PER_BATCH + 1 });
    expect(sendBatch).toHaveBeenCalledTimes(2);
  });

  it('每批都带 meta 与 logs，meta 里有 uploadCode', async () => {
    const sendBatch = vi.fn<(batch: LogUploadBatch) => Promise<void>>(async () => undefined);
    await sendLogs({ sendBatch }, TARGET, META, [record(1)]);

    const [batch] = sendBatch.mock.calls[0];
    expect(batch.logs).toHaveLength(1);
    expect(batch.meta.uploadCode).toBe(META.uploadCode);
    expect(batch.logs[0].ts).toBe('2026-08-04T10:00:01.000+08:00');
  });

  /** 凭证由 sendBatch 的实现持有(createAwbNodeClient),绝不能出现在载荷里。 */
  it('⚠️ 载荷里没有任何 token 字段', async () => {
    const sendBatch = vi.fn<(batch: LogUploadBatch) => Promise<void>>(async () => undefined);
    await sendLogs({ sendBatch }, TARGET, META, [record(1)]);
    const serialized = JSON.stringify(sendBatch.mock.calls[0][0]);
    expect(serialized.toLowerCase()).not.toContain('token');
  });

  it('某一批失败 ⇒ 整次判失败，且停止后续批次', async () => {
    const sendBatch = vi
      .fn<(batch: LogUploadBatch) => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('403 forbidden'))
      .mockResolvedValue(undefined);
    const records = Array.from({ length: MAX_LOGS_PER_BATCH * 3 }, (_, i) => record(i));

    const result = await sendLogs({ sendBatch }, TARGET, META, records);

    expect(result).toEqual({
      ok: false,
      batches: 1,
      sentRecords: MAX_LOGS_PER_BATCH,
      status: 0,
      error: '403 forbidden',
    });
    // 第三批不该被发出去。
    expect(sendBatch).toHaveBeenCalledTimes(2);
  });

  it('网络层失败 ⇒ status 0（调用方据此保留待补传标记）', async () => {
    const sendBatch = vi.fn(async () => {
      throw new Error('getaddrinfo ENOTFOUND');
    });

    const result = await sendLogs({ sendBatch }, TARGET, META, [record(1)]);

    expect(result).toEqual({ ok: false, batches: 0, sentRecords: 0, status: 0,
      error: 'getaddrinfo ENOTFOUND' });
  });

  /**
   * RPC 通道(`AwbHttpClient.rpc`)不传 signal、自己不带超时。没有这道闸时一个挂死的连接会把
   * 整次上报永久卡住 —— 崩溃即时路径正跑在退出链上,卡住比传丢更糟。
   */
  it('⚠️ 单批挂起超过上限 ⇒ 判失败，不无限等待', async () => {
    vi.useFakeTimers();
    const sendBatch = vi.fn(() => new Promise<void>(() => undefined));

    const pending = sendLogs({ sendBatch }, TARGET, META, [record(1)]);
    await vi.advanceTimersByTimeAsync(BATCH_TIMEOUT_MS + 1);

    expect(await pending).toEqual({ ok: false, batches: 0, sentRecords: 0, status: 0,
      error: 'log upload batch timed out' });
  });
});
