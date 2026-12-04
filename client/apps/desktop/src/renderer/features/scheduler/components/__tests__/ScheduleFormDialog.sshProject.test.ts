// @vitest-environment jsdom

import { createElement, type ReactNode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Schedule, ScheduleTemplate } from '@cindy/maker-scheduler';
import type { ProviderView } from '@cindy/model-providers';
import type { SessionReference } from '../../../../../shared/sessionReference';

import { SchedulerPage } from '@/features/scheduler/SchedulerPage';
import { ScheduleFormDialog } from '@/features/scheduler/components/ScheduleFormDialog';
import {
  oneTimeCronAfterUsageReset,
  systemTimeZone,
  usageLimitScheduleNavigationState,
} from '@/features/scheduler/lib/usageLimitScheduleCreateIntent';
import { pluginScheduleNavigationState } from '@/features/scheduler/lib/pluginScheduleCreateIntent';

const createSchedule = vi.fn();
const modelFixtures = vi.hoisted(() => ({
  providers: [] as ProviderView[],
  sessionReferences: new Map<string, SessionReference>(),
}));
const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));
vi.mock('@/lib/toast', () => ({ toast: toastMocks }));
const localStorageData = new Map<string, string>();
const routerMocks = vi.hoisted(() => ({
  location: {
    pathname: '/cc-agent/scheduled',
    search: '',
    state: null as unknown,
  },
  navigate: vi.fn(),
}));

const template: ScheduleTemplate = {
  id: 'review-template',
  name: 'Review Template',
  description: 'Open a prefilled automation form',
  // 必须是 TEMPLATE_CATEGORIES 里存在的分类,否则 TemplateGallery 不渲染该卡片。
  category: 'dev-automation',
  source: 'builtin',
  prompt: 'Check open pull requests',
  cronExpr: '30 10 * * 1',
  timezone: 'Asia/Shanghai',
  recurring: true,
  agentKind: 'claude-code',
  notify: { desktop: true, feishu: false },
};

vi.mock('react-i18next', () => ({
  initReactI18next: {
    type: '3rdParty',
    init: vi.fn(),
  },
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values?.count != null ? `${key}:${String(values.count)}` : key,
    // useTemplates 走 i18n.getResource 做模板本地化；fixture id 不在 locale 里，
    // 返回 undefined 让模板原文直通。
    i18n: { language: 'en', getResource: () => undefined },
  }),
}));

vi.mock('react-router-dom', () => ({
  useLocation: () => routerMocks.location,
  useNavigate: () => routerMocks.navigate,
}));

vi.mock('@radix-ui/react-dialog', async () => {
  const React = await import('react');
  const DialogContext = React.createContext(false);

  return {
    Root: ({ open, children }: { open: boolean; children: ReactNode }) =>
      React.createElement(DialogContext.Provider, { value: open }, open ? children : null),
    Portal: ({ children }: { children: ReactNode }) =>
      React.createElement(React.Fragment, null, children),
    Overlay: (props: Record<string, unknown>) => React.createElement('div', props),
    Content: ({
      children,
      ...props
    }: {
      children: ReactNode;
      onPointerDownOutside?: unknown;
      onInteractOutside?: unknown;
      onEscapeKeyDown?: unknown;
    }) => {
      delete props.onPointerDownOutside;
      delete props.onInteractOutside;
      delete props.onEscapeKeyDown;
      return React.createElement('div', { ...props, role: 'dialog' }, children);
    },
    Title: ({ children, ...props }: { children: ReactNode }) =>
      React.createElement('h2', props, children),
  };
});

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({
    confirm: vi.fn(async () => true),
    confirmThree: vi.fn(async () => 'cancel'),
  }),
}));

vi.mock('@/components/ui/tooltip', async () => {
  const React = await import('react');
  return {
    Tip: ({ children }: { children: ReactNode }) =>
      React.createElement(React.Fragment, null, children),
  };
});

