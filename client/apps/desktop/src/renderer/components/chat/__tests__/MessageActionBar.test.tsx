// @vitest-environment jsdom
// Modified by the Kwork project.

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/components/ui/tooltip', async (importOriginal) => {
  const { createContext, useContext } = await import('react');
  // 受控 Root 的 open 传给 Content：open=true 渲染成 role=tooltip，false 不渲染；非受控保持直出。
  const OpenContext = createContext<boolean | undefined>(undefined);
  return {
    // Keep Tip's real ref/event forwarding for the composed menu trigger.
    ...(await importOriginal<typeof import('@/components/ui/tooltip')>()),
    Tooltip: {
      Root: ({ children, open }: { children: ReactNode; open?: boolean }) => (
        <OpenContext.Provider value={open}>{children}</OpenContext.Provider>
      ),
      Trigger: ({ children }: { children: ReactNode }) => <>{children}</>,
      Content: function Content({ children }: { children: ReactNode }) {
        const open = useContext(OpenContext);
        if (open === undefined) return <>{children}</>;
        return open ? <div role="tooltip">{children}</div> : null;
      },
    },
  };
});

vi.mock('@/hooks/useRelativeTime', () => ({
  useRelativeTime: () => 'just now',
  formatAbsolute: () => '2026-07-22 10:00',
}));

vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), warning: vi.fn() },
}));

import { MessageActionBar } from '../MessageActionBar';

