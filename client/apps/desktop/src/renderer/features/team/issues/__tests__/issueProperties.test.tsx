// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';

import { teamQueryClient } from '../../query/client';
import { simulateMenuExitAnimation } from '@/components/ui/__tests__/menuExitAnimation';
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({
    spaceId: 's1',
    statuses: [],
    labels: [],
    properties: [
      {
        id: 'p1',
        space_id: 's1',
        name: 'Note',
        type: 'text',
        description: '',
        config: {},
        position: 1,
        archived_at: null,
      },
    ],
    members: [],
    employees: [],
    squads: [],
    projects: [],
    loaded: true,
    me: null,
    refresh: () => {},
    status: () => undefined,
    actorName: () => '',
  }),
}));
// 这些行不是本测试关心的，换成占位
vi.mock('../../workflows/IssueFlowCard', () => ({ IssueFlowCard: () => null }));
vi.mock('../../goals/GoalBits', () => ({ GoalPicker: () => <button>goal-picker</button> }));
vi.mock('../detail/BlockedOn', () => ({ BlockedOnField: () => null }));
vi.mock('../detail/DuplicatesSection', () => ({ MarkDuplicateDialog: () => null }));
vi.mock('../detail/ExecutionLog', () => ({ LatestRunChip: () => null }));
vi.mock('../pickers', async (orig) => ({
  ...((await orig()) as object),
  StatusPicker: () => <button>status-picker</button>,
  AssigneePicker: () => <button>assignee-picker</button>,
  ProjectPicker: () => <button>project-picker</button>,
}));

import { IssueProperties, ParentSection } from '../detail/IssueProperties';
import type { TeamIssue } from '../types';

afterEach(cleanup);

const issue = (over: Partial<TeamIssue> = {}): TeamIssue =>
  ({
    id: 'i1',
    space_id: 's1',
    identifier: 'ACM-1',
    status: 'todo',
    priority: 'none',
    assignee_type: null,
    assignee_id: null,
    project_id: null,
    parent_id: null,
    stage: null,
    start_date: null,
    due_date: null,
    labels: [],
    properties: {},
    goal: null,
    ...over,
  }) as unknown as TeamIssue;

function mount(i: TeamIssue, onChange = vi.fn()) {
  const view = (x: TeamIssue) => (
    <MemoryRouter>
      <IssueProperties issue={x} onChange={onChange} />
    </MemoryRouter>
  );
  const r = render(view(i));
  return { ...r, update: (x: TeamIssue) => r.rerender(view(x)) };
}

const menuNames = () => screen.getAllByRole('menuitem').map((m) => m.textContent);
async function openAddField() {
  fireEvent.pointerDown(screen.getByRole('button', { name: 'detail.addField' }), {
    button: 0,
    ctrlKey: false,
  });
  await screen.findAllByRole('menuitem');
}

beforeEach(() => {
  teamQueryClient.clear();
});

