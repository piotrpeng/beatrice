// @vitest-environment jsdom
import { pricedUsage } from '../../issues/__tests__/runFixtures';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TeamApiError } from '../../api';
import { teamQueryClient } from '../../query/client';
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() }));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => (o && 'n' in o ? `${k}:${o.n}` : k), i18n: { language: 'zh-CN' } }),
}));
vi.mock('../../api', async (orig) => ({ ...(await orig<typeof import('../../api')>()), teamApi: api }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => null }));

import { SpaceCatalogProvider } from '../../issues/catalog';
import { GoalDetailPage } from '../../pages/GoalDetailPage';
import { GoalsPage } from '../../pages/GoalsPage';
import {
  buildIssueTree,
  changedFields,
  daysUntil,
  goalActions,
  groupGoals,
  issueProgress,
  milestoneTree,
  sectionsReady,
  validBudget,
  type GoalDetail,
  type GoalIssue,
  type GoalIteration,
  type LedgerEntry,
  type TeamGoal,
} from '../model';

const goal = (over: Partial<TeamGoal>): TeamGoal => ({
  id: 'g1', space_id: 's1', title: 'Sign-off', description: '', status: 'running',
  scope: 'web/**', constraints: 'no bulk conversion scripts', done_when: 'npm run build exits 0', stop_if: '',
  owner_type: 'employee', owner_id: 'e1', owner_name: 'Eve', proposer_id: 'u1', proposer_name: 'Alice',
  due_date: null, ladder_level: 0, no_progress: 0, evaluation_streak: 0,
  next_iteration_at: null, pending_reasons: [], iteration_count: 0, issue_count: 0,
  token_budget: null, paused: false, paused_at: null, pause_reason: null, pause_detail: null,
  achieved_at: null, evaluated: null, situation: null,
  created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z', ...over,
});

const NO_ACTIONS = { pause: false, reopen: false, cancel: false, manage: false, resume: false };

const iteration = (over: Partial<GoalIteration>): GoalIteration => ({
  id: 'it1', seq: 1, role: 'work', run_id: null, reasons: [], phase: 'done', submission: '', evaluation_run_id: null,
  verdict: null, passed: null, total: null, progress: true, ladder_level: 0, ledger_missing: false, next: null, tokens: 100, started_at: '2026-10-01T00:00:00Z',
  finished_at: null, ...over,
});

const ledgerEntry = (over: Partial<LedgerEntry>): LedgerEntry => ({
  id: 'l1', goal_id: 'g1', kind: 'fact', title: '', detail: '', status: '', parent_id: null, position: 0,
  iteration_id: null, author_type: 'employee', author_id: 'e1', author_name: 'Eve',
  created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z', ...over,
});

const milestone = (id: string, parent_id: string | null): LedgerEntry =>
  ledgerEntry({ id, kind: 'milestone', title: id, status: 'todo', parent_id });

describe('goal model', () => {
  it('counts days to the due date by calendar day, negative once overdue', () => {
    const now = new Date(2026, 10, 9, 23, 30);
    expect(daysUntil('2026-11-09', now)).toBe(0);
    expect(daysUntil('2026-12-31', now)).toBe(52);
    expect(daysUntil('2026-11-07', now)).toBe(-2);
  });

  it('issue progress leaves cancelled issues out', () => {
    const issue = (status_category: 'unstarted' | 'started' | 'done' | 'closed') =>
      ({ id: status_category, identifier: '', title: '', status: '', status_category, parent_id: null, creator_type: 'member', creator_id: '', assignee_type: null, assignee_id: null }) as GoalIssue;
    expect(issueProgress([issue('done'), issue('started'), issue('closed'), issue('unstarted')])).toEqual({ done: 1, total: 3 });
    expect(issueProgress([])).toEqual({ done: 0, total: 0 });
  });

  it('reads which fields a goal-changed timeline entry is about', () => {
    expect(changedFields('checks, token_budget')).toEqual(['checks', 'token_budget']);
    expect(changedFields('')).toEqual([]);
  });

  it('puts paused, waiting and stalled goals together in the paused group first, then status groups; empty groups dropped', () => {
    const groups = groupGoals([
      goal({ id: 'a', status: 'achieved' }),
      goal({ id: 'b', status: 'running', updated_at: '2026-10-03' }),
      goal({ id: 'c', status: 'running', paused: true, updated_at: '2026-10-01' }),
      goal({ id: 'w', status: 'running', situation: 'waiting', updated_at: '2026-10-02' }),
      goal({ id: 's', status: 'running', situation: 'stalled', updated_at: '2026-09-30' }),
      goal({ id: 'd', status: 'cancelled' }),
    ]);
    expect(groups.map((g) => [g.group, g.goals.map((x) => x.id)])).toEqual([
      ['paused', ['w', 'c', 's']],
      ['running', ['b']],
      ['achieved', ['a']],
      ['cancelled', ['d']],
    ]);
  });

  it('action buttons follow status and who is looking', () => {
    expect(goalActions(goal({ status: 'running' }), 'u1', 'member')).toEqual({
      pause: true, reopen: false, cancel: true, manage: true, resume: false,
    });
    // 普通成员什么都不能动（回复员工的问题走留言）
    expect(goalActions(goal({ status: 'running' }), 'u9', 'member')).toEqual(NO_ACTIONS);
    // 暂停的目标管理者能继续
    expect(goalActions(goal({ status: 'running', paused: true }), 'u9', 'admin')).toMatchObject({ resume: true, pause: false });
    // 在等 / 卡住的也显示成已暂停：不给「暂停」，叫醒它靠横幅里回复
    expect(goalActions(goal({ status: 'running', situation: 'waiting' }), 'u1', 'member')).toMatchObject({ resume: false, pause: false });
    // 达成之后只能重开
    expect(goalActions(goal({ status: 'achieved' }), 'u1', 'owner')).toEqual({ ...NO_ACTIONS, reopen: true });
    expect(goalActions(goal({ status: 'cancelled' }), 'u1', 'owner')).toEqual(NO_ACTIONS);
  });

  it('needs the objective and the done conditions', () => {
    expect(sectionsReady({ title: 'Ship', done_when: 'build passes' })).toBe(true);
    expect(sectionsReady({ title: 'Ship', done_when: '  ' })).toBe(false);
    expect(sectionsReady({ title: '', done_when: 'build passes' })).toBe(false);
  });

  it('builds the milestone tree; orphans whose parent is outside the group become roots', () => {
    const tree = milestoneTree([milestone('a', null), milestone('b', 'a'), milestone('d', 'outside')]);
    expect(tree.map((n) => n.entry.id)).toEqual(['a', 'd']);
    expect(tree[0].children.map((n) => n.entry.id)).toEqual(['b']);
  });

  it('builds the issue tree; orphans whose parent is outside the goal become roots', () => {
    const issue = (id: string, parent_id: string | null) =>
      ({ id, identifier: id, title: id, status: 'todo', parent_id, creator_type: 'employee', creator_id: 'e1', assignee_type: null, assignee_id: null, created_at: '2026-10-01T00:00:00Z' }) as const;
    const tree = buildIssueTree([issue('a', null), issue('b', 'a'), issue('c', 'b'), issue('d', 'outside')]);
    expect(tree.map((n) => n.issue.id)).toEqual(['a', 'd']);
    expect(tree[0].children[0].issue.id).toBe('b');
    expect(tree[0].children[0].children[0].issue.id).toBe('c');
  });

  it('the token budget is empty (no limit) or a positive integer', () => {
    expect(validBudget('')).toBe(true);
    expect(validBudget('1000')).toBe(true);
    expect(validBudget('0')).toBe(false);
    expect(validBudget('1.5')).toBe(false);
  });
});

