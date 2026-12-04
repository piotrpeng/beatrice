import { describe, expect, it, vi } from 'vitest';

import {
  applySideChatForkOrigin,
  CodexMessageForkPreparationError,
  resolveForkAnchorUuid,
  shouldForkFromHostSession,
  withSideChatForkOrigin,
} from '../sideChatForkOrigin';

describe('shouldForkFromHostSession', () => {
  it('辅助对话首启：认', () => {
    expect(shouldForkFromHostSession({ source: 'side-chat', parentSessionId: 'host-1' }, undefined)).toBe(true);
  });

  it('已经有自己的转录：不再分叉', () => {
    // 这条是关键：首轮之后再分叉一次，等于把辅助对话自己聊出来的内容整段丢掉。
    expect(
      shouldForkFromHostSession({ source: 'side-chat', parentSessionId: 'host-1' }, 'sdk-of-its-own'),
    ).toBe(false);
  });

  it('普通任务不继承别人的上下文', () => {
    expect(shouldForkFromHostSession({ source: 'desktop', parentSessionId: 'host-1' }, undefined)).toBe(false);
  });

  it('普通任务显式带分叉点（消息旁分叉按钮建出的新任务）：认', () => {
    expect(
      shouldForkFromHostSession({ parentSessionId: 'host-1', forkedAtMessageId: 'm3' }, undefined),
    ).toBe(true);
  });

  it('带分叉点的普通任务已有自己的转录：不再分叉', () => {
    expect(
      shouldForkFromHostSession({ parentSessionId: 'host-1', forkedAtMessageId: 'm3' }, 'sdk-of-its-own'),
    ).toBe(false);
  });

  it('没有宿主可挂：不分叉', () => {
    expect(shouldForkFromHostSession({ source: 'side-chat', parentSessionId: null }, undefined)).toBe(false);
    expect(shouldForkFromHostSession({ source: 'side-chat', parentSessionId: '' }, undefined)).toBe(false);
  });
});

describe('withSideChatForkOrigin', () => {
  it('保留原有条目', () => {
    expect(withSideChatForkOrigin({ orcaRole: 'lead' }, 'host-sdk')).toEqual({
      orcaRole: 'lead',
      forkFromSdkSessionId: 'host-sdk',
    });
  });
});

