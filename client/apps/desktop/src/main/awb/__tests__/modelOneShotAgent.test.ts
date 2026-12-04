/**
 * model_oneshot RPC 的 agent 参数映射。
 *
 * Server 按 agent 取该引擎的目录 / 辅助模型标记 / 凭证与 wire 协议。这里锁的是
 * 平台托管的两个引擎原样发；pi 不是平台引擎，本地直接抛错、不发请求
 * （Server 的 agent 必填且只认这两个）。
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  rpc: vi.fn<(method: string, params: Record<string, unknown>) => Promise<unknown>>(),
}));

vi.mock('../fsBridge.js', () => ({
  getAwbClientOrThrow: () => ({ rpc: h.rpc }),
}));

import { awbModelOneShot, awbOneShotAgent } from '../modelOneShot.js';

beforeEach(() => {
  vi.clearAllMocks();
  h.rpc.mockResolvedValue({ text: '标题' });
});

describe('awbModelOneShot agent mapping', () => {
  it('passes each hosted engine through unchanged', async () => {
    await awbModelOneShot({ prompt: 'p', agentKind: 'codex' });
    expect(h.rpc.mock.calls[0]?.[1]).toMatchObject({ agent: 'codex' });

    h.rpc.mockClear();
    await awbModelOneShot({ prompt: 'p', agentKind: 'claude-code' });
    expect(h.rpc.mock.calls[0]?.[1]).toMatchObject({ agent: 'claude-code' });
  });

  it('throws without calling the Server for engines the platform does not host', async () => {
    await expect(awbModelOneShot({ prompt: 'p', agentKind: 'pi' })).rejects.toThrow(/does not support agent pi/);
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it('maps only the two hosted engines', () => {
    expect(awbOneShotAgent('codex')).toBe('codex');
    expect(awbOneShotAgent('claude-code')).toBe('claude-code');
    expect(awbOneShotAgent('pi')).toBeUndefined();
    expect(awbOneShotAgent(undefined)).toBeUndefined();
  });

  it('keeps the rest of the request shape intact', async () => {
    await awbModelOneShot({ prompt: 'p', agentKind: 'codex', maxTokens: 400, model: 'gpt-5.6-sol' });
    expect(h.rpc.mock.calls[0]?.[1]).toEqual({
      prompt: 'p',
      max_tokens: 400,
      model: 'gpt-5.6-sol',
      agent: 'codex',
    });
  });
});