function Where() {
  return <div data-testid="where">{useLocation().pathname}</div>;
}

function respond(routes: Record<string, unknown>) {
  api.get.mockImplementation(async (path: string) => {
    if (path in routes) return routes[path];
    if (path === '/team/v1/me') return { id: 'u1', username: 'alice', display_name: 'Alice' };
    if (path === '/team/v1/spaces/s1/members') return [{ user_id: 'u1', role: 'member', username: 'alice', display_name: 'Alice' }];
    if (path === '/team/v1/spaces/s1/employees?include_archived=true') return [{ id: 'e1', name: 'Eve', avatar: '', owner_id: 'u1', archived_at: null }];
    if (path.startsWith('/team/v1/spaces/s1/') || path.endsWith('/runs') || path.includes('/messages?')) return [];
    throw new Error(`unexpected ${path}`);
  });
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/team/:spaceId/goals" element={<SpaceCatalogProvider><GoalsPage /></SpaceCatalogProvider>} />
        <Route path="/team/:spaceId/goals/:goalId" element={<SpaceCatalogProvider><GoalDetailPage /></SpaceCatalogProvider>} />
        <Route path="*" element={null} />
      </Routes>
      <Where />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  teamQueryClient.clear();
  Element.prototype.scrollIntoView ??= () => {};
  for (const fn of Object.values(api)) fn.mockReset();
});
afterEach(cleanup);