describe('MessageActionBar', () => {
  const writeText = vi.fn(async () => undefined);

  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
  });

  it('keeps fork beside copy and groups the remaining actions under ellipsis', async () => {
    const onFork = vi.fn(async () => undefined);
    const onAddToChat = vi.fn();
    const onRewind = vi.fn();
    const onDelete = vi.fn(async () => undefined);
    const deepLink = 'cindy://session/session-a?message=message-a';

    render(
      <MessageActionBar
        copyText="message body"
        copyLinkText={deepLink}
        align="right"
        hovered
        onFork={onFork}
        onAddToChat={onAddToChat}
        onRewind={onRewind}
        onDelete={onDelete}
      />,
    );

    const trigger = screen.getByRole('button', {
      name: 'chat.messageActionBar.moreActions',
    });
    expect(trigger).toBeTruthy();
    expect(screen.getByRole('button', {
      name: 'chat.messageActionBar.fork',
    })).toBeTruthy();
    expect(screen.queryByRole('button', {
      name: 'chat.messageActionBar.rewind',
    })).toBeNull();
    expect(screen.queryByRole('menuitem', {
      name: 'chat.messageActionBar.fork',
    })).toBeNull();

    expect(screen.getByRole('button', {
      name: 'chat.messageActionBar.fork',
    }).querySelector('.lucide-split')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'chat.messageActionBar.fork' }));
    await waitFor(() => expect(onFork).toHaveBeenCalledTimes(1));

    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    expect(screen.getByRole('menuitem', {
      name: 'chat.quote.addToChat',
    }).querySelector('.lucide-message-square-plus')).toBeTruthy();
    expect(screen.getByRole('menuitem', {
      name: 'chat.messageActionBar.copyLink',
    }).querySelector('.lucide-link2')).toBeTruthy();
    expect(screen.getByRole('menuitem', {
      name: 'chat.messageActionBar.rewind',
    }).querySelector('.lucide-undo2')).toBeTruthy();
    expect(screen.getByRole('menuitem', {
      name: 'chat.messageActionBar.delete',
    }).querySelector('.lucide-trash2')).toBeTruthy();

    fireEvent.click(
      screen.getByRole('menuitem', {
        name: 'chat.quote.addToChat',
      }),
    );
    expect(onAddToChat).toHaveBeenCalledTimes(1);

    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(
      screen.getByRole('menuitem', {
        name: 'chat.messageActionBar.copyLink',
      }),
    );
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(deepLink));

    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(
      screen.getByRole('menuitem', {
        name: 'chat.messageActionBar.rewind',
      }),
    );
    expect(onRewind).toHaveBeenCalledTimes(1);

    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(
      screen.getByRole('menuitem', {
        name: 'chat.messageActionBar.delete',
      }),
    );
    await waitFor(() => expect(onDelete).toHaveBeenCalledTimes(1));
  });

  // 任务运行中编辑不外显(点编辑不中断任务),只能从 More 菜单进入;停下后按钮回到操作行。
  it('moves edit into the More menu while the task is running', () => {
    const onEdit = vi.fn();
    render(<MessageActionBar copyText="body" align="right" hovered onEdit={onEdit} editInMenu />);
    expect(screen.queryByRole('button', { name: 'chat.messageActionBar.edit' })).toBeNull();
    fireEvent.pointerDown(screen.getByRole('button', { name: 'chat.messageActionBar.moreActions' }), { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole('menuitem', { name: 'chat.messageActionBar.edit' }));
    expect(onEdit).toHaveBeenCalledTimes(1);
  });

  it('does not restore pointer focus to the ellipsis trigger after close', async () => {
    render(
      <MessageActionBar
        copyText="message body"
        align="left"
        hovered
        onAddToChat={vi.fn()}
      />,
    );

    const trigger = screen.getByRole('button', {
      name: 'chat.messageActionBar.moreActions',
    });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(
      screen.getByRole('menuitem', {
        name: 'chat.quote.addToChat',
      }),
    );

    await waitFor(() => expect(document.activeElement).not.toBe(trigger));
  });

  it('keeps the ellipsis icon static while the direct fork action is running', async () => {
    let resolveFork!: () => void;
    const onFork = vi.fn(
      () => new Promise<void>((resolve) => {
        resolveFork = resolve;
      }),
    );
    const onEdit = vi.fn();

    render(
      <MessageActionBar
        copyText="message body"
        align="right"
        hovered
        onFork={onFork}
        onAddToChat={vi.fn()}
        onEdit={onEdit}
      />,
    );

    const forkButton = screen.getByRole('button', {
      name: 'chat.messageActionBar.fork',
    });
    const moreButton = screen.getByRole('button', {
      name: 'chat.messageActionBar.moreActions',
    });
    const editButton = screen.getByRole('button', {
      name: 'chat.messageActionBar.edit',
    });

    fireEvent.click(forkButton);
    await waitFor(() => expect(forkButton.querySelector('.animate-spinner')).toBeTruthy());
    expect(moreButton.querySelector('.lucide-ellipsis')).toBeTruthy();
    expect(moreButton.querySelector('.lucide-loader-circle')).toBeNull();
    expect((moreButton as HTMLButtonElement).disabled).toBe(false);
    expect((editButton as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(editButton);
    expect(onEdit).not.toHaveBeenCalled();

    resolveFork();
    await waitFor(() => {
      expect(forkButton.querySelector('.animate-spinner')).toBeNull();
      expect((editButton as HTMLButtonElement).disabled).toBe(false);
    });
  });

  it('keeps the fork tooltip and bar visible after hover leaves once the fork is confirmed', async () => {
    let confirmFork!: () => void;
    let resolveFork!: () => void;
    const onFork = vi.fn(async (options?: { onConfirmed?: () => void }) => {
      await new Promise<void>((resolve) => {
        confirmFork = resolve;
      });
      options?.onConfirmed?.();
      await new Promise<void>((resolve) => {
        resolveFork = resolve;
      });
    });
    const bar = (hovered: boolean) => (
      <MessageActionBar copyText="message body" align="left" hovered={hovered} onFork={onFork} />
    );

    const { container, rerender } = render(bar(true));
    expect(screen.queryByRole('tooltip')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'chat.messageActionBar.fork' }));
    // 确认框打开期间不强制显示提示，否则会压在确认框背后。
    expect(screen.queryByRole('tooltip')).toBeNull();
    await act(async () => {
      confirmFork();
    });
    expect(screen.getByRole('tooltip').textContent).toBe('chat.messageActionBar.fork');

    // 鼠标移出整条消息并越过淡出防抖：转圈期间提示与操作栏都不应消失。
    vi.useFakeTimers();
    try {
      rerender(bar(false));
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(screen.getByRole('tooltip')).toBeTruthy();
      expect((container.firstElementChild as HTMLElement).classList.contains('opacity-100')).toBe(true);
    } finally {
      vi.useRealTimers();
    }

    await act(async () => {
      resolveFork();
    });
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect((container.firstElementChild as HTMLElement).classList.contains('opacity-0')).toBe(true);
  });

  it('restores focus to the ellipsis trigger for keyboard users', async () => {
    render(
      <MessageActionBar
        copyText="message body"
        align="left"
        hovered
        onAddToChat={vi.fn()}
      />,
    );

    const trigger = screen.getByRole('button', {
      name: 'chat.messageActionBar.moreActions',
    });
    act(() => trigger.focus());
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const item = await screen.findByRole('menuitem', {
      name: 'chat.quote.addToChat',
    });
    fireEvent.keyDown(item, { key: 'Escape' });

    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it('renders the user-turn total and aggregated details on separate lines', () => {
    render(
      <MessageActionBar
        copyText="message body"
        align="left"
        hovered
        userTurnMoney={{
          amount: 2,
          currency: 'CNY',
          approximate: false,
          kind: 'actual-cost',
        }}
        turnMoney={{
          amount: 1,
          currency: 'CNY',
          approximate: false,
          kind: 'actual-cost',
        }}
        turnUsageDetails={{
          inputTokens: 10,
          outputTokens: 5,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 15,
          cacheHitRate: 0,
          models: ['claude-fable-5[1m]', 'claude-opus-5[1m]'],
          perModelCost: [
            {
              model: 'claude-fable-5',
              money: { amount: 0.75, currency: 'CNY', approximate: false, kind: 'actual-cost' },
            },
            {
              model: 'claude-opus-5',
              money: { amount: 1.25, currency: 'CNY', approximate: false, kind: 'actual-cost' },
            },
          ],
        }}
      />,
    );

    const tooltip = screen.getByText(
      (_, element) =>
        element?.classList.contains('whitespace-pre-line') === true &&
        element.textContent?.includes('chat.messageActionBar.userTurnCostDetailsTitle') === true,
    );
    expect(tooltip.textContent).toBe(
      [
        'chat.messageActionBar.userTurnCostDetailsTitle',
        'usageDetails.costLine',
        'usageDetails.costBreakdownHeader',
        'usageDetails.modelCostLine',
        'usageDetails.modelCostLine',
        'usageDetails.tokenLine',
        'usageDetails.cacheLine',
      ].join('\n'),
    );
  });

  // 金额缺席时的回退:那一格显示本轮 token,而不是空着(2026-07-30 起网关目录整体
  // 不下发价格,消息底部只剩时间戳)。t 桩忽略插值,所以断言到 key 粒度;
  // 数值形态由 maker-shared 的 formatCompactTokens 单测覆盖。
  describe('token fallback when no money is available', () => {
    const details = {
      inputTokens: 12_400,
      outputTokens: 8_900,
      cacheReadTokens: 2_000_000,
      cacheCreateTokens: 86_400,
      totalTokens: 2_107_700,
      cacheHitRate: 0.95,
    };

    it('无金额 + 有 token 明细 → 显示 token,tooltip 说明取不到报价', () => {
      render(
        <MessageActionBar
          copyText="message body"
          align="left"
          hovered
          turnUsageDetails={details}
        />,
      );

      expect(screen.getByText('chat.messageActionBar.turnTokens')).toBeTruthy();
      const tooltip = screen.getByText(
        (_, element) =>
          element?.classList.contains('whitespace-pre-line') === true &&
          element.textContent?.includes('usageDetails.tokenLine') === true,
      );
      expect(tooltip.textContent).toBe(
        [
          'usageDetails.tokenLine',
          'usageDetails.cacheLine',
          'usageDetails.noBilledCost',
        ].join('\n'),
      );
      // 没有钱就不出现任何费用文案。
      expect(tooltip.textContent).not.toContain('usageDetails.costLine');
    });

    it('有金额也有 token 明细 → 默认显示 token,金额只在 tooltip 里', () => {
      render(
        <MessageActionBar
          copyText="message body"
          align="left"
          hovered
          turnMoney={{ amount: 1.5, currency: 'CNY', approximate: false, kind: 'actual-cost' }}
          turnUsageDetails={details}
        />,
      );

      expect(screen.getByText('chat.messageActionBar.turnTokens')).toBeTruthy();
      expect(screen.queryByText('¥1.50')).toBeNull();
    });

    it('有金额但旧消息没有 token 明细 → 显示金额', () => {
      render(
        <MessageActionBar
          copyText="message body"
          align="left"
          hovered
          turnMoney={{ amount: 1.5, currency: 'CNY', approximate: false, kind: 'actual-cost' }}
        />,
      );

      expect(screen.queryByText('chat.messageActionBar.turnTokens')).toBeNull();
      expect(screen.getByText('¥1.50')).toBeTruthy();
    });

    it('金额为 0 → 视同无金额,走 token 回退(绝不显示 ¥0.00)', () => {
      render(
        <MessageActionBar
          copyText="message body"
          align="left"
          hovered
          turnMoney={{ amount: 0, currency: 'CNY', approximate: false, kind: 'actual-cost' }}
          turnUsageDetails={details}
        />,
      );

      expect(screen.getByText('chat.messageActionBar.turnTokens')).toBeTruthy();
      expect(screen.queryByText('¥0.00')).toBeNull();
    });

    it('既无金额也无明细 → 那一格不渲染', () => {
      render(<MessageActionBar copyText="message body" align="left" hovered />);
      expect(screen.queryByText('chat.messageActionBar.turnTokens')).toBeNull();
    });

    it('明细存在但 totalTokens 为 0 → 不渲染(没有可展示的事实)', () => {
      render(
        <MessageActionBar
          copyText="message body"
          align="left"
          hovered
          turnUsageDetails={{
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheCreateTokens: 0,
            totalTokens: 0,
            cacheHitRate: null,
          }}
        />,
      );
      expect(screen.queryByText('chat.messageActionBar.turnTokens')).toBeNull();
    });

    it('user 侧(align=right)不出现 token 格', () => {
      render(
        <MessageActionBar
          copyText="message body"
          align="right"
          hovered
          turnUsageDetails={details}
        />,
      );
      expect(screen.queryByText('chat.messageActionBar.turnTokens')).toBeNull();
    });
  });
});
it('opens the stored trace and its request and reasoning metrics from the token label without a price', () => {
  render(
    <MessageActionBar copyText="historical reply" hovered align="left"
      turnUsageDetails={{
        inputTokens: 100, outputTokens: 100, cacheReadTokens: 0, cacheCreateTokens: 0,
        totalTokens: 200, cacheHitRate: null,
        trace: {
          durationMs: 2_000, requests: 2, speed: [[1_000, 33], [2_000, 55]],
          marks: [[1_000, 10, 1], [2_000, 50, 1]], reportedOutputTokens: 100,
        },
      }}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'chat.messageActionBar.turnTokens' }));
  expect(screen.getByTestId('turn-generation-trace')).toBeTruthy();
  expect(screen.getByTestId('turn-thinking-share')).toBeTruthy();
  expect(screen.getByText('usageDetails.traceRequests')).toBeTruthy();
});
