// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { teamQueryClient } from '../../query/client';
const { get, patch, del, confirm, confirmThree, flow, cat } = vi.hoisted(() => ({
  get: vi.fn(),
  patch: vi.fn(),
  del: vi.fn(),
  confirm: vi.fn(),
  /** 派给数字员工时的「确认指派」窗：默认点确认 */
  confirmThree: vi.fn(),
  // 测试里可以换成别的工作流（默认是没取到工作流）
  flow: { current: null as null | Record<string, unknown> },
  cat: { members: [] as unknown[], employees: [] as unknown[] },
}));

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { get, patch, del, post: vi.fn() } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useOptionalConfirmDialog: () => ({ confirm, confirmThree }) }));
vi.mock('../../workflows/useIssueStatuses', () => ({
  useIssueStatuses: () => flow.current ?? { loaded: true, statuses: [], workflow: null, handlerLabel: () => '', isAllowed: () => true },
}));

const STATUSES = [
  { id: '1', key: 'todo', name: 'Todo', category: 'unstarted', color: '#999', position: 1, is_system: true, archived_at: null },
  { id: '2', key: 'done', name: 'Done', category: 'done', color: '#0a0', position: 2, is_system: true, archived_at: null },
  // 不在 Default 里的命名工作流状态
  { id: '3', key: 'qa', name: 'QA', category: 'started', color: '#f90', position: 3, is_system: false, archived_at: null },
];
vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
    spaceId: 's1',
    statuses: STATUSES,
    labels: [],
    properties: [],
    members: cat.members,
    employees: cat.employees,
    squads: [],
    projects: [],
    // 我是普通成员 u1，这里的任务是我建的，所以能删
    me: { user_id: 'u1', role: 'member', username: 'me', display_name: 'me', avatar: '' },
    loaded: true,
    refresh: () => {},
    status: (k: string) => STATUSES.find((s) => s.key === k),
    actorName: () => '',
    actorAvatar: () => '',
  }),
}));

import { useContextMenu } from '../../components/contextMenu';
import { localDate } from '../../wakeups/model';
import { IssueActionsMenu } from '../IssueActionsMenu';
import { IssueBoardView, IssueRow } from '../IssueViews';
import type { TeamIssue } from '../types';

function issue(over: Partial<TeamIssue> = {}): TeamIssue {
  return {
    id: 'a', space_id: 's1', number: 1, identifier: 'S-1', title: 'old title', description: '', status: 'todo',
    status_category: 'unstarted', status_name: 'Todo', priority: 'none', assignee_type: null, assignee_id: null,
    creator_type: 'member', creator_id: 'u1', parent_id: null, stage: null, project_id: null, position: 1,
    start_date: null, due_date: null, properties: {}, labels: [], revision: 3, last_activity_at: '', created_at: '', updated_at: '',
    ...over,
  };
}

beforeEach(() => {
  teamQueryClient.clear();
  flow.current = null;
  cat.members = [];
  cat.employees = [];
  get.mockReset().mockResolvedValue([]);
  patch.mockReset().mockResolvedValue({});
  del.mockReset().mockResolvedValue({});
  confirm.mockReset().mockResolvedValue(true);
  confirmThree.mockReset().mockResolvedValue('confirm');
});
afterEach(cleanup);

const rightClick = (el: Element) => fireEvent.contextMenu(el, { clientX: 20, clientY: 20 });

