// @vitest-environment jsdom
// Modified by the Kwork project.
import React from 'react';
import { cleanup, fireEvent, render, type RenderResult } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UsageHistoryPayload } from '@/hooks/useUsageHistory';
import { UsageHistorySection } from '../UsageHistorySection';

const state = vi.hoisted(() => ({ history: null as UsageHistoryPayload | null, taskRange: '', partial: false, retry: vi.fn() }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/hooks/useAwbUsageHistory', () => ({
  useAwbUsageHistory: () => ({ history: state.history, refreshing: false, partial: state.partial, retry: state.retry }),
  useAwbUsageTaskRanking: (start?: string, end?: string) => {
    state.taskRange = start && end ? `${start}:${end}` : '';
    return { rows: start && start !== end ? [{}] : [] };
  },
}));
vi.mock('../UsageTaskTable', () => ({ UsageTaskTable: () => null }));
vi.mock('../UsageStatRow', () => ({
  UsageStatRow: (props: unknown) => <output data-testid="summary">{JSON.stringify(props)}</output>,
}));
vi.mock('../UsageBreakdownTables', () => ({
  UsageAgentTable: (props: unknown) => (
    <output data-testid="agents">{JSON.stringify(props)}</output>
  ),
  UsageModelTable: (props: unknown) => (
    <output data-testid="models">{JSON.stringify(props)}</output>
  ),
}));
afterEach(() => { cleanup(); state.partial = false; state.retry.mockClear(); });
// 日期框是按钮 + 自绘日历浮层：浮层没开就先点开，再点具体日子（data-date）或「无日期」（data-date-empty）
const trigger = (view: RenderResult) => view.getByLabelText('usageHistory.range.date') as HTMLButtonElement;
const ensureOpen = (view: RenderResult) => {
  if (!document.querySelector('[data-date-picker]')) fireEvent.click(trigger(view));
};
// 浮层打开时停在已选日期所在月（没选则停在本机当月），先翻到目标月份再点
const showMonthOf = (view: RenderResult, day: string) => {
  ensureOpen(view);
  const anchor = document.querySelectorAll("[data-date-picker] [data-date]")[15].getAttribute('data-date')!;
  let delta =
    (Number(day.slice(0, 4)) - Number(anchor.slice(0, 4))) * 12 + (Number(day.slice(5, 7)) - Number(anchor.slice(5, 7)));
  for (; delta < 0; delta++) fireEvent.click(document.querySelector('button[aria-label="datePicker.prevMonth"]')!);
  for (; delta > 0; delta--) fireEvent.click(document.querySelector('button[aria-label="datePicker.nextMonth"]')!);
};
const pickDay = (view: RenderResult, day: string) => {
  showMonthOf(view, day);
  fireEvent.click(document.querySelector(`[data-date-picker] [data-date="${day}"]`)!);
};
const clearDay = (view: RenderResult) => {
  ensureOpen(view);
  fireEvent.click(document.querySelector('[data-date-empty]')!);
};
const money = {
  amount: 0,
  currency: 'USD' as const,
  approximate: false,
  kind: 'actual-cost' as const,
};
function history(): UsageHistoryPayload {
  return {
    generatedAt: 0,
    todayKey: '2026-08-22',
    days: [
      { day: '2026-08-20', money, tokens: 100 },
      { day: '2026-08-21', money, tokens: 200 },
    ],
    modelDaily: ['2026-08-20', '2026-08-21'].map((day, i) => ({
      day,
      agentKind: 'claude-code',
      model: 'fixture-model',
      money,
      apiMoney: money,
      subscriptionEstimateMoney: money,
      tokens: 100 * (i + 1),
      inputTokens: 100 * (i + 1),
    })),
    models: [
      {
        agentKind: 'claude-code',
        model: 'fixture-model',
        money,
        estimatedMoney: null,
        inputTokens: 300,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
      },
    ],
    totals: {
      today: money,
      last30Days: money,
      last30DaysWithEstimatedValue: money,
      last30DaysEstimatedValue: money,
      todayTokens: 0,
      last30DaysTokens: 300,
    },
    streak: { current: 0, longest: 2 },
    anomaly: { isAnomalous: false, trailing7DayAvg: null },
  };
}

