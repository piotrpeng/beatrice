// @vitest-environment jsdom

/**
 * ContextUsageNoticeBanner —— 会话内「上下文占用偏高」提示的关键不变量:
 *   1. 严格大于阈值(60%)才渲染;等于或低于不渲染,无任务不渲染。
 *   2. 点 X 后按 sessionId 落库,同一任务不再出现;另一个任务照常提示。
 *   3. 提示文案带百分比。
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts: Record<string, string | number> = {}) =>
      (key.includes('text') ? '已使用 {{pct}}%，建议新建任务。' : key).replace(
        /{{(\w+)}}/g,
        (_, name: string) => String(opts[name] ?? ''),
      ),
  }),
}));

import { ContextUsageNoticeBanner } from '@/components/chat/ContextUsageNoticeBanner';
import { resetContextUsageNoticeMemoryState } from '@/state/contextUsageNotice';

beforeEach(() => {
  localStorage.clear();
  resetContextUsageNoticeMemoryState();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  resetContextUsageNoticeMemoryState();
});

describe('ContextUsageNoticeBanner', () => {
  it('占用超过阈值时提示, 并带上百分比', () => {
    render(<ContextUsageNoticeBanner sessionId="sess-1" percentage={73.4} />);
    const banner = screen.getByTestId('context-usage-notice-banner');
    expect(banner.textContent).toContain('73%');
  });

  it('刚好等于阈值不提示(与圆环的颜色分级同款严格判断)', () => {
    render(<ContextUsageNoticeBanner sessionId="sess-1" percentage={60} />);
    expect(screen.queryByTestId('context-usage-notice-banner')).toBeNull();
  });

  it('低于阈值不提示', () => {
    render(<ContextUsageNoticeBanner sessionId="sess-1" percentage={12.5} />);
    expect(screen.queryByTestId('context-usage-notice-banner')).toBeNull();
  });

  it('无任务(新建草稿)不提示', () => {
    render(<ContextUsageNoticeBanner sessionId={null} percentage={90} />);
    expect(screen.queryByTestId('context-usage-notice-banner')).toBeNull();
  });

  it('点 X 后同一任务不再提示, 另一个任务照常提示', () => {
    const { rerender } = render(
      <ContextUsageNoticeBanner sessionId="sess-1" percentage={80} />,
    );
    fireEvent.click(screen.getByRole('button'));

    // 同一任务重渲染(占用涨落)都不再出
    rerender(<ContextUsageNoticeBanner sessionId="sess-1" percentage={95} />);
    expect(screen.queryByTestId('context-usage-notice-banner')).toBeNull();

    // 换一个任务:它自己还没被告知过
    rerender(<ContextUsageNoticeBanner sessionId="sess-2" percentage={80} />);
    expect(screen.getByTestId('context-usage-notice-banner')).toBeTruthy();
  });
});
