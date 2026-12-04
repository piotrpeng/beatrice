/**
 * AWB 产品模式下的标题 / 自由文本 oneShot。
 *
 * 本机那三条 wire(anthropic / codex / xd 网关)在 AWB 下一条都不成立:会话 provider 是
 * `awb-server`,buildTitleTarget 直接返回 null,自动起名会静默回落「消息前 N 字」。
 * 这里锁的就是短路本身:请求必须落到 Server 的 model_oneshot,并且不碰任何本机凭证。
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  oneShot: vi.fn<
    (req: { prompt: string; maxTokens?: number; model?: string; agentKind?: string }) => Promise<
      string | null
    >
  >(),
  fetchImpl: vi.fn(),
  readAnthropicOAuth: vi.fn(),
  readCodexCreds: vi.fn(),
  readGatewayKey: vi.fn(),
}));

vi.mock('../../awb/modelOneShot.js', () => ({ awbModelOneShot: h.oneShot }));
vi.mock('../../../shared/awbProductMode.js', () => ({
  isAwbProductModeEnabled: () => true,
}));
vi.mock('../../appCapabilities.js', () => ({
  getAppCapabilities: () => ({ canUseKworkGateway: true }),
}));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp/awb-title-oneshot-test' } }));

import {
  generateOneShotText,
  generateTitleViaProviderResult,
} from '../title-one-shot.js';

const deps = {
  fetchImpl: h.fetchImpl as never,
  readAnthropicOAuth: h.readAnthropicOAuth,
  readCodexCreds: h.readCodexCreds,
  readGatewayKey: h.readGatewayKey,
};

const args = { sessionId: 's1', agentKind: 'claude-code' as const, prompt: '给这段对话起个标题' };

beforeEach(() => {
  vi.clearAllMocks();
});

describe('awb title one-shot', () => {
  it('goes to the Server one-shot and never touches local wires or credentials', async () => {
    h.oneShot.mockResolvedValue('修复侧栏标题');

    await expect(generateTitleViaProviderResult(args, deps)).resolves.toEqual({
      status: 'ok',
      title: '修复侧栏标题',
    });
    expect(h.oneShot).toHaveBeenCalledTimes(1);
    expect(h.fetchImpl).not.toHaveBeenCalled();
    expect(h.readAnthropicOAuth).not.toHaveBeenCalled();
    expect(h.readCodexCreds).not.toHaveBeenCalled();
    expect(h.readGatewayKey).not.toHaveBeenCalled();
  });

  it('lets the Server pick the cheap tier instead of naming a model', async () => {
    h.oneShot.mockResolvedValue('标题');
    await generateTitleViaProviderResult(args, deps);
    expect(h.oneShot.mock.calls[0]?.[0]).not.toHaveProperty('model');
  });

  it('carries the session engine so the Server picks that engine, not always Claude', async () => {
    // 引擎决定 Server 用哪套目录 / 辅助模型标记 / wire 协议。漏掉它，Codex 会话的
    // 标题会花掉平台的 Claude 凭证 —— 这正是这条改动要修掉的串味。
    h.oneShot.mockResolvedValue('标题');
    await generateTitleViaProviderResult({ ...args, agentKind: 'codex' }, deps);
    expect(h.oneShot.mock.calls[0]?.[0]?.agentKind).toBe('codex');

    h.oneShot.mockClear();
    await generateTitleViaProviderResult({ ...args, agentKind: 'claude-code' }, deps);
    expect(h.oneShot.mock.calls[0]?.[0]?.agentKind).toBe('claude-code');
  });

  it('does not force the 32-token title budget on a reasoning model', async () => {
    // 32 是给本机 haiku / gpt-mini 定的。Server 侧的轻量档常是推理模型,32 token
    // 会全花在思考上、返回空 text block —— 缺省交给 Server 的预算。
    h.oneShot.mockResolvedValue('标题');
    await generateTitleViaProviderResult(args, deps);
    expect(h.oneShot.mock.calls[0]?.[0]).not.toHaveProperty('maxTokens');
  });

  it('keeps the title contract: single line, no wrapper, 40 chars', async () => {
    // 引号被剥掉,再按历史契约截到 40 字。
    h.oneShot.mockResolvedValue(`"${'长'.repeat(60)}"`);
    await expect(generateTitleViaProviderResult(args, deps)).resolves.toEqual({
      status: 'ok',
      title: '长'.repeat(40),
    });

    // 模型自己续写成多行 → 整条作废,回落启发式,不落一个半截标题。
    h.oneShot.mockResolvedValue('**标题**\n然后模型又续写了一段');
    await expect(generateTitleViaProviderResult(args, deps)).resolves.toEqual({
      status: 'failed',
    });
  });

  it('keeps free-form text in its own shape', async () => {
    h.oneShot.mockResolvedValue('fix(sidebar): 修标题\n\n正文一行\n正文两行');
    await expect(generateOneShotText({ ...args, maxTokens: 400 }, deps)).resolves.toBe(
      'fix(sidebar): 修标题\n\n正文一行\n正文两行',
    );
    expect(h.oneShot.mock.calls[0]?.[0]?.maxTokens).toBe(400);
  });

  it('falls back instead of persisting an empty or failed answer', async () => {
    h.oneShot.mockResolvedValue('   ');
    await expect(generateTitleViaProviderResult(args, deps)).resolves.toEqual({
      status: 'failed',
      transient: true,
    });

    h.oneShot.mockRejectedValue(new Error('rpc down'));
    await expect(generateTitleViaProviderResult(args, deps)).resolves.toEqual({
      status: 'failed',
      transient: true,
    });
  });

  it('marks only temporary Server failures as transient', async () => {
    const awbError = (code: string) =>
      Object.assign(new Error(code), { name: 'AwbHttpError', code, status: 502 });
    for (const code of ['rpc_timeout', 'upstream_unreachable', 'upstream_failed']) {
      h.oneShot.mockRejectedValueOnce(awbError(code));
      await expect(generateTitleViaProviderResult(args, deps)).resolves.toEqual({
        status: 'failed',
        transient: true,
      });
    }
    for (const code of ['auth_invalid', 'model_not_found', 'bad_params']) {
      h.oneShot.mockRejectedValueOnce(awbError(code));
      await expect(generateTitleViaProviderResult(args, deps)).resolves.toEqual({ status: 'failed' });
    }
    h.oneShot.mockRejectedValueOnce(
      Object.assign(new Error('AWB session not configured'), { code: 'AWB_NOT_CONFIGURED' }),
    );
    await expect(generateTitleViaProviderResult(args, deps)).resolves.toEqual({ status: 'failed' });
    // 输出不合格：重试也一样，不标临时。
    h.oneShot.mockResolvedValueOnce('**标题**\n续写');
    await expect(generateTitleViaProviderResult(args, deps)).resolves.toEqual({ status: 'failed' });
  });
});
