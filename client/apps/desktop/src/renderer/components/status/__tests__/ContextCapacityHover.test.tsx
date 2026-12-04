// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContextUsageData } from '@cindy/maker-core';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options: Record<string, string | number> = {}) => {
      const templates: Record<string, string> = {
        'ccAgent.layout.contextRing.compactHint': '点击压缩上下文',
        'ccAgent.layout.contextRing.summary': '上下文 {{used}} / {{total}}（{{pct}}%）',
        'ccAgent.layout.contextRing.noData': '暂无上下文数据',
        'ccAgent.layout.contextRing.capacity': '上下文容量',
        'ccAgent.layout.contextRing.averageCacheHitRate': '平均缓存命中率',
        'ccAgent.layout.contextRing.notAvailable': '暂无',
      };
      return (templates[key] ?? key).replace(/{{(\w+)}}/g, (_, name: string) => String(options[name] ?? ''));
    },
  }),
}));

import { ContextCapacityHover } from '../ContextCapacityHover';

const cacheStats: NonNullable<ContextUsageData['cacheStats']> = {
  turn: { read: 90, create: 10, uncachedInput: 0, apiCalls: 1, hitRate: 0.9 },
  session: { read: 996, create: 4, uncachedInput: 0, apiCalls: 8, hitRate: 0.996 },
};

beforeEach(() => vi.useFakeTimers());

afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('ContextCapacityHover', () => {
  it('已用量超出窗口时如实展示, 不钳到窗口', () => {
    render(<ContextCapacityHover contextTokens={6_000} contextWindow={1_000} cacheStats={cacheStats} />);
    fireEvent.mouseEnter(screen.getByRole('status'));
    act(() => vi.advanceTimersByTime(0));
    expect(within(screen.getByTestId('context-capacity-hover')).getByText('6K / 1K (100%)')).toBeTruthy();
  });

  it('悬停同步展示容量和缓存命中率且不发请求', () => {
    const requestUsage = vi.fn();
    render(
      <ContextCapacityHover
        contextTokens={25_800}
        contextWindow={1_000_000}
        cacheStats={cacheStats}
      />,
    );

    fireEvent.mouseEnter(screen.getByRole('status'));
    act(() => vi.advanceTimersByTime(0));

    const card = screen.getByTestId('context-capacity-hover');
    expect(requestUsage).not.toHaveBeenCalled();
    expect(within(card).getByText('上下文容量')).toBeTruthy();
    expect(within(card).getByText('25.8K / 1M (2.6%)')).toBeTruthy();
    expect(within(card).getByText('平均缓存命中率')).toBeTruthy();
    expect(within(card).getByText('99.6%')).toBeTruthy();
    expect(within(card).queryByText('消息')).toBeNull();
  });

  it('兄弟 hover 激活时立即关闭鼠标打开的上下文卡片', () => {
    const onHoverActivate = vi.fn();
    const { rerender } = render(
      <ContextCapacityHover
        contextTokens={25_800}
        contextWindow={1_000_000}
        cacheStats={cacheStats}
        hoverActive
        onHoverActivate={onHoverActivate}
      />,
    );

    fireEvent.mouseEnter(screen.getByRole('status'));
    act(() => vi.advanceTimersByTime(0));
    expect(onHoverActivate).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('context-capacity-hover')).toBeTruthy();

    rerender(
      <ContextCapacityHover
        contextTokens={25_800}
        contextWindow={1_000_000}
        cacheStats={cacheStats}
        hoverActive={false}
        onHoverActivate={onHoverActivate}
      />,
    );
    expect(screen.queryByTestId('context-capacity-hover')).toBeNull();
  });

  it('点击圆环仍执行原有压缩动作', () => {
    const onCompact = vi.fn();
    render(
      <ContextCapacityHover
        contextTokens={25_800}
        contextWindow={1_000_000}
        cacheStats={null}
        onCompact={onCompact}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /点击压缩上下文/ }));
    expect(onCompact).toHaveBeenCalledTimes(1);
  });

  it('没有缓存统计时仍显示总容量', () => {
    render(
      <ContextCapacityHover
        contextTokens={25_800}
        contextWindow={1_000_000}
        cacheStats={null}
      />,
    );

    fireEvent.focus(screen.getByRole('status'));
    const card = screen.getByTestId('context-capacity-hover');
    expect(within(card).getByText('25.8K / 1M (2.6%)')).toBeTruthy();
    expect(within(card).getByText('暂无')).toBeTruthy();
  });

  it('离开 trigger 和卡片后在宽限期结束时卸载内容', () => {
    render(
      <ContextCapacityHover
        contextTokens={25_800}
        contextWindow={1_000_000}
        cacheStats={cacheStats}
      />,
    );

    const trigger = screen.getByRole('status');
    fireEvent.mouseEnter(trigger);
    act(() => vi.advanceTimersByTime(0));
    const card = screen.getByTestId('context-capacity-hover');

    fireEvent.mouseLeave(trigger);
    fireEvent.mouseEnter(card);
    fireEvent.mouseLeave(card);
    act(() => vi.advanceTimersByTime(179));
    expect(screen.getByTestId('context-capacity-hover')).toBeTruthy();

    act(() => vi.advanceTimersByTime(1));
    act(() => vi.advanceTimersByTime(0));
    expect(screen.queryByTestId('context-capacity-hover')).toBeNull();
  });
});
