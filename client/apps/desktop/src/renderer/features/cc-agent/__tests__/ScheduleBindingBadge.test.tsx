// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Schedule } from '@cindy/maker-scheduler';

vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: { name?: string; frequency?: string; defaultValue?: string }) =>
      values?.name ?? values?.frequency ?? values?.defaultValue ?? key,
    i18n: { resolvedLanguage: 'en', language: 'en' },
  }),
}));
vi.mock('@/components/ui/tooltip', () => ({
  Tooltip: {
    Root: ({ children }: { children: ReactNode }) => children,
    Trigger: ({ children }: { children: ReactNode }) => children,
    Content: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  },
}));

import { ScheduleBindingBadge } from '../sidebar/ScheduleBindingBadge';

afterEach(cleanup);

describe('ScheduleBindingBadge frequency', () => {
  it.each([
    [{ intervalMs: 600_000 }, 'Every 10 minutes'],
    [{ intervalMs: 7_200_000 }, 'Every 2 hours'],
    // 非预设间隔按时长显示，不落回兼容用的 Cron 占位值。
    [{ intervalMs: 1_680_000 }, '28 minutes'],
    [{ intervalMs: 90_000 }, '90 seconds'],
    [{ recurring: false, intervalMs: 600_000 }, 'scheduler.cell.subtitleOnce'],
    [{ manual: true, recurring: false, intervalMs: 600_000 }, 'scheduler.detail.manualTrigger'],
    [{}, 'Every 5 minutes'],
  ])('uses the authoritative timing: %j', (timing, expected) => {
    const schedule = {
      id: 'sch',
      name: 'Task',
      targetSessionId: 'task',
      status: 'active',
      cronExpr: '*/5 * * * *',
      recurring: true,
      manual: false,
      ...timing,
    } as Schedule;
    render(<ScheduleBindingBadge schedules={[schedule]} />);
    expect(screen.getByText(expected)).toBeTruthy();
  });
});
