/**
 * 同 id 双份来源下的按引擎收窄查找。
 *
 * AWB 会话把 claude-code / codex 两个引擎的合成来源拼进同一个数组,两份 id 同为
 * 'awb-server'(见 desktop shared/awbRemoteCatalog.buildAwbProviderView)。凡「按 id
 * 反查供应商视图」的共享纯函数必须带 agent 收窄,否则命中排前面的别家引擎拷贝。
 * 本文件用最小手工 ProviderView 复刻该形状,钉住 registry / unifiedSelection 的按 id 查找。
 */

import { describe, expect, it } from 'vitest';

import {
  modelSupportsFastMode,
  providersForAgent,
  sessionModelSupportsFastMode,
  type ProviderView,
} from '../registry.js';
import {
  candidateAgentsForModel,
  recommendedAgentForModel,
  resolveAgentCapability,
  unifiedModelEntries,
} from '../unifiedSelection.js';
import type { AgentKind, CatalogModel, RoutingDescriptor } from '../types.js';

function m(id: string, over: Partial<CatalogModel> = {}): CatalogModel {
  return {
    id,
    name: id,
    contextWindow: 200_000,
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'high',
    ...over,
  };
}

function view(
  id: string,
  models: Partial<Record<AgentKind, CatalogModel[]>>,
): ProviderView {
  const agents = Object.keys(models) as AgentKind[];
  const routing: Partial<Record<AgentKind, RoutingDescriptor>> = {};
  for (const agent of agents) {
    routing[agent] = {
      upstream: '',
      authStrategy: 'none',
      wireProtocol: agent === 'codex' ? 'openai-responses' : 'anthropic-messages',
    };
  }
  return {
    id,
    name: 'Kwork Server',
    source: 'user',
    agents,
    auth: { method: 'managed' },
    routing,
    models,
    connected: true,
  };
}

// 复刻 AWB 形状:claude-code / codex 各一份,id 同名,Claude 那份排前面。
const awbCc = view('awb-server', {
  'claude-code': [m('claude-opus-5', { supportsFastMode: true })],
});
const awbCodex = view('awb-server', {
  codex: [
    m('deepseek-v4.1-flash', { contextWindow: 1_048_576, supportsFastMode: true }),
  ],
});
const both = [awbCc, awbCodex];

describe('duplicate-id provider views resolve per agent', () => {
  it('providersForAgent keeps the copies disjoint', () => {
    expect(providersForAgent(both, 'codex')).toHaveLength(1);
    expect(providersForAgent(both, 'codex')[0]).toBe(awbCodex);
    expect(providersForAgent(both, 'claude-code')[0]).toBe(awbCc);
  });

  it('sessionModelSupportsFastMode reads the engine-matching copy', () => {
    // 修复前:find 命中 claude-code 拷贝 → codex 目录查不到条目 → 恒 false。
    expect(sessionModelSupportsFastMode(both, 'awb-server', 'deepseek-v4.1-flash', 'codex')).toBe(
      true,
    );
    expect(sessionModelSupportsFastMode(both, 'awb-server', 'claude-opus-5', 'claude-code')).toBe(
      true,
    );
    expect(modelSupportsFastMode(awbCodex, 'claude-opus-5', 'claude-code')).toBe(false);
  });

  it('candidateAgentsForModel resolves wire ids from the engine-matching copy', () => {
    // 修复前:wire id 在 claude-code 拷贝上解析为 undefined → 候选恒空。
    expect(candidateAgentsForModel(both, 'awb-server', 'deepseek-v4.1-flash')).toEqual(['codex']);
    expect(candidateAgentsForModel(both, 'awb-server', 'claude-opus-5')).toEqual(['claude-code']);
  });

  it('recommendedAgentForModel prefers the copy serving the top candidate', () => {
    expect(recommendedAgentForModel(both, 'awb-server', 'deepseek-v4.1-flash')).toBe('codex');
    expect(recommendedAgentForModel(both, 'awb-server', 'claude-opus-5')).toBe('claude-code');
  });

  it('resolveAgentCapability reads the engine-matching copy', () => {
    // 修复前:能力查到 claude-code 拷贝上恒 null。
    const cap = resolveAgentCapability(both, 'awb-server', 'deepseek-v4.1-flash', 'codex');
    expect(cap?.agent).toBe('codex');
    expect(cap?.wireModelId).toBe('deepseek-v4.1-flash');
    expect(cap?.contextWindow).toBe(1_048_576);
    expect(resolveAgentCapability(both, 'awb-server', 'deepseek-v4.1-flash', 'claude-code')).toBe(
      null,
    );
  });

  it('unifiedModelEntries lists each engine from its own copy', () => {
    // 修复前:行的能力 / 推荐 / 展示名都从按 id find 到的 claude-code 拷贝上取,codex 行候选
    // 恒空被整行丢弃 —— 新建任务页切到 Codex 后模型列表一行都没有。
    const codexRows = unifiedModelEntries({ providers: both, agents: ['codex'] });
    expect(codexRows.map((row) => row.modelId)).toEqual(['deepseek-v4.1-flash']);
    expect(codexRows[0]?.candidates).toEqual(['codex']);
    expect(codexRows[0]?.capabilities.codex?.contextWindow).toBe(1_048_576);
    const ccRows = unifiedModelEntries({ providers: both, agents: ['claude-code'] });
    expect(ccRows.map((row) => row.modelId)).toEqual(['claude-opus-5']);
    expect(ccRows[0]?.recommended).toBe('claude-code');
  });
});
