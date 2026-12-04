// @vitest-environment jsdom
// Modified by the Kwork project.

/**
 * modelSelectorProviderGroups.test.tsx
 * ---------------------------------------------------------------------------
 * 验证模型选择器按供应商分组渲染:
 *   1. 两个供应商分别显示自己的分组标题
 *   2. 每个模型出现在正确的供应商下
 *   3. flat 模式(不传 onProviderChange)不显示供应商标题
 *   4. 分割线只出现在组间,不出现在第一组之前
 *   5. 长供应商名称不撑破弹层(truncate)
 */

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string>) => {
      const translations: Record<string, string> = {
        'settings.providers.anthropic.title': 'Anthropic',
        'settings.providers.xd.title': 'Kwork AI',
        'newChat.modelSelector.trigger.placeholder': '选择模型',
        'newChat.modelSelector.trigger.aria': `Select model. Current: ${options?.model ?? ''}`,
        'newChat.modelSelector.trigger.ariaWithEffort': `Select model. Current: ${options?.model ?? ''}, effort: ${options?.effort ?? ''}`,
        'newChat.modelSelector.modelListAria': '模型列表',
        'newChat.modelSelector.search.noResults': '无匹配模型',
        'newChat.modelSelector.pricing.free': '限时免费',
        'newChat.modelSelector.source.disconnected': '已断开',
        'newChat.modelSelector.trigger.agent.claudeCode': 'Claude Code',
        'newChat.modelSelector.trigger.agent.codex': 'Codex',
        'newChat.modelSelector.trigger.currentAndNext': `${options?.current} → ${options?.next}`,
        'settings.providers.openai.title': 'OpenAI',
        'effortLevels.high': '最高',
      };
      return translations[key] ?? options?.defaultValue ?? key;
    },
  }),
}));

vi.mock('@/components/ui/popover', async () => {
  const React = await import('react');
  const OpenContext = React.createContext<{
    open: boolean;
    onOpenChange?: (open: boolean) => void;
  }>({ open: true });
  return {
    Popover: ({
      children,
      open,
      onOpenChange,
    }: {
      children: React.ReactNode;
      open?: boolean;
      onOpenChange?: (open: boolean) => void;
    }) =>
      React.createElement(
        OpenContext.Provider,
        { value: { open: open ?? true, onOpenChange } },
        children,
      ),
    PopoverTrigger: ({ children }: { children: React.ReactNode }) => {
      const state = React.useContext(OpenContext);
      const child = children as React.ReactElement<{ onClick?: React.MouseEventHandler }>;
      return React.cloneElement(child, {
        onClick: (event: React.MouseEvent) => {
          child.props.onClick?.(event);
          state.onOpenChange?.(!state.open);
        },
      });
    },
    PopoverAnchor: ({ children }: { children: React.ReactNode }) => children,
    PopoverContent: React.forwardRef<
      HTMLDivElement,
      {
        children: React.ReactNode;
        className?: string;
        collisionPadding?:
          | number
          | {
              top?: number;
              right?: number;
              bottom?: number;
              left?: number;
            };
      }
    >(({ children, className, collisionPadding }, ref) => {
      const state = React.useContext(OpenContext);
      const collisionPaddingTop =
        typeof collisionPadding === 'number' ? collisionPadding : collisionPadding?.top;
      return state.open
        ? React.createElement(
            'div',
            {
              ref,
              'data-testid': 'model-options-popover',
              'data-collision-padding-top': collisionPaddingTop,
              className,
            },
            children,
          )
        : null;
    }),
  };
});

vi.mock('@/lib/scrollbarAutoHide', () => ({ flashScrollbar: vi.fn() }));

vi.mock('@/hooks/useAgentCapabilities', () => ({
  evictDeviceCapabilities: vi.fn(),
  prefetchDeviceCapabilities: vi.fn(async () => {}),
  useAgentCapabilities: () => ({ capabilities: null, loading: false, error: null }),
}));