vi.mock('@/features/scheduler/hooks/useSchedules', () => ({
  useSchedules: () => ({
    schedules: [],
    runningById: {},
    loading: false,
    error: null,
    refresh: vi.fn(async () => undefined),
  }),
}));

vi.mock('@/features/scheduler/hooks/useDeleteScheduleWithSessions', () => ({
  useDeleteScheduleWithSessions: () => ({
    requestDeleteSchedule: vi.fn(),
    deleteScheduleDialog: null,
  }),
}));

vi.mock('@/features/scheduler/hooks/useScheduleUnreadRunCounts', () => ({
  useScheduleUnreadRunCounts: () => new Map(),
}));

vi.mock('@/features/scheduler/hooks/useScheduleCostSummaries', () => ({
  useScheduleCostSummaries: () => ({ summaries: new Map(), loaded: true }),
}));

vi.mock('@/features/scheduler/hooks/useSessionReferences', () => ({
  useSessionReferences: () => modelFixtures.sessionReferences,
}));

vi.mock('@/hooks/useFeishuBot', () => ({
  useFeishuBot: () => ({ status: 'disconnected' }),
}));

vi.mock('@/hooks/useProjectPickerOptions', () => ({
  useProjectPickerOptions: () => [],
}));

vi.mock('@/hooks/useAgentCapabilities', () => ({
  getCachedCapabilities: () => null,
  useAgentCapabilities: (agentKind: string) => ({
    capabilities: {
      availableModels: [
        ...(agentKind === 'codex' ? [{
          id: 'gpt-5.5', displayName: 'GPT 5.5', efforts: ['high'], defaultEffort: 'high',
        }] : []),
        {
          id: 'claude-sonnet-4-6',
          displayName: 'Claude Sonnet 4.6',
          efforts: ['medium', 'high'],
          defaultEffort: 'medium',
        },
        // 第二个模型专供「所见即所存」那条用例:它需要一个**不等于 fallback**
        // (claude-sonnet-4-6)、又确实在可用目录里的模型 —— 否则要么测不出问题,
        // 要么被 isExplicitScheduleModelUnavailable 拦在提交前。
        {
          id: 'claude-opus-4-9',
          displayName: 'Claude Opus 4.9',
          efforts: ['medium', 'high'],
          defaultEffort: 'medium',
        },
      ],
      hasFastMode: agentKind === 'codex',
    },
  }),
}));

vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({ providers: modelFixtures.providers }),
}));

// 本文件的模型夹具都是本机来源;AWB 目录 hook 的模块级缓存会跨用例残留空目录,
// 把后面用例的显式模型判成「不可用」而拦下保存。这里固定走本机分支。
vi.mock('@/hooks/useAwbRemoteCatalog', () => ({
  useAwbRemoteCatalog: () => ({
    active: false, providers: [], capabilities: null, startModel: null,
    loading: false, error: null, source: null, authMode: null, refetch: () => {},
  }),
}));

vi.mock('@/state/newMakerDraft', () => ({
  getPersistedVendorModel: () => '',
}));

vi.mock('@/features/scheduler/components/ScheduleChips', async () => {
  const React = await import('react');
  return {
    AgentTabs: ({ value, onChange }: { value: string; onChange: (v: 'claude-code' | 'codex') => void }) =>
      React.createElement('button', {
        type: 'button', 'aria-label': 'Switch Harness', 'data-value': value,
        onClick: () => onChange(value === 'codex' ? 'claude-code' : 'codex'),
      }),
    ModelEffortChip: ({ modelValue, agentKind, fastMode, onChangeFast }: {
      modelValue: string; agentKind: string; fastMode?: boolean; onChangeFast?: (enabled: boolean) => void;
    }) =>
      React.createElement(React.Fragment, null,
        React.createElement('div', { 'data-testid': 'agent-kind' }, agentKind),
        React.createElement('div', { 'data-testid': 'model-value' }, modelValue),
        React.createElement('button', {
          type: 'button', 'aria-label': 'Toggle Fast',
          onClick: () => onChangeFast?.(!fastMode),
        })),
    ProjectChip: () => React.createElement('div'),
    ScheduleChip: ({ cronExpr }: { cronExpr: string }) =>
      React.createElement('div', { 'data-testid': 'cron-expr' }, cronExpr),
    ScheduleSettingsButton: () => React.createElement('button', { type: 'button' }),
    ThreadPickerInline: () => React.createElement('div'),
  };
});

