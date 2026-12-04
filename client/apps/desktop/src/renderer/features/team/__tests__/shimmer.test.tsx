// @vitest-environment jsdom
// 运行中的文字用扫光（照 Multica ShimmerText）：真的在跑才亮，排队 / 等待这类静态状态不亮。
import { cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}|${Object.values(o).filter((v) => typeof v !== 'object').join('|')}` : k),
    i18n: { language: 'en' },
  }),
}));
vi.mock('../api', async (orig) => ({ ...((await orig()) as object), teamApi: { post: vi.fn(), get: vi.fn().mockResolvedValue([]), patch: vi.fn(), del: vi.fn() } }));
vi.mock('../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => null }));
vi.mock('../issues/catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({ spaceId: 's1', statuses: [], labels: [], properties: [], members: [], employees: [], squads: [], projects: [], loaded: true, me: null, refresh: () => {}, status: () => undefined, actorName: () => '', actorAvatar: () => undefined }),
}));
vi.mock('../workflows/useIssueStatuses', () => ({
  useIssueStatuses: () => ({ loaded: false, statuses: [], workflow: null, handlerLabel: () => '', handlerLabelFor: () => '' }),
}));
vi.mock('../issues/useIssues', async (orig) => ({
  ...((await orig()) as object),
  useWorkingRuns: () => ({
    byIssue: new Map(),
    runsByIssue: new Map([['c1', [{ employee_id: 'e1', employee_name: 'Eve' }]]]),
    activityByIssue: new Map(),
    employees: [],
  }),
}));

import { LiveStatus } from '../chat/ChatRunSteps';
import { ShimmerText } from '../components/motion';
import { AgentActivityChip } from '../issues/detail/AgentActivityChip';
import { SubIssues } from '../issues/detail/SubIssues';
import { WorkingBadge } from '../issues/IssueViews';
import type { TeamIssue } from '../issues/types';
import { makeRun } from '../issues/__tests__/runFixtures';

afterEach(cleanup);

const shimmer = (el: Element | null) => el?.querySelectorAll('.shimmer-text').length ?? 0;

describe('ShimmerText', () => {
  it('active 时带一份 aria-hidden 的高光副本，不 active 时就是普通文字', () => {
    const { container, rerender } = render(<ShimmerText>工作中</ShimmerText>);
    expect(container.querySelector('.shimmer-text')?.textContent).toBe('工作中工作中');
    expect(container.querySelector('.shimmer-text-window')?.getAttribute('aria-hidden')).toBe('true');
    rerender(<ShimmerText active={false}>排队中</ShimmerText>);
    expect(container.querySelector('.shimmer-text')).toBeNull();
    expect(container.textContent).toBe('排队中');
  });
});

describe('任务卡片 / 列表行上的「工作中」', () => {
  it('有人在跑时文字扫光', () => {
    const { getByTestId } = render(<WorkingBadge employees={[{ id: 'e1', name: 'Eve' }]} />);
    expect(shimmer(getByTestId('working-badge'))).toBe(1);
  });

  it('只有排队时是灰色静态文字，不扫光', () => {
    const { getByTestId } = render(<WorkingBadge runs={[{ issue_id: null, employee_id: 'e1', employee_name: 'Eve', status: 'queued' }]} />);
    const badge = getByTestId('queued-badge');
    expect(badge.textContent).toContain('activity.queued');
    expect(shimmer(badge)).toBe(0);
  });
});

describe('详情头部「N 个数字员工工作中」', () => {
  it('有人在跑时扫光', () => {
    const { getByTestId } = render(<AgentActivityChip issueId="i1" runs={[makeRun({ id: 'a' })]} />);
    expect(shimmer(getByTestId('agent-activity-chip'))).toBe(1);
  });

  it('只有排队时不扫光', () => {
    const { getByTestId } = render(<AgentActivityChip issueId="i1" runs={[makeRun({ id: 'a', status: 'queued' })]} />);
    expect(shimmer(getByTestId('agent-activity-chip'))).toBe(0);
  });
});

describe('子任务标题旁的「N 个数字员工在工作」', () => {
  it('子任务上有人在跑时扫光', () => {
    const issue = { id: 'p1', space_id: 's1', identifier: 'ACM-1', labels: [] } as unknown as TeamIssue;
    const c1 = { id: 'c1', space_id: 's1', identifier: 'C1', title: 'child', status: 'todo', status_category: 'unstarted', priority: 'high', labels: [], properties: {}, assignee_type: null, assignee_id: null, project_id: null } as unknown as TeamIssue;
    const { getByTestId } = render(
      <MemoryRouter>
        <SubIssues issue={issue} data={{ issues: [c1], groups: [{ stage: null, total: 1, closed: 0, issue_ids: ['c1'] }] }} />
      </MemoryRouter>,
    );
    expect(shimmer(getByTestId('sub-issues-working'))).toBe(1);
  });
});

describe('Team 对话里的任务状态行', () => {
  const live = (status: string) => render(<LiveStatus pending={{ run_id: 'r1', status, queued: [] } as never} agentStatus={null} name="Eve" employeeId="e1" />);

  it('排队、准备、执行中都扫光', () => {
    for (const status of ['queued', 'dispatched', 'running']) {
      const { container, unmount } = live(status);
      expect(shimmer(container.querySelector('[data-stage]'))).toBe(1);
      unmount();
    }
  });

  it('等待工作目录这种静态状态不扫光', () => {
    const { container } = live('waiting_local_directory');
    expect(container.querySelector('[data-stage="waiting"]')).not.toBeNull();
    expect(shimmer(container.querySelector('[data-stage]'))).toBe(0);
  });

  it('跑起来后文案跟引擎状态走，和 Solo 的运行状态条一样，不写死成思考中', () => {
    const at = (agentStatus: string | null) => render(<LiveStatus pending={{ run_id: 'r1', status: 'running', queued: [] } as never} agentStatus={agentStatus} name="Eve" employeeId="e1" />);
    const generating = at('Generating...');
    expect(generating.container.querySelector('[data-stage="agent"]')?.textContent).toContain('ccAgent.agentStatus.generating');
    generating.unmount();
    const tool = at('Bash running...');
    expect(tool.container.querySelector('[data-stage="agent"]')?.textContent).toContain('ccAgent.agentStatus.runningTool');
    tool.unmount();
    const starting = at(null);
    expect(starting.container.querySelector('[data-stage="starting"]')?.textContent).toContain('stage.starting');
  });

  it.each([
    ['node_busy', 'stage.nodeBusy'],
    ['employee_busy', 'stage.employeeBusy'],
  ])('排队原因 %s 显示对应说明', (waitReason, message) => {
    const { container } = render(
      <LiveStatus pending={{ run_id: 'r1', status: 'queued', wait_reason: waitReason, queued: [] } as never} agentStatus={null} name="Eve" employeeId="e1" />,
    );
    const text = container.querySelector('[data-stage="queued"]')?.textContent ?? '';
    expect(text).toContain(message);
    expect(text).not.toContain('stage.queued');
  });
});
