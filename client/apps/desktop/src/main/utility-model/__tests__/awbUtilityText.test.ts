/**
 * AWB 产品模式下 requestUtilityText 的路由不变量。
 *
 * 靶心是**分流**,不是 model_oneshot 本身(那部分由 Server 侧 test_model_oneshot 覆盖):
 *   - 产品模式下一律走 Server RPC,绝不落到读本机凭据的候选链 —— 落下去的后果不是
 *     报错而是把 prompt 送进一条无关的 provider 链路;
 *   - opts.model 原样透传(Auto 审阅带会话模型),不带就是不带(Server 落 lite 档),
 *     客户端不做这个分类;
 *   - Server 侧失败(限流 / 模型不在 catalog / 未登录)收敛成结构化失败,不抛,
 *     让各消费方走自己的静默降级;
 *   - 失败诊断里不得出现 prompt / 凭据。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => '/tmp/xdt-maker-test'),
    getAppPath: vi.fn(() => '/tmp/xdt-maker-test/app'),
    isPackaged: false,
  },
  safeStorage: { isEncryptionAvailable: vi.fn(() => false) },
}));

const awbOneShot = vi.fn();
vi.mock('../../awb/modelOneShot.js', () => ({ awbModelOneShot: awbOneShot }));

const productMode = vi.fn(() => true);
vi.mock('../../../shared/awbProductMode.js', () => ({
  isAwbProductModeEnabled: productMode,
}));

// 本机候选链的入口。产品模式下这些一次都不该被读到 —— 任何一个被调用,
// 都说明分流没生效、prompt 已经进了本机链路。
const readClaudeApiKey = vi.fn(() => 'must-not-be-read');
vi.mock('../../maker-host/auth-adapters.js', () => ({ readClaudeApiKey }));
const getUtilityModelChainProfiles = vi.fn(() => []);
vi.mock('../UtilityModelSelection.js', () => ({ getUtilityModelChainProfiles }));

vi.mock('../../maker-host/anthropic-responses-bridge-host.js', () => ({
  getChatgptBridgeAuth: vi.fn(),
}));
vi.mock('../../maker-host/claude-oauth-refresh.js', () => ({ getValidClaudeAiOAuth: vi.fn() }));
vi.mock('../../maker-host/grok-oauth-login.js', () => ({ getGrokAccessToken: vi.fn() }));
vi.mock('../../maker-host/generic-oauth.js', () => ({
  readCachedGenericOAuthAccessToken: vi.fn(),
}));
vi.mock('../../maker-host/outbound-fetch.js', () => ({ outboundUndiciFetch: vi.fn() }));
vi.mock('../../maker-host/runtime-configs.js', () => ({ claudeUpstreamEndpoint: vi.fn(() => '') }));
vi.mock('../../maker-host/active-catalog.js', () => ({
  getActiveCatalog: vi.fn(() => ({ providers: [] })),
}));
vi.mock('../../maker-host/model-disable-store.js', () => ({
  readModelDisableOverrides: vi.fn(() => ({})),
}));
vi.mock('../../maker-host/provider-route.js', () => ({
  isProviderRouteMutationInProgress: vi.fn(() => false),
}));
vi.mock('../../model-access/effectiveEndpoint.js', () => ({
  effectiveXdGatewayBaseUrl: vi.fn(() => ''),
}));
vi.mock('../../secrets/providerSecretStore.js', () => ({ readCustomProviderKey: vi.fn() }));

const { requestUtilityText } = await import('../oneShotCandidates.js');

const maker = {} as never;

describe('AWB 产品模式的 utility text 分流', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    productMode.mockReturnValue(true);
  });

  it('走 Server RPC,不碰本机凭据与候选链', async () => {
    // adapter 自己会 trim 并把空串归成 null,这里按它的真实返回给。
    awbOneShot.mockResolvedValue('起好的标题');

    const result = await requestUtilityText(maker, '给这个任务起个标题', { maxTokens: 120 });

    expect(result).toMatchObject({ ok: true, text: '起好的标题', providerId: 'awb-server' });
    expect(awbOneShot).toHaveBeenCalledOnce();
    // 本机凭据一次都不能被读。
    expect(readClaudeApiKey).not.toHaveBeenCalled();
    expect(getUtilityModelChainProfiles).not.toHaveBeenCalled();
  });

  it('碎活不带 model,把档位选择留给 Server', async () => {
    awbOneShot.mockResolvedValue('ok');

    await requestUtilityText(maker, 'prompt', { maxTokens: 30 });

    const [request] = awbOneShot.mock.calls[0]!;
    expect(request).toEqual({ prompt: 'prompt', agentKind: 'claude-code', maxTokens: 30 });
    expect(request).not.toHaveProperty('model');
  });

  it('Auto 审阅带的会话模型原样透传', async () => {
    awbOneShot.mockResolvedValue('allow');

    await requestUtilityText(maker, 'review this', {
      providerId: 'awb-server',
      agentKind: 'claude-code',
      model: 'claude-opus-4-6',
      maxTokens: 4096,
    });

    expect(awbOneShot.mock.calls[0]![0]).toMatchObject({ model: 'claude-opus-4-6' });
  });

  it('Server 侧失败收敛成结构化失败,不抛,诊断里不带 prompt', async () => {
    awbOneShot.mockRejectedValue(new Error('rate limited'));

    const result = await requestUtilityText(maker, '这段 prompt 不能出现在诊断里', {});

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.reason).toBe('all_candidates_failed');
    expect(JSON.stringify(result.attempts)).not.toContain('不能出现在诊断里');
  });

  it('空回复归成 empty_response,不当成成功', async () => {
    awbOneShot.mockResolvedValue(null);

    const result = await requestUtilityText(maker, 'prompt', {});

    expect(result).toMatchObject({ ok: false, reason: 'empty_response' });
  });

  it('非产品模式不走这条分流', async () => {
    productMode.mockReturnValue(false);
    awbOneShot.mockResolvedValue('should not be used');

    await requestUtilityText(maker, 'prompt', {});

    expect(awbOneShot).not.toHaveBeenCalled();
  });
});