beforeEach(() => {
  modelFixtures.providers = [];
  modelFixtures.sessionReferences.clear();
  createSchedule.mockImplementation(async (input) => ({ id: 'created-schedule', ...input }));
  routerMocks.location.pathname = '/cc-agent/scheduled';
  routerMocks.location.search = '';
  routerMocks.location.state = null;
  localStorageData.clear();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: {
      getItem: vi.fn((key: string) => localStorageData.get(key) ?? null),
      setItem: vi.fn((key: string, value: string) => {
        localStorageData.set(key, value);
      }),
      removeItem: vi.fn((key: string) => {
        localStorageData.delete(key);
      }),
    },
  });
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    wecomGroupNotification: {
      getState: vi.fn(async () => ({ configured: false })),
      saveAndTest: vi.fn(),
      test: vi.fn(),
      clear: vi.fn(),
    },
    maker: {
      schedule: {
        listTemplates: vi.fn(async () => [template]),
        create: createSchedule,
        update: vi.fn(),
        runNow: vi.fn(),
        // SchedulerPage 通过 useRunNowBusyGuard 订阅 schedule 事件(派发即释放 runNow busy)。
        // 返回一个 no-op 退订函数即可。
        onEvent: vi.fn(() => vi.fn()),
      },
      projectAutomation: {
        upsertSchedule: vi.fn(),
      },
    },
    openPath: vi.fn(),
  };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});


describe('automation form on an ssh:// project', () => {
  const sshInitial = (workingDir: string): Schedule => ({
    id: 'ssh-form', name: 'SSH automation', prompt: 'Check the box',
    kind: 'cron', cronExpr: '0 * * * *', timezone: 'UTC', recurring: true, manual: false,
    agentKind: 'claude-code', model: 'claude-sonnet-4-6', effort: 'high',
    workingDir, useWorktree: false,
    notify: { desktop: true, feishu: false }, status: 'active', createdAt: 1, updatedAt: 1,
  });

  it('hides script mode, the pre-run check and the work copy, and says why', () => {
    render(createElement(ScheduleFormDialog, {
      open: true, onOpenChange: vi.fn(), initial: sshInitial('ssh://box/srv/app'), onSubmit: vi.fn(async () => undefined),
    }));
    expect(screen.getByText('scheduler.editor.sshProjectUnsupported')).toBeTruthy();
    expect(screen.queryByText('scheduler.editor.executionMode.label')).toBeNull();
    expect(screen.queryByRole('button', { name: 'scheduler.editor.executionMode.script' })).toBeNull();
    expect(screen.queryByText('scheduler.editor.preRunHook.label')).toBeNull();
    expect(screen.queryByText('scheduler.chips.worktree')).toBeNull();
    expect(screen.queryByRole('switch', { name: 'scheduler.chips.useWorktreeAria' })).toBeNull();
  });

  it('control: a local project keeps the execution mode and pre-run check', () => {
    render(createElement(ScheduleFormDialog, {
      open: true, onOpenChange: vi.fn(), initial: sshInitial('/tmp/acc-proj'), onSubmit: vi.fn(async () => undefined),
    }));
    expect(screen.queryByText('scheduler.editor.sshProjectUnsupported')).toBeNull();
    expect(screen.getByText('scheduler.editor.executionMode.label')).toBeTruthy();
    expect(screen.getByText('scheduler.editor.preRunHook.label')).toBeTruthy();
  });
});
