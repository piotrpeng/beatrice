import { connectedProvidersForAgent } from '@cindy/model-providers';
import { describe, expect, it } from 'vitest';

import {
  AWB_PROVIDER_ID,
  buildAwbProviderView,
  catalogContainsModel,
  fallbackAwbRemoteCatalog,
  parseAwbRemoteCatalog,
  toAwbCatalogAgent,
} from '../awbRemoteCatalog';

describe('awbRemoteCatalog', () => {
  it('builds connected synthetic provider', () => {
    const p = buildAwbProviderView([
      { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', context_window: 64_000 },
    ], 'claude-code');
    expect(p.id).toBe(AWB_PROVIDER_ID);
    expect(p.connected).toBe(true);
    expect(p.agents).toContain('claude-code');
    expect(p.models['claude-code']?.[0]?.id).toBe('deepseek-v4-flash');
    expect(p.routing['claude-code']).toBeTruthy();
  });

  it('parses model_list wire', () => {
    const cat = parseAwbRemoteCatalog({
      models: [{ id: 'deepseek-v4-flash', display_name: 'DS', context_window: 128000 }],
      default_model: 'deepseek-v4-flash',
      source: 'gateway',
      permission_modes: [
        { id: 'ask', display_name: 'Ask' },
        { id: 'bypassPermissions', display_name: 'Bypass' },
      ],
    }, 'claude-code');
    expect(cat.startModel).toBe('deepseek-v4-flash');
    expect(cat.providers[0]?.connected).toBe(true);
    expect(cat.capabilities.permissionModes.some((m) => m.id === 'bypassPermissions')).toBe(
      true,
    );
    expect(cat.capabilities.availableModels[0]?.id).toBe('deepseek-v4-flash');
    expect(cat.authMode).toBeNull();
  });

  it('does not invent a context window when the Server omits it', () => {
    const cat = parseAwbRemoteCatalog({
      models: [{ id: 'no-window-model' }],
      default_model: 'no-window-model',
      source: 'gateway',
    }, 'claude-code');
    expect(cat.capabilities.availableModels[0]?.contextWindow).toBe(0);
  });

  it('keeps auth_mode from agent_capabilities and model_list', () => {
    const caps = parseAwbRemoteCatalog({
      availableModels: [
        {
          id: 'claude-sonnet-4-5',
          displayName: 'Sonnet',
          contextWindow: 200000,
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'high',
        },
      ],
      defaultModel: 'claude-sonnet-4-5',
      source: 'anthropic',
      auth_mode: 'claude_subscription',
      hasFastMode: false,
      effortLevels: [],
      permissionModes: [],
    }, 'claude-code');
    expect(caps.authMode).toBe('claude_subscription');
    expect(catalogContainsModel(caps, 'claude-sonnet-4-5')).toBe(true);
    expect(catalogContainsModel(caps, 'deepseek-v4-flash')).toBe(false);

    const list = parseAwbRemoteCatalog({
      models: [{ id: 'deepseek-v4-flash', display_name: 'DS', context_window: 128000 }],
      default_model: 'deepseek-v4-flash',
      source: 'gateway',
      auth_mode: 'gateway',
    }, 'claude-code');
    expect(list.authMode).toBe('gateway');
    expect(catalogContainsModel(list, 'deepseek-v4-flash')).toBe(true);
    expect(catalogContainsModel(list, 'claude-sonnet-4-5')).toBe(false);
  });

  it('parses agent_capabilities camelCase', () => {
    const cat = parseAwbRemoteCatalog({
      availableModels: [
        {
          id: 'm1',
          displayName: 'M1',
          contextWindow: 1000,
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
        },
      ],
      hasFastMode: false,
      effortLevels: [{ id: 'medium', displayName: 'Medium' }],
      permissionModes: [{ id: 'auto', displayName: 'Auto' }],
      defaultModel: 'm1',
      source: 'gateway',
    }, 'claude-code');
    expect(cat.startModel).toBe('m1');
    expect(cat.capabilities.availableModels[0]?.displayName).toBe('M1');
    expect(cat.capabilities.rewind).toEqual({ supported: false, reason: 'not-implemented' });
  });

  it('keeps rewind supported from agent_capabilities', () => {
    const cat = parseAwbRemoteCatalog({
      availableModels: [
        {
          id: 'm1',
          displayName: 'M1',
          contextWindow: 1000,
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
        },
      ],
      hasFastMode: false,
      effortLevels: [],
      permissionModes: [],
      defaultModel: 'm1',
      source: 'gateway',
      rewind: { supported: true },
    }, 'claude-code');
    expect(cat.capabilities.rewind).toEqual({ supported: true });
  });

  it('per-model efforts pass through to provider + capabilities', () => {
    const cat = parseAwbRemoteCatalog({
      availableModels: [
        {
          id: 'opus',
          displayName: 'Opus',
          contextWindow: 200000,
          efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
          defaultEffort: 'high',
        },
        { id: 'flash', displayName: 'Flash', contextWindow: 64000 },
      ],
      hasFastMode: false,
      effortLevels: [
        { id: 'low', displayName: 'Low' },
        { id: 'max', displayName: 'Max' },
      ],
      permissionModes: [],
      defaultModel: 'opus',
      source: 'gateway',
    }, 'claude-code');
    const providerModel = cat.providers[0]?.models['claude-code']?.find((m) => m.id === 'opus');
    expect(providerModel?.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(providerModel?.defaultEffort).toBe('high');
    const capsModel = cat.capabilities.availableModels.find((m) => m.id === 'opus');
    expect(capsModel?.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    // 无档位的模型 → 回落三段 + 默认 high
    const flash = cat.capabilities.availableModels.find((m) => m.id === 'flash');
    expect(flash?.efforts).toEqual(['low', 'medium', 'high']);
    expect(flash?.defaultEffort).toBe('high');
  });

  it('fallback catalog names no model at all', () => {
    // 以前这里会编一个模型条目顶上,模型选择器照样把它列出来、新会话默认选中 ——
    // 网关未必供得出来,发过去就是 404。够不着 Server 时目录必须是空的。
    const cat = fallbackAwbRemoteCatalog('claude-code');
    expect(cat.providers[0]?.models['claude-code'] ?? []).toEqual([]);
    expect(cat.capabilities.availableModels).toEqual([]);
    expect(cat.startModel).toBeNull();
    expect(cat.source).toBe('unavailable');
    expect(cat.error).toBeTruthy();
    expect(cat.capabilities.rewind).toEqual({ supported: true });
    expect(cat.capabilities.fork).toEqual({ supported: false, reason: 'not-implemented' });
  });

  // Server 给 Codex 空目录时走兜底,权限档 / 推理档必须是 Codex 自己的,不能借 Claude 四档
  // (界面上会多出一行没有中文文案的「Auto accept edits」)。
  it('fallback catalog uses the engine own permission modes and efforts', () => {
    const ids = (xs: Array<{ id: string }>) => xs.map((x) => x.id);
    const codex = fallbackAwbRemoteCatalog('codex').capabilities;
    expect(ids(codex.permissionModes)).toEqual(['ask', 'auto', 'bypassPermissions']);
    expect(ids(codex.effortLevels)).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    const cc = fallbackAwbRemoteCatalog('claude-code').capabilities;
    expect(ids(cc.permissionModes)).toEqual(['ask', 'acceptEdits', 'auto', 'bypassPermissions']);
    expect(ids(cc.effortLevels)).toEqual(['low', 'medium', 'high']);
  });

  // 目录是按引擎向 Server 取的,合成来源必须挂回同一个引擎名下。挂错了模型选择器
  // 按当前引擎找来源会一个都找不到 —— 界面上就是「暂无可用来源」空态。
  it('files the catalog under the engine it was fetched for', () => {
    const codex = parseAwbRemoteCatalog(
      {
        availableModels: [{ id: 'gpt-5.4', displayName: 'GPT-5.4', contextWindow: 400_000 }],
        hasFastMode: false,
        effortLevels: [],
        permissionModes: [{ id: 'auto', displayName: '自动审批' }],
        defaultModel: 'gpt-5.4',
        source: 'gateway',
      },
      'codex',
    );
    const p = codex.providers[0];
    expect(p?.agents).toEqual(['codex']);
    expect(p?.models.codex?.[0]?.id).toBe('gpt-5.4');
    expect(p?.routing.codex?.wireProtocol).toBe('openai-responses');
    // 不能同时冒充 claude —— 那会让 Claude 的选择器列出 codex 的模型。
    expect(p?.models['claude-code']).toBeUndefined();
    expect(p?.agents).not.toContain('claude-code');

    // Claude 侧逐字段不变（回归）。
    const claude = buildAwbProviderView([{ id: 'claude-opus-5' }], 'claude-code');
    expect(claude.agents).toEqual(['claude-code']);
    expect(claude.routing['claude-code']?.wireProtocol).toBe('anthropic-messages');
    expect(claude.logoKind).toBe('anthropic');
    expect(claude.models.codex).toBeUndefined();
  });

  // 界面上「暂无可用来源」的判据就是 connectedProvidersForAgent 返回空。直接钉住
  // 这条链路，而不是只断言合成来源的字段 —— 字段对了但判定不认，用户看到的还是空态。
  it('the synthetic provider passes the model selector source gate', () => {
    const codex = buildAwbProviderView([{ id: 'gpt-5.4' }], 'codex');
    const claude = buildAwbProviderView([{ id: 'claude-opus-5' }], 'claude-code');
    expect(connectedProvidersForAgent([codex], 'codex')).toHaveLength(1);
    expect(connectedProvidersForAgent([claude], 'claude-code')).toHaveLength(1);
    // 互不冒充。
    expect(connectedProvidersForAgent([codex], 'claude-code')).toHaveLength(0);
    expect(connectedProvidersForAgent([claude], 'codex')).toHaveLength(0);
  });

  it('rejects engines the Server has no catalog for', () => {
    expect(toAwbCatalogAgent('codex')).toBe('codex');
    expect(toAwbCatalogAgent('claude-code')).toBe('claude-code');
    // pi 不在 Server 上跑。折成 'claude-code' 就是把别的引擎的目录顶上去。
    expect(toAwbCatalogAgent('pi')).toBeNull();
    expect(toAwbCatalogAgent(null)).toBeNull();
  });

  it('treats an engine with no configured models as an empty catalog, not a read failure', () => {
    for (const raw of [
      { availableModels: [], source: 'chatgpt', error: null },
      { models: [], source: 'server' },
    ]) {
      const cat = parseAwbRemoteCatalog(raw, 'codex');
      expect(cat.capabilities.availableModels).toEqual([]);
      expect(cat.startModel).toBeNull();
      expect(cat.source).not.toBe('unavailable');
    }
  });
});
