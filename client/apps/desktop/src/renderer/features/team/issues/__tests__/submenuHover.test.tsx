// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({ members: [], actorName: () => '' }),
}));

import { ListFilterMenu } from '../../components/ListToolbar';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const dims = [
  { key: 'status', label: '状态', options: [{ value: 's1', label: '进行中' }, { value: 's2', label: '已完成' }] },
  { key: 'priority', label: '优先级', options: [{ value: 'p1', label: '高' }] },
];

function menu(onToggle = vi.fn()) {
  // jsdom has no layout. Give Popper a visible anchor and use known submenu bounds
  // for the pointer events that exercise Radix's grace polygon.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 20, 90, 25));
  vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(800);
  vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(600);
  render(<ListFilterMenu dims={dims} filters={{}} onToggle={onToggle} onClear={() => {}} />);
  fireEvent.keyDown(screen.getByRole('button', { name: 'list.filter' }), { key: 'Enter' });
}
const row = (label: string) => screen.getByRole('menuitem', { name: label });
const listbox = (label: string) => screen.queryByRole('listbox', { name: label });
function pointer(target: HTMLElement, type: 'pointermove' | 'pointerout', x: number, y: number, relatedTarget?: HTMLElement) {
  fireEvent(target, Object.assign(new MouseEvent(type, {
    bubbles: true, clientX: x, clientY: y, relatedTarget,
  }), { pointerType: 'mouse' }));
}
const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

describe('列表筛选子菜单', () => {
  it('沿预测锥斜向移入时保持展开，移出预测锥后可换到相邻项', () => {
    vi.useFakeTimers();
    menu();
    const status = row('状态');
    const priority = row('优先级');
    pointer(status, 'pointermove', 75, 42);
    expect(listbox('状态')).toBeNull();
    wait(100);
    expect(listbox('状态')).not.toBeNull();

    const submenu = screen.getByRole('menu', { name: '状态' });
    submenu.dataset.side = 'right';
    submenu.getBoundingClientRect = () => new DOMRect(120, 40, 100, 80);

    pointer(status, 'pointermove', 80, 42);
    pointer(status, 'pointerout', 80, 42, priority);
    pointer(priority, 'pointermove', 100, 65);
    wait(150);
    expect(listbox('状态')).not.toBeNull();
    expect(listbox('优先级')).toBeNull();

    pointer(priority, 'pointermove', 100, 160);
    wait(100);
    expect(listbox('优先级')).not.toBeNull();
    expect(listbox('状态')).toBeNull();
  });

  it('悬停后再点仍打开，可连续多选，左键返回一级菜单', () => {
    vi.useFakeTimers();
    const onToggle = vi.fn();
    menu(onToggle);
    pointer(row('状态'), 'pointermove', 80, 42);
    wait(100);
    fireEvent.click(row('状态'));
    const options = within(screen.getByRole('listbox', { name: '状态' }));
    fireEvent.click(options.getByRole('option', { name: '进行中' }));
    fireEvent.click(options.getByRole('option', { name: '已完成' }));
    expect(onToggle.mock.calls).toEqual([['status', 's1'], ['status', 's2']]);

    fireEvent.keyDown(options.getByRole('option', { name: '进行中' }), { key: 'ArrowLeft' });
    expect(listbox('状态')).toBeNull();
    expect(document.activeElement).toBe(row('状态'));
    fireEvent.keyDown(row('优先级'), { key: 'ArrowRight' });
    expect(listbox('优先级')).not.toBeNull();
  });

  it('一级菜单的上下键循环移动并收起已打开的子菜单', async () => {
    menu();
    row('状态').focus();
    fireEvent.keyDown(row('状态'), { key: 'ArrowRight' });
    expect(listbox('状态')).not.toBeNull();
    row('状态').focus();
    fireEvent.keyDown(row('状态'), { key: 'ArrowDown' });
    await vi.waitFor(() => expect(document.activeElement).toBe(row('优先级')));
    expect(listbox('状态')).toBeNull();
    fireEvent.keyDown(row('优先级'), { key: 'ArrowDown' });
    await vi.waitFor(() => expect(document.activeElement).toBe(row('状态')));
  });
});
