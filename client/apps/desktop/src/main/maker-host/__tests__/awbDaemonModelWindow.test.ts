/**
 * resolveDaemonModelWindow — AWB 会话告诉节点 claude 二进制"窗口多大"的唯一决策点。
 *
 * 回归背景: 节点跑官方 CLI, 不认 XDT_MAKER_MODEL_CONTEXT_WINDOWS。目录里配了
 * 500K 的 grok-4.6 既拿不到 `[1m]`(<1M), 又不在官方模型表里, 于是落进官方的
 * unknown-model 强制档, auto-compact 按 CLI 假设的小窗口触发 —— 圆环 500K 才走到
 * 两成就压缩。修法是给这一档补 CLAUDE_CODE_MAX_CONTEXT_TOKENS。
 */

import { describe, expect, it } from 'vitest';

import { resolveDaemonModelWindow } from '../awb-model-window.js';

describe('resolveDaemonModelWindow', () => {
  it('gives sub-1M catalog models an explicit max-context env instead of the unknown-model default', () => {
    expect(resolveDaemonModelWindow('grok-4.6', { 'grok-4.6': 500_000 })).toEqual({
      model: 'grok-4.6',
      maxContextTokens: 500_000,
    });
  });

  it('uses the [1m] wire suffix for 1M models and sets no env', () => {
    expect(resolveDaemonModelWindow('deepseek-v4-flash', { 'deepseek-v4-flash': 1_000_000 })).toEqual(
      { model: 'deepseek-v4-flash[1m]' },
    );
  });

  it('resolves the window through an incoming [1m] suffix and strips it when the real window is smaller', () => {
    // 带 [1m] 的 sub-1M 模型会让 CLI 把窗口判成 1M → 冲过上游真实上限后空转。
    expect(resolveDaemonModelWindow('codex/gpt-5.5[1m]', { 'codex/gpt-5.5': 272_000 })).toEqual({
      model: 'codex/gpt-5.5',
      maxContextTokens: 272_000,
    });
  });

  it('leaves the model untouched when the catalog has no usable window', () => {
    expect(resolveDaemonModelWindow('mystery-model', {})).toEqual({ model: 'mystery-model' });
    expect(resolveDaemonModelWindow('mystery-model', { 'mystery-model': 0 })).toEqual({
      model: 'mystery-model',
    });
    expect(resolveDaemonModelWindow('mystery-model', { 'mystery-model': Number.NaN })).toEqual({
      model: 'mystery-model',
    });
  });

  it('returns an empty model for blank input', () => {
    expect(resolveDaemonModelWindow('  ', { a: 200_000 })).toEqual({ model: '' });
  });
});
