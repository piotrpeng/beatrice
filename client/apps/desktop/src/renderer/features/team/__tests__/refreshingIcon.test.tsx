// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { ListTodo } from 'lucide-react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));

import { TeamPage } from '../components/TeamPage';

const page = (refreshing: boolean) => (
  <TeamPage title="t" icon={ListTodo} refreshing={refreshing} headerVariant="list">
    body
  </TeamPage>
);
const spinner = () => screen.queryByRole('status', { name: 'state.loading' });
const icon = (c: HTMLElement) => c.querySelector('svg.lucide-list-todo');

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('标题图标刷新时转圈', () => {
  it('不到 300ms 不转，过了 300ms 才换成转圈，占位不变', () => {
    const { container, rerender } = render(page(false));
    rerender(page(true));
    act(() => void vi.advanceTimersByTime(299));
    expect(spinner()).toBeNull();
    expect(icon(container)).toBeTruthy();
    act(() => void vi.advanceTimersByTime(1));
    const s = spinner()!;
    // 共用 Spinner：外层 span 转（走 --motion-spinner-cycle，减弱动效时静止），图标本身不动
    expect(s.getAttribute('class')).toContain('animate-spinner');
    expect(s.getAttribute('class')).toContain('motion-reduce:animate-none');
    expect(s.querySelector('svg')?.getAttribute('width')).toBe('18');
    expect(icon(container)).toBeNull();
  });

  it('刷新完换回原图标；没转起来就结束的不闪', () => {
    const { container, rerender } = render(page(true));
    act(() => void vi.advanceTimersByTime(300));
    expect(spinner()).toBeTruthy();
    rerender(page(false));
    expect(spinner()).toBeNull();
    expect(icon(container)).toBeTruthy();
    rerender(page(true));
    act(() => void vi.advanceTimersByTime(200));
    rerender(page(false));
    act(() => void vi.advanceTimersByTime(1000));
    expect(spinner()).toBeNull();
    expect(icon(container)).toBeTruthy();
  });

  it('每次刷新重新计 300ms', () => {
    const { rerender } = render(page(true));
    act(() => void vi.advanceTimersByTime(200));
    rerender(page(false));
    rerender(page(true));
    act(() => void vi.advanceTimersByTime(200));
    expect(spinner()).toBeNull();
    act(() => void vi.advanceTimersByTime(100));
    expect(spinner()).toBeTruthy();
  });
});
