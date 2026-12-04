// @vitest-environment jsdom
// Modified by the Kwork project.

/**
 * 定时任务分组头 —— 收起态的未处理告警必须可见(行为回归,不是源码形状断言)。
 *
 * 复现的线上现象:某项目折叠后行右侧亮红点,展开项目却在任何一行上都找不到它。
 * 成因是两层折叠叠加 —— 组头此前只代表「最新一条」运行,而收起态子行整片不渲染,
 * 于是「组内第 3 新的运行留下未处理告警」(实测是一条被 App 重启打断、turn 从未
 * 收尾的定时任务运行)既不上组头、也不成行,而项目折叠头是按**全部**子任务汇总的。
 *
 * 收起后组头可直接打开贡献红点的运行。其余未读保留在组头下，每个运行只出现一次。
 */

import { createElement, useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Session } from '@/lib/ccAgent.types';
import type {
  AutomationScheduleAction,
  AutomationSessionGroup,
} from '../../lib/automationSidebarGrouping';
import { addSessionAttention, clearSessionAttention } from '@/lib/sessionAttentionStore';

// ── mocks:剥离与「收起态告警可见性」无关的重依赖 ─────────────────────────────

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key),
  }),
  initReactI18next: { type: '3rdParty' as const, init: () => {} },
}));

vi.mock('react-router-dom', () => ({
  useNavigate: () => vi.fn(),
}));

// 子行探针:只登记「哪些运行被渲染成行」,不拖进 SessionItem 的全套依赖。
vi.mock('../SessionItem', () => ({
  SessionItem: ({ session }: { session: { id: string } }) =>
    createElement('div', { 'data-child-run': session.id }),
  hasSessionSelectionModifier: () => false,
}));

vi.mock('../SessionCard', () => ({
  SessionCard: ({ session }: { session: { id: string } }) =>
    createElement('div', { 'data-child-run': session.id }),
}));

vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => children,
  DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => children,
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => children,
  DropdownMenuItem: ({
    children,
    onSelect,
    disabled,
  }: {
    children: React.ReactNode;
    onSelect?: () => void;
    disabled?: boolean;
  }) => createElement('button', { role: 'menuitem', onClick: onSelect, disabled }, children),
  DropdownMenuSeparator: () => null,
}));

vi.mock('@/components/sidebar/VendorIcon', () => ({
  VendorIcon: () => null,
  agentKindToVendor: () => 'cc',
}));

vi.mock('../AutomationTimerIcon', () => ({
  AutomationTimerIcon: () => null,
}));

vi.mock('@/state/agentIslandActivity', () => ({
  useAgentIslandActivity: () => undefined,
}));

vi.mock('@/features/scheduler/lib/scheduleSessionBinding', () => ({
  scheduleFocusPath: (id: string) => `/cc-agent/scheduled?focus=${id}`,
}));

// mock 之后再 import,确保组件拿到探针版依赖。
import { AutomationSessionGroupItem } from '../AutomationSessionGroupItem';
import { SessionAttentionUrgencyProvider } from '../../contexts/SessionAttentionUrgencyContext';

// ── fixtures ─────────────────────────────────────────────────────────────────

/** run-0 最新,序号越大越旧(sessionActivityMs 取 updatedAt / userSendAt 较新者)。 */
function makeRun(index: number): Session {
  const iso = new Date(Date.parse('2026-08-21T12:00:00.000Z') - index * 3_600_000).toISOString();
  return {
    id: `run-${index}`,
    title: `[Schedule] 巡检 ${index}`,
    status: 'active',
    source: 'scheduler',
    createdAt: iso,
    updatedAt: iso,
    userSendAt: iso,
    pinnedAt: null,
    sdkSessionId: null,
    remoteHostId: null,
    deviceLinkDeviceId: null,
    workingDir: '/repo',
    _count: { messages: 5 },
  } as unknown as Session;
}