vi.mock('@/hooks/useApiKey', () => ({
  useApiKey: () => ({ hasSavedKey: true }),
}));

vi.mock('@/hooks/useConnectedSource', () => ({
  useConnectedSource: () => ({ hasConnectedSource: true, loading: false }),
}));

vi.mock('@/hooks/useModelPricing', () => ({
  useGatewayModelPricing: () => ({}),
  useReferenceModelPricing: () => ({}),
}));

const providersRef = vi.hoisted(() => {
  const DEFAULT_PROVIDERS = [
    {
      id: 'anthropic',
      name: 'Anthropic',
      source: 'builtin',
      agents: ['claude-code'],
      auth: { method: 'oauth' },
      routing: { 'claude-code': {} },
      connected: true,
      models: {
        'claude-code': [
          {
            id: 'claude-opus-4-8',
            name: 'Opus 4.8',
            contextWindow: 200000,
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'high',
          },
          {
            id: 'claude-sonnet-4-6',
            name: 'Sonnet 4.6',
            contextWindow: 200000,
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
          },
        ],
      },
    },
    {
      id: 'custom-dashscope',
      name: '阿里云百炼',
      source: 'user',
      agents: ['claude-code'],
      auth: { method: 'api-key' },
      routing: { 'claude-code': {} },
      connected: true,
      models: {
        'claude-code': [
          {
            id: 'qwen3.7-plus',
            name: 'qwen3.7-plus',
            contextWindow: 131072,
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
          },
        ],
      },
    },
  ] as unknown[];
  return { DEFAULT_PROVIDERS, providers: DEFAULT_PROVIDERS };
});
vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({ providers: providersRef.providers, providerOrder: [] }),
}));

vi.mock('@/hooks/useDeviceProviders', () => ({
  evictDeviceProviders: vi.fn(),
  prefetchDeviceProviders: vi.fn(async () => {}),
  useDeviceProviders: () => ({
    providers: [],
    loading: false,
    error: null,
    unsupported: false,
  }),
}));

// selectVisibleModels 只喂 trigger 的 currentModel(分组列表另有来源),既有用例一律按
// 空清单跑 —— trigger 显示占位符。pill 形态的用例需要一个**真实模型名 + 档位**才能验,
// 故走 hoisted ref 逐用例开洞,默认值不动,既有用例行为逐字节不变。
const visibleModelsRef = vi.hoisted(() => ({ models: [] as unknown[] }));
vi.mock('@/lib/providerModels', () => ({
  providerMonogram: (name: string) => name.slice(0, 1).toUpperCase(),
  isChatBridgedCodexProvider: () => false,
  filterChatBridgedCodexProviders: (providers: unknown[]) => providers,
  resolveVisibleModelAgentKind: ({ agentKind }: { agentKind: string | null }) =>
    agentKind ?? 'claude-code',
  selectVisibleModels: () => visibleModelsRef.models,
}));

vi.mock('@/state/modelVisibilityPrefs', () => ({
  isModelEnabled: () => true,
  useModelVisibilityVersion: () => 0,
}));

vi.mock('@/state/providerModelMemory', () => ({
  useProviderModelMemoryVersion: () => 0,
}));

vi.mock('@/state/deviceLinkModelMirror', () => ({
  useDeviceLinkModelMirrorVersion: () => 0,
}));

import { ModelSelector } from '@/components/new-chat/ModelSelector';

const requestProviderModelsAutoRefresh = vi.fn(async () => ({ ok: true as const }));

beforeEach(() => {
  requestProviderModelsAutoRefresh.mockClear();
  providersRef.providers = providersRef.DEFAULT_PROVIDERS;
  visibleModelsRef.models = [];
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    maker: { requestProviderModelsAutoRefresh },
  };
});

