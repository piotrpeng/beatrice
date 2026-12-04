// @vitest-environment jsdom
// 1M 窗口的 Claude 模型：会话结算的窗口来自 Server 模型目录（SDK 默认 200K 不能盖住它），圆环卡片总量显示 1M。
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options: Record<string, string | number> = {}) => {
      const templates: Record<string, string> = {
        'ccAgent.layout.contextRing.summary': '上下文 {{used}} / {{total}}（{{pct}}%）',
        'ccAgent.layout.contextRing.capacity': '上下文容量',
        'ccAgent.layout.contextRing.averageCacheHitRate': '平均缓存命中率',
        'ccAgent.layout.contextRing.notAvailable': '暂无',
      };
      return (templates[key] ?? key).replace(/{{(\w+)}}/g, (_, name: string) => String(options[name] ?? ''));
    },
  }),
}));

import { resolveSessionContextUsage } from '@/lib/contextUsage';
import { ContextCapacityHover } from '../ContextCapacityHover';

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('1M context window on the capacity ring', () => {
  it('a 1M Claude model that just finished a turn shows 1M as the total on the ring card', () => {
    const { contextWindow, percentage } = resolveSessionContextUsage({
      contextTokens: 25_800,
      sdkContextWindow: 200_000,
      model: 'claude-sonnet-5-5',
      vendorKey: 'cc',
      awbModels: [{ id: 'claude-sonnet-5-5', contextWindow: 1_000_000 }],
      verifiedContextWindow: null,
    });
    expect(contextWindow).toBe(1_000_000);
    expect(percentage).toBeCloseTo(2.58, 1);

    render(<ContextCapacityHover contextTokens={25_800} contextWindow={contextWindow} cacheStats={null} />);
    fireEvent.mouseEnter(screen.getByRole('status'));
    act(() => vi.advanceTimersByTime(0));
    const card = screen.getByTestId('context-capacity-hover');
    expect(within(card).getByText('25.8K / 1M (2.6%)')).toBeTruthy();
  });
});
