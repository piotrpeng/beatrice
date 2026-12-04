// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }), initReactI18next: { type: '3rdParty', init: () => {} } }));
vi.mock('../../issues/catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({ members: [], projects: [], labels: [], actorName: () => '' }),
}));
vi.mock('../../workflows/useIssueStatuses', () => ({
  useIssueStatuses: () => ({ loaded: false, statuses: [], workflow: null, handlerLabel: () => '', handlerLabelFor: () => '', handoffFor: () => null }),
}));

import { issueQuery } from '../../issues/useIssues';
import { FilterChipsBar, SubscribedFilterMenu } from '../FilterExtras';

afterEach(() => cleanup());

describe('「我订阅的」筛选', () => {
  it('菜单里点一下开关，复选项 aria-checked 跟着变', () => {
    const onChange = vi.fn();
    const menu = (value: boolean) => (
      <DropdownMenu defaultOpen modal={false}>
        <DropdownMenuTrigger>Filter</DropdownMenuTrigger>
        <DropdownMenuContent hoverHighlight={false}>
          <SubscribedFilterMenu value={value} onChange={onChange} />
        </DropdownMenuContent>
      </DropdownMenu>
    );
    const { getByRole, rerender } = render(menu(false));
    const item = () => getByRole('menuitemcheckbox', { name: 'filter.subscribed' });
    expect(item().getAttribute('aria-checked')).toBe('false');
    fireEvent.click(item());
    expect(onChange).toHaveBeenCalledWith(true);
    rerender(menu(true));
    expect(item().getAttribute('aria-checked')).toBe('true');
    fireEvent.click(item());
    expect(onChange).toHaveBeenLastCalledWith(false);
  });

  it('开着时筛选条出现「我订阅的」chip，点 × 只清掉这一维', () => {
    const onChange = vi.fn();
    const { container } = render(
      <FilterChipsBar filters={{ subscribed: true, archived: true }} onChange={onChange} working={false} onWorking={() => {}} />,
    );
    const chip = container.querySelector('[data-filter-chip="subscribed"]') as HTMLElement;
    expect(chip).toBeTruthy();
    expect(chip.textContent).toContain('filter.subscribed');
    fireEvent.click(chip.querySelector('button') as HTMLElement);
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ subscribed: false, archived: true }));
  });

  it('只把「我订阅的」传给列表查询，没开时不带这个参数', () => {
    expect(issueQuery({ subscribed: true })).toContain('subscribed=true');
    expect(issueQuery({})).not.toContain('subscribed');
  });
});
