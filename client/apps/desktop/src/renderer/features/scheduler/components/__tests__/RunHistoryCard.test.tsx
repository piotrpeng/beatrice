// @vitest-environment jsdom
// Modified by the Kwork project.

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ScheduleRun } from '@cindy/maker-scheduler';
import type { SessionReference } from '../../../../../shared/sessionReference';

import { RunHistoryCard } from '../RunHistoryCard';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { exists: () => true } }),
}));

afterEach(cleanup);

function renderRun(run: ScheduleRun, sessionReference?: SessionReference) {
  return render(
    <MemoryRouter>
      <RunHistoryCard run={run} agentKind="codex" sessionReference={sessionReference} />
    </MemoryRouter>,
  );
}

describe('RunHistoryCard 会话引用状态', () => {
  it('保留历史记录但将软删除会话显示为不可点击状态', () => {
    renderRun(
      {
        id: 'run-deleted-session',
        scheduleId: 'schedule-1',
        sessionId: 'session-deleted',
        firedAt: 1,
        finishedAt: 11,
        status: 'success',
        readAt: 11,
      },
      {
        sessionId: 'session-deleted',
        state: 'deleted',
        status: 'deleted',
        title: 'Deleted session',
        agentKind: 'codex',
      },
    );

    expect(screen.getByText('scheduler.runs.sessionDeleted')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'scheduler.runs.openSession' })).toBeNull();
  });
});

describe('RunHistoryCard 前置检查结果', () => {
  // 自动化切模型失败写在 errorMsg 里，不是 agent 消息；这里单独验它也把技术原文折进详情。
  it('shows switch guidance with expandable diagnostics in failed run history', () => {
    renderRun({ id: 'run-selection', scheduleId: 'schedule-1', firedAt: 1,
      finishedAt: 2, status: 'failed', readAt: 2,
      errorMsg: '[MODEL_SELECTION_UNAVAILABLE] Scheduled model test is unavailable' });
    expect(screen.getByText('chat.remoteError.MODEL_SELECTION_UNAVAILABLE')).toBeTruthy();
    expect(screen.queryByText(/Scheduled model test/)).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.getByText(/Scheduled model test/)).toBeTruthy();
  });
  it('通过结果显示摘要且默认折叠', () => {
    const { container } = renderRun({
      id: 'run-passed',
      scheduleId: 'schedule-1',
      firedAt: 1,
      finishedAt: 11,
      status: 'success',
      readAt: 11,
      preRunHookResult: {
        status: 'passed',
        decision: 'run',
        exitCode: 0,
        durationMs: 10,
        stdout: '',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
        aborted: false,
      },
    });

    expect(screen.getByText(/scheduler\.runs\.preRun\.status\.passed/)).toBeTruthy();
    expect(container.querySelector('details')?.open).toBe(false);
  });

  it('失败结果默认展开并展示错误、stdout、stderr 与截断提示', () => {
    const { container } = renderRun({
      id: 'run-failed',
      scheduleId: 'schedule-1',
      firedAt: 1,
      finishedAt: 11,
      status: 'failed',
      errorMsg: 'pre-run hook failed',
      readAt: 11,
      preRunHookResult: {
        status: 'failed',
        decision: 'block',
        exitCode: 1,
        durationMs: 10,
        stdout: 'captured stdout',
        stderr: 'captured stderr',
        stdoutTruncated: true,
        stderrTruncated: false,
        timedOut: false,
        aborted: false,
        error: 'command failed',
      },
    });

    expect(container.querySelector('details')?.open).toBe(true);
    expect(screen.getByText('command failed')).toBeTruthy();
    expect(screen.getByText('captured stdout')).toBeTruthy();
    expect(screen.getByText('captured stderr')).toBeTruthy();
    expect(screen.getByText(/scheduler\.runs\.preRun\.truncated/)).toBeTruthy();
  });
});

describe('RunHistoryCard 费用展示', () => {
  it('不可可靠计价时不显示假 $0.00', () => {
    renderRun({
      id: 'run-unavailable-cost',
      scheduleId: 'schedule-1',
      firedAt: 1,
      finishedAt: 11,
      status: 'success',
      costAttribution: 'unavailable',
    });

    expect(screen.getByText('scheduler.runs.costUnavailable')).toBeTruthy();
    expect(screen.queryByText(/scheduler\.runs\.runCost/)).toBeNull();
  });

  it('已确认真实零费用时显示 $0.00', () => {
    renderRun({
      id: 'run-zero-cost',
      scheduleId: 'schedule-1',
      firedAt: 1,
      finishedAt: 11,
      status: 'success',
      costAttribution: 'zero',
      costUsd: 0,
      estimatedValueUsd: 0,
    });

    expect(screen.getByText('scheduler.runs.runCost')).toBeTruthy();
  });
});
