// Modified by the Kwork project.
import { describe, expect, it } from 'vitest';

import {
  isTerminalAgentErrorEvent,
  isTerminalTurnEvent,
  isTurnWatchdogLivenessEvent,
  type AgentEvent,
} from './events.js';

describe('AgentEvent terminal predicates', () => {
  it('uses one shared fallback rule for agent error terminal state', () => {
    expect(isTerminalAgentErrorEvent({ type: 'error', data: { message: 'done', isTerminal: true } })).toBe(true);
    expect(isTerminalAgentErrorEvent({ type: 'error', data: { message: 'retry', isTerminal: false } })).toBe(false);
    expect(isTerminalAgentErrorEvent({ type: 'error', data: { message: 'retry', willRetry: true } })).toBe(false);
    expect(isTerminalAgentErrorEvent({ type: 'error', data: { message: 'legacy' } })).toBe(true);
  });

  it('classifies full turn terminal events from the same shared helper', () => {
    const terminalError: AgentEvent = { type: 'error', data: { message: 'done', isTerminal: true } };
    const retryableError: AgentEvent = { type: 'error', data: { message: 'retry', willRetry: true } };

    expect(isTerminalTurnEvent({ type: 'done', data: {} })).toBe(true);
    expect(isTerminalTurnEvent({ type: 'status', data: { isRunning: false } })).toBe(true);
    expect(isTerminalTurnEvent(terminalError)).toBe(true);
    expect(isTerminalTurnEvent(retryableError)).toBe(false);
    expect(isTerminalTurnEvent({ type: 'text', data: { text: 'still running' } })).toBe(false);
  });
});

describe('isTurnWatchdogLivenessEvent', () => {
  it('excludes usage/diagnostic heartbeats and background work', () => {
    expect(isTurnWatchdogLivenessEvent({ type: 'account_usage', data: {} })).toBe(false);
    expect(isTurnWatchdogLivenessEvent({
      type: 'text',
      data: { text: 'hi' },
      turnScope: 'background',
    })).toBe(false);
  });

  it('counts product activity as liveness', () => {
    expect(isTurnWatchdogLivenessEvent({ type: 'text', data: { text: 'hi' } })).toBe(true);
    expect(isTurnWatchdogLivenessEvent({ type: 'thinking', data: { text: 'reasoning' } })).toBe(true);
    expect(isTurnWatchdogLivenessEvent({ type: 'tool_use', data: {} })).toBe(true);
    expect(isTurnWatchdogLivenessEvent({ type: 'tool_result', data: {} })).toBe(true);
    expect(isTurnWatchdogLivenessEvent({ type: 'tool_result_full', data: {} })).toBe(true);
    expect(isTurnWatchdogLivenessEvent({ type: 'agent_task_update', data: {} })).toBe(true);
    expect(isTurnWatchdogLivenessEvent({ type: 'image', data: {} })).toBe(true);
    expect(isTurnWatchdogLivenessEvent({ type: 'interaction_request', data: {} })).toBe(true);
  });

  it.each(['text', 'thinking'] as const)('requires substantive %s payloads', (type) => {
    for (const text of [undefined, null, 42, '', ' \t\n', '\u200B\u200C\u200D\u2060\u00AD', '\x00\x1b', '\uFEFF']) {
      expect(isTurnWatchdogLivenessEvent({ type, data: { text } })).toBe(false);
    }
    expect(isTurnWatchdogLivenessEvent({ type, data: null })).toBe(false);
    for (const text of ['答案', ' . ', '\u200Bthinking\u200D', '👩\u200D💻']) {
      expect(isTurnWatchdogLivenessEvent({ type, data: { text } })).toBe(true);
    }
  });

  it('excludes terminals, diagnostics, and retryable errors', () => {
    expect(isTurnWatchdogLivenessEvent({ type: 'done', data: {} })).toBe(false);
    expect(isTurnWatchdogLivenessEvent({ type: 'error', data: { isTerminal: true } })).toBe(false);
    expect(isTurnWatchdogLivenessEvent({
      type: 'error',
      data: { message: 'retry', willRetry: true, isTerminal: false },
    })).toBe(false);
    expect(isTurnWatchdogLivenessEvent({ type: 'turn_diff', data: {} })).toBe(false);
    expect(isTurnWatchdogLivenessEvent({ type: 'interaction_dismissed', data: {} })).toBe(false);
    expect(isTurnWatchdogLivenessEvent({ type: 'plan_mode_changed', data: {} })).toBe(false);
    expect(isTurnWatchdogLivenessEvent({ type: 'compact_boundary', data: {} })).toBe(false);
    expect(isTurnWatchdogLivenessEvent({ type: 'session_id', data: {} })).toBe(false);
  });

  it('Codex 的 status 是传输层/用量心跳,不算存活', () => {
    expect(isTurnWatchdogLivenessEvent({
      type: 'status',
      data: { isRunning: true },
      source: 'codex',
    })).toBe(false);
    expect(isTurnWatchdogLivenessEvent({
      type: 'status',
      data: { isRunning: false },
      source: 'codex',
    })).toBe(false);
  });

  it('Claude 的 status 承载 tool_progress 等真实前台进展,算存活', () => {
    // claude-code/translator.ts 把 tool_progress 译成 status(isRunning: true);
    // 单个前台长命令只有这类帧刷新,不能被剔进心跳里判卡死。
    expect(isTurnWatchdogLivenessEvent({
      type: 'status',
      data: { status: 'Bash running...', isRunning: true },
      source: 'claude-code',
    })).toBe(true);
    // 收尾的 isRunning:false 状态走终态路径清 watchdog,不重复算存活。
    expect(isTurnWatchdogLivenessEvent({
      type: 'status',
      data: { status: 'Done', isRunning: false },
      source: 'claude-code',
    })).toBe(false);
  });
});
