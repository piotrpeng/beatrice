import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * AWB 样本来源：统计必须读 Server operator 的 claude-home，而不是桌面本机
 * `~/.claude`（AWB 会话跑在容器里，本机那份是空的）。
 */

const listTranscripts = vi.fn();
const readTranscriptChunk = vi.fn();

vi.mock('../../awb/fsBridge.js', () => ({
  awbListTranscripts: (...args: unknown[]) => listTranscripts(...args),
  awbReadTranscriptChunk: (...args: unknown[]) => readTranscriptChunk(...args),
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ warn: () => {}, info: () => {}, error: () => {}, debug: () => {} }),
}));

const nowMs = Date.UTC(2026, 5, 22, 12);

let awbTranscriptProvider: typeof import('../awbUsageSource')['awbTranscriptProvider'];
let resetAwbTranscriptStatCache: typeof import('../awbUsageSource')['resetAwbTranscriptStatCache'];

beforeEach(async () => {
  vi.resetModules();
  listTranscripts.mockReset();
  readTranscriptChunk.mockReset();
  const mod = await import('../awbUsageSource');
  awbTranscriptProvider = mod.awbTranscriptProvider;
  resetAwbTranscriptStatCache = mod.resetAwbTranscriptStatCache;
  resetAwbTranscriptStatCache();
});

afterEach(() => {
  resetAwbTranscriptStatCache();
});

describe('awbTranscriptProvider.discover', () => {
  it('maps server transcripts to claude-code sources with stable subagent ids', async () => {
    listTranscripts.mockResolvedValue({
      files: [
        { path: '/home/op/.xdt-server/v1/claude-home/projects/-repo/sess-a.jsonl', sizeBytes: 10, mtimeMs: nowMs },
        {
          path: '/home/op/.xdt-server/v1/claude-home/projects/-repo/sess-a/subagents/agent-a.jsonl',
          sizeBytes: 5,
          mtimeMs: nowMs - 1000,
        },
      ],
      truncated: false,
    });

    const result = await awbTranscriptProvider.discover({ nowMs });

    expect(result.hadDiscoveryFailure).toBe(false);
    expect(result.sources.map((s) => s.agentKind)).toEqual(['claude-code', 'claude-code']);
    expect(result.sources[0].sdkSessionId).toBe('sess-a');
    expect(result.sources[0].sessionId).toBe('claude-sess-a');
    // 子代理与父会话同名，必须靠路径 hash 后缀区分，否则两份记录会互相覆盖。
    expect(result.sources[1].sdkSessionId).toMatch(/^agent-a-[0-9a-f]{12}$/);
  });

  /**
   * codex 的记录在另一个 rollout 根(`codex-home/{sessions,archived_sessions}`)下。
   * 此前这里只问 Claude 一个引擎、并把每条来源无条件盖成 `claude-code`,后果是
   * **AWB/SSH 上 codex 会话的技能用量恒为 0** —— 界面上看起来像"这个技能没人用过",
   * 而不是任何可读的错误。
   */
  it('两个引擎各列一次,codex 的记录标成 codex 而不是盖成 claude-code', async () => {
    listTranscripts.mockImplementation(async (agent: string) =>
      agent === 'codex'
        ? {
            files: [
              {
                path: '/home/op/.xdt-server/v1/codex-home/sessions/2026/09/07/rollout-2026-09-07-thread-x.jsonl',
                sizeBytes: 7,
                mtimeMs: nowMs,
              },
            ],
            truncated: false,
          }
        : {
            files: [
              {
                path: '/home/op/.xdt-server/v1/claude-home/projects/-repo/sess-c.jsonl',
                sizeBytes: 9,
                mtimeMs: nowMs,
              },
            ],
            truncated: false,
          },
    );

    const result = await awbTranscriptProvider.discover({ nowMs });

    expect(listTranscripts.mock.calls.map((c) => c[0])).toEqual(['claude-code', 'codex']);
    const byKind = Object.fromEntries(result.sources.map((s) => [s.agentKind, s.sessionId]));
    expect(byKind['claude-code']).toBe('claude-sess-c');
    expect(byKind['codex']).toBe('codex-rollout-2026-09-07-thread-x');
  });

  it('parses posix server paths even when the desktop runs on win32', async () => {
    listTranscripts.mockResolvedValue({
      files: [{ path: '/home/op/.xdt-server/v1/claude-home/projects/-repo/sess-b.jsonl', sizeBytes: 1, mtimeMs: nowMs }],
      truncated: false,
    });

    const result = await awbTranscriptProvider.discover({ nowMs, platform: 'win32' });

    expect(result.sources[0].sdkSessionId).toBe('sess-b');
  });

  it('reports a discovery failure instead of throwing when the server is unreachable', async () => {
    listTranscripts.mockRejectedValue(new Error('AWB session not configured'));

    const result = await awbTranscriptProvider.discover({ nowMs });

    // 不能把「拿不到样本」变成异常：已入库的统计要照常展示，也不能触发过期清理。
    expect(result).toEqual({ sources: [], hadDiscoveryFailure: true });
  });

  it('only asks the server for transcripts inside the 30-day window', async () => {
    listTranscripts.mockResolvedValue({ files: [], truncated: false });

    await awbTranscriptProvider.discover({ nowMs });

    const sinceMs = listTranscripts.mock.calls[0][1].sinceMs as number;
    expect(sinceMs).toBeGreaterThan(0);
    expect(sinceMs).toBeLessThan(nowMs);
  });
});

