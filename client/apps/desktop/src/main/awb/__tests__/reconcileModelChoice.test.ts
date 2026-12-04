/**
 * 本地模型选择的失效判定 —— 锁的是「只在确知目录内容、且模型确实不在其中时」才降级。
 *
 * 误判的代价不对称:漏判只是权限收窄没生效(原来就这样);误判会把用户配好的模型
 * 清掉(可能因为一次目录拉取失败),所以目录未知/为空一律不动。
 */

import { describe, expect, it } from 'vitest';

import { fallbackModelChoice, isModelChoiceStale } from '../reconcileModelChoice.js';

const CATALOG = ['grok-4.6', 'gpt-5.4', 'gpt-5.5'];

describe('isModelChoiceStale', () => {
  it('flags a model that has left the catalog', () => {
    expect(isModelChoiceStale({ model: 'claude-opus-5', catalogIds: CATALOG })).toBe(true);
  });

  it('leaves a model that is still in the catalog alone', () => {
    expect(isModelChoiceStale({ model: 'gpt-5.5', catalogIds: CATALOG })).toBe(false);
  });

  it('matches a wire-suffixed id against the bare catalog id', () => {
    // 1M 模型在 wire 上带 `[1m]`;不归一化会把好模型判死。
    expect(isModelChoiceStale({ model: 'gpt-5.5[1m]', catalogIds: CATALOG })).toBe(false);
  });

  it('does nothing when no model was chosen', () => {
    expect(isModelChoiceStale({ model: null, catalogIds: CATALOG })).toBe(false);
    expect(isModelChoiceStale({ model: '   ', catalogIds: CATALOG })).toBe(false);
  });

  it('does nothing when the catalog is unknown or empty', () => {
    // 一次拉取失败不该把用户配置误清 —— 这是本模块最重要的一条边界。
    expect(isModelChoiceStale({ model: 'claude-opus-5', catalogIds: null })).toBe(false);
    expect(isModelChoiceStale({ model: 'claude-opus-5', catalogIds: [] })).toBe(false);
  });
});

describe('fallbackModelChoice', () => {
  it('downgrades a stale model to the first catalog entry', () => {
    expect(fallbackModelChoice({ model: 'claude-opus-5', catalogIds: CATALOG })).toBe('grok-4.6');
  });

  it('does not touch a model that is still available', () => {
    expect(fallbackModelChoice({ model: 'gpt-5.4', catalogIds: CATALOG })).toBeNull();
  });

  it('returns null when there is nothing to fall back to', () => {
    expect(fallbackModelChoice({ model: 'claude-opus-5', catalogIds: [] })).toBeNull();
    expect(fallbackModelChoice({ model: 'claude-opus-5', catalogIds: null })).toBeNull();
  });

  it('skips blank catalog entries when picking the fallback', () => {
    expect(fallbackModelChoice({ model: 'gone', catalogIds: ['', 'gpt-5.5'] })).toBe('gpt-5.5');
  });
});