const RUNS = [makeRun(0), makeRun(1), makeRun(2), makeRun(3)];
const MANY_RUNS = Array.from({ length: 8 }, (_, index) => makeRun(index));
const ALL_IDS = MANY_RUNS.map((run) => run.id);
const noop = () => {};

function GroupHarness({
  sessions,
  notifications,
  urgentSessionIds,
  initialCollapsed,
  onSessionClick = noop,
  onScheduleAction = noop,
  deviceLinkDeviceId,
}: {
  sessions: Session[];
  notifications: string[];
  urgentSessionIds: ReadonlySet<string>;
  initialCollapsed: boolean;
  onSessionClick?: (sessionId: string) => void;
  onScheduleAction?: (group: AutomationSessionGroup, action: AutomationScheduleAction) => void;
  deviceLinkDeviceId?: string;
}) {
  const [collapsed, setCollapsed] = useState(initialCollapsed);
  return createElement(SessionAttentionUrgencyProvider, {
    urgentSessionIds,
    children: createElement(AutomationSessionGroupItem, {
      group: {
        id: 'schedule:sched-1',
        scheduleId: 'sched-1',
        scheduleStatus: 'active',
        deviceLinkDeviceId,
        title: '产品决策巡检',
        sessions,
        attentionSessionIds: notifications,
      },
      runningSessionIds: new Set<string>(),
      attachedSessionIds: new Set<string>(),
      notifications: new Set(notifications),
      collapsed,
      onCollapsedChange: setCollapsed,
      onSessionClick,
      onAction: noop,
      onRename: noop,
      onTogglePin: noop,
      onScheduleAction,
    }),
  });
}

function renderGroup({
  sessions = RUNS,
  notifications = [],
  urgentSessionIds = new Set<string>(),
  collapsed = true,
  onSessionClick,
}: {
  sessions?: Session[];
  notifications?: string[];
  urgentSessionIds?: ReadonlySet<string>;
  collapsed?: boolean;
  onSessionClick?: (sessionId: string) => void;
} = {}) {
  return render(
    createElement(GroupHarness, {
      sessions,
      notifications,
      urgentSessionIds,
      initialCollapsed: collapsed,
      onSessionClick,
    }),
  );
}

const childRunIds = (container: HTMLElement): string[] =>
  [...container.querySelectorAll('[data-child-run]')].map(
    (node) => node.getAttribute('data-child-run') ?? '',
  );

afterEach(() => {
  cleanup();
  for (const id of ALL_IDS) clearSessionAttention(id, { intent: 'explicit' });
});

beforeEach(() => {
  for (const id of ALL_IDS) clearSessionAttention(id, { intent: 'explicit' });
});