describe('GoalsPage', () => {
  it('lists paused goals under paused with no per-row tag, the rest by status, with owner, latest evaluation and due date; row opens detail', async () => {
    respond({
      '/team/v1/spaces/s1/goals': [
        goal({ id: 'g1', title: 'Coverage', status: 'running', paused: true, evaluated: { met: 1, total: 2 }, due_date: '2026-12-01' }),
        goal({ id: 'g2', title: 'Done one', status: 'achieved' }),
      ],
    });
    renderAt('/team/s1/goals');
    const active = await screen.findByRole('region', { name: 'group.paused' });
    expect(screen.queryByRole('region', { name: 'status.running' })).toBeNull();
    expect(within(active).getByText('Coverage')).toBeTruthy();
    expect(within(active).queryByTestId('goal-paused-tag')).toBeNull();
    expect(within(active).getByText('1/2')).toBeTruthy();
    expect(within(active).getByText('2026-12-01')).toBeTruthy();
    expect(within(active).getByText('Eve')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'status.achieved' })).getByText('Done one')).toBeTruthy();
    fireEvent.click(within(active).getByText('Coverage'));
    expect(screen.getByTestId('where').textContent).toBe('/team/s1/goals/g1');
  });

  it('draws a skeleton on first load instead of the empty state, then the empty state once loaded and truly empty', async () => {
    let release: (v: unknown) => void = () => {};
    respond({ '/team/v1/spaces/s1/goals': new Promise((r) => (release = r)) });
    const { container } = renderAt('/team/s1/goals');
    await waitFor(() => expect(container.querySelectorAll('[data-skeleton]').length).toBeGreaterThan(0));
    expect(screen.queryByText('page.empty')).toBeNull();
    await act(async () => release([]));
    await screen.findByText('page.empty');
    expect(container.querySelector('[data-skeleton]')).toBeNull();
  });

  it('目标页报错按错误码取中文，服务端英文原文不露出来；码不认识时给通用一句', async () => {
    respond({ '/team/v1/spaces/s1/goals': [] });
    api.post.mockRejectedValueOnce(new TeamApiError('the proposer cannot assign work to this owner', 'team_invoke_forbidden', 403));
    renderAt('/team/s1/goals');
    await screen.findByText('page.empty');
    fireEvent.click(screen.getByRole('button', { name: /page.new/ }));
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'Ship A' } });
    fireEvent.click(screen.getByRole('button', { name: 'field.owner' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Eve' }));
    fireEvent.change(within(screen.getByRole('region', { name: 'section.doneTitle' })).getByLabelText('section.done_when'), {
      target: { value: 'npm run build exits 0' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'action.create' }));
    expect(await screen.findByText('error.team_invoke_forbidden')).toBeTruthy();
    expect(screen.queryByText(/proposer cannot assign/)).toBeNull();
    api.post.mockRejectedValueOnce(new TeamApiError('some English the server invented', 'team_goal_brand_new', 409));
    fireEvent.click(screen.getByRole('button', { name: 'action.create' }));
    expect(await screen.findByText('error.generic')).toBeTruthy();
    expect(screen.queryByText(/invented/)).toBeNull();
  });

  it('目标列表加载失败也按错误码给中文，不显示服务端英文原文', async () => {
    api.get.mockImplementation(async () => {
      throw new TeamApiError('only the proposer can see this goal list in English', 'team_goal_forbidden', 403);
    });
    renderAt('/team/s1/goals');
    // 查询默认重试一次（retry: 1），等它失败完再看文案
    expect(await screen.findByText('error.team_goal_forbidden', undefined, { timeout: 4000 })).toBeTruthy();
    expect(screen.queryByText(/English/)).toBeNull();
  });

  it('creates a goal from its five sections; objective, done conditions and owner are required, the budget defaults to no limit', async () => {
    respond({ '/team/v1/spaces/s1/goals': [] });
    api.post.mockResolvedValue(goal({ id: 'g9' }));
    renderAt('/team/s1/goals');
    await screen.findByText('page.empty');
    fireEvent.click(screen.getByRole('button', { name: /page.new/ }));
    fireEvent.change(screen.getByLabelText('field.title'), { target: { value: 'Ship A' } });
    fireEvent.click(screen.getByRole('button', { name: 'field.owner' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Eve' }));
    const create = screen.getByRole('button', { name: 'action.create' });
    expect((create as HTMLButtonElement).disabled).toBe(true); // 达成条件必填
    // 达成条件只有标题和一个输入框：怎么写在灰字里，说明和判不了的反例收在 ⓘ 提示里、不常显
    const done = screen.getByRole('region', { name: 'section.doneTitle' });
    expect((within(done).getByLabelText('section.done_when') as HTMLTextAreaElement).placeholder).toBe('section.done_whenPlaceholder');
    expect(within(done).getByRole('button', { name: 'section.doneHelp' })).toBeTruthy();
    expect(screen.queryByText('section.done_whenHint')).toBeNull();
    expect(screen.queryByText('section.vagueExample')).toBeNull();
    expect(done.querySelector('[data-example]')).toBeNull();
    fireEvent.change(within(done).getByLabelText('section.done_when'), { target: { value: 'npm run build exits 0' } });
    // 边界默认折叠，点开才有三段
    expect(screen.queryByLabelText('section.constraints')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /section\.boundsTitle/ }));
    fireEvent.change(screen.getByLabelText('section.constraints'), { target: { value: ' no bulk scripts ' } });
    fireEvent.change(screen.getByLabelText('section.stop_if'), { target: { value: 'a schema change' } });
    expect(screen.queryByLabelText('field.stallThreshold')).toBeNull();
    // 额度在底部属性行，默认留空 = 不限；填了就得是正整数
    const budget = screen.getByLabelText('field.tokenBudget') as HTMLInputElement;
    expect([budget.value, budget.placeholder]).toEqual(['', 'budget.unlimited']);
    expect((create as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(budget, { target: { value: '0' } });
    expect((create as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(budget, { target: { value: '1000' } });
    expect((create as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(create);
    await waitFor(() => expect(api.post).toHaveBeenCalled());
    const [url, body] = api.post.mock.calls[0];
    expect(url).toBe('/team/v1/spaces/s1/goals');
    expect(body).toEqual({
      title: 'Ship A', description: '', scope: '', constraints: 'no bulk scripts', done_when: 'npm run build exits 0',
      stop_if: 'a schema change', owner_type: 'employee', owner_id: 'e1', due_date: null, token_budget: 1000,
    });
    for (const retired of ['checks', 'key_results', 'review_interval_seconds']) expect(body).not.toHaveProperty(retired);
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/team/s1/goals/g9'));
  });
});

describe('GoalDetailPage', () => {
  const detail = (over: Partial<GoalDetail> = {}) => ({
    ...goal(over),
    evaluation: {
      verdict: 'not_met' as const, summary: 'build still fails', iteration: 6, run_id: 'r6', at: '2026-10-05T00:00:00Z',
      items: [
        { condition: 'npm run build exits 0', met: false, evidence: 'exit 1: missing component' },
        { condition: 'no bulk conversion scripts', met: true, evidence: 'no scripts in the diff' },
      ],
    },
    iterations: [
      iteration({ id: 'it7', seq: 7, progress: true, submission: 'all done' }),
      iteration({ id: 'it6', seq: 6, role: 'restart', ladder_level: 1, progress: false, passed: 1, total: 2,
        verdict: { verdict: 'not_met', items: [], summary: 'build still fails' } }),
      iteration({ id: 'it5', seq: 5, phase: 'abandoned', progress: null, passed: null, total: null }),
      iteration({ id: 'it4', seq: 4 }),
      iteration({ id: 'it3', seq: 3 }),
      iteration({ id: 'it2', seq: 2 }),
      iteration({ id: 'it1', seq: 1 }),
    ],
    ledger: {
      milestones: [milestone('m1', null), { ...milestone('m2', 'm1'), status: 'doing' }],
      attempts: [ledgerEntry({ id: 'a1', kind: 'attempt', title: 'Tried A', detail: 'pytest failed', status: 'failed' })],
      facts: [ledgerEntry({ id: 'f1', kind: 'fact', title: 'Uses Postgres', detail: 'connection string in env' })],
    },
    wait: { kind: 'work' as const, iteration: 2, role: 'work' as const, runs: 1 },
    usage: {
      cost_usd: 1.5, run_count: 3, input_tokens: 1000, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0,
      burn_per_day: 2000, budget: { goal_id: 'g1', limit: 10000, used: 3000 },
    },
    merge_requests: [],
    blockers: [],
    issues: [
      { id: 'i1', identifier: 'S-1', title: 'RTL', status: 'in_progress', parent_id: null, creator_type: 'employee', creator_id: 'e1', assignee_type: 'employee', assignee_id: 'e1' },
      { id: 'i2', identifier: 'S-2', title: 'Lint', status: 'todo', parent_id: 'i1', creator_type: 'member', creator_id: 'u1', assignee_type: null, assignee_id: null, created_at: '2026-10-01T00:00:00Z' },
    ],
    updates: [
      { id: 'u1', goal_id: 'g1', kind: 'comment', author_type: 'member', author_id: 'u1', author_name: 'Alice', run_id: null, content: 'round 1 comment', event: '', created_at: '2026-10-02T00:00:00Z' },
      { id: 'u2', goal_id: 'g1', kind: 'system', author_type: 'system', author_id: '', author_name: '', run_id: null, content: '', event: 'verified', created_at: '2026-10-03T00:00:00Z' },
      { id: 'u3', goal_id: 'g1', kind: 'system', author_type: 'member', author_id: 'u1', author_name: 'Alice', run_id: null, content: 'done_when, token_budget', event: 'goal_changed', created_at: '2026-10-04T00:00:00Z' },
    ],
    ...over,
  });

  const goalRun = (id: string, status: string, at: string, tokens: number) => ({
    id, space_id: 's1', employee_id: 'e1', employee_name: 'Eve', kind: 'issue', issue_id: 'i1', status, trigger_source: 'assign',
    trigger_comment_id: null, trigger_summary: null, attempt: 1, failure_reason: null, error: null, cancelled_by_type: null,
    cancelled_by_id: null, cancelled_by_name: '', created_at: at, started_at: at, completed_at: at,
    usage: pricedUsage(tokens, 0, 0.1),
  });

  it('aside: properties, progress jumping to its section, budget & usage with per-run bars opening the run history', async () => {
    const scrolled: string[] = [];
    const spy = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) { scrolled.push(this.id); });
    respond({ '/team/v1/goals/g1': detail({
      due_date: '2099-01-01',
      token_budget: 10000,
      issues: [
        { id: 'i1', identifier: 'S-1', title: 'A', status: 'done', status_category: 'done', parent_id: null, creator_type: 'member', creator_id: 'u1', assignee_type: null, assignee_id: null, created_at: '2026-10-01T00:00:00Z' },
        { id: 'i2', identifier: 'S-2', title: 'B', status: 'todo', status_category: 'unstarted', parent_id: null, creator_type: 'member', creator_id: 'u1', assignee_type: null, assignee_id: null, created_at: '2026-10-01T00:00:00Z' },
        { id: 'i3', identifier: 'S-3', title: 'C', status: 'cancelled', status_category: 'closed', parent_id: null, creator_type: 'member', creator_id: 'u1', assignee_type: null, assignee_id: null, created_at: '2026-10-01T00:00:00Z' },
      ],
    }),
    '/team/v1/goals/g1/runs': [
      goalRun('r2', 'failed', '2026-10-02T00:00:00Z', 500),
      goalRun('r1', 'completed', '2026-10-01T00:00:00Z', 2500),
    ] });
    renderAt('/team/s1/goals/g1');
    const props = await screen.findByRole('region', { name: 'detail.properties' });
    expect(within(props).getByText('detail.dueIn')).toBeTruthy();
    const progress = screen.getByRole('region', { name: 'detail.progress' });
    fireEvent.click(within(progress).getByRole('button', { name: 'evaluation.progress' }));
    fireEvent.click(within(progress).getByRole('button', { name: 'detail.issueProgress' }));
    expect(scrolled).toEqual(['goal-done-when', 'goal-issues']);
    const usage = screen.getByRole('region', { name: 'detail.budgetUsage' });
    expect(within(usage).getByText('detail.budget')).toBeTruthy();
    // 设了上限：已用写在上限那行，不再单列；运行次数 · 费用 · 近 24 小时合成一行
    expect(within(usage).queryByText('detail.used')).toBeNull();
    expect(usage.querySelector('[data-goal-usage-summary]')?.textContent).toBe('detail.usageSummary · detail.burn 2.0k');
    // 每次运行一根柱（旧的在左），失败的标出来；点开「运行记录」，「累计」里有额度上限虚线
    const bars = await waitFor(() => {
      const found = [...usage.querySelectorAll('[data-run-cost-bars] [data-bar-status]')];
      expect(found).toHaveLength(2);
      return found;
    });
    expect(bars.map((b) => b.getAttribute('data-bar-status'))).toEqual(['completed', 'failed']);
    fireEvent.click(usage.querySelector('[data-run-cost-bars]')!);
    const dialog = await screen.findByRole('dialog');
    expect(dialog.querySelector('[data-stat="tokens"]')?.textContent).toContain('budgetLimit');
    fireEvent.click(within(dialog).getByText('viewCumulative'));
    expect(dialog.querySelector('[data-budget-line]')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'history.cost' }));
    expect(dialog.querySelector('[data-budget-line]')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'history.tokens' }));
    expect(dialog.querySelector('[data-budget-line]')).toBeTruthy();
    // 标签不再带「（tokens）」折成两行
    expect(within(usage).queryByText('field.tokenBudget')).toBeNull();
    spy.mockRestore();
  });

  it('orders the page by what a person needs: status line, the folded terms, done conditions, issues, timeline, then the work record', async () => {
    respond({ '/team/v1/goals/g1': detail() });
    renderAt('/team/s1/goals/g1');

    const done = await screen.findByTestId('goal-evaluation');
    const status = screen.getByTestId('goal-wait');
    const issues = screen.getByRole('list', { name: 'detail.issues' });
    const timeline = screen.getByRole('list', { name: 'timeline.title' });
    const terms = screen.getByRole('region', { name: 'section.title' });
    const work = screen.getByRole('region', { name: 'work.title' });
    const order = [status, terms, done, issues, timeline, work];
    for (let i = 1; i < order.length; i += 1) {
      expect(order[i - 1].compareDocumentPosition(order[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }

    // 标题下一行：状态、在干什么；右栏不再重复状态和换路阶梯
    expect(status.textContent).toContain('status.running');
    expect(status.textContent).toContain('wait.work:2');
    expect(screen.queryByText('field.status')).toBeNull();
    expect(screen.queryByText('field.ladder')).toBeNull();
    expect(screen.queryByText('field.stallThreshold')).toBeNull();
    expect(screen.queryByLabelText('field.stallThreshold')).toBeNull();
    expect(screen.getAllByText('detail.usageTokens').length).toBeGreaterThan(0);

    // 没有待定决策（ADR-0041）：只有暂停横幅会问人
    expect(screen.queryByRole('region', { name: 'ledger.decisions' })).toBeNull();

    // 达成条件合着最近一次评估：标题行写哪一轮评估，满足几条是胶囊；结论和总结不在这里重复（状态行、进展那一轮里有）；证据点开看
    expect(done.textContent).toContain('section.done_when');
    expect(done.textContent).toContain('1 / 2');
    expect(done.querySelector('header [data-verdict="not_met"]')?.textContent).toMatch(/^evaluation\.when:/);
    expect(done.textContent).not.toContain('build still fails');
    expect(done.querySelectorAll('[data-met="false"]').length).toBe(1);
    expect(within(done).queryByText('exit 1: missing component')).toBeNull();
    fireEvent.click(within(done).getAllByRole('button', { name: /evaluation\.evidence/ })[0]); // 整行可点
    expect(within(done).getByText('exit 1: missing component')).toBeTruthy();

    // 目标约定折叠：标题后不写摘要，点开才有内容，达成条件不在这里重复
    const termsToggle = within(terms).getByRole('button', { expanded: false });
    expect(termsToggle.textContent).toBe('section.title');
    expect(within(terms).queryByText('web/**')).toBeNull();
    fireEvent.click(termsToggle);
    expect(within(terms).getByText('web/**')).toBeTruthy();
    expect(within(terms).getByText('no bulk conversion scripts')).toBeTruthy();
    expect(terms.querySelector('[data-goal-section="done_when"]')).toBeNull();

    // 工作记录折叠：只有账本（里程碑、尝试、已知事实），每一轮在「进展」里
    const workToggle = within(work).getByRole('button', { expanded: false });
    expect(workToggle.textContent).toContain('ledger.milestones 2');
    expect(workToggle.textContent).not.toContain('work.rounds');
    expect(within(work).queryByText('m1')).toBeNull();
    fireEvent.click(workToggle);
    expect(within(work).getByText('m1')).toBeTruthy();
    expect(within(work).getByText('milestone.doing')).toBeTruthy();
    expect(within(work).getByText('Tried A')).toBeTruthy();
    expect(within(work).getByText('attempt.failed')).toBeTruthy();
    expect(within(work).getByText('Uses Postgres')).toBeTruthy();
    expect(within(work).queryByText(/iteration\.seq/)).toBeNull();

    const rows = within(issues).getAllByRole('button');
    expect(rows.map((r) => r.getAttribute('data-issue-id'))).toEqual(['i1', 'i2']);
    expect(rows[1].style.paddingLeft).toBe('28px'); // 子任务比上一级多缩进 20px
    expect(screen.queryByText('detail.subGoals')).toBeNull();
    expect(screen.queryByRole('region', { name: 'verifier.title' })).toBeNull();

    expect(within(timeline).getByText('round 1 comment')).toBeTruthy();
    expect(within(timeline).getByText('event.verified')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/(?:stalled|kr|plan)\./);

    fireEvent.click(rows[0]);
    expect(screen.getByTestId('where').textContent).toBe('/team/s1/issues/i1');
  });

  it('renders the platform sentences of the timeline from their details; old ones without details keep their text', async () => {
    const sys = { kind: 'system', author_type: 'system', author_id: '', author_name: '', run_id: null } as const;
    respond({ '/team/v1/goals/g1': detail({ updates: [
      { id: 'p1', goal_id: 'g1', ...sys, content: 'Paused by a person. Resume it to go on.', details: { text: 'pause.manual' },
        event: 'paused', created_at: '2026-10-05T00:00:00Z' },
      { id: 'p2', goal_id: 'g1', ...sys, content: 'a → main: the review did not pass, not merged.\nbad',
        details: { text: 'mergeReviewFailed', source_branch: 'a', target_branch: 'main', detail: 'bad' },
        event: 'merge_review_failed', created_at: '2026-10-06T00:00:00Z' },
      { id: 'p3', goal_id: 'g1', ...sys, content: 'Paused: left alone.', details: null, event: 'resumed',
        created_at: '2026-10-07T00:00:00Z' },
    ] }) });
    renderAt('/team/s1/goals/g1');
    expect(await screen.findByText(/platform\.pause\.manual/)).toBeTruthy();
    expect(screen.getByText(/platform\.mergeReviewFailed/)).toBeTruthy();
    expect(document.body.textContent).not.toContain('Paused by a person');
    expect(screen.getByText(/Paused: left alone\./)).toBeTruthy();
  });

  it('lists the done conditions line by line as not evaluated before the first evaluation', async () => {
    respond({ '/team/v1/goals/g1': detail({ evaluation: null, done_when: 'build passes\n\n  lint is clean  ' }) });
    renderAt('/team/s1/goals/g1');
    const done = await screen.findByTestId('goal-evaluation');
    expect(done.textContent).toContain('evaluation.none');
    expect(within(done).getByText('build passes')).toBeTruthy();
    expect(within(done).getByText('lint is clean')).toBeTruthy();
    expect(within(done).getAllByText('evaluation.notEvaluated')).toHaveLength(2);
    expect(done.textContent).not.toContain('evaluation.progress');
  });

  it('lets the proposer change the token budget from the properties, with no contract card', async () => {
    api.patch.mockResolvedValue({});
    respond({ '/team/v1/goals/g1': detail({ token_budget: 10000 }) });
    renderAt('/team/s1/goals/g1');
    const edit = await screen.findByRole('button', { name: 'budget.edit' });
    expect(screen.queryByTestId('goal-contract')).toBeNull();
    expect(screen.queryByLabelText('field.mergePolicy')).toBeNull();
    fireEvent.click(edit);
    fireEvent.change(await screen.findByLabelText('field.tokenBudget'), { target: { value: '50000' } });
    fireEvent.click(screen.getByRole('button', { name: 'budget.save' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/goals/g1', { token_budget: 50000 }));
    // 额度条和 Solo 额度同一根 QuotaBar：已用 3000 / 10000 是 30%
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('30');
  });

  it('shows no limit for a goal without a budget, and clearing the budget sends null', async () => {
    api.patch.mockResolvedValue({});
    respond({ '/team/v1/goals/g1': detail({ token_budget: null }) });
    renderAt('/team/s1/goals/g1');
    const edit = await screen.findByRole('button', { name: 'budget.edit' });
    expect(edit.textContent).toContain('budget.unlimited');
    expect(screen.queryByRole('progressbar')).toBeNull();
    fireEvent.click(edit);
    fireEvent.change(await screen.findByLabelText('field.tokenBudget'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'budget.save' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/goals/g1', { token_budget: null }));
  });

  it('a running goal shows what it is doing and which round, with no ladder tag', async () => {
    respond({ '/team/v1/goals/g1': detail({ ladder_level: 1 }) });
    renderAt('/team/s1/goals/g1');
    const wait = await screen.findByTestId('goal-wait');
    expect(wait.textContent).toContain('status.running');
    expect(wait.textContent).toContain('wait.work:2');
    expect(wait.textContent).not.toContain('ladder');
    expect(screen.queryByTestId('goal-hold-banner')).toBeNull();
  });

  it('a waiting goal reads as paused and its banner says what it waits on, when it looks again, and who must do what', async () => {
    respond({
      '/team/v1/goals/g1': detail({
        situation: 'waiting',
        wait: { kind: 'waiting', issues: ['i1', 'i9'], until: '2026-12-20T00:00:00Z', reason: 'needs repo access', since: '2026-11-12T04:00:00Z' },
        blockers: [{ issue_id: 'i9', identifier: 'S-9', title: 'Env', owner_type: 'member', owner_id: 'u1', ask: 'grant repo', waiting: [] }],
      }),
    });
    renderAt('/team/s1/goals/g1');
    const wait = await screen.findByTestId('goal-wait');
    expect(within(wait).getByTestId('goal-status-paused').textContent).toContain('wait.paused');
    expect(wait.textContent).not.toContain('status.running');
    const banner = screen.getByTestId('goal-hold-banner');
    expect(banner.textContent).toContain('hold.waiting');
    expect(banner.textContent).toContain('needs repo access');
    expect(banner.textContent).toContain('hold.until');
    // 要人做的那个任务只在「要谁做什么」里列一次
    const waitingOn = within(banner).getByTestId('goal-waiting-on');
    expect(waitingOn.textContent).toContain('S-1 RTL');
    expect(waitingOn.textContent).not.toContain('S-9');
    expect(within(banner).getByTestId('goal-blockers').textContent).toContain('grant repo');
    expect(screen.queryByTestId('goal-paused-banner')).toBeNull();
    expect(screen.queryByRole('button', { name: 'action.pause' })).toBeNull();
  });

  it('a stalled goal with blockers reads as paused and its banner lists who must do what and what waits on it', async () => {
    respond({
      '/team/v1/goals/g1': detail({
        situation: 'stalled',
        wait: { kind: 'stalled', since: '2026-11-12T04:00:00Z' },
        blockers: [{ issue_id: 'i9', identifier: 'S-9', title: 'Env', owner_type: 'member', owner_id: 'u1', ask: 'fix stdout_cap', waiting: ['i1', 'i2'] }],
      }),
    });
    renderAt('/team/s1/goals/g1');
    const wait = await screen.findByTestId('goal-wait');
    expect(within(wait).getByTestId('goal-status-paused')).toBeTruthy();
    const banner = screen.getByTestId('goal-hold-banner');
    expect(banner.textContent).toContain('hold.blocked');
    const blockers = within(banner).getByTestId('goal-blockers');
    expect(blockers.textContent).toContain('fix stdout_cap');
    expect(blockers.textContent).toContain('S-9 Env');
    expect(blockers.textContent).toContain('blockers.waiting');
  });

  it('a stalled goal with nothing to ask says the last round moved nothing; replying posts a goal comment', async () => {
    api.post.mockResolvedValue({});
    respond({ '/team/v1/goals/g1': detail({ situation: 'stalled', wait: { kind: 'stalled', since: '2026-11-12T04:00:00Z' } }) });
    renderAt('/team/s1/goals/g1');
    const banner = await screen.findByTestId('goal-hold-banner');
    expect(banner.textContent).toContain('hold.stalled');
    expect(within(banner).queryByTestId('goal-blockers')).toBeNull();
    fireEvent.change(within(banner).getByLabelText('pause.replyPlaceholder'), { target: { value: 'try the staging db' } });
    fireEvent.click(within(banner).getByRole('button', { name: 'pause.reply' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/goals/g1/comments', { content: 'try the staging db' }));
  });

  it('a throttled goal shows when the next iteration starts instead of "starting now"', async () => {
    respond({ '/team/v1/goals/g1': detail({ wait: { kind: 'throttled', until: '2026-11-12T04:57:00Z', limit: 6 } }) });
    renderAt('/team/s1/goals/g1');
    const wait = await screen.findByTestId('goal-wait');
    expect(wait.textContent).toContain('wait.throttled');
    expect(wait.textContent).not.toContain('wait.starting');
  });

  it('a question pause shows the question with one reply box and no continue button; the reply goes to the goal comments', async () => {
    api.post.mockResolvedValue({});
    respond({
      '/team/v1/goals/g1': detail({
        paused: true,
        pause_reason: 'question',
        wait: { kind: 'paused', reason: 'question' },
        pause_detail: { question: 'Which database should the migration target?' },
      } as Partial<GoalDetail>),
    });
    renderAt('/team/s1/goals/g1');
    const banner = await screen.findByTestId('goal-paused-banner');
    expect(banner.textContent).toContain('pause.reason.question');
    expect(banner.textContent).toContain('Which database should the migration target?');
    // 只有一个回复框，页面上没有「继续」
    expect(within(banner).getAllByRole('textbox')).toHaveLength(1);
    expect(within(banner).queryByRole('button', { name: 'pause.resume' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'pause.resume' })).toBeNull();

    fireEvent.change(within(banner).getByRole('textbox'), { target: { value: 'use Postgres' } });
    fireEvent.click(within(banner).getByRole('button', { name: 'pause.reply' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/goals/g1/comments', { content: 'use Postgres' }));
  });

  it('留言框和暂停回复框按回车发送；输入法选词、Shift+Enter 不发', async () => {
    api.post.mockResolvedValue({});
    respond({
      '/team/v1/goals/g1': detail({
        paused: true,
        pause_reason: 'question',
        wait: { kind: 'paused', reason: 'question' },
        pause_detail: { question: 'Which database?' },
      } as Partial<GoalDetail>),
    });
    renderAt('/team/s1/goals/g1');
    const comment = await screen.findByLabelText('timeline.comment');
    fireEvent.change(comment, { target: { value: 'hello' } });
    fireEvent.keyDown(comment, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(comment, { key: 'Enter', shiftKey: true });
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.keyDown(comment, { key: 'Enter' });
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/goals/g1/comments', { content: 'hello' }));

    const reply = within(screen.getByTestId('goal-paused-banner')).getByRole('textbox');
    fireEvent.change(reply, { target: { value: 'use Postgres' } });
    fireEvent.keyDown(reply, { key: 'Enter' });
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/goals/g1/comments', { content: 'use Postgres' }));
  });

  it('额度用完暂停：不给一定会失败的「继续」（调高额度会自动接着跑）；过了截止日改过日期才给「继续」', async () => {
    const paused = (extra: Partial<GoalDetail>) =>
      detail({ paused: true, wait: { kind: 'paused', reason: String(extra.pause_reason) }, ...extra } as Partial<GoalDetail>);
    respond({ '/team/v1/goals/g1': paused({ pause_reason: 'budget', pause_detail: { used: 100, budget: 100 } }) });
    renderAt('/team/s1/goals/g1');
    let banner = await screen.findByTestId('goal-paused-banner');
    expect(within(banner).queryByRole('button', { name: 'pause.resume' })).toBeNull();

    cleanup();
    teamQueryClient.clear();
    respond({ '/team/v1/goals/g1': paused({ pause_reason: 'deadline', due_date: '2026-10-01', pause_detail: { due_date: '2026-10-01' } }) });
    renderAt('/team/s1/goals/g1');
    banner = await screen.findByTestId('goal-paused-banner');
    expect(within(banner).queryByRole('button', { name: 'pause.resume' })).toBeNull();

    cleanup();
    teamQueryClient.clear();
    respond({ '/team/v1/goals/g1': paused({ pause_reason: 'deadline', due_date: '2026-12-31', pause_detail: { due_date: '2026-10-01' } }) });
    renderAt('/team/s1/goals/g1');
    banner = await screen.findByTestId('goal-paused-banner');
    expect(within(banner).getByRole('button', { name: 'pause.resume' })).toBeTruthy();
  });

  it('lets the proposer edit the sections and sends only what changed', async () => {
    api.patch.mockResolvedValue({});
    respond({ '/team/v1/goals/g1': detail() });
    renderAt('/team/s1/goals/g1');
    await screen.findByRole('region', { name: 'section.title' });
    // 编辑在页头，「目标约定」那栏没有自己的按钮
    expect(within(screen.getByRole('region', { name: 'section.title' })).queryByRole('button', { name: 'section.edit' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'action.edit' }));
    // 已经写了改动范围：修改弹窗里的边界默认展开
    expect((await screen.findByRole('button', { name: /section\.boundsTitle/ })).getAttribute('aria-expanded')).toBe('true');
    fireEvent.change(await screen.findByLabelText('section.stop_if'), { target: { value: 'needs a schema change' } });
    fireEvent.click(screen.getByRole('button', { name: 'section.save' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/goals/g1', { stop_if: 'needs a schema change' }));

    cleanup();
    teamQueryClient.clear();
    respond({ '/team/v1/goals/g1': detail({ proposer_id: 'u9' }) });
    renderAt('/team/s1/goals/g1');
    await screen.findByRole('region', { name: 'section.title' });
    expect(screen.queryByRole('button', { name: 'action.edit' })).toBeNull();
  });

  it('header pauses a running goal and has no manual achieve; a manual pause shows Continue in the banner', async () => {
    api.post.mockResolvedValue({});
    respond({ '/team/v1/goals/g1': detail() });
    renderAt('/team/s1/goals/g1');
    fireEvent.click(await screen.findByRole('button', { name: 'action.pause' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/goals/g1/pause', undefined));
    expect(screen.queryByRole('button', { name: 'action.achieve' })).toBeNull();

    cleanup();
    teamQueryClient.clear();
    respond({ '/team/v1/goals/g1': detail({ paused: true, pause_reason: 'manual', wait: { kind: 'paused', reason: 'manual' } }) });
    renderAt('/team/s1/goals/g1');
    const banner = await screen.findByTestId('goal-paused-banner');
    expect(banner.textContent).toContain('pause.reason.manual');
    expect(within(banner).getByRole('button', { name: 'pause.resume' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'action.pause' })).toBeNull();
  });

  it('renders an escalated pause packet with every option and replies with a comment', async () => {
    api.post.mockResolvedValue({});
    respond({
      '/team/v1/goals/g1': detail({
        paused: true,
        pause_reason: 'escalated',
        wait: { kind: 'paused', reason: 'escalated' },
        pause_detail: {
          summary: 'Stuck on the migration',
          tried: 'Two approaches both failed',
          options: ['Rewrite the loader', 'Drop the old table'],
          recommendation: 'Go with the rewrite, it is reversible',
          partial: 'Schema is ready',
        },
      }),
    });
    renderAt('/team/s1/goals/g1');
    const banner = await screen.findByTestId('goal-paused-banner');
    expect(banner.textContent).toContain('pause.reason.escalated');
    expect(within(banner).getByText('Rewrite the loader')).toBeTruthy();
    expect(within(banner).getByText('Drop the old table')).toBeTruthy();
    expect(banner.textContent).toContain('pause.recommendation');
    expect(within(banner).getByText('Go with the rewrite, it is reversible')).toBeTruthy();
    // 现状、试过的、能交付的部分点开看
    expect(within(banner).queryByText('Schema is ready')).toBeNull();
    fireEvent.click(within(banner).getByRole('button', { name: 'pause.background' }));
    expect(within(banner).getByText('Stuck on the migration')).toBeTruthy();
    expect(within(banner).getByText('Two approaches both failed')).toBeTruthy();
    expect(within(banner).getByText('Schema is ready')).toBeTruthy();
    expect(banner.textContent).toContain('pause.partial');
    // 只有一个回复框：没有另一个「继续」输入框
    expect(within(banner).getAllByRole('textbox')).toHaveLength(1);
    expect(within(banner).queryByLabelText('pause.resumeNote')).toBeNull();
    // 横幅在标题和状态行下面
    expect(screen.getByTestId('goal-wait').compareDocumentPosition(banner) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.change(within(banner).getByLabelText('pause.replyPlaceholder'), { target: { value: 'try B' } });
    fireEvent.click(within(banner).getByRole('button', { name: 'pause.reply' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/goals/g1/comments', { content: 'try B' }));
  });

  it('renders comments and system events in the timeline without progress reports', async () => {
    respond({ '/team/v1/goals/g1': detail() });
    renderAt('/team/s1/goals/g1');
    const timeline = await screen.findByRole('list', { name: 'timeline.title' });
    expect(within(timeline).getByText('round 1 comment')).toBeTruthy();
    expect(within(timeline).getByText('event.verified')).toBeTruthy();
    const changed = timeline.querySelectorAll('[data-update-kind="system"]')[1].textContent ?? '';
    expect(changed).toContain('event.goal_changed');
    expect(changed).toContain('changedField.done_when');
    expect(changed).toContain('changedField.token_budget');
    expect(screen.queryByText('timeline.reported')).toBeNull();
  });

  it('merges each round into the timeline by time and folds long entries', async () => {
    const plan = '## Plan\n- step one\n- step two';
    respond({ '/team/v1/goals/g1': detail({
      iterations: [
        iteration({ id: 'it2', seq: 2, role: 'restart', progress: false, tokens: 0, started_at: '2026-10-03T12:00:00Z' }),
        iteration({ id: 'it1', seq: 1, progress: false, passed: 1, total: 2, tokens: 64945, submission: 'all done',
          verdict: { verdict: 'not_met', items: [], summary: 'build still fails' }, started_at: '2026-10-02T12:00:00Z' }),
      ],
      updates: [
        { id: 'u1', goal_id: 'g1', kind: 'system', author_type: 'employee', author_id: 'e1', author_name: '', run_id: null, content: plan, event: 'plan_submitted', created_at: '2026-10-01T00:00:00Z' },
        { id: 'u2', goal_id: 'g1', kind: 'system', author_type: 'employee', author_id: 'e1', author_name: '', run_id: null, content: 'all done', event: 'submitted', created_at: '2026-10-02T13:00:00Z' },
        { id: 'u3', goal_id: 'g1', kind: 'system', author_type: 'system', author_id: '', author_name: '', run_id: null, content: 'build still fails', event: 'evaluation_failed', created_at: '2026-10-02T14:00:00Z' },
        { id: 'u4', goal_id: 'g1', kind: 'system', author_type: 'system', author_id: '', author_name: '', run_id: null, content: 'No progress for 3 iterations', event: 'ladder', created_at: '2026-10-03T11:59:00Z' },
        { id: 'u5', goal_id: 'g1', kind: 'comment', author_type: 'member', author_id: 'u1', author_name: 'Alice', run_id: null, content: 'keep going', event: '', created_at: '2026-10-04T00:00:00Z' },
        { id: 'u6', goal_id: 'g1', kind: 'system', author_type: 'system', author_id: '', author_name: '', run_id: null, content: 'every condition met, '.repeat(6), event: 'achieved', created_at: '2026-10-04T01:00:00Z' },
      ],
    }) });
    renderAt('/team/s1/goals/g1');
    const timeline = await screen.findByRole('list', { name: 'timeline.title' });
    const rows = [...timeline.children].map((li) => li.getAttribute('data-update-kind'));
    // 计划 → 第 1 轮 → 第 2 轮 → 留言；交审计、评估没过、判达成、换路并进那一轮，不单列
    expect(rows).toEqual(['system', 'iteration', 'iteration', 'comment']);
    expect(timeline.textContent).not.toMatch(/event\.(submitted|evaluation_failed|achieved|ladder)/);
    const [planRow, round1, round2] = [...timeline.children] as HTMLElement[];
    // 每一轮写做了什么（交了审计、评估结论、用了多少 token），不标有没有进展（ADR-0046）
    expect(round1.textContent).toContain('iteration.seq:1');
    expect(round1.textContent).toContain('iteration.role.work · iteration.submitted · round.evaluated · round.tokens');
    expect(timeline.textContent).not.toMatch(/iteration\.(noProgress|progress)/);
    expect(round1.textContent).not.toContain('build still fails'); // 结论和审计点开才看
    expect(round2.textContent).toContain('iteration.role.restart');
    // 长内容一行写不下：只露第一行，点整行看全文
    expect(planRow.textContent).toContain('event.plan_submitted · ## Plan');
    expect(within(planRow).queryByText(/step two/)).toBeNull();
    fireEvent.click(within(planRow).getByRole('button', { expanded: false }));
    expect(within(planRow).getByText(/step two/)).toBeTruthy();
    // 点开一轮：运行记录取不到时，评估结论和审计直接写出来
    fireEvent.click(within(round1).getByRole('button', { expanded: false }));
    expect(within(round1).getByText('build still fails')).toBeTruthy();
    expect(within(round1).getByText(/all done/)).toBeTruthy();
  });

  it('the round in progress shows its live runs, a finished round folds them; issues being worked on say so', async () => {
    const run = (id: string, over: Record<string, unknown>) => ({ ...goalRun(id, 'completed', '2026-10-01T00:00:00Z', 10), ...over });
    respond({
      '/team/v1/goals/g1': detail({
        issues: [{ id: 'i1', identifier: 'S-1', title: 'Write tests', status: 'todo', status_category: 'unstarted', parent_id: null, creator_type: 'employee', creator_id: 'e1', assignee_type: null, assignee_id: null, created_at: '2026-10-01T00:00:00Z' }],
        iterations: [
          iteration({ id: 'it2', seq: 2, phase: 'work', run_id: 'lead2', progress: null, started_at: '2026-10-02T00:00:00Z' }),
          iteration({ id: 'it1', seq: 1, run_id: 'lead1', evaluation_run_id: 'ev1', passed: 2, total: 2, started_at: '2026-10-01T00:00:00Z',
            finished_at: '2026-10-01T12:00:00Z', verdict: { verdict: 'not_met', items: [], summary: 'almost' } }),
        ],
        updates: [],
      }),
      '/team/v1/goals/g1/runs': [
        run('t2', { status: 'running', issue_id: 'i1', created_at: '2026-10-02T00:05:00Z', completed_at: null }),
        run('lead2', { status: 'running', kind: 'goal', issue_id: null, created_at: '2026-10-02T00:01:00Z', completed_at: null }),
        run('ev1', { kind: 'goal', issue_id: null, created_at: '2026-10-01T02:00:00Z' }),
        run('t1', { issue_id: 'i1', created_at: '2026-10-01T01:00:00Z' }),
        run('lead1', { kind: 'goal', issue_id: null, created_at: '2026-10-01T00:01:00Z' }),
      ],
    });
    renderAt('/team/s1/goals/g1');
    const timeline = await screen.findByRole('list', { name: 'timeline.title' });
    const [round1, round2] = [...timeline.children] as HTMLElement[];
    // 进行中的轮：负责人和任务的实时运行卡，任务卡前标编号
    await waitFor(() => expect([...round2.querySelectorAll('[data-inline-run]')].map((e) => e.getAttribute('data-inline-run'))).toEqual(['lead2', 't2']));
    expect(round2.textContent).toContain('iteration.role.work · round.running');
    expect(round2.firstElementChild?.querySelector(':scope > button')).toBeNull(); // 进行中的轮一直展开，标题行不可点
    const issues = screen.getByRole('list', { name: 'detail.issues' });
    expect(within(issues).getByText('tree.running')).toBeTruthy();
    // 跑完的轮收成一行，点开是负责人、任务、评估三行
    expect(round1.querySelector('[data-round-run]')).toBeNull();
    fireEvent.click(within(round1).getByRole('button', { expanded: false }));
    expect([...round1.querySelectorAll('[data-round-run]')].map((e) => e.getAttribute('data-round-run'))).toEqual(['leader', 'task', 'evaluation']);
    expect(round1.querySelector('[data-round-run="task"]')?.textContent).toContain('Write tests');
    expect(round1.querySelector('[data-round-run="evaluation"]')?.textContent).toContain('evaluation.verdict.not_met 2 / 2');
    expect(within(round1).getByText(/almost/)).toBeTruthy();
    // 执行记录入口是图标按钮，和任务页同一个
    await waitFor(() => expect(within(round1).getAllByRole('button', { name: 'transcript' })).toHaveLength(3));
    // 任务用评论里的任务引用，点了去那个任务
    fireEvent.click(within(round2).getByRole('link', { name: /S-1/ }));
    expect(screen.getByTestId('where').textContent).toBe('/team/s1/issues/i1');
  });

  it('hides the work record when there is nothing in it', async () => {
    respond({
      '/team/v1/goals/g1': detail({
        ledger: { milestones: [], attempts: [], facts: [] },
        iterations: [],
      }),
    });
    renderAt('/team/s1/goals/g1');
    await screen.findByRole('region', { name: 'section.title' });
    expect(screen.queryByRole('region', { name: 'work.title' })).toBeNull();
  });
});