describe('issue context menu', () => {
  it('right-clicking a list row offers the issue actions and changes priority', async () => {
    render(<IssueRow issue={issue()} onOpen={() => {}} />);
    rightClick(document.querySelector('[data-issue-id="a"]')!);
    const menu = await screen.findByTestId('team-context-menu');
    // 隐形锚点要拿到 Radix 给触发器的属性（含 ref），不然菜单量不到位置、停在窗口外
    expect(document.querySelector('span.fixed.size-px[data-state="open"]')).not.toBeNull();
    for (const label of ['menu.rename', 'field.status', 'field.priority', 'field.assignee', 'field.startDate', 'field.dueDate', 'detail.pin', 'menu.relations', 'detail.delete'])
      expect(menu.textContent).toContain(label);
    fireEvent.click(screen.getByText('field.priority'));
    fireEvent.click(await screen.findByText('priority.high'));
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/team/v1/issues/a', { priority: 'high' }));
  });

  it('right-clicking a board card renames the issue', async () => {
    render(<IssueBoardView issues={[issue()]} onOpen={() => {}} onMove={() => {}} reorderable={false} />);
    rightClick(document.querySelector('[data-issue-id="a"]')!);
    fireEvent.click(await screen.findByText('menu.rename'));
    const input = await screen.findByRole('textbox', { name: 'field.title' });
    fireEvent.change(input, { target: { value: 'new title' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/team/v1/issues/a', { title: 'new title', expected_revision: 3 }));
  });

  it('sets a due date, moves status, removes the parent and deletes after confirming', async () => {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    render(<IssueRow issue={issue({ parent_id: 'p1' })} onOpen={() => {}} />);
    const row = document.querySelector('[data-issue-id="a"]')!;

    rightClick(row);
    fireEvent.click(await screen.findByText('field.dueDate'));
    fireEvent.click(await screen.findByText('menu.tomorrow'));
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/team/v1/issues/a', { due_date: localDate(tomorrow) }));

    rightClick(row);
    fireEvent.click(await screen.findByText('field.status'));
    fireEvent.click(await screen.findByText('statusName.done'));
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/team/v1/issues/a', { status: 'done' }));

    rightClick(row);
    fireEvent.click(await screen.findByText('menu.relations'));
    fireEvent.click(await screen.findByText('menu.removeParent'));
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/team/v1/issues/a', { parent_id: null }));

    rightClick(row);
    fireEvent.click(await screen.findByText('detail.delete'));
    await waitFor(() => expect(del).toHaveBeenCalledWith('/team/v1/issues/a'));
  });
});

describe('issue menu: statuses, sub-issue and assignee (Multica #9389 #9450 #9752)', () => {
  // Default 工作流只有 todo、done 两步，没有 qa
  const defaultFlow = (over: Record<string, unknown> = {}) => ({
    loaded: true,
    workflow: { id: 'w0', name: 'Default', is_default: true, steps: [] },
    project: null,
    statuses: [STATUSES[0], STATUSES[1]],
    handlerLabel: () => '',
    isAllowed: () => true,
    ...over,
  });

  it('a task outside any project lists only the Default steps, with the list narrowed in the header', async () => {
    flow.current = defaultFlow();
    render(<IssueRow issue={issue()} onOpen={() => {}} />);
    rightClick(document.querySelector('[data-issue-id="a"]')!);
    fireEvent.click(await screen.findByText('field.status'));
    expect(await screen.findByText('picker.headerNoProject')).toBeTruthy();
    expect(screen.getByText('statusName.todo')).toBeTruthy();
    expect(screen.getByText('statusName.done')).toBeTruthy();
    expect(screen.queryByText('QA')).toBeNull();
  });

  it('keeps the task current status listed and checked when Default leaves it out', async () => {
    flow.current = defaultFlow();
    render(<IssueRow issue={issue({ status: 'qa', status_name: 'QA', status_category: 'started' })} onOpen={() => {}} />);
    rightClick(document.querySelector('[data-issue-id="a"]')!);
    fireEvent.click(await screen.findByText('field.status'));
    const qa = await screen.findByText('QA');
    expect(qa.closest('[role="menuitem"]')?.querySelector('svg.lucide-check, .lucide-check')).not.toBeNull();
  });

  it('offers create sub-issue at the top level of the menu, not under Relations', async () => {
    render(<IssueRow issue={issue()} onOpen={() => {}} />);
    rightClick(document.querySelector('[data-issue-id="a"]')!);
    expect(await screen.findByText('menu.createSubIssue')).toBeTruthy();
    expect(screen.queryByText('menu.relations')).not.toBeNull();
  });

  it('opens Assignee as a submenu with a search box and changes the assignee on pick', async () => {
    cat.members = [{ user_id: 'u2', display_name: 'Bob', username: 'bob', avatar: '' }];
    cat.employees = [{ id: 'e1', name: 'acc-zhangsan', archived_at: null, can_invoke: true }];
    render(<IssueRow issue={issue()} onOpen={() => {}} />);
    rightClick(document.querySelector('[data-issue-id="a"]')!);
    fireEvent.click(await screen.findByText('field.assignee'));
    const search = await screen.findByPlaceholderText('picker.search');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('acc-zhangsan')).toBeTruthy();
    fireEvent.change(search, { target: { value: 'bob' } });
    expect(screen.queryByText('acc-zhangsan')).toBeNull();
    fireEvent.click(screen.getByText('Bob'));
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/team/v1/issues/a', { assignee_type: 'member', assignee_id: 'u2' }));
  });
});

function Probe() {
  const ctx = useContextMenu();
  return (
    <div data-testid="area" onContextMenu={ctx.onContextMenu}>
      <input aria-label="field" />
      <span>text</span>
      {ctx.menu(<span>item</span>)}
    </div>
  );
}

describe('useContextMenu', () => {
  it('opens at the pointer, but leaves inputs to the system menu', async () => {
    render(<Probe />);
    expect(fireEvent.contextMenu(screen.getByRole('textbox', { name: 'field' }))).toBe(true);
    expect(screen.queryByTestId('team-context-menu')).toBeNull();
    expect(fireEvent.contextMenu(screen.getByText('text'))).toBe(false);
    expect((await screen.findByTestId('team-context-menu')).textContent).toBe('item');
  });
});

describe('issue menu: desktop acceptance cases moved here', () => {
  it('the assignee submenu opened with the mouse leaves focus alone', async () => {
    render(<IssueRow issue={issue()} onOpen={() => {}} />);
    rightClick(document.querySelector('[data-issue-id="a"]')!);
    fireEvent.click(await screen.findByText('field.assignee'));
    const search = (await screen.findByPlaceholderText('picker.search')) as HTMLInputElement;
    expect(document.activeElement).not.toBe(search);
  });

  it('create sub-issue sits at the top of the menu and opens the new-task dialog with this task as the parent', async () => {
    get.mockImplementation(async (path: string) => (path.includes('/issues') ? { issues: [issue()] } : []));
    render(<MemoryRouter><IssueRow issue={issue()} onOpen={() => {}} /></MemoryRouter>);
    rightClick(document.querySelector('[data-issue-id="a"]')!);
    fireEvent.click(await screen.findByText('menu.createSubIssue'));
    const dialog = await screen.findByRole('dialog');
    // 父任务那一格：按钮的无障碍名是「父任务」字段名，编号在它里面
    await waitFor(() => expect(within(dialog).getByLabelText('field.parent').textContent).toContain('S-1'));
  });

  it('assigns to a digital employee after the assign confirm, and 无负责人 clears it', async () => {
    cat.employees = [{ id: 'e1', name: 'acc-zhangsan', archived_at: null, can_invoke: true }];
    render(<IssueRow issue={issue()} onOpen={() => {}} />);
    rightClick(document.querySelector('[data-issue-id="a"]')!);
    fireEvent.click(await screen.findByText('field.assignee'));
    const search = (await screen.findByPlaceholderText('picker.search')) as HTMLInputElement;
    fireEvent.change(search, { target: { value: 'acc-zhangsan' } });
    fireEvent.click(screen.getByText('acc-zhangsan'));
    await waitFor(() => expect(confirmThree).toHaveBeenCalledWith(expect.objectContaining({ title: 'runConfirm.titleAssign' })));
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/team/v1/issues/a', { assignee_type: 'employee', assignee_id: 'e1' }));

    rightClick(document.querySelector('[data-issue-id="a"]')!);
    fireEvent.click(await screen.findByText('field.assignee'));
    fireEvent.click(await screen.findByText('assignee.none'));
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/team/v1/issues/a', { assignee_type: null, assignee_id: null }));
  });
});

describe('issue detail 「…」 menu', () => {
  it('is the same task menu as the right-click one, and relations ▸ set parent writes the picked task as the parent', async () => {
    get.mockImplementation(async (path: string) => (path.includes('/issues') ? { issues: [issue({ id: 'p1', identifier: 'S-2', title: 'Parent' })] } : []));
    render(
      <MemoryRouter>
        <IssueActionsMenu issue={issue()} trigger={<button type="button" aria-label="more">more</button>} />
      </MemoryRouter>,
    );
    fireEvent.pointerDown(screen.getByRole('button', { name: 'more' }), { button: 0, ctrlKey: false });
    for (const label of ['menu.rename', 'field.status', 'field.priority', 'field.assignee', 'field.startDate', 'field.dueDate', 'menu.createSubIssue', 'menu.relations', 'detail.delete'])
      expect(await screen.findByText(label)).toBeTruthy();
    fireEvent.click(screen.getByText('menu.relations'));
    fireEvent.click(await screen.findByText('menu.setParent'));
    const search = await screen.findByRole('textbox', { name: 'relations.search' });
    fireEvent.change(search, { target: { value: 'S-2' } });
    fireEvent.click(await screen.findByRole('option', { name: /S-2/ }));
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/team/v1/issues/a', { parent_id: 'p1' }));
  });
});
