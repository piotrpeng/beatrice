// Modified by the Kwork project.
import { describe, expect, it } from 'vitest';

import { buildClaudeFlagSettings, resolveClaudeMemoryOverride } from '../flag-settings.js';

describe('resolveClaudeMemoryOverride', () => {
  const base = {
    reviewMode: false,
    makerMemoryEnabled: false,
    awbBacked: false,
    remoteHostId: undefined as string | undefined,
    agentOverride: undefined as boolean | undefined,
  };

  it('Maker Memory 开着时压掉本机原生记忆 — 不看 agentOverride 的陈旧快照', () => {
    // agentOverride=true 是冷启动后没拨过开关的常态(构造时快照盘上的 claudeCode,
    // 默认 true)。若按它走, 本机会话会两套记忆同时在跑。
    expect(
      resolveClaudeMemoryOverride({ ...base, makerMemoryEnabled: true, agentOverride: true }),
    ).toBe(false);
  });

  it('AWB 会话与 ssh:// 项目同样压掉 — 两者的 Claude 都跑在 Kwork Server 上', () => {
    for (const remoteHostId of ['awb', 'my-ssh-box']) {
      expect(
        resolveClaudeMemoryOverride({
          ...base,
          makerMemoryEnabled: true,
          awbBacked: true,
          remoteHostId,
        }),
      ).toBe(false);
    }
  });

  it('真 SSH remote 不改写对方机器的记忆配置 — 即使 Maker Memory 开着', () => {
    expect(
      resolveClaudeMemoryOverride({
        ...base,
        makerMemoryEnabled: true,
        awbBacked: false,
        remoteHostId: 'my-ssh-box',
        agentOverride: false,
      }),
    ).toBeUndefined();
  });

  it('Maker Memory 关着时 AWB / ssh:// 会话也回落到用户手动拨的开关', () => {
    // 这两类会话的 Claude 都跑在 Kwork Server 上, 不是"用户另一台机器",
    // 手动关掉 Claude Code 记忆必须真关掉。
    for (const remoteHostId of ['awb', 'my-ssh-box']) {
      expect(
        resolveClaudeMemoryOverride({ ...base, awbBacked: true, remoteHostId, agentOverride: false }),
      ).toBe(false);
    }
  });

  it('Maker Memory 关着时本机回落到 agent 自己的 override', () => {
    expect(resolveClaudeMemoryOverride({ ...base, agentOverride: true })).toBe(true);
    expect(resolveClaudeMemoryOverride({ ...base, agentOverride: false })).toBe(false);
    expect(resolveClaudeMemoryOverride(base)).toBeUndefined();
  });

  it('review 会话恒不写记忆', () => {
    expect(
      resolveClaudeMemoryOverride({ ...base, reviewMode: true, agentOverride: true }),
    ).toBe(false);
  });
});

describe('buildClaudeFlagSettings', () => {
  it('恒置空 apiKeyHelper — 屏蔽用户级 helper 对 oauth-spawn 订阅鉴权的劫持(回归锚点)', () => {
    // 用户 ~/.claude/settings.json 配了 apiKeyHelper 时,cc 鉴权优先级里它高于 claude.ai
    // OAuth;oauth-spawn(不注入鉴权 env)会被它劫持成 x-api-key 直打 api.anthropic.com
    // → 401。flag settings 层(优先级更高)置空是唯一确定性屏蔽手段,必须无条件存在。
    for (const memoryOverride of [undefined, true, false] as const) {
      for (const fastMode of [true, false]) {
        const settings = buildClaudeFlagSettings({
          showThinkingSummaries: false,
          memoryOverride,
          fastMode,
        });
        expect(settings.apiKeyHelper).toBe('');
        expect(settings.attribution).toEqual({ commit: '', pr: '' });
      }
    }
  });

  it('默认形态(无 memory override / fast 关)只含 showThinkingSummaries + apiKeyHelper + 空 attribution', () => {
    expect(
      buildClaudeFlagSettings({ showThinkingSummaries: true, fastMode: false }),
    ).toEqual({
      showThinkingSummaries: true,
      apiKeyHelper: '',
      attribution: { commit: '', pr: '' },
    });
  });

  it('memoryOverride 显式给定时同步落 autoMemoryEnabled / autoDreamEnabled 两字段', () => {
    expect(
      buildClaudeFlagSettings({ showThinkingSummaries: false, memoryOverride: true, fastMode: false }),
    ).toEqual({
      showThinkingSummaries: false,
      apiKeyHelper: '',
      attribution: { commit: '', pr: '' },
      autoMemoryEnabled: true,
      autoDreamEnabled: true,
    });
    expect(
      buildClaudeFlagSettings({ showThinkingSummaries: false, memoryOverride: false, fastMode: false }),
    ).toMatchObject({ autoMemoryEnabled: false, autoDreamEnabled: false });
  });

  it('fastMode 仅为 true 时落字段,false 时整字段缺省(与未升级行为一致)', () => {
    expect(
      buildClaudeFlagSettings({ showThinkingSummaries: false, fastMode: true }).fastMode,
    ).toBe(true);
    expect(
      'fastMode' in buildClaudeFlagSettings({ showThinkingSummaries: false, fastMode: false }),
    ).toBe(false);
  });

  it('uses host-provided Claude SDK wire models over a user availableModels allowlist', () => {
    const settings = buildClaudeFlagSettings({
      showThinkingSummaries: false,
      fastMode: false,
      availableModels: ['claude-opus-4-6[1m]', 'claude-sonnet-5'],
    });

    expect(settings.availableModels).toEqual(['claude-opus-4-6[1m]', 'claude-sonnet-5']);
  });

  it('adds namespaced plugin skill overrides from the host routing policy', () => {
    const settings = buildClaudeFlagSettings({
      showThinkingSummaries: false,
      fastMode: false,
      capabilityRouting: {
        overrides: [
          {
            capabilityId: 'feishu',
            source: {
              kind: 'harness-plugin',
              harness: 'claude-code',
              surface: 'skill',
              id: 'feishu-delegate:message-feishu-coworkers',
            },
            invocation: 'explicit-only',
          },
        ],
      },
    });

    expect(settings.skillOverrides).toEqual({
      'feishu-delegate:message-feishu-coworkers': 'user-invocable-only',
    });
  });

  it('denies disabled downstream MCP servers from the host routing policy', () => {
    const settings = buildClaudeFlagSettings({
      showThinkingSummaries: false,
      fastMode: false,
      capabilityRouting: {
        overrides: [
          {
            capabilityId: 'output-delivery',
            source: {
              kind: 'harness-builtin',
              harness: 'claude-code',
              surface: 'mcp',
              id: 'claude.ai Claude Docs',
            },
            invocation: 'disabled',
          },
        ],
      },
    });

    expect(settings.deniedMcpServers).toEqual([{ serverName: 'claude.ai Claude Docs' }]);
    expect(buildClaudeFlagSettings({ showThinkingSummaries: false, fastMode: false }))
      .not.toHaveProperty('deniedMcpServers');
  });
});
