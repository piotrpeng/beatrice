// @vitest-environment jsdom
// 任务页「筛选 → 属性」：数字属性的匹配方式（「>」等）和值输入框，选好后写回筛选。
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../../issues/catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
    members: [],
    actorName: () => '',
    actorAvatar: () => undefined,
    properties: [{ id: 'p1', name: 'points', type: 'number', config: {} }],
  }),
}));

import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { PropertyFilterMenu } from '../FilterExtras';

afterEach(cleanup);

function renderFilters(children: React.ReactNode) {
  render(
    <DropdownMenu defaultOpen modal={false}>
      <DropdownMenuTrigger>Filters</DropdownMenuTrigger>
      <DropdownMenuContent>{children}</DropdownMenuContent>
    </DropdownMenu>,
  );
}

describe('属性筛选的数字运算符', () => {
  it('选「>」填 3 回车，写回 gt 3 的筛选；匹配方式单选组里有「>」', () => {
    const onChange = vi.fn();
    renderFilters(<PropertyFilterMenu value={{}} onChange={onChange} />);
    fireEvent.click(screen.getByRole('menuitem', { name: 'filter.property' }));
    const ops = screen.getByRole('radiogroup', { name: 'filter.operator' });
    const gtRadio = Array.from(ops.querySelectorAll('[role="radio"]')).find((b) => b.textContent === '>') as HTMLElement;
    expect(gtRadio).toBeTruthy();
    fireEvent.click(gtRadio);
    expect(gtRadio.getAttribute('aria-checked')).toBe('true');

    const input = screen.getByRole('spinbutton', { name: 'filter.propertyValue' });
    fireEvent.change(input, { target: { value: '3' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenLastCalledWith({ p1: [{ op: 'gt', value: '3' }] });
  });
});