describe('AutomationSessionGroupItem — 收起态的未处理告警', () => {
  // Feature regression (unit): the actual group menu must dispatch all members,
  // even while collapsed. Existing alert tests do not exercise menu actions.
  // Minimal input: two hidden runs; remote and archived-only groups cannot archive.
  // Standalone validation: Vitest 2.71s, tests 159ms (2026-10-27).
  it.each(['local', 'remote', 'archived'] as const)(
    'offers bulk archive only for active local groups (%s)',
    (kind) => {
      const onScheduleAction = vi.fn();
      const sessions = RUNS.slice(0, 2).map((run) => ({
        ...run,
        status: kind === 'archived' ? ('archived' as const) : ('active' as const),
      }));
      const { container } = render(
        createElement(GroupHarness, {
          sessions,
          notifications: [],
          urgentSessionIds: new Set<string>(),
          initialCollapsed: true,
          onScheduleAction,
          deviceLinkDeviceId: kind === 'remote' ? 'other-computer' : undefined,
        }),
      );
      expect(childRunIds(container)).toEqual([]);
      const menuItem = screen.queryByRole('menuitem', {
        name: 'ccAgent.sidebar.projectAction.archivedAll',
      });
      if (kind === 'remote') {
        expect(menuItem).toBeNull();
      } else {
        expect(menuItem).not.toBeNull();
        fireEvent.click(menuItem!);
        if (kind === 'archived') expect(onScheduleAction).not.toHaveBeenCalled();
        else
          expect(onScheduleAction).toHaveBeenCalledWith(
            expect.objectContaining({ sessions }),
            'archive-all',
          );
      }
    },
  );

  it('无告警时收起就是收起:组头不点状态、不渲染子行', () => {
    const { container } = renderGroup();
    expect(childRunIds(container)).toEqual([]);
    expect(screen.queryByLabelText('Failed — click to view')).toBeNull();
  });

  it('组内非最新一条留下告警时，红色组头代表该条且没有重复子行', () => {
    addSessionAttention('run-2', 'error');
    const onSessionClick = vi.fn();
    const { container } = renderGroup({ notifications: ['run-2', 'run-3'], onSessionClick });

    expect(screen.getByLabelText('Failed — click to view')).toBeTruthy();
    expect(childRunIds(container)).toEqual(['run-3']);
    fireEvent.click(screen.getByText('产品决策巡检'));
    expect(onSessionClick).toHaveBeenCalledExactlyOnceWith('run-2');
  });

  it('定时任务失败未读(attention kind 缺失)同样算告警,不被涂成完成绿', () => {
    const { container } = renderGroup({
      notifications: ['run-3'],
      urgentSessionIds: new Set(['run-3']),
    });

    expect(screen.getByLabelText('Failed — click to view')).toBeTruthy();
    expect(screen.queryByLabelText('Completed — click to view')).toBeNull();
    expect(childRunIds(container)).toEqual([]);
  });

  it('只有完成未读时组头补绿点，未读运行仍然可见', () => {
    addSessionAttention('run-2', 'done');
    const { container } = renderGroup({ notifications: ['run-2'] });

    expect(screen.getByLabelText('Completed — click to view')).toBeTruthy();
    expect(screen.queryByLabelText('Failed — click to view')).toBeNull();
    expect(childRunIds(container)).toEqual(['run-2']);
  });

  it('收起且整组是红时,点组头打开告警那条而不是最新一条', () => {
    const onSessionClick = vi.fn();
    renderGroup({
      urgentSessionIds: new Set(['run-3']),
      onSessionClick,
    });

    fireEvent.click(screen.getByText('产品决策巡检'));
    expect(onSessionClick).toHaveBeenCalledWith('run-3');
    expect(onSessionClick).not.toHaveBeenCalledWith('run-0');
  });

  it('等待回复的运行保留在组头下，组头沿用现有状态', () => {
    addSessionAttention('run-2', 'awaiting');
    const { container } = renderGroup({ notifications: ['run-2'] });

    expect(screen.queryByLabelText('Failed — click to view')).toBeNull();
    expect(screen.queryByLabelText('Awaiting your input')).toBeNull();
    expect(childRunIds(container)).toEqual(['run-2']);
  });

  it('收起时所有告警都有入口，展开后按默认条数显示历史', () => {
    // 告警通过组头和子行呈现。展开后按历史列表的折叠规则展示。
    const staleRuns = Array.from({ length: 8 }, (_, index) => {
      const iso = new Date(
        Date.parse('2026-08-10T12:00:00.000Z') - index * 3_600_000,
      ).toISOString();
      return { ...makeRun(index), createdAt: iso, updatedAt: iso, userSendAt: iso };
    });
    const alerts = staleRuns.slice(2).map((run) => run.id);
    const { container } = renderGroup({
      sessions: staleRuns,
      urgentSessionIds: new Set(alerts),
    });

    expect(childRunIds(container)).toEqual(alerts.slice(1));
    expect(screen.getByLabelText('Failed — click to view')).toBeTruthy();

    fireEvent.click(screen.getByLabelText('ccAgent.sidebar.automationGroup.expand'));
    const expandedIds = childRunIds(container);
    expect(expandedIds).toEqual(['run-0', 'run-1', 'run-2', 'run-3', 'run-4']);
    expect(expandedIds).not.toContain('run-7');
  });
});