describe('awbTranscriptProvider.readTranscriptFile', () => {
  it('concatenates chunks until eof', async () => {
    readTranscriptChunk
      .mockResolvedValueOnce({ content: '{"a":1}\n', offset: 0, nextOffset: 8, eof: false, reset: false })
      .mockResolvedValueOnce({ content: '{"a":2}\n', offset: 8, nextOffset: 16, eof: true, reset: false });

    const text = await awbTranscriptProvider.readTranscriptFile('/home/op/.xdt-server/v1/claude-home/projects/-repo/x.jsonl');

    expect(text).toBe('{"a":1}\n{"a":2}\n');
    expect(readTranscriptChunk).toHaveBeenNthCalledWith(2, 'claude-code', '/home/op/.xdt-server/v1/claude-home/projects/-repo/x.jsonl', 8);
  });

  it('drops what it already read when the server reports a rotation', async () => {
    readTranscriptChunk
      .mockResolvedValueOnce({ content: 'stale\n', offset: 0, nextOffset: 6, eof: false, reset: false })
      .mockResolvedValueOnce({ content: 'fresh\n', offset: 0, nextOffset: 6, eof: true, reset: true });

    const text = await awbTranscriptProvider.readTranscriptFile('/home/op/.xdt-server/v1/claude-home/projects/-repo/x.jsonl');

    // 轮转后拼接两段会造出一份根本不存在的 transcript,解析结果全是假的。
    expect(text).toBe('fresh\n');
  });

  it('stops when a chunk makes no progress', async () => {
    readTranscriptChunk.mockResolvedValue({
      content: '',
      offset: 4,
      nextOffset: 4,
      eof: false,
      reset: false,
    });

    const text = await awbTranscriptProvider.readTranscriptFile('/home/op/.xdt-server/v1/claude-home/projects/-repo/x.jsonl');

    expect(text).toBe('');
    expect(readTranscriptChunk).toHaveBeenCalledTimes(1);
  });

  it('returns empty text when the transcript is gone', async () => {
    readTranscriptChunk.mockResolvedValue(null);

    await expect(awbTranscriptProvider.readTranscriptFile('/home/op/.xdt-server/v1/claude-home/projects/-repo/gone.jsonl')).resolves.toBe('');
  });
});

describe('awbTranscriptProvider.statSource', () => {
  it('serves stats from the listing instead of one round trip per file', async () => {
    listTranscripts.mockResolvedValue({
      files: [{ path: '/home/op/.xdt-server/v1/claude-home/projects/-repo/a.jsonl', sizeBytes: 12, mtimeMs: nowMs }],
      truncated: false,
    });

    await awbTranscriptProvider.discover({ nowMs });
    const stat = await awbTranscriptProvider.statSource('/home/op/.xdt-server/v1/claude-home/projects/-repo/a.jsonl');

    expect(stat).toEqual({ mtimeMs: nowMs, sizeBytes: 12 });
    // 两个引擎各列一次(codex 的记录在另一个 rollout 根下),仍然是一轮 listing 顶掉逐文件往返。
    expect(listTranscripts).toHaveBeenCalledTimes(2);
  });

  it('returns null for a path the server does not know', async () => {
    listTranscripts.mockResolvedValue({ files: [], truncated: false });

    await awbTranscriptProvider.discover({ nowMs });

    await expect(awbTranscriptProvider.statSource('/home/op/missing.jsonl')).resolves.toBeNull();
  });
});