describe('applySideChatForkOrigin', () => {
  const row = { source: 'side-chat', parentSessionId: 'host-1' };

  it('普通分叉任务（无 source、带分叉点）：同样写进 createOpts', async () => {
    const co: { vendorOptions?: Record<string, unknown> } = {};
    await applySideChatForkOrigin(
      { parentSessionId: 'host-1', forkedAtMessageId: 'm3' },
      co,
      {
        resolveHostResumeId: async () => ({ resumeId: 'host-sdk-id', agentKind: 'cc' }),
        loadHostMessages: async () => [
          { clientId: 'm1', role: 'user' },
          { clientId: 'm2', role: 'assistant', uuid: 'u2' },
          { clientId: 'm3', role: 'user' },
        ],
      },
    );

    expect(co.vendorOptions).toEqual({
      forkFromSdkSessionId: 'host-sdk-id',
      resumeSessionAt: 'u2',
    });
  });

  it('宿主有转录：写进 createOpts', async () => {
    const co: { vendorOptions?: Record<string, unknown> } = {};
    await applySideChatForkOrigin(row, co, { resolveHostResumeId: async () => ({ resumeId: 'host-sdk-id', agentKind: 'cc' }) });

    expect(co.vendorOptions).toEqual({ forkFromSdkSessionId: 'host-sdk-id' });
  });

  it('宿主从没跑过：什么都不做，辅助对话以空白会话起', async () => {
    // 拿一个不存在的 resume id 去 spawn 只会让 SDK 报 "No conversation found"。
    const co: { vendorOptions?: Record<string, unknown> } = {};
    await applySideChatForkOrigin(row, co, { resolveHostResumeId: async () => undefined });

    expect(co.vendorOptions).toBeUndefined();
  });

  it('不该分叉时连宿主都不去查', async () => {
    const resolveHostResumeId = vi.fn(async () => ({ resumeId: 'host-sdk-id', agentKind: 'cc' }));
    const co: { vendorOptions?: Record<string, unknown>; resumeSessionId?: string } = {
      resumeSessionId: 'own-sdk',
    };
    await applySideChatForkOrigin(row, co, {
      resolveHostResumeId,
    });

    expect(resolveHostResumeId).not.toHaveBeenCalled();
    expect(co.vendorOptions).toBeUndefined();
  });

  it('分叉出的会话首轮跑过后进程被回收，重启只续接自己、不再带宿主锚点', async () => {
    // AWB / SSH 项目会话本地 sdk_session_id 恒为 awb:<id> 绑定串，自己的转录 id 由调用方
    // 回 Server 取好放进 co.resumeSessionId。旧判据看本地列，每次重启都再分叉一次，
    // 带着宿主锚点续接自己的转录，报 No message found with message.uuid(2026-11-09 实报)。
    const loadHostMessages = vi.fn(async () => [{ clientId: 'm3', role: 'assistant', uuid: 'host-anchor' }]);
    for (const agentKind of ['cc', 'codex']) {
      const co: { vendorOptions?: Record<string, unknown>; resumeSessionId?: string } = {
        resumeSessionId: 'own-transcript-from-server',
      };
      const outcome = await applySideChatForkOrigin(
        { source: 'desktop', parentSessionId: 'host-1', forkedAtMessageId: 'm3', agentKind },
        co,
        {
          resolveHostResumeId: async () => ({ resumeId: 'host-sdk-id', agentKind }),
          loadHostMessages,
          resolveCodexForkBoundary: async () => ({ tailTurnsToDrop: 1 }),
        },
      );

      expect(outcome).toEqual({ skipped: 'not-applicable' });
      expect(co.vendorOptions).toBeUndefined();
    }
    expect(loadHostMessages).not.toHaveBeenCalled();
  });

  it('指定了分叉点：连锚点一起写进去', async () => {
    const co: { vendorOptions?: Record<string, unknown> } = {};
    await applySideChatForkOrigin({ ...row, forkedAtMessageId: 'm3' }, co, {
      resolveHostResumeId: async () => ({ resumeId: 'host-sdk-id', agentKind: 'cc' }),
      loadHostMessages: async () => [
        { clientId: 'm1', role: 'user' },
        { clientId: 'm2', role: 'assistant', uuid: 'u2' },
        { clientId: 'm3', role: 'user' },
      ],
    });

    expect(co.vendorOptions).toEqual({
      forkFromSdkSessionId: 'host-sdk-id',
      resumeSessionAt: 'u2',
    });
  });

  it('锚点定不出来：退回从最新处分叉，上下文本身不丢', async () => {
    const co: { vendorOptions?: Record<string, unknown> } = {};
    await applySideChatForkOrigin({ ...row, forkedAtMessageId: 'm1' }, co, {
      resolveHostResumeId: async () => ({ resumeId: 'host-sdk-id', agentKind: 'cc' }),
      loadHostMessages: async () => [{ clientId: 'm1', role: 'user' }],
    });

    expect(co.vendorOptions).toEqual({ forkFromSdkSessionId: 'host-sdk-id' });
  });

  it('没有分叉点时不去读宿主消息', async () => {
    const loadHostMessages = vi.fn(async () => []);
    const co: { vendorOptions?: Record<string, unknown> } = {};
    await applySideChatForkOrigin(row, co, {
      resolveHostResumeId: async () => ({ resumeId: 'host-sdk-id', agentKind: 'cc' }),
      loadHostMessages,
    });

    expect(loadHostMessages).not.toHaveBeenCalled();
  });

  describe('Codex 宿主：传递原生轮次边界', () => {
    const codexRow = { ...row, agentKind: 'codex' };

    it.each([
      { lastTurnId: 'prior-turn', option: { forkLastTurnId: 'prior-turn' } },
      { forkAtTimestampMs: 2500, option: { forkAtTimestampMs: 2500 } },
    ])('把指定消息的边界传给引擎（$option）', async ({ option, ...boundary }) => {
      const co: { vendorOptions?: Record<string, unknown> } = {};
      await applySideChatForkOrigin({ ...codexRow, forkedAtMessageId: 'm3' }, co, {
        resolveHostResumeId: async () => ({ resumeId: 'host-thread-id', agentKind: 'codex' }),
        // Codex 不该走 uuid 锚点这条路。
        loadHostMessages: async () => {
          throw new Error('codex 分支不应读宿主消息算 uuid 锚点');
        },
        resolveCodexForkBoundary: async (hostSessionId, clientId, nativeThreadId) => {
          expect(hostSessionId).toBe('host-1');
          expect(clientId).toBe('m3');
          expect(nativeThreadId).toBe('host-thread-id');
          return { tailTurnsToDrop: 2, ...boundary };
        },
      });

      expect(co.vendorOptions).toEqual({
        forkFromSdkSessionId: 'host-thread-id',
        forkTailTurnsToDrop: 2,
        ...option,
      });
    });

    it('没指定分叉点（从最新处）：只带 forkFrom，不带 turn 数', async () => {
      const resolveCodexForkBoundary = vi.fn(async () => ({ tailTurnsToDrop: 5 }));
      const co: { vendorOptions?: Record<string, unknown> } = {};
      await applySideChatForkOrigin(codexRow, co, {
        resolveHostResumeId: async () => ({ resumeId: 'host-thread-id', agentKind: 'codex' }),
        resolveCodexForkBoundary,
      });

      expect(co.vendorOptions).toEqual({ forkFromSdkSessionId: 'host-thread-id' });
      expect(resolveCodexForkBoundary).not.toHaveBeenCalled();
    });

    it('边界不可用时保留错误，且不设置任何分叉选项', async () => {
      const co: { vendorOptions?: Record<string, unknown> } = {};
      const cause = new Error('boundary missing');
      await expect(applySideChatForkOrigin({ ...codexRow, forkedAtMessageId: 'm1' }, co, {
        resolveHostResumeId: async () => ({ resumeId: 'host-thread-id', agentKind: 'codex' }),
        resolveCodexForkBoundary: async () => { throw cause; },
      })).rejects.toMatchObject({ cause, constructor: CodexMessageForkPreparationError });
      expect(co.vendorOptions).toBeUndefined();
    });

    it('宿主没跑过：什么都不做', async () => {
      const co: { vendorOptions?: Record<string, unknown> } = {};
      await applySideChatForkOrigin({ ...codexRow, forkedAtMessageId: 'm3' }, co, {
        resolveHostResumeId: async () => undefined,
        resolveCodexForkBoundary: async () => ({ tailTurnsToDrop: 1 }),
      });

      expect(co.vendorOptions).toBeUndefined();
    });
  });

  describe('辅助对话换过引擎：不分叉', () => {
    // 2026-11-02 实报：辅助对话从 Claude 切到 Codex 后发第一条消息，宿主的 Claude
    // uuid 被当成 threadId 交给 `thread/fork`，节点上没这条 rollout →
    // LAZY_CREATE_FAILED: codex app-server thread/fork error -32600: no rollout found。
    // 切换事务已经生成交接文本，此时再分叉还会把同一段上下文叠一遍。
    it('Claude 宿主 + Codex 辅助对话：不写 vendorOptions，也不去算 tail-turn', async () => {
      const resolveCodexForkBoundary = vi.fn(async () => ({ tailTurnsToDrop: 2 }));
      const loadHostMessages = vi.fn(async () => []);
      const co: { vendorOptions?: Record<string, unknown> } = {};
      const outcome = await applySideChatForkOrigin(
        { ...row, agentKind: 'codex', forkedAtMessageId: 'm3' },
        co,
        {
          resolveHostResumeId: async () => ({ resumeId: 'claude-uuid', agentKind: 'cc' }),
          loadHostMessages,
          resolveCodexForkBoundary,
        },
      );

      expect(co.vendorOptions).toBeUndefined();
      expect(resolveCodexForkBoundary).not.toHaveBeenCalled();
      expect(loadHostMessages).not.toHaveBeenCalled();
      expect(outcome).toEqual({ skipped: 'engine-mismatch', hostAgentKind: 'cc' });
    });

    it('Codex 宿主 + Claude 辅助对话：同理不分叉（反向同一个病）', async () => {
      const co: { vendorOptions?: Record<string, unknown> } = {};
      const outcome = await applySideChatForkOrigin(row, co, {
        resolveHostResumeId: async () => ({ resumeId: 'codex-thread-id', agentKind: 'codex' }),
        loadHostMessages: async () => [{ clientId: 'm3', role: 'user' }],
      });

      expect(co.vendorOptions).toBeUndefined();
      expect(outcome).toEqual({ skipped: 'engine-mismatch', hostAgentKind: 'codex' });
    });

    it('引擎一致时照常分叉', async () => {
      const co: { vendorOptions?: Record<string, unknown> } = {};
      const outcome = await applySideChatForkOrigin(row, co, {
        resolveHostResumeId: async () => ({ resumeId: 'claude-uuid', agentKind: 'cc' }),
      });

      expect(co.vendorOptions).toEqual({ forkFromSdkSessionId: 'claude-uuid' });
      expect(outcome).toEqual({ forkFrom: 'claude-uuid' });
    });
  });
});

