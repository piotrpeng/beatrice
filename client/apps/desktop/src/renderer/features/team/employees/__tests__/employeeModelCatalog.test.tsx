// @vitest-environment jsdom
/**
 * BEAT-25：新建 / 编辑数字员工的模型下拉只列当前引擎的模型。
 *
 * 不 mock ModelSelector：用真的选择器 + 真的 AWB 目录解析（parseAwbRemoteCatalog 与
 * useAwbRemoteCatalog 同一条路径），只把 Server 的 agent_capabilities 换成按引擎返回的夹具。
 * 本机 Solo 供应商里两个引擎的模型都有，用来确认选择器不会从本机目录顶上别的引擎。
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { parseAwbRemoteCatalog } from '../../../../../shared/awbRemoteCatalog';

const CLAUDE_MODELS = [
  { id: 'claude-opus-5', displayName: 'Opus 5', contextWindow: 200000, mode: 'chat', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
];
const CODEX_MODELS = [
  { id: 'gpt-5.6', displayName: 'GPT-5.6', contextWindow: 400000, mode: 'chat', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
];

const catalogs = vi.hoisted(() => ({ byAgent: {} as Record<string, unknown> }));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
}));
vi.mock('@/lib/scrollbarAutoHide', () => ({ flashScrollbar: vi.fn() }));
vi.mock('@/hooks/useAgentCapabilities', () => ({
  evictDeviceCapabilities: vi.fn(),
  prefetchDeviceCapabilities: vi.fn(async () => {}),
  getCachedCapabilities: () => null,
  useAgentCapabilities: () => ({ capabilities: null, loading: false, error: null }),
}));
vi.mock('@/hooks/useApiKey', () => ({ useApiKey: () => ({ hasSavedKey: true }) }));
vi.mock('@/hooks/useConnectedSource', () => ({ useConnectedSource: () => ({ hasConnectedSource: true, loading: false }) }));
vi.mock('@/hooks/useModelPricing', () => ({ useGatewayModelPricing: () => null, useReferenceModelPricing: () => null }));
vi.mock('@/hooks/useDeviceProviders', () => ({
  evictDeviceProviders: vi.fn(),
  prefetchDeviceProviders: vi.fn(async () => {}),
  useDeviceProviders: () => ({ providers: [], loading: false, error: null, unsupported: false }),
}));
// 本机 Solo 目录：两个引擎的模型都在，选择器不得从这里列出非当前引擎的模型
vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({
    providers: [
      {
        id: 'openai', name: 'OpenAI', source: 'builtin', agents: ['claude-code', 'codex'], auth: { method: 'oauth' },
        routing: { 'claude-code': {}, codex: {} }, connected: true,
        models: {
          codex: [{ id: 'gpt-5.6', name: 'GPT-5.6', group: 'gpt', sortOrder: 3, contextWindow: 400000, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }],
          'claude-code': [{ id: 'chatgpt/gpt-5.6', name: 'GPT-5.6', group: 'gpt', sortOrder: 3, contextWindow: 272000, efforts: ['low'], defaultEffort: 'low' }],
        },
      },
    ],
    providerOrder: [],
  }),
}));
vi.mock('@/state/modelVisibilityPrefs', () => ({ isModelEnabled: () => true, useModelVisibilityVersion: () => 0 }));
vi.mock('@/state/deviceLinkModelMirror', () => ({ useDeviceLinkModelMirrorVersion: () => 0 }));
vi.mock('@/hooks/useAwbRemoteCatalog', () => ({
  useAwbRemoteCatalog: (_host: unknown, agent: string) => {
    const raw = catalogs.byAgent[agent] ?? { availableModels: [] };
    return { ...parseAwbRemoteCatalog(raw, agent as 'claude-code' | 'codex'), loading: false, error: null, active: true, refetch: () => {}, authMode: null, source: 'server' };
  },
}));

import { useState } from 'react';

import type { EmployeeDraft } from '../types';
import { EngineModelFields, RuntimeFields } from '../EmployeeForm';

afterEach(() => cleanup());

function openModelList(): HTMLElement {
  // ModelSelector 的触发按钮：点开后列表进入 DOM
  const trigger = screen.getAllByRole('button')[0];
  fireEvent.click(trigger);
  return screen.getByRole('listbox');
}

describe('BEAT-25 数字员工模型下拉只列当前引擎', () => {
  it('Claude 引擎下只列 Claude 模型，不出现 Codex 模型', async () => {
    catalogs.byAgent = {
      'claude-code': { availableModels: CLAUDE_MODELS, defaultModel: 'claude-opus-5' },
      codex: { availableModels: CODEX_MODELS, defaultModel: 'gpt-5.6' },
    };
    render(<EngineModelFields engine="claude" model="claude-opus-5" effort="medium" onChange={vi.fn()} />);
    await act(async () => {});
    const list = openModelList();
    expect(within(list).queryByText('Opus 5')).not.toBeNull();
    expect(within(list).queryByText('GPT-5.6')).toBeNull();
    expect(within(list).queryByText('chatgpt/gpt-5.6')).toBeNull();
  });

  it('Codex 引擎下只列 Codex 模型，不出现 Claude 模型', async () => {
    catalogs.byAgent = {
      'claude-code': { availableModels: CLAUDE_MODELS, defaultModel: 'claude-opus-5' },
      codex: { availableModels: CODEX_MODELS, defaultModel: 'gpt-5.6' },
    };
    render(<EngineModelFields engine="codex" model="gpt-5.6" effort="medium" onChange={vi.fn()} />);
    await act(async () => {});
    const list = openModelList();
    expect(within(list).queryByText('GPT-5.6')).not.toBeNull();
    expect(within(list).queryByText('Opus 5')).toBeNull();
  });

  it('换引擎后思考强度与模型一起清空（新建 / 详情共用 RuntimeFields）', async () => {
    catalogs.byAgent = {
      'claude-code': { availableModels: CLAUDE_MODELS, defaultModel: 'claude-opus-5' },
      codex: { availableModels: CODEX_MODELS, defaultModel: 'gpt-5.6' },
    };
    const seen: Array<Partial<EmployeeDraft>> = [];
    function Host() {
      const [draft, setDraft] = useState({ engine: 'claude', model: 'claude-opus-5', effort: 'high', max_concurrent: 1 } as Pick<EmployeeDraft, 'engine' | 'model' | 'effort' | 'max_concurrent'>);
      return (
        <>
          <RuntimeFields value={draft} onChange={(patch) => { seen.push(patch); setDraft((d) => ({ ...d, ...patch })); }} />
          <output data-testid="draft">{JSON.stringify(draft)}</output>
        </>
      );
    }
    render(<Host />);
    await act(async () => {});
    await act(async () => { fireEvent.click(screen.getByText('Codex')); });
    await act(async () => {});
    const after = JSON.parse(screen.getByTestId('draft').textContent ?? '{}');
    expect(after.engine).toBe('codex');
    // 第一步清空模型与强度；随后空模型由目录第一个自动补上，强度取它的推荐档（不是沿用 Claude 的 high）
    expect(seen[0]).toEqual({ engine: 'codex', model: '', effort: '' });
    expect(after.model).toBe('gpt-5.6');
    expect(after.effort).toBe('medium');
  });
});