describe('IssueProperties progressive disclosure', () => {
  it('an empty issue shows only the core rows; everything optional is under 添加字段', async () => {
    mount(issue());
    expect(screen.getByText('field.status')).toBeTruthy();
    expect(screen.getByText('field.assignee')).toBeTruthy();
    expect(screen.getByText('field.project')).toBeTruthy();
    expect(screen.getByText('field.goal')).toBeTruthy();
    for (const k of ['priority', 'startDate', 'dueDate', 'labels']) {
      expect(screen.queryByText(`field.${k}`)).toBeNull();
    }
    expect(screen.queryByText('Note')).toBeNull();
    await openAddField();
    // 没有父任务就没有「阶段」
    expect(menuNames()).toEqual([
      'field.priority',
      'field.startDate',
      'field.dueDate',
      'field.labels',
      'Note',
    ]);
  });

  it('fields that already have a value are shown and are not offered again; a sub-issue can add 阶段', async () => {
    mount(issue({ due_date: '2026-11-01', priority: 'high', parent_id: 'p0' }));
    expect(screen.getByText('field.dueDate')).toBeTruthy();
    expect(screen.getByText('field.priority')).toBeTruthy();
    await openAddField();
    expect(menuNames()).toEqual(['field.stage', 'field.startDate', 'field.labels', 'Note']);
  });

  it('picking a field adds its row and opens its editor right away', async () => {
    const animate = simulateMenuExitAnimation();
    mount(issue());
    await openAddField();
    const menu = screen.getByRole('menu');
    animate(menu, 'start');
    fireEvent.click(screen.getByRole('menuitem', { name: 'field.dueDate' }));
    expect(menu.isConnected).toBe(true);
    expect(document.querySelector('[data-date-picker]')).toBeNull();
    animate(menu, 'end');
    await waitFor(() => expect(screen.getByText('field.dueDate')).toBeTruthy());
    // 日历已经弹出来了（不用再点一次）
    await waitFor(() => expect(document.querySelector('[data-date-picker]')).toBeTruthy());
  });

  it('a row stays after its value is cleared, and goes away when another issue is opened', () => {
    const { update } = mount(issue({ due_date: '2026-11-01' }));
    expect(screen.getByText('field.dueDate')).toBeTruthy();
    update(issue({ due_date: null }));
    expect(screen.getByText('field.dueDate')).toBeTruthy();
    update(issue({ id: 'i2', due_date: null }));
    expect(screen.queryByText('field.dueDate')).toBeNull();
  });

  it('a value set elsewhere (e.g. by the agent) makes its row appear', () => {
    const { update } = mount(issue());
    expect(screen.queryByText('Note')).toBeNull();
    update(issue({ properties: { p1: 'hello' } }));
    expect(screen.getByText('Note')).toBeTruthy();
  });

  it('the 属性 header folds and unfolds the rows', () => {
    mount(issue());
    const head = screen.getByRole('button', { name: 'detail.properties' });
    fireEvent.click(head);
    expect(screen.queryByText('field.status')).toBeNull();
    expect(head.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(head);
    expect(screen.getByText('field.status')).toBeTruthy();
  });
});

describe('ParentSection', () => {
  it('shows the parent as its own section and unlinks it with the hover button', () => {
    const onChange = vi.fn();
    const parent = issue({ id: 'p0', identifier: 'ACM-0', title: 'Epic' });
    render(
      <MemoryRouter>
        <ParentSection issue={issue({ parent_id: 'p0' })} parent={parent} onChange={onChange} />
      </MemoryRouter>,
    );
    expect(screen.getByText('ACM-0')).toBeTruthy();
    expect(screen.getByText('Epic')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'menu.removeParent' }));
    expect(onChange).toHaveBeenCalledWith({ parent_id: null });
    // 头可折叠
    fireEvent.click(screen.getByRole('button', { name: 'field.parent' }));
    expect(screen.queryByText('Epic')).toBeNull();
  });

  it('renders nothing without a parent', () => {
    const { container } = render(
      <MemoryRouter>
        <ParentSection issue={issue()} parent={null} onChange={vi.fn()} />
      </MemoryRouter>,
    );
    expect(container.textContent).toBe('');
  });
});

describe('IssueProperties editing (desktop acceptance cases moved here)', () => {
  it('core rows only; 添加字段 lists the optional ones; a picked date and a typed custom value are saved', async () => {
    const onChange = vi.fn();
    mount(issue(), onChange);
    for (const core of ['field.status', 'field.assignee', 'field.project', 'field.goal']) expect(screen.getByText(core)).toBeTruthy();
    await openAddField();
    expect(menuNames()).toEqual(['field.priority', 'field.startDate', 'field.dueDate', 'field.labels', 'Note']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'field.dueDate' }));
    await waitFor(() => expect(document.querySelector('[data-date-picker]')).toBeTruthy());
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    fireEvent.click(document.querySelector(`[data-date="${today}"]`) as HTMLElement);
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ due_date: today })));

    await openAddField();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Note' }));
    const note = await screen.findByRole('textbox', { name: 'Note' });
    // 文本属性在失焦时（回车会让它失焦）才提交，所以要先聚焦
    note.focus();
    fireEvent.change(note, { target: { value: '第一条备注' } });
    fireEvent.keyDown(note, { key: 'Enter' });
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ properties: { p1: '第一条备注' } })));
  });

  it('a sub-issue stage: typing 12 and pressing Enter saves once, clearing and blurring saves once more', async () => {
    const onChange = vi.fn();
    const { update } = mount(issue({ parent_id: 'p0' }), onChange);
    await openAddField();
    fireEvent.click(screen.getByRole('menuitem', { name: 'field.stage' }));
    const stage = (await screen.findByRole('spinbutton', { name: 'field.stage' })) as HTMLInputElement;
    fireEvent.change(stage, { target: { value: '12' } });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(stage, { key: 'Enter' });
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ stage: 12 }));
    // 服务端存下了（父级刷新回来的任务），再清空
    update(issue({ parent_id: 'p0', stage: 12 }));
    stage.focus();
    fireEvent.change(stage, { target: { value: '' } });
    stage.blur();
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(2));
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ stage: null }));
  });
});
