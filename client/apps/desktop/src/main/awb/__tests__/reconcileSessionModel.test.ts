/**
 * 会话模型对账 —— 锁的是「chip 显示的」和「实际发送的」必须是同一个模型。
 *
 * 输入框侧已有回落(不在目录里就改用目录第一个来显示),但 createOpts 取 sessions
 * 表原值。不补执行侧这一半就会出现「显示 grok-4.6、实际发 claude-opus-5」——
 * 比单纯发不出去更糟,用户看到的是个能用的模型名。
 */

import { describe, expect, it } from 'vitest';

import {
  bareModelId,
  reconcileSessionModel,
} from '../reconcileSessionModel.js';
import {
  extractAwbModelIds,
  getAwbModelIdsSnapshot,
  recordAwbModelCatalog,
  resetAwbModelCatalogSnapshot,
} from '../modelCatalogSnapshot.js';

const CATALOG = ['grok-4.6', 'gpt-5.4', 'gpt-5.5'];

describe('reconcileSessionModel', () => {
  it('replaces a model that has left the catalog with the first one', () => {
    expect(
      reconcileSessionModel({ model: 'claude-opus-5', catalogIds: CATALOG, awbBacked: true }),
    ).toBe('grok-4.6');
  });

  it('leaves a model that is still in the catalog alone', () => {
    expect(
      reconcileSessionModel({ model: 'gpt-5.5', catalogIds: CATALOG, awbBacked: true }),
    ).toBeNull();
  });

  it('matches a wire-suffixed id against the bare catalog id', () => {
    // cc-mgr 那条路会给 1M 模型加 `[1m]`;目录 id 是裸的,不归一化会把好模型判死。
    expect(
      reconcileSessionModel({ model: 'gpt-5.5[1m]', catalogIds: CATALOG, awbBacked: true }),
    ).toBeNull();
    expect(bareModelId('gpt-5.5[1m]')).toBe('gpt-5.5');
  });

  it('does nothing when the catalog is unknown or empty', () => {
    // 目录还没读到过 = 不知道。宁可维持现状,也不要凭一份空目录把用户的模型判死。
    expect(
      reconcileSessionModel({ model: 'claude-opus-5', catalogIds: null, awbBacked: true }),
    ).toBeNull();
    expect(
      reconcileSessionModel({ model: 'claude-opus-5', catalogIds: [], awbBacked: true }),
    ).toBeNull();
  });

  it('does not touch sessions that do not run on the Server', () => {
    expect(
      reconcileSessionModel({ model: 'claude-opus-5', catalogIds: CATALOG, awbBacked: false }),
    ).toBeNull();
  });

  it('does nothing when the session has no model yet', () => {
    expect(
      reconcileSessionModel({ model: '', catalogIds: CATALOG, awbBacked: true }),
    ).toBeNull();
    expect(
      reconcileSessionModel({ model: null, catalogIds: CATALOG, awbBacked: true }),
    ).toBeNull();
  });
});

describe('awb model catalog snapshot', () => {
  it('reads both model_list and agent_capabilities shapes, in order', () => {
    expect(extractAwbModelIds({ models: [{ id: 'a' }, { id: 'b' }] })).toEqual(['a', 'b']);
    expect(extractAwbModelIds({ availableModels: [{ id: 'a' }] })).toEqual(['a']);
    expect(extractAwbModelIds({ models: ['a', 'a', 'b'] })).toEqual(['a', 'b']);
    expect(extractAwbModelIds(null)).toEqual([]);
  });

  it('starts unknown and never lets a failed probe erase what it knows', () => {
    resetAwbModelCatalogSnapshot();
    expect(getAwbModelIdsSnapshot()).toBeNull();

    recordAwbModelCatalog({ models: [{ id: 'grok-4.6' }] });
    expect(getAwbModelIdsSnapshot()).toEqual(['grok-4.6']);

    // 一次读失败(空目录)不该把事实抹掉 —— 否则对账会误判成「不知道」。
    recordAwbModelCatalog({ models: [] });
    expect(getAwbModelIdsSnapshot()).toEqual(['grok-4.6']);

    resetAwbModelCatalogSnapshot();
    expect(getAwbModelIdsSnapshot()).toBeNull();
  });
});