function renderSelector(props: Partial<React.ComponentProps<typeof ModelSelector>> = {}) {
  return render(
    React.createElement(ModelSelector, {
      // Compatibility renderer for capabilities-only remote hosts.
      unifiedPanel: false,
      modelId: 'claude-opus-4-8',
      effort: 'high',
      onModelChange: vi.fn(),
      onEffortChange: vi.fn(),
      vendorKey: 'cc',
      currentProviderId: 'anthropic',
      onProviderChange: vi.fn(),
      ...props,
    }),
  );
}

async function openDropdown(): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /Select model/ }));
  });
}

describe('model selector display identity during switches', () => {
  const props = {
    unifiedPanel: false,
    modelId: 'chatgpt/gpt-6',
    effort: 'high',
    vendorKey: 'codex' as const,
    currentProviderId: 'openai',
    actualRoute: true,
    onModelChange: vi.fn(),
    onEffortChange: vi.fn(),
  };
  const provider = {
    id: 'openai', name: 'OpenAI', source: 'builtin', agents: ['codex'],
    auth: { method: 'oauth' }, routing: { codex: {} }, connected: true,
    models: { codex: [{ id: 'gpt-6', name: 'GPT-6', efforts: ['high'] }] },
  };
  const trigger = () => screen.getByRole('button');

  it.each([false, true])('resolves implicit aliases using the eligible default source (session=%s)', (actualRoute) => {
    const gateway = { ...provider, id: 'xd', models: { codex: [{ id: 'gpt-6', name: 'Gateway GPT' }] } };
    providersRef.providers = [gateway, provider];
    const implicit = { ...props, currentProviderId: null, actualRoute };
    const { rerender } = render(<ModelSelector {...implicit} switching />);
    expect(trigger().textContent).toContain('GPT-6');
    expect(trigger().textContent).not.toContain('Gateway GPT');
    providersRef.providers = [gateway, { ...provider, connected: false }];
    rerender(<ModelSelector {...implicit} />);
    expect(trigger().textContent).toContain('Gateway GPT');
  });

  it.each([false, true])('preserves disabled-model eligibility for implicit sources (session=%s)', (actualRoute) => {
    const gateway = { ...provider, id: 'xd', models: { codex: [{ id: 'gpt-6', name: 'Gateway GPT' }] } };
    const disabled = { ...provider, models: { codex: [{ id: 'gpt-6', name: 'Saved GPT', disabled: true }] } };
    providersRef.providers = [gateway, disabled];
    render(<ModelSelector {...props} currentProviderId={null} actualRoute={actualRoute} />);
    expect(trigger().textContent).toContain(actualRoute ? 'Saved GPT' : 'Gateway GPT');
  });

  it('resolves an implicit current model in the pending tooltip', () => {
    providersRef.providers = [provider];
    render(<ModelSelector {...props} currentProviderId={null}
      agentIdentity={{ vendorKey: 'codex', state: 'pending' }}
      currentSelection={{ agentKind: 'codex', model: props.modelId, providerId: null, effort: 'high', fastMode: false }} />);
    expect(trigger().title).toContain('Codex · GPT-6 · OpenAI');
    expect(trigger().title).not.toContain(props.modelId);
  });

  it.each([false, true])('keeps the long-context product when choosing an implicit source (session=%s)', (actualRoute) => {
    providersRef.providers = [
      { ...provider, models: { codex: [{ id: 'glm-5.2', name: 'Standard GLM' }] } },
      { ...provider, id: 'xd', name: 'Gateway', models: { codex: [{ id: 'glm-5.2[1m]', name: 'GLM 1M' }] } },
    ];
    render(<ModelSelector {...props} modelId="glm-5.2[1m]" currentProviderId={null} actualRoute={actualRoute}
      agentIdentity={{ vendorKey: 'codex', state: 'pending' }}
      currentSelection={{ agentKind: 'codex', model: 'glm-5.2[1m]', providerId: null, effort: 'high', fastMode: false }} />);
    expect(trigger().textContent).toContain('GLM 1M');
    expect(trigger().title).toContain('Codex · GLM 1M · Kwork AI');
    expect(trigger().title).not.toContain('Standard GLM');
    expect(trigger().title).not.toContain('OpenAI');
  });

  it('resolves a wire alias immediately, including while the switch is in flight', () => {
    providersRef.providers = [provider];
    const { rerender } = render(<ModelSelector {...props} switching />);
    expect(trigger().textContent).toContain('GPT-6');
    expect(trigger().getAttribute('aria-label')).not.toContain(props.modelId);
    rerender(<ModelSelector {...props} switching={false} />);
    expect(trigger().textContent).toContain('GPT-6');
  });

  it('retains the selected name when discovery loses the catalog, then accepts updated names', () => {
    providersRef.providers = [provider];
    const { rerender } = render(<ModelSelector {...props} switching />);
    providersRef.providers = [];
    rerender(<ModelSelector {...props} switching sourceDisconnected />);
    expect(trigger().textContent).toContain('GPT-6');
    expect(trigger().textContent).not.toContain(props.modelId);
    // A failed switch/refresh must not leave the wire ID behind once in-flight ends.
    rerender(<ModelSelector {...props} sourceDisconnected />);
    expect(trigger().textContent).toContain('GPT-6');
    expect(trigger().textContent).toContain('已断开');
    providersRef.providers = [{ ...provider, models: { codex: [{ id: 'gpt-6', name: 'Custom GPT label' }] } }];
    rerender(<ModelSelector {...props} />);
    expect(trigger().textContent).toContain('Custom GPT label');
  });

  it.each([
    { modelId: 'chatgpt/unknown-model' },
    { currentProviderId: 'another-account' },
    { vendorKey: 'pi' as const },
    { deviceId: 'another-device' },
  ])('does not reuse the previous name across a selection boundary: %j', (change) => {
    providersRef.providers = [provider];
    const { rerender } = render(<ModelSelector {...props} />);
    expect(trigger().textContent).toContain('GPT-6');
    providersRef.providers = [];
    rerender(<ModelSelector {...props} {...change} />);
    expect(trigger().textContent).not.toContain('GPT-6');
    expect(trigger().textContent).not.toContain(change.modelId ?? props.modelId);
  });

  it.each([false, true])('uses the placeholder for an unknown saved model (disconnected=%s)', (sourceDisconnected) => {
    providersRef.providers = [];
    render(<ModelSelector {...props} sourceDisconnected={sourceDisconnected} />);
    expect(trigger().textContent).toContain('选择模型');
    expect(trigger().textContent).not.toContain(props.modelId);
    expect(trigger().getAttribute('title')).not.toContain(props.modelId);
    expect(trigger().getAttribute('aria-label')).not.toContain(props.modelId);
  });

  it('preserves an explicitly supplied diagnostic label', () => {
    providersRef.providers = [];
    render(<ModelSelector {...props} unknownModelLabel={() => 'Unavailable saved model'} sourceDisconnected />);
    expect(trigger().textContent).toContain('Unavailable saved model');
  });

  it('uses display names in the pending selection tooltip and accessibility label', () => {
    providersRef.providers = [provider];
    const pendingProps = {
      ...props,
      agentIdentity: { vendorKey: 'codex' as const, state: 'pending' as const },
      currentSelection: { agentKind: 'codex' as const, model: 'chatgpt/missing', providerId: 'openai', effort: 'high', fastMode: false },
    };
    const { rerender } = render(<ModelSelector {...pendingProps} />);
    providersRef.providers = [];
    rerender(<ModelSelector {...pendingProps} />);
    for (const attribute of ['title', 'aria-label']) {
      expect(trigger().getAttribute(attribute)).toContain('GPT-6');
      expect(trigger().getAttribute(attribute)).toContain('选择模型');
      expect(trigger().getAttribute(attribute)).not.toContain('chatgpt/');
    }
  });
});