describe('resolveForkAnchorUuid', () => {
  const transcript = [
    { clientId: 'u1', role: 'user' },
    { clientId: 'a1', role: 'assistant', uuid: 'uuid-a1' },
    { clientId: 'u2', role: 'user' },
    { clientId: 'a2', role: 'assistant', uuid: 'uuid-a2' },
    { clientId: 'u3', role: 'user' },
  ];

  it('在提问上分叉：锚点是它之前那条回复（上下文不含该提问）', () => {
    expect(resolveForkAnchorUuid(transcript, 'u3')).toBe('uuid-a2');
    expect(resolveForkAnchorUuid(transcript, 'u2')).toBe('uuid-a1');
  });

  it('在回复上分叉：锚点就是它自己（上下文含这一轮）', () => {
    expect(resolveForkAnchorUuid(transcript, 'a1')).toBe('uuid-a1');
  });

  it('第一条提问之前没有回复：没有锚点', () => {
    expect(resolveForkAnchorUuid(transcript, 'u1')).toBeUndefined();
  });

  it('中间的回复没进转录时继续往前找', () => {
    const withGap = [
      { clientId: 'a0', role: 'assistant', uuid: 'uuid-a0' },
      { clientId: 'a1', role: 'assistant', uuid: null },
      { clientId: 'u2', role: 'user' },
    ];
    expect(resolveForkAnchorUuid(withGap, 'u2')).toBe('uuid-a0');
  });

  it('找不到那条消息：没有锚点', () => {
    expect(resolveForkAnchorUuid(transcript, 'nope')).toBeUndefined();
  });
});
