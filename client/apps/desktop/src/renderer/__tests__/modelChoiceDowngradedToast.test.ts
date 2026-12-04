/**
 * 模型降级提示 —— 锁的是「提示里的原值/新值来自事件本身」,别把它显示成别的模型。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toastWarning = vi.fn();
vi.mock('@/lib/toast', () => ({
  toast: {
    warning: (...args: unknown[]) => toastWarning(...args),
  },
}));

vi.mock('@/i18n', () => ({
  i18n: { t: (key: string, params?: Record<string, unknown>) => `${key}:${JSON.stringify(params ?? {})}` },
}));

import { handleModelChoiceDowngraded } from '../lib/modelChoiceDowngradedToast';

beforeEach(() => toastWarning.mockClear());
afterEach(() => vi.resetModules());

describe('handleModelChoiceDowngraded', () => {
  it('renders the subagent scope with the original model', () => {
    handleModelChoiceDowngraded({
      engine: 'claude-code',
      scope: 'subagent',
      from: 'claude-opus-5',
      to: null,
    });
    expect(toastWarning).toHaveBeenCalledTimes(1);
    // to:null 走「跟随主会话」的措辞,而不是显示字面上的 null。
    const message = String(toastWarning.mock.calls[0][0]);
    expect(message).toContain('settings.modelChoiceDowngraded.subagent');
    expect(message).toContain('claude-opus-5');
    expect(message).toContain('settings.modelChoiceDowngraded.inherit');
  });

  it('renders the schedule scope with both from and to', () => {
    handleModelChoiceDowngraded({
      engine: 'codex',
      scope: 'schedule',
      from: 'gpt-4-gone',
      to: 'grok-4.6',
    });
    const message = String(toastWarning.mock.calls[0][0]);
    expect(message).toContain('settings.modelChoiceDowngraded.schedule');
    expect(message).toContain('gpt-4-gone');
    expect(message).toContain('grok-4.6');
  });
});