async function waitForSearchInputFocus(): Promise<HTMLElement> {
  const searchInput = screen.getByRole('textbox');
  await waitFor(() => expect(document.activeElement).toBe(searchInput));
  return searchInput;
}

describe('ModelSelector provider groups', () => {
  it('renders a group heading for each provider', async () => {
    renderSelector();
    await openDropdown();
    const popover = screen.getByTestId('model-options-popover');
    const groups = within(popover).getAllByRole('group');
    expect(groups).toHaveLength(2);
    expect(within(groups[0]).getByText('Anthropic')).toBeTruthy();
    expect(within(groups[1]).getByText('阿里云百炼')).toBeTruthy();
  });

  it('places each model under the correct provider group', async () => {
    renderSelector();
    await openDropdown();
    const popover = screen.getByTestId('model-options-popover');
    const groups = within(popover).getAllByRole('group');
    const anthropicGroup = groups[0];
    const dashscopeGroup = groups[1];
    expect(within(anthropicGroup).getByText('Opus 4.8')).toBeTruthy();
    const opus = within(anthropicGroup).getByRole('option', { name: /Opus 4\.8/ });
    expect(within(opus).queryByText('claude-opus-4-8')).toBeNull();
    expect(within(anthropicGroup).getByText('Sonnet 4.6')).toBeTruthy();
    expect(within(dashscopeGroup).getAllByText('qwen3.7-plus')).toHaveLength(1);
    expect(within(dashscopeGroup).getByText('qwen3.7-plus')).toBeTruthy();
    expect(within(dashscopeGroup).queryByText('Opus 4.8')).toBeNull();
  });

  it('hides effort summaries when the entry only supports selecting a model id', async () => {
    renderSelector({ configurationEnabled: false });
    await openDropdown();

    const popover = screen.getByTestId('model-options-popover');
    expect(within(popover).queryByTitle('high')).toBeNull();
    expect(within(popover).queryByTitle('medium')).toBeNull();
  });

  it('keeps the create-agent list and footer on hover or keyboard focus', async () => {
    renderSelector({ visualVariant: 'create-agent', useMorphPopover: true });
    await openDropdown();
    await waitForSearchInputFocus();

    const row = screen.getByRole('option', { name: /Opus 4\.8/ });
    fireEvent.pointerEnter(row);
    fireEvent.focus(row);
    fireEvent.keyDown(row, { key: 'ArrowLeft' });

    expect(screen.queryByTestId('model-options-floating-panel')).toBeNull();
    expect(screen.getByRole('listbox')).toBeTruthy();
    expect(within(screen.getByTestId('model-effort-footer')).getByRole('slider')).toBeTruthy();
  });

  it('clears the search when reopened before the close animation unmounts the panel', async () => {
    // MorphPopover 收合动画期间(约 240ms)面板还挂着；这时再点开复用的是同一份内容。
    // 上一次输入的搜索词不能带进新的一次打开 —— 否则切了引擎再开下拉，列表被旧搜索词
    // 过滤成只剩一个模型，看起来像目录残缺。
    renderSelector({ useMorphPopover: true });
    await openDropdown();
    const searchInput = await waitForSearchInputFocus();
    await act(async () => {
      fireEvent.change(searchInput, { target: { value: 'qwen' } });
    });
    expect(within(screen.getByRole('listbox', { name: '模型列表' })).queryByText('Opus 4.8')).toBeNull();

    const trigger = screen.getByRole('button', { name: /Select model/ });
    await act(async () => {
      fireEvent.keyDown(document, { key: 'Escape' });
    });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    await openDropdown();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('');
    const list = screen.getByRole('listbox', { name: '模型列表' });
    expect(within(list).getByText('Opus 4.8')).toBeTruthy();
    expect(within(list).getByText('qwen3.7-plus')).toBeTruthy();
  });

  it('reselects the connected fallback source when the stored source is disconnected', async () => {
    const modelId = 'claude-fable-5';
    const model = {
      id: modelId,
      name: 'Fable 5',
      contextWindow: 200000,
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
    };
    providersRef.providers = [
      {
        id: 'anthropic',
        name: 'Anthropic',
        source: 'builtin',
        agents: ['claude-code'],
        auth: { method: 'oauth' },
        routing: { 'claude-code': {} },
        connected: false,
        models: { 'claude-code': [model] },
      },
      {
        id: 'xd',
        name: 'Kwork AI',
        source: 'builtin',
        agents: ['claude-code'],
        auth: { method: 'api-key' },
        routing: { 'claude-code': {} },
        connected: true,
        models: { 'claude-code': [model] },
      },
    ] as unknown[];
    const onProviderChange = vi.fn();

    renderSelector({
      modelId,
      effort: 'high',
      currentProviderId: 'anthropic',
      sourceDisconnected: true,
      reselectEmitsChange: true,
      onProviderChange,
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /已断开/ }));
    });

    const popover = screen.getByTestId('model-options-popover');
    const xdGroup = within(popover).getByRole('group', { name: 'Kwork AI' });
    const fallbackRow = within(xdGroup).getByRole('option', { name: /Fable 5/ });
    expect(fallbackRow.getAttribute('aria-selected')).toBe('true');

    fireEvent.click(fallbackRow);
    expect(onProviderChange).toHaveBeenCalledWith('xd', modelId, 'high');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('returns the target provider effort for the same model id', async () => {
    const modelId = 'shared-model';
    const anthropicModel = {
      id: modelId,
      name: 'Shared Model',
      contextWindow: 200000,
      efforts: ['low', 'high'],
      defaultEffort: 'high',
    };
    const xdModel = {
      ...anthropicModel,
      efforts: ['low'],
      defaultEffort: 'low',
    };
    providersRef.providers = [
      {
        ...(providersRef.DEFAULT_PROVIDERS[0] as Record<string, unknown>),
        models: { 'claude-code': [anthropicModel] },
      },
      {
        id: 'xd',
        name: 'Kwork AI',
        source: 'builtin',
        agents: ['claude-code'],
        auth: { method: 'api-key' },
        routing: { 'claude-code': {} },
        connected: true,
        models: { 'claude-code': [xdModel] },
      },
    ] as unknown[];
    const onProviderChange = vi.fn();

    try {
      renderSelector({ modelId, effort: 'high', currentProviderId: 'anthropic', onProviderChange });
      await openDropdown();
      const xdGroup = within(screen.getByTestId('model-options-popover')).getByRole('group', {
        name: 'Kwork AI',
      });
      fireEvent.click(within(xdGroup).getByRole('option', { name: /Shared Model/ }));
      expect(onProviderChange).toHaveBeenCalledWith('xd', modelId, 'low');
    } finally {
      providersRef.providers = providersRef.DEFAULT_PROVIDERS;
    }
  });

  it('does not render group headings in flat mode (no onProviderChange)', async () => {
    renderSelector({ currentProviderId: undefined, onProviderChange: undefined });
    await openDropdown();
    const popover = screen.getByTestId('model-options-popover');
    expect(within(popover).queryAllByRole('group')).toHaveLength(0);
  });

  it('renders separator between groups but not before the first', async () => {
    renderSelector();
    await openDropdown();
    const popover = screen.getByTestId('model-options-popover');
    const groups = within(popover).getAllByRole('group');
    expect(groups).toHaveLength(2);
    const firstGroupSeparators = groups[0].querySelectorAll('[class*="h-px"]');
    expect(firstGroupSeparators).toHaveLength(0);
  });

  it('truncates long provider names', async () => {
    providersRef.providers = [
      {
        id: 'long-name-provider',
        name: 'A Very Long Provider Name That Should Definitely Be Truncated In The Dropdown',
        source: 'user',
        agents: ['claude-code'],
        auth: { method: 'api-key' },
        routing: { 'claude-code': {} },
        connected: true,
        models: {
          'claude-code': [
            {
              id: 'some-model',
              name: 'Some Model',
              contextWindow: 100000,
              efforts: [],
              defaultEffort: null,
            },
          ],
        },
      },
    ] as unknown[];
    renderSelector({ modelId: 'some-model', currentProviderId: 'long-name-provider' });
    await openDropdown();
    const popover = screen.getByTestId('model-options-popover');
    const heading = within(popover).getByText(/A Very Long Provider Name/);
    expect(heading.className).toContain('truncate');
  });
});

