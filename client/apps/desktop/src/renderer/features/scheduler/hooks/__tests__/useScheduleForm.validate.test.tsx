// @vitest-environment jsdom
// Modified by the Kwork project.

import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { Schedule, ScheduleTemplate } from '@cindy/maker-scheduler';
import type { Session } from '@/lib/ccAgent.types';

import { useScheduleForm } from '../useScheduleForm';
import { formToProjectConfig } from '../../lib/projectAutomationConfig';

// Issue 8886 / unit: edit initialization, validation and clear must survive the real hook.
it('restores the saved deadline and validates edits before saving', () => {
  const expireAt = new Date(2027, 3, 5, 10, 30, 15).getTime();
  const saved = { id: 'deadline', name: 'Deadline', prompt: 'check', cronExpr: '0 9 * * *',
    timezone: 'UTC', recurring: true, agentKind: 'claude-code', notify: {}, expireAt } as Schedule;
  const { result } = renderHook(() => useScheduleForm(saved));
  expect(result.current.form.deadline).toBe('2027-04-05T10:30');
  act(() => result.current.setField('name', 'Renamed'));
  expect(result.current.toInput().expireAt).toBe(expireAt);
  act(() => result.current.setField('deadline', '2027-02-30T10:00'));
  expect(result.current.validate()).toEqual({ key: 'scheduler.deadline.invalid' });
  act(() => result.current.setField('deadline', ''));
  expect(result.current.toInput().expireAt).toBeNull();
  expect(result.current.validate()).toBeNull();
});

it('keeps a blank reminder audible until the user opts into quiet checks', () => {
  const { result } = renderHook(() => useScheduleForm(null));
  expect(result.current.toInput().silentWhenIdle).toBe(false);
  act(() => result.current.setField('silentWhenIdle', true));
  expect(result.current.toInput().silentWhenIdle).toBe(true);
});

/**
 * 回归(codex review #966):script 模式不展示前置检查区块,buildScheduleInput
 * 只保留已有的非空检查。若用户在 agent 模式下开了前置检查、命令留空,
 * 再切到 script,validate 不该沿用那条校验——否则用户看不到该区块、点不到
 * 那个开关,却被挡在保存之外。
 */
describe('useScheduleForm validate — script 模式跳过隐藏的前置检查校验', () => {
  it('agent 模式下 preRunHookEnabled=true 且命令为空时校验拦下(既有行为不变)', () => {
    const { result } = renderHook(() => useScheduleForm(null));
    act(() => {
      result.current.setField('name', 'test');
      result.current.setField('prompt', '/standup');
      result.current.setField('preRunHookEnabled', true);
      result.current.setField('preRunHookCommand', '');
    });
    expect(result.current.validate()).toEqual({
      key: 'scheduler.editor.validation.preRunHookCommandRequired',
    });
  });

  it('切到 script 模式后,残留的 preRunHookEnabled=true + 空命令不再拦截保存', () => {
    const { result } = renderHook(() => useScheduleForm(null));
    act(() => {
      result.current.setField('name', 'test');
      result.current.setField('preRunHookEnabled', true);
      result.current.setField('preRunHookCommand', '');
      result.current.setField('executionMode', 'script');
      result.current.setField('scriptCommand', 'python demo.py');
      result.current.setField('workingDir', '/repo');
    });
    expect(result.current.validate()).toBeNull();
  });
});