describe('Usage history selection behavior', () => {
  it('waits for the history date anchor before accepting a day, then rejects future dates', () => {
    state.history = null;
    const view = render(<UsageHistorySection />);
    expect(trigger(view).disabled).toBe(true);
    fireEvent.click(trigger(view));
    expect(document.querySelector('[data-date-picker]')).toBeNull();
    expect(state.taskRange).toBe('');

    state.history = history();
    view.rerender(<UsageHistorySection />);
    expect(state.taskRange).toBe('2026-07-24:2026-08-22');
    expect(trigger(view).disabled).toBe(false);
    expect(trigger(view).textContent).toContain('datePicker.noDate');
    pickDay(view, '2026-08-21');
    expect(state.taskRange).toBe('2026-08-21:2026-08-21');
    // 今天（todayKey）之后的日子在日历里置灰
    ensureOpen(view);
    expect((document.querySelector('[data-date="2026-08-22"]') as HTMLButtonElement).disabled).toBe(false);
    expect((document.querySelector('[data-date="2026-08-23"]') as HTMLButtonElement).disabled).toBe(true);
  });

  it('keeps the breakdown cards when the selected date has no usage', () => {
    state.history = history();
    const view = render(<UsageHistorySection />);
    const agents = view.getByText('usageHistory.byAgent.title');
    const models = view.getByText('usageHistory.byModel.title');
    const tasks = view.getByText('usageHistory.tasks.title');
    pickDay(view, '2026-08-22');
    expect(view.getByText('usageHistory.byAgent.title')).toBe(agents);
    expect(view.getByText('usageHistory.byModel.title')).toBe(models);
    expect(view.getByText('usageHistory.tasks.title')).toBe(tasks);
    expect(view.getAllByText('usageHistory.rangeEmpty')).toHaveLength(3);
  });

  it('registers every historical model even when absent from the 30-day chart window', () => {
    state.history = history();
    state.history.models.push(
      ...Array.from({ length: 35 }, (_, i) => ({
        ...state.history!.models[0],
        model: `old-model-${i}`,
        inputTokens: i + 1,
      })),
    );
    state.history.days.unshift({ day: '2026-05-01', money, tokens: 1 });
    state.history.modelDaily.push({
      ...state.history.modelDaily[0],
      day: '2026-05-01',
      model: 'old-model-34',
      tokens: 35,
      inputTokens: 35,
    });
    const view = render(<UsageHistorySection />);
    const colors = () => JSON.parse(view.getByTestId('models').textContent!).colorOrder;
    const before = colors();
    expect(before).toHaveLength(36);
    expect(before).toContain('claude-code old-model-34');
    fireEvent.click(view.getAllByRole('button', { name: /May 1, 2026/ })[0]);
    expect(colors()).toEqual(before);
    expect(JSON.parse(view.getByTestId('models').textContent!).rows[0].model).toBe('old-model-34');
  });

  it('keeps both chart filters equivalent and preserves default, repeated and outside clicks', () => {
    state.history = history();
    const view = render(<UsageHistorySection />);
    const marks = () =>
      [...view.container.querySelectorAll('[data-usage-mark]')].map((e) => e.outerHTML);
    const initialMarks = marks();
    const snapshot = () =>
      ['summary', 'agents', 'models'].map((id) => view.getByTestId(id).textContent);
    expect(state.taskRange).toBe('2026-07-24:2026-08-22');
    expect(view.container.querySelector('[aria-pressed="true"]')).toBeNull();
    const date = trigger(view);
    expect(date.textContent).toContain('datePicker.noDate');
    const dayTargets = () => view.getAllByRole('button', { name: /Aug 21, 2026/ });
    expect(dayTargets()).toHaveLength(2);
    fireEvent.click(dayTargets()[0]);
    expect(state.taskRange).toBe('2026-08-21:2026-08-21');
    const heatmapResult = snapshot();
    expect(date.textContent).toContain('08/21/2026');
    pickDay(view, '2026-08-20');
    expect(state.taskRange).toBe('2026-08-20:2026-08-20');
    pickDay(view, '2026-08-21');
    expect(snapshot()).toEqual(heatmapResult);
    ensureOpen(view);
    expect((document.querySelector('[data-date="2026-08-23"]') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(document.querySelector('[data-date="2026-08-23"]')!);
    expect(state.taskRange).toBe('2026-08-21:2026-08-21');
    clearDay(view);
    expect(state.taskRange).toBe('2026-07-24:2026-08-22');
    fireEvent.click(view.getAllByRole('button', { name: /Aug 20, 2026/ })[0]);
    fireEvent.click(dayTargets()[1]);
    expect(snapshot()).toEqual(heatmapResult);
    fireEvent.click(dayTargets()[1]);
    fireEvent.click(view.getByRole('heading'));
    expect(state.taskRange).toBe('2026-08-21:2026-08-21');
    expect(snapshot()).toEqual(heatmapResult);
    expect(marks()).toEqual(initialMarks);
    // Zero-usage and padded history dates retain the same exact-day route.
    const oldestTarget = view.container.querySelector<HTMLButtonElement>('[aria-pressed]')!;
    fireEvent.click(oldestTarget);
    expect(state.taskRange).toMatch(/^(\d{4}-\d{2}-\d{2}):\1$/);
    expect(oldestTarget.getAttribute('aria-pressed')).toBe('true');
    ensureOpen(view);
    expect(document.querySelector(`[data-date="${state.taskRange.slice(0, 10)}"]`)?.getAttribute('aria-pressed')).toBe('true');
    expect(marks()).toEqual(initialMarks);
  });

  it('picking a day puts that day\'s tokens in the overview, not the 30-day total', () => {
    state.history = history();
    const view = render(<UsageHistorySection />);
    pickDay(view, '2026-08-21');
    const summary = JSON.parse(view.getByTestId('summary').textContent ?? '{}') as { summary: { todayTokens: number; last30DaysTokens: number } };
    expect(summary.summary.last30DaysTokens).toBe(200);
    pickDay(view, '2026-08-20');
    const next = JSON.parse(view.getByTestId('summary').textContent ?? '{}') as { summary: { last30DaysTokens: number } };
    expect(next.summary.last30DaysTokens).toBe(100);
  });
});


it('shows an incomplete-history warning with a working retry action while keeping the charts', () => {
  state.history = history();
  state.partial = true;
  const view = render(<UsageHistorySection />);
  expect(view.getByText('usageHistory.partial')).toBeTruthy();
  expect(view.getByTestId('summary')).toBeTruthy();
  fireEvent.click(view.getByRole('button', { name: 'usageHistory.retry' }));
  expect(state.retry).toHaveBeenCalledOnce();
});
