// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../../issues/catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({ members: [], actorName: () => '', properties: [] }),
}));

import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { DateFilterMenu } from '../FilterExtras';
import type { DateFilter } from '../viewConfig';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function renderFilters(children: React.ReactNode) {
  render(
    <DropdownMenu defaultOpen modal={false}>
      <DropdownMenuTrigger>Filters</DropdownMenuTrigger>
      <DropdownMenuContent>{children}</DropdownMenuContent>
    </DropdownMenu>,
  );
}

describe('日期筛选预设（照 Multica applyPreset）', () => {
  it('今天 / 最近 3 天 / 最近 7 天一点就生效，按本地日期、含今天，沿用当前选的创建 / 更新字段', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 9, 28, 12, 0, 0));
    const onChange = vi.fn();
    renderFilters(<DateFilterMenu value={{ field: 'updated' }} onChange={onChange} />);
    fireEvent.click(screen.getByRole('menuitem', { name: 'filter.date' }));
    fireEvent.click(screen.getByRole('button', { name: 'filter.today' }));
    expect(onChange).toHaveBeenLastCalledWith({ field: 'updated', from: '2026-10-28', to: '2026-10-28' });
    fireEvent.click(screen.getByRole('button', { name: 'filter.last3Days' }));
    expect(onChange).toHaveBeenLastCalledWith({ field: 'updated', from: '2026-10-26', to: '2026-10-28' });
    fireEvent.click(screen.getByRole('button', { name: 'filter.last7Days' }));
    expect(onChange).toHaveBeenLastCalledWith({ field: 'updated', from: '2026-10-22', to: '2026-10-28' });
    // 点预设后浮层不关，接着还能点
    expect(screen.queryByRole('button', { name: 'filter.today' })).not.toBeNull();
  });

  it('悬停展开日期菜单；点预设后菜单不关、起止日期照填；换成「更新时间」再点预设，字段保持「更新时间」', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 9, 28, 12, 0, 0));
    const seen: (DateFilter | null)[] = [];
    function Stateful() {
      const [v, setV] = useState<DateFilter | null>({ field: 'created' });
      return (
        <DateFilterMenu
          value={v}
          onChange={(next) => {
            seen.push(next);
            setV(next);
          }}
        />
      );
    }
    renderFilters(<Stateful />);
    fireEvent(screen.getByRole('menuitem', { name: 'filter.date' }), Object.assign(new MouseEvent('pointermove', { bubbles: true }), { pointerType: 'mouse' }));
    const panel = await screen.findByRole('menu', { name: 'filter.date' });
    fireEvent.click(within(panel).getByRole('button', { name: 'filter.last3Days' }));
    expect(seen.at(-1)).toEqual({ field: 'created', from: '2026-10-26', to: '2026-10-28' });
    expect(screen.getByRole('menu', { name: 'filter.date' })).toBeTruthy();

    fireEvent.click(within(panel).getByRole('radio', { name: 'filter.dateField.updated' }));
    fireEvent.click(within(panel).getByRole('button', { name: 'filter.last7Days' }));
    expect(seen.at(-1)).toEqual({ field: 'updated', from: '2026-10-22', to: '2026-10-28' });
    expect(within(panel).getByRole('radio', { name: 'filter.dateField.updated' }).getAttribute('aria-checked')).toBe('true');
  });

  it('日期子菜单可用 Tab 进入日历按钮，选中日期后子菜单仍打开', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 9, 28, 12, 0, 0));
    const onChange = vi.fn();
    renderFilters(<DateFilterMenu value={{ field: 'created' }} onChange={onChange} />);

    const trigger = screen.getByRole('menuitem', { name: 'filter.date' });
    fireEvent.keyDown(trigger, { key: 'ArrowRight' });
    const panel = await screen.findByRole('menu', { name: 'filter.date' });
    fireEvent.keyDown(panel, { key: 'Tab' });
    expect(document.activeElement).toBe(within(panel).getByRole('radio', { name: 'filter.dateField.created' }));

    fireEvent.click(within(panel).getByRole('button', { name: 'filter.from' }));
    const day = await screen.findByRole('button', { name: /October 27, 2026/ });
    fireEvent.click(day);
    expect(onChange).toHaveBeenLastCalledWith({ field: 'created', from: '2026-10-27' });
    expect(screen.getByRole('menu', { name: 'filter.date' })).toBe(panel);
  });
});