describe('saved automation model selection', () => {
  const template: ScheduleTemplate = {
    id: 'model-template', name: 'Model template', description: '',
    category: 'code-quality', source: 'builtin',
  };

  it.each(['codex', 'claude-code'] as const)('saves the %s template Harness with its model after binding a task', (agentKind) => {
    const { result } = renderHook(() => useScheduleForm(null));
    act(() => result.current.selectBoundSession({ id: 'bound-codex', agentKind: 'codex' } as Session));
    expect(result.current.toInput()).toHaveProperty('modelAgentKind', undefined);

    act(() => result.current.applyTemplateAgentFields({
      ...template, agentKind, model: 'template-model', providerId: 'custom', effort: 'medium', fastMode: true,
    }));
    expect(result.current.toInput()).toMatchObject({
      targetSessionId: 'bound-codex', agentKind: 'codex', modelAgentKind: agentKind,
      model: 'template-model', providerId: 'custom', effort: 'medium', fastMode: true,
    });

    act(() => result.current.selectModelConfiguration(null));
    expect(result.current.toInput()).toMatchObject({
      targetSessionId: 'bound-codex', agentKind: 'codex', modelAgentKind: undefined,
      model: undefined, providerId: undefined, effort: undefined, fastMode: undefined,
    });
  });

  it('keeps following the bound task when the template supplies no model selection', () => {
    const { result } = renderHook(() => useScheduleForm(null));
    act(() => result.current.selectBoundSession({ id: 'bound-codex', agentKind: 'codex' } as Session));
    act(() => result.current.applyTemplateAgentFields(template));
    expect(result.current.toInput()).toMatchObject({
      targetSessionId: 'bound-codex', agentKind: 'codex', modelAgentKind: undefined,
      model: undefined, providerId: undefined, effort: undefined, fastMode: undefined,
    });
  });

  it('saves every selected axis for the next fire and clears all overrides when following the task', () => {
    const { result } = renderHook(() => useScheduleForm(null));
    const baselineAgent = result.current.form.agentKind;
    act(() => result.current.setField('targetSessionId', 'existing-task'));
    act(() => result.current.selectModelConfiguration({
      agentKind: 'claude-code', model: 'test-model', providerId: 'custom', effort: 'medium', fastMode: true,
    }));
    expect(result.current.toInput()).toMatchObject({
      targetSessionId: 'existing-task', agentKind: baselineAgent, modelAgentKind: 'claude-code',
      model: 'test-model', providerId: 'custom', effort: 'medium', fastMode: true,
    });
    act(() => result.current.setRunMode('fresh'));
    act(() => result.current.setRunMode('bound'));
    expect(result.current.toInput()).toMatchObject({ modelAgentKind: 'claude-code', model: 'test-model', fastMode: true });
    act(() => result.current.selectModelConfiguration(null));
    expect(result.current.toInput()).toMatchObject({ modelAgentKind: undefined, model: undefined, effort: undefined, providerId: undefined });
    expect(result.current.form.fastMode).toBe(false);
    expect(result.current.toInput()).toHaveProperty('fastMode', undefined);
  });

  it('restores the bound Harness after an explicit override and fresh/persistent round trip', () => {
    const { result } = renderHook(() => useScheduleForm(null));
    act(() => result.current.selectBoundSession({ id: 'bound-codex', agentKind: 'codex' } as Session));
    act(() => result.current.setRunMode('persistent'));
    act(() => result.current.selectModelConfiguration({
      agentKind: 'claude-code', model: 'test-model', providerId: 'custom', effort: 'medium', fastMode: true,
    }));
    act(() => result.current.setRunMode('fresh'));
    act(() => result.current.setRunMode('persistent'));
    act(() => result.current.selectModelConfiguration(null));
    expect(result.current.toInput()).toMatchObject({
      targetSessionId: 'bound-codex', persistentSession: true, agentKind: 'codex',
      modelAgentKind: undefined, model: undefined, effort: undefined, providerId: undefined,
    });
    expect(result.current.form.fastMode).toBe(false);
  });

  it('uses the current bound reference when reopening a saved override', () => {
    const { result } = renderHook(() => useScheduleForm(null));
    const saved = { ...result.current.toInput(), id: 'schedule', targetSessionId: 'bound-codex',
      agentKind: 'claude-code', modelAgentKind: 'claude-code', model: 'test-model' } as Schedule;
    act(() => result.current.reset(saved));
    act(() => result.current.selectModelConfiguration(null, 'codex'));
    expect(result.current.toInput()).toMatchObject({ agentKind: 'codex', modelAgentKind: undefined });
    act(() => result.current.selectModelConfiguration({
      agentKind: 'claude-code', model: 'test-model', providerId: 'custom', effort: 'medium', fastMode: false,
    }));
    act(() => result.current.selectModelConfiguration(null));
    expect(result.current.toInput()).toMatchObject({ agentKind: 'codex', modelAgentKind: undefined });
  });

  it.each([false, true])('preserves the bound baseline across save, reopen and follow (persistent: %s)', (persistentSession) => {
    const { result } = renderHook(() => useScheduleForm(null));
    const saved = { ...result.current.toInput(), id: 'schedule', targetSessionId: 'bound-codex',
      agentKind: 'codex', modelAgentKind: 'claude-code', model: 'test-model', persistentSession } as Schedule;
    act(() => result.current.reset(saved));
    act(() => result.current.setField('name', 'Renamed'));
    expect(result.current.form.agentKind).toBe('claude-code');
    const input = result.current.toInput();
    expect(input).toMatchObject({ name: 'Renamed', agentKind: 'codex', modelAgentKind: 'claude-code', model: 'test-model' });
    expect(input).not.toHaveProperty('boundAgent');
    expect(formToProjectConfig(result.current.form, 'daily')).toMatchObject({ agentKind: 'codex', modelAgentKind: 'claude-code' });
    act(() => result.current.reset({ ...saved, ...input } as Schedule));
    act(() => result.current.setRunMode('fresh'));
    expect(result.current.toInput()).toMatchObject({ agentKind: 'claude-code', modelAgentKind: 'claude-code', targetSessionId: undefined });
    act(() => result.current.setRunMode(persistentSession ? 'persistent' : 'bound'));
    expect(result.current.toInput()).toMatchObject({ agentKind: 'codex', modelAgentKind: 'claude-code' });
    act(() => result.current.selectModelConfiguration(null));
    expect(result.current.toInput()).toMatchObject({ agentKind: 'codex', modelAgentKind: undefined, model: undefined });
  });

  it('does not restore a previous target Harness after selecting another bound task', () => {
    const { result } = renderHook(() => useScheduleForm(null));
    act(() => result.current.selectBoundSession({ id: 'old', agentKind: 'codex' } as Session));
    act(() => result.current.selectBoundSession({ id: 'new', agentKind: 'cc' } as Session));
    act(() => result.current.selectModelConfiguration({
      agentKind: 'codex', model: 'test-model', providerId: 'custom', effort: 'medium', fastMode: false,
    }));
    act(() => result.current.selectModelConfiguration(null));
    expect(result.current.toInput()).toMatchObject({ targetSessionId: 'new', agentKind: 'claude-code' });
  });
});
