/**
 * modelCatalogSnapshot 按 agent 分 key 的回归:codex 与 claude-code 各自的目录
 * 互不覆盖 —— 曾经的裸全局变量会让后到的回包盖掉先到的,对错 agent 的目录做
 * 「是否在目录里」判断,把还能用的模型换掉。
 */
import { beforeEach, describe, expect, it } from 'vitest';

import {
  getAwbModelCapabilitiesSnapshot,
  extractAwbModelIds,
  getAwbModelContextWindow,
  getAwbModelEfforts,
  getAwbModelIdsSnapshot,
  recordAwbModelCatalog,
  resetAwbModelCatalogSnapshot,
} from '../modelCatalogSnapshot.js';

describe('modelCatalogSnapshot', () => {
  beforeEach(() => {
    resetAwbModelCatalogSnapshot();
  });

  it('caches complete tuning metadata without mixing agents and clears it on owner reset', () => {
    recordAwbModelCatalog({ models: [{ id: 'gpt', efforts: ['high'], defaultEffort: 'high', supportsFastMode: true }] }, 'codex');
    recordAwbModelCatalog({ availableModels: [{ id: 'claude', efforts: [], supportsFastMode: false }] }, 'claude-code');
    expect(getAwbModelCapabilitiesSnapshot('codex')).toEqual([{ id: 'gpt', efforts: ['high'], defaultEffort: 'high', supportsFastMode: true }]);
    expect(getAwbModelCapabilitiesSnapshot('claude-code')).toEqual([{ id: 'claude', efforts: [], supportsFastMode: false }]);
    resetAwbModelCatalogSnapshot();
    expect(getAwbModelCapabilitiesSnapshot('codex')).toBeNull();
  });

  it('extracts ordered ids from models[] and dedupes', () => {
    expect(
      extractAwbModelIds({ models: [{ id: 'a' }, 'b', { id: 'a' }, { id: ' c ' }] }),
    ).toEqual(['a', 'b', 'c']);
  });

  it('returns [] for missing / malformed payloads', () => {
    expect(extractAwbModelIds(null)).toEqual([]);
    expect(extractAwbModelIds({})).toEqual([]);
    expect(extractAwbModelIds({ models: 'nope' })).toEqual([]);
  });

  it('keeps codex and claude-code snapshots independent', () => {
    recordAwbModelCatalog({ models: [{ id: 'claude-sonnet-4-6' }] }, 'claude-code');
    recordAwbModelCatalog({ models: [{ id: 'gpt-5-codex' }] }, 'codex');

    expect(getAwbModelIdsSnapshot('claude-code')).toEqual(['claude-sonnet-4-6']);
    expect(getAwbModelIdsSnapshot('codex')).toEqual(['gpt-5-codex']);
    // codex 回包不会把 claude-code 的目录覆盖掉,反之亦然。
    recordAwbModelCatalog({ models: [{ id: 'gpt-5.5-codex' }] }, 'codex');
    expect(getAwbModelIdsSnapshot('claude-code')).toEqual(['claude-sonnet-4-6']);
    expect(getAwbModelIdsSnapshot('codex')).toEqual(['gpt-5.5-codex']);
  });

  it('defaults both write and read to claude-code when agent is omitted', () => {
    // maker-host/awb-cc.ts 的 model_list 请求本来就只服务 Claude Code,不带 agent 参数。
    recordAwbModelCatalog({ models: [{ id: 'claude-sonnet-4-6' }] });
    expect(getAwbModelIdsSnapshot()).toEqual(['claude-sonnet-4-6']);
    expect(getAwbModelIdsSnapshot('codex')).toBeNull();
  });

  it('never writes under pi (no static AWB catalog for it) and reads null', () => {
    recordAwbModelCatalog({ models: [{ id: 'claude-sonnet-4-6' }] }, 'claude-code');
    expect(getAwbModelIdsSnapshot('pi')).toBeNull();
  });

  it('an empty catalog does not clobber a previously known one', () => {
    recordAwbModelCatalog({ models: [{ id: 'gpt-5-codex' }] }, 'codex');
    recordAwbModelCatalog({ models: [] }, 'codex');
    expect(getAwbModelIdsSnapshot('codex')).toEqual(['gpt-5-codex']);
  });

  // Server 下发的上下文窗口是 codex 侧 resolveVerifiedContextWindow 的权威来源:
  // app-server 对目录外模型(折扣路由、国产模型)报的是它自己假设的默认值,照它
  // 画上下文圆环会「才两成就压缩」。
  it('records Server context windows per agent and matches both bare and [1m] ids', () => {
    recordAwbModelCatalog(
      { models: [{ id: 'deepseek-v4-flash', context_window: 1_000_000 }] },
      'codex',
    );
    recordAwbModelCatalog(
      { models: [{ id: 'claude-sonnet-4-6', contextWindow: 200_000 }] },
      'claude-code',
    );

    expect(getAwbModelContextWindow('codex', 'deepseek-v4-flash')).toBe(1_000_000);
    expect(getAwbModelContextWindow('codex', 'deepseek-v4-flash[1m]')).toBe(1_000_000);
    expect(getAwbModelContextWindow('claude-code', 'claude-sonnet-4-6')).toBe(200_000);
    // 跨 agent 不串味,未知模型与未读过目录的 agent 都返回「不知道」。
    expect(getAwbModelContextWindow('claude-code', 'deepseek-v4-flash')).toBeNull();
    expect(getAwbModelContextWindow('codex', 'gpt-5.5')).toBeNull();
    expect(getAwbModelContextWindow('pi', 'anything')).toBeNull();
  });

  it('ignores non-positive / unparseable windows and never invents one', () => {
    recordAwbModelCatalog(
      {
        models: [
          { id: 'no-window' },
          { id: 'zero', context_window: 0 },
          { id: 'garbage', context_window: 'lots' },
        ],
      },
      'codex',
    );
    expect(getAwbModelContextWindow('codex', 'no-window')).toBeNull();
    expect(getAwbModelContextWindow('codex', 'zero')).toBeNull();
    expect(getAwbModelContextWindow('codex', 'garbage')).toBeNull();
  });

  it('a later payload without windows does not keep serving the previous ones', () => {
    recordAwbModelCatalog({ models: [{ id: 'a', context_window: 300_000 }] }, 'codex');
    // agent_capabilities 这类回包只带 id,不带窗口 —— 读侧必须如实说「不知道」,
    // 而不是留着上一次 model_list 的旧窗口去画一个可能已经变了的圆环。
    recordAwbModelCatalog({ availableModels: [{ id: 'a' }] }, 'codex');
    expect(getAwbModelIdsSnapshot('codex')).toEqual(['a']);
    expect(getAwbModelContextWindow('codex', 'a')).toBeNull();
  });

  it('records Server efforts per agent; missing efforts read as unknown', () => {
    recordAwbModelCatalog(
      { models: [{ id: 'a', efforts: ['low', 'high'] }, { id: 'b' }, { id: 'c', efforts: [] }] },
      'claude-code',
    );
    expect(getAwbModelEfforts('claude-code', 'a')).toEqual(['low', 'high']);
    expect(getAwbModelEfforts('claude-code', 'a[1m]')).toEqual(['low', 'high']);
    expect(getAwbModelEfforts('claude-code', 'b')).toBeNull();
    expect(getAwbModelEfforts('claude-code', 'c')).toEqual([]);
    expect(getAwbModelEfforts('codex', 'a')).toBeNull();
  });

  it('resetAwbModelCatalogSnapshot clears every agent', () => {
    recordAwbModelCatalog({ models: [{ id: 'claude-sonnet-4-6' }] }, 'claude-code');
    recordAwbModelCatalog({ models: [{ id: 'gpt-5-codex' }] }, 'codex');
    resetAwbModelCatalogSnapshot();
    expect(getAwbModelIdsSnapshot('claude-code')).toBeNull();
    expect(getAwbModelIdsSnapshot('codex')).toBeNull();
    expect(getAwbModelContextWindow('codex', 'gpt-5-codex')).toBeNull();
  });
});
