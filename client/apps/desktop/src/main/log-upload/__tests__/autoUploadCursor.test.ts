/**
 * 例行自动上报的增量语义（游标 + 采集窗口）。
 *
 * 锁住三件事，每一条坏掉的后果都是「静默丢日志」或「无限重传」：
 *  1. 游标之后的**新内容**才被读；已经传过的字节不重读。
 *  2. 采集结果交回**结束偏移**，游标据此推进（只在发送成功后才写，见 uploadRunner）。
 *  3. 游标比读窗口更晚时以游标为准；更早时不回退（不重读已传内容）。
 */
import { describe, expect, it } from 'vitest';
import path from 'node:path';

import {
  escapeMainLogContinuationLines,
  RECORD_FORMAT_SENTINEL_MSG,
} from '../../../shared/mainLogRecordFormat';
import { collectLogs, type CollectDeps } from '../collect';
import { AUTO_LOOKBACK_DAYS } from '../limits';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date(2026, 7, 4, 12, 0, 0).getTime();
const LOG_DIR = path.join('/tmp', 'cindy-logs');

function logPath(name: string): string {
  return path.join(LOG_DIR, name);
}

function isoLocal(tsMs: number): string {
  const d = new Date(tsMs);
  const pad = (n: number, w = 2): string => String(n).padStart(w, '0');
  const tzMin = -d.getTimezoneOffset();
  const sign = tzMin >= 0 ? '+' : '-';
  const abs = Math.abs(tzMin);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

function mainLine(tsMs: number, level: string, scope: string, msg: string): string {
  return `[${isoLocal(tsMs)}] [${level}] [${scope}] ${escapeMainLogContinuationLines(msg)}`;
}

function dayKey(tsMs: number): string {
  const d = new Date(tsMs);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function harness(files: Record<string, string>): { deps: CollectDeps; reads: { offset: number; length: number }[] } {
  const reads: { offset: number; length: number }[] = [];
  const deps: CollectDeps = {
    logDir: LOG_DIR,
    listDir: async () =>
      Object.keys(files)
        .map((p) => p.slice(LOG_DIR.length + 1))
        .filter((rel) => !rel.includes(path.sep)),
    openFile: async (filePath) => {
      const content = files[filePath];
      if (content === undefined) return null;
      const buf = Buffer.from(content, 'utf8');
      return {
        size: async () => buf.length,
        read: async (offset: number, length: number) => {
          reads.push({ offset, length });
          return buf.subarray(offset, Math.min(offset + length, buf.length));
        },
        close: async () => undefined,
      };
    },
    now: () => NOW,
    homeDir: '/Users/tester',
    yieldToEventLoop: async () => undefined,
    joinPath: (...parts) => path.join(...parts),
  };
  return { deps, reads };
}

describe('例行自动上报的增量读取', () => {
  it('游标之后的记录才进上报，交回结束偏移', async () => {
    const today = dayKey(NOW);
    const name = `main-${today}.log`;
    // 前 3 行是「已经传过的」，游标指到第 3 行末尾。
    const head = [
      mainLine(NOW - 5_000, 'INFO ', 'logger', RECORD_FORMAT_SENTINEL_MSG),
      mainLine(NOW - 4_000, 'INFO ', 'lifecycle', 'already uploaded 1'),
      mainLine(NOW - 3_000, 'INFO ', 'lifecycle', 'already uploaded 2'),
    ].join('\n');
    const sentinelLine = mainLine(NOW - 2_000, 'WARN ', 'lifecycle', 'fresh line');
    const content = `${head}\n${sentinelLine}\n`;
    const cursorAt = Buffer.byteLength(`${head}\n`, 'utf8');

    const { deps, reads } = harness({ [logPath(name)]: content });
    const result = await collectLogs(deps, {
      reason: 'auto-daily',
      anchors: [],
      startOffsets: { [name]: cursorAt },
      lookbackDays: AUTO_LOOKBACK_DAYS,
      recordCap: Number.POSITIVE_INFINITY,
    });

    // 数据读只有一次，且从游标处开始（offset 0 的那条是格式哨兵探测，固定读文件头 512B）。
    const dataReads = reads.filter((r) => r.offset !== 0);
    expect(dataReads).toHaveLength(1);
    expect(dataReads[0].offset).toBe(cursorAt);
    const messages = result.records.map((r) => r.msg);
    expect(messages).toContain('fresh line');
    expect(messages.filter((m) => m.startsWith('already uploaded'))).toHaveLength(0);
    // 结束偏移 = 读到文件末尾。
    expect(result.endOffsets[name]).toBe(Buffer.byteLength(content, 'utf8'));
  });

  it('游标已经追上文件末尾 ⇒ 连读都不读，且不交回偏移', async () => {
    const today = dayKey(NOW);
    const name = `main-${today}.log`;
    const content = `${mainLine(NOW - 1_000, 'INFO ', 'logger', RECORD_FORMAT_SENTINEL_MSG)}\n`;

    const { deps, reads } = harness({ [logPath(name)]: content });
    const result = await collectLogs(deps, {
      reason: 'auto-daily',
      anchors: [],
      startOffsets: { [name]: Buffer.byteLength(content, 'utf8') },
      lookbackDays: AUTO_LOOKBACK_DAYS,
      recordCap: Number.POSITIVE_INFINITY,
    });

    expect(reads).toHaveLength(0);
    expect(result.records).toHaveLength(0);
    expect(result.endOffsets[name]).toBeUndefined();
  });

  it('整份跳过的遗留格式文件也推进到 EOF（否则每次白扫一遍）', async () => {
    const today = dayKey(NOW);
    const name = `main-${today}.log`;
    // 没有格式哨兵 ⇒ 视为升级前的存量文件，整份跳过。
    const content = `${mainLine(NOW - 1_000, 'INFO ', 'lifecycle', 'legacy line')}\n`;

    const { deps } = harness({ [logPath(name)]: content });
    const result = await collectLogs(deps, {
      reason: 'auto-daily',
      anchors: [],
      startOffsets: {},
      lookbackDays: AUTO_LOOKBACK_DAYS,
      recordCap: Number.POSITIVE_INFINITY,
    });

    expect(result.records).toHaveLength(0);
    expect(result.endOffsets[name]).toBe(Buffer.byteLength(content, 'utf8'));
  });

  it('不传 startOffsets ⇒ 行为与手动路径一致（读尾部窗口）', async () => {
    const today = dayKey(NOW);
    const name = `main-${today}.log`;
    const content = [
      mainLine(NOW - 2_000, 'INFO ', 'logger', RECORD_FORMAT_SENTINEL_MSG),
      mainLine(NOW - 1_000, 'WARN ', 'lifecycle', 'tail line'),
    ].join('\n');

    const { deps, reads } = harness({ [logPath(name)]: content });
    const result = await collectLogs(deps, { reason: 'manual', anchors: [] });

    expect(reads[0].offset).toBe(0); // 整份在预算内 ⇒ 从头读
    expect(result.records.map((r) => r.msg)).toContain('tail line');
  });

  it('回溯窗口可由 lookbackDays 放宽（例行路径比手动宽）', async () => {
    // 六天前那份文件：手动默认 2 天窗口看不到它，例行 7 天能看到。
    const oldDay = dayKey(NOW - 6 * DAY_MS);
    const name = `main-${oldDay}.log`;
    const content = [
      mainLine(NOW - 6 * DAY_MS, 'INFO ', 'logger', RECORD_FORMAT_SENTINEL_MSG),
      mainLine(NOW - 6 * DAY_MS + 1000, 'WARN ', 'lifecycle', 'six days ago'),
    ].join('\n');

    const { deps } = harness({ [logPath(name)]: content });
    const manual = await collectLogs(deps, { reason: 'manual', anchors: [] });
    expect(manual.records.map((r) => r.msg)).not.toContain('six days ago');

    const daily = await collectLogs(deps, {
      reason: 'auto-daily',
      anchors: [],
      startOffsets: {},
      lookbackDays: AUTO_LOOKBACK_DAYS,
      recordCap: Number.POSITIVE_INFINITY,
    });
    expect(daily.records.map((r) => r.msg)).toContain('six days ago');
  });
});