/**
 * composer pill 的引擎表达(model-selector-unified §1.1,Chris 2026-08-12 裁决 / bug7)。
 *
 * 旧形态把 harness 名字写成文本前缀:「Codex · GPT-5.6-Luna · 最高」—— 三段并列,
 * 用户第一眼读到的是 harness 而不是模型。新形态只在 composer 生效:模型名在前,
 * 引擎小标与深度档字挨在一起收尾;其余 7 个入口(scheduler / IM / Hook / Subagent /
 * Worker / GhostErrand / 设置)不传 engineMarkVendor,展示逐像素不变。
 */
describe('ModelSelector composer pill 引擎小标', () => {
  const triggerOf = (): HTMLElement => screen.getByRole('button', { name: /Select model/ });

  /** 让 trigger 拿到真实的模型名与档位(默认 harness 恒是占位符,见 visibleModelsRef)。 */
  const withRealModel = (): void => {
    visibleModelsRef.models = [
      {
        id: 'claude-opus-4-8',
        displayName: 'Opus 4.8',
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'high',
        contextWindow: 200000,
      },
    ];
  };

  it('传 engineMarkVendor 时用小标取代 harness 名字文本', () => {
    renderSelector({
      engineMarkVendor: 'codex',
      agentIdentity: { vendorKey: 'codex', state: 'current' },
    });
    const trigger = triggerOf();
    expect(trigger.querySelector('[data-composer-engine-mark="codex"]')).toBeTruthy();
    // 名字文本不再出现在 pill 上(但仍留在 title / aria-label 里,读屏与 hover 不丢信息)。
    expect(trigger.textContent).not.toContain('Codex');
    expect(trigger.getAttribute('title')).toContain('Codex');
    expect(trigger.getAttribute('aria-label')).toContain('Codex');
  });

  it('小标紧跟模型名之后、深度档字之前(图标与档字成组收尾)', () => {
    withRealModel();
    renderSelector({
      engineMarkVendor: 'codex',
      agentIdentity: { vendorKey: 'codex', state: 'current' },
    });
    const trigger = triggerOf();
    const mark = trigger.querySelector('[data-composer-engine-mark="codex"]') as HTMLElement;
    const modelName = within(trigger).getByText('Opus 4.8');
    const effort = within(trigger).getByText('最高');
    // Node.DOCUMENT_POSITION_FOLLOWING = 4
    expect(modelName.compareDocumentPosition(mark) & 4).toBeTruthy();
    expect(mark.compareDocumentPosition(effort) & 4).toBeTruthy();
  });

  it('窄工具条下先截模型名,小标与档字保留', () => {
    withRealModel();
    renderSelector({
      engineMarkVendor: 'codex',
      agentIdentity: { vendorKey: 'codex', state: 'current' },
      compactToolbar: true,
    });
    const trigger = triggerOf();
    expect(trigger.querySelector('[data-composer-engine-mark="codex"]')).toBeTruthy();
    expect(within(trigger).getByText('最高')).toBeTruthy();
    expect(within(trigger).getByText('Opus 4.8').className).toContain('truncate');
  });

  it('不传 engineMarkVendor 的入口维持名字文本形态(其余 7 个消费者不受影响)', () => {
    renderSelector({ agentIdentity: { vendorKey: 'codex', state: 'current' } });
    const trigger = triggerOf();
    expect(trigger.querySelector('[data-composer-engine-mark]')).toBeNull();
    expect(trigger.textContent).toContain('Codex');
  });
});
