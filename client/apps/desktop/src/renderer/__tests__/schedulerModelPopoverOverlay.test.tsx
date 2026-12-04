// @vitest-environment jsdom
// Modified by the Kwork project.

import { act, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
  initReactI18next: { type: '3rdParty', init: vi.fn() },
}));

vi.mock('@/components/ui/popover', () => {
  const PopoverState = React.createContext<{
    open: boolean;
    onOpenChange?: (open: boolean) => void;
  }>({ open: false });
  return {
    Popover: ({
      children,
      open = false,
      onOpenChange,
    }: {
      children: React.ReactNode;
      open?: boolean;
      onOpenChange?: (open: boolean) => void;
    }) => (
      <PopoverState.Provider value={{ open, onOpenChange }}>
        {children}
      </PopoverState.Provider>
    ),
    PopoverTrigger: ({ children }: { children: React.ReactNode }) => {
      const state = React.useContext(PopoverState);
      const child = children as React.ReactElement<{ onClick?: React.MouseEventHandler }>;
      return React.cloneElement(child, {
        onClick: (event) => {
          child.props.onClick?.(event);
          state.onOpenChange?.(!state.open);
        },
      });
    },
    PopoverContent: ({
      children,
      className,
      onWheel,
    }: {
      children: React.ReactNode;
      className?: string;
      onWheel?: React.WheelEventHandler<HTMLDivElement>;
    }) => (
      <div data-testid="model-popover" className={className} onWheel={onWheel}>
        {children}
      </div>
    ),
  };
});

vi.mock('@/components/new-chat/ModelSelector', () => ({
  ModelSelectorContent: ({
    reselectEmitsChange,
    onProviderChange,
  }: {
    reselectEmitsChange?: boolean;
    onProviderChange?: unknown;
  }) => (
    <div
      data-testid="model-selector-content"
      data-reselect-emits-change={String(reselectEmitsChange === true)}
      data-provider-change={String(onProviderChange !== undefined)}
    />
  ),
  ModelIconMark: () => null,
}));

vi.mock('@/components/new-chat/AgentSelect', () => ({
  AgentSelect: ({
    value,
    onChange,
    disabled,
    side,
    useMorphPopover,
    overlayContentClassName,
  }: {
    value: string;
    onChange: (value: 'codex') => void;
    disabled?: boolean;
    side?: string;
    useMorphPopover?: boolean;
    overlayContentClassName?: string;
  }) => (
    <button
      type="button"
      data-testid="scheduler-agent-select"
      data-value={value}
      data-disabled={String(disabled === true)}
      data-side={side}
      data-use-morph={String(useMorphPopover === true)}
      data-overlay-class={overlayContentClassName}
      onClick={() => onChange('codex')}
    />
  ),
}));

vi.mock('@/hooks/useAvailableAgents', () => ({ useModelPickerAgents: () => ['claude-code', 'codex', 'pi'] }));

vi.mock('@/hooks/useAgentCapabilities', () => ({
  getCachedCapabilities: () => null,
  useAgentCapabilities: () => ({
    capabilities: {
      availableModels: [
        {
          id: 'claude-opus-4-8',
          displayName: 'Opus 4.8',
          efforts: ['high'],
          defaultEffort: 'high',
        },
      ],
    },
  }),
}));

vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({ providers: [] }),
}));

// 下面的 trigger 文案按非 AWB 口径(useAgentCapabilities 提供模型)解析;AWB 产品模式默认开启时
// 改走 Server catalog(本用例未 mock),所以显式关掉产品模式。
process.env.AWB_PRODUCT_MODE = '0';

import { AgentTabs, ModelEffortChip } from '@/features/scheduler/components/ScheduleChips';

const requestProviderModelsAutoRefresh = vi.fn(async () => ({ ok: true as const }));

beforeEach(() => {
  requestProviderModelsAutoRefresh.mockClear();
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    maker: { requestProviderModelsAutoRefresh },
  };
});

describe('scheduler model popover overlay behavior', () => {
  it('raises the shared harness dropdown above the schedule dialog', () => {
    const onChange = vi.fn();
    render(<AgentTabs value="claude-code" onChange={onChange} />);

    const selector = screen.getByTestId('scheduler-agent-select');
    expect(selector.getAttribute('data-value')).toBe('cc');
    expect(selector.getAttribute('data-side')).toBe('top');
    expect(selector.getAttribute('data-use-morph')).toBe('false');
    expect(selector.getAttribute('data-overlay-class')).toBe('z-[10010]');

    fireEvent.click(selector);
    expect(onChange).toHaveBeenCalledWith('codex');
  });

  it('keeps wheel events inside the model menu and allows reselecting a source', () => {
    const onOuterWheel = vi.fn();

    render(
      <div onWheel={onOuterWheel}>
        <ModelEffortChip
          onSelect={vi.fn()}
          onFollowSession={vi.fn()}
          agentKind="claude-code"
          modelValue="claude-opus-4-8"
          onChangeModel={vi.fn()}
          effortValue="high"
          onChangeEffort={vi.fn()}
          providerId=""
          onChangeProviderId={vi.fn()}
        />
      </div>,
    );

    fireEvent.wheel(screen.getByTestId('model-selector-content'), { deltaY: 120 });

    expect(onOuterWheel).not.toHaveBeenCalled();
    expect(screen.getByTestId('model-selector-content').getAttribute('data-reselect-emits-change')).toBe(
      'true',
    );
    expect(screen.getByTestId('model-selector-content').getAttribute('data-provider-change')).toBe(
      'true',
    );
  });

  it('requests a silent refresh when the scheduler model selector opens', async () => {
    render(
      <ModelEffortChip
          onSelect={vi.fn()}
          onFollowSession={vi.fn()}
        agentKind="claude-code"
        modelValue="claude-opus-4-8"
        onChangeModel={vi.fn()}
        effortValue="high"
        onChangeEffort={vi.fn()}
        providerId=""
        onChangeProviderId={vi.fn()}
      />,
    );

    // 打开既发起刷新、又把「发现在途」状态推给下拉内容(见 useModelDiscoveryPending):
    // 那次刷新 resolve 后还有一次 setPending(false) 落在微任务里,所以要走 act。
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Opus 4\.8/ }));
    });
    expect(requestProviderModelsAutoRefresh).toHaveBeenCalledWith('model-selector-open');
  });

  it('keeps an effort-only bound override labeled as following the session model', () => {
    render(
      <ModelEffortChip
          onSelect={vi.fn()}
          onFollowSession={vi.fn()}
        agentKind="claude-code"
        modelValue=""
        onChangeModel={vi.fn()}
        effortValue="high"
        onChangeEffort={vi.fn()}
        followSession
        providerId=""
        onChangeProviderId={vi.fn()}
      />,
    );
    expect(
      screen.getByRole('button', {
        name: 'scheduler.chips.model.followSession · effortLevels.high',
      }),
    ).toBeTruthy();
  });
});
