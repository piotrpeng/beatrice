// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
}));

import { DatePicker, DateTimeField, isOverdue, monthGrid, toDateOnly } from '@/components/ui/date-picker';
import { DateChip } from '../pickers';

afterEach(cleanup);

const q = (sel: string) => document.querySelector(sel) as HTMLElement | null;

describe('isOverdue', () => {
  it('早于今天才逾期；今天、将来、没填都不算', () => {
    expect(isOverdue('2026-10-27', 'todo', '2026-10-28')).toBe(true);
    expect(isOverdue('2026-10-28', 'todo', '2026-10-28')).toBe(false);
    expect(isOverdue('2026-10-29', 'todo', '2026-10-28')).toBe(false);
    expect(isOverdue(null, 'todo', '2026-10-28')).toBe(false);
  });
  it('已完成 / 已关闭的任务不标红', () => {
    expect(isOverdue('2020-01-01', 'done', '2026-10-28')).toBe(false);
    expect(isOverdue('2020-01-01', 'closed', '2026-10-28')).toBe(false);
    expect(isOverdue('2020-01-01', 'in_progress', '2026-10-28')).toBe(true);
  });
});

describe('monthGrid', () => {
  it('6 周 42 天，周日起，包含整月', () => {
    const g = monthGrid(2030, 2); // 2030-03，1 号是周五
    expect(g).toHaveLength(42);
    expect(g[0].getDay()).toBe(0);
    expect(toDateOnly(g[0])).toBe('2030-02-24');
    expect(g.filter((d) => d.getMonth() === 2)).toHaveLength(31);
  });
});

describe('DatePicker', () => {
  const open = (value: string | null, onChange = vi.fn(), range: { min?: string; max?: string } = {}) => {
    render(<DatePicker value={value} onChange={onChange} {...range} trigger={<button type="button">go</button>} />);
    fireEvent.click(document.querySelector('button')!);
    return onChange;
  };

  it('顶上「无日期」一行：没填时带勾，有值时勾隐藏；点它清空并关闭', () => {
    const onChange = open('2030-03-01');
    expect(q('[data-date-empty] svg')?.getAttribute('class')).toContain('invisible');
    fireEvent.click(q('[data-date-empty]')!);
    expect(onChange).toHaveBeenCalledWith(null);
    expect(q('[data-date-picker]')).toBeNull();
  });

  it('没填时空值行的勾可见', () => {
    open(null);
    expect(q('[data-date-empty] svg')?.getAttribute('class')).not.toContain('invisible');
  });

  it('点某天选中它，选中那天标出；翻月后能选到别的月', () => {
    const onChange = open('2030-03-01');
    expect(q('[data-date="2030-03-01"]')?.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(document.querySelector('button[aria-label="datePicker.nextMonth"]')!);
    expect(q('[data-date-month]')?.textContent).toContain('April');
    fireEvent.click(q('[data-date="2030-04-15"]')!);
    expect(onChange).toHaveBeenCalledWith('2030-04-15');
  });

  it('focuses the selected day, moves between months by arrow, and restores the trigger after Enter', async () => {
    const user = userEvent.setup();
    const onChange = open('2030-03-31');
    const trigger = document.querySelector<HTMLButtonElement>('button')!;
    const march = q('[data-date="2030-03-31"]');
    expect(document.activeElement).toBe(march);
    expect(q('[data-date-picker]')?.querySelectorAll('[data-date][tabindex="0"]')).toHaveLength(1);

    await user.keyboard('{ArrowRight}');
    expect(q('[data-date-month]')?.textContent).toContain('April');
    expect(document.activeElement).toBe(q('[data-date="2030-04-01"]'));

    await user.keyboard('{Enter}');
    expect(onChange).toHaveBeenCalledWith('2030-04-01');
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it('min / max 区间外的日子置灰，点了也不回传', () => {
    const onChange = open('2030-03-10', undefined, { min: '2030-03-05', max: '2030-03-20' });
    expect((q('[data-date="2030-03-04"]') as HTMLButtonElement).disabled).toBe(true);
    expect((q('[data-date="2030-03-21"]') as HTMLButtonElement).disabled).toBe(true);
    expect((q('[data-date="2030-03-20"]') as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(q('[data-date="2030-03-04"]')!);
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('DateTimeField', () => {
  it('没填时在日历里点一天，补成 09:00；清掉日期整体清空', () => {
    const onChange = vi.fn();
    const today = toDateOnly(new Date());
    const { unmount } = render(<DateTimeField value="" onChange={onChange} ariaLabel="when" />);
    fireEvent.click(document.querySelector('button[aria-label="when"]')!);
    fireEvent.click(q(`[data-date="${today}"]`)!);
    expect(onChange).toHaveBeenLastCalledWith(`${today}T09:00`);
    unmount();

    const cleared = vi.fn();
    render(<DateTimeField value="2030-03-01T14:30" onChange={cleared} ariaLabel="when" />);
    fireEvent.click(document.querySelector('button[aria-label="when"]')!);
    fireEvent.click(q('[data-date-empty]')!);
    expect(cleared).toHaveBeenLastCalledWith('');
  });
});

describe('DateChip 截止日期标红', () => {
  it('逾期时截止日期按钮标 data-overdue；清空、或不逾期（将来 / 已完成）就不标', () => {
    const view = render(<DateChip value="2020-01-01" onChange={() => {}} label="截止日期" overdue />);
    expect(view.getByRole('button', { name: '截止日期' }).getAttribute('data-overdue')).toBe('true');
    view.rerender(<DateChip value={null} onChange={() => {}} label="截止日期" overdue={false} />);
    expect(view.getByRole('button', { name: '截止日期' }).getAttribute('data-overdue')).toBeNull();
    view.rerender(<DateChip value="2099-01-01" onChange={() => {}} label="截止日期" overdue={false} />);
    expect(view.getByRole('button', { name: '截止日期' }).getAttribute('data-overdue')).toBeNull();
  });
});
