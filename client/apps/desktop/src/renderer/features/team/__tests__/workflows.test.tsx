// @vitest-environment jsdom
import { act, cleanup, fireEvent, render as renderComponent, screen, waitFor } from '@testing-library/react';
import { useId, type ReactNode } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { teamQueryClient } from '../query/client';
import { issueWorkflowKeys } from '../query/queries';
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() }));
const space = vi.hoisted(() => ({ role: 'owner', myId: 'u-alice' }));
const toastError = vi.hoisted(() => vi.fn());
/** 组件里 t(key, options) 的调用记录，断言传给文案的参数（mock 的 t 不展开插值） */
const tCalls = vi.hoisted(() => [] as [string, Record<string, unknown> | undefined][]);
/** 每个 DndContext 实例最近一次渲染拿到的 onDragEnd（jsdom 没有拖拽几何，用合成事件驱动） */
const dragEnds = vi.hoisted(() => new Map<string, (e: unknown) => void>());

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => {
      tCalls.push([k, o]);
      return o && 'name' in o ? `${k}:${String(o.name)}` : k === 'editor.cardThen' && o ? `${k}:${String(o.status)}` : k;
    },
    i18n: { language: 'zh-CN' },
  }),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: async () => true }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: toastError } }));
vi.mock('@dnd-kit/core', async (orig) => ({
  ...((await orig()) as object),
  DndContext: ({ children, onDragEnd }: { children: ReactNode; onDragEnd: (e: unknown) => void }) => {
    dragEnds.set(useId(), onDragEnd);
    return <>{children}</>;
  },
}));
vi.mock('../events', () => ({ useTeamEvents: () => {} }));
vi.mock('../nav', async (orig) => ({ ...(await orig<typeof import('../nav')>()), useTeamSpaceId: () => 's1' }));
vi.mock('../spaces/useSpace', () => ({
  useSpace: () => ({
    space: { id: 's1', role: space.role },
    members: [{ user_id: 'u-alice', username: 'alice' }, { user_id: 'u-bob', username: 'bob' }],
    myId: space.myId,
    refresh: () => {},
  }),
}));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));

import { TeamApiError } from '../api';
import { IssueCatalogProvider } from '../issues/catalog';
import { ProjectPicker, StatusPicker } from '../issues/pickers';
import { WorkflowsSettings } from '../pages/settings/WorkflowsSettings';
import { nextStatus, type TeamStatus, type Workflow } from '../workflows/model';
import { ProjectWorkflowRow } from '../workflows/ProjectWorkflowRow';
import { ColumnHandoff } from '../workflows/ColumnHandoff';
import { CreateHandoffHint } from '../workflows/CreateHandoffHint';
import { IssueFlowCard } from '../workflows/IssueFlowCard';
import { useIssueStatuses } from '../workflows/useIssueStatuses';
import { WorkflowHandoffConfirm } from '../workflows/WorkflowHandoffConfirm';
import { draftFrom, stepsBody } from '../workflows/WorkflowEditor';

const render = (ui: ReactNode) => renderComponent(ui, { wrapper: Catalog });

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const status = (key: string, category: TeamStatus['category'], is_system = true): TeamStatus => ({
  id: `st-${key}`, key, name: key.toUpperCase(), description: '', category, color: '#6b7280', icon: '', is_system,
  position: 0, archived_at: null,
});
const STATUSES = [
  status('backlog', 'unstarted'), status('todo', 'unstarted'), status('in_progress', 'started'),
  status('in_review', 'started'), status('blocked', 'started'), status('qa', 'started', false), status('done', 'done'),
  status('cancelled', 'closed'),
];
const step = (status_key: string, extra: Partial<Workflow['steps'][number]> = {}) => ({
  status_key, handler: { type: 'none' as const }, instructions: '', ...extra,
});
const DEFAULT: Workflow = {
  id: 'wf-default', space_id: 's1', name: 'Default', description: '', is_default: true, project_ids: ['p2'],
  steps: ['backlog', 'todo', 'in_progress', 'in_review', 'blocked', 'done', 'cancelled'].map((k) => step(k)),
  created_at: '', updated_at: '1',
};
const DELIVERY: Workflow = {
  id: 'wf-1', space_id: 's1', name: 'Delivery', description: '', is_default: false, project_ids: ['p1'],
  steps: [step('todo'), step('in_progress'),
    step('in_review', { handler: { type: 'employee', id: 'e1' }, instructions: 'Review', back_status_key: 'in_progress' }),
    step('done'), step('cancelled')],
  created_at: '', updated_at: '1',
};
const PROJECTS = [
  { id: 'p1', title: 'Chip', lead_type: 'member', lead_id: 'u-bob', workflow_id: 'wf-1' },
  { id: 'p2', title: 'Docs', lead_type: null, lead_id: null, workflow_id: null },
];

function serve() {
  api.get.mockImplementation(async (path: string) => {
    if (path === '/team/v1/spaces/s1/statuses') return STATUSES;
    if (path === '/team/v1/spaces/s1/workflows') return { workflows: [DEFAULT, DELIVERY], total: 2 };
    if (path === '/team/v1/spaces/s1/projects') return PROJECTS;
    if (path === '/team/v1/spaces/s1/projects?archived=true') return [];
    if (path.startsWith('/team/v1/spaces/s1/employees?include_archived=true')) return [{ id: 'e1', name: 'Sentinel' }];
    if (path.startsWith('/team/v1/spaces/s1/squads')) return [{ id: 'squad1', name: 'Response Team' }];
    if (['labels', 'properties', 'assignee-frequency'].some((kind) => path === `/team/v1/spaces/s1/${kind}`)) return [];
    if (path === '/team/v1/spaces/s1/members') return [{ user_id: 'u-bob', username: 'bob', display_name: 'Bob' }];
    throw new Error(`unexpected ${path}`);
  });
}

function openMenu(name: string) {
  const trigger = screen.getByRole('button', { name });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.keyDown(trigger, { key: 'Enter' });
}

beforeEach(() => {
  teamQueryClient.clear();
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  Element.prototype.scrollIntoView ??= () => {};
  for (const fn of Object.values(api)) fn.mockReset();
  dragEnds.clear();
  toastError.mockClear();
  space.role = 'owner';
  space.myId = 'u-alice';
  serve();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('workflow model', () => {
  it('finds the next column skipping blocked and builds the save body', () => {
    expect(nextStatus([step('todo'), step('in_review'), step('blocked'), step('done')], 'in_review')).toBe('done');
    expect(nextStatus([step('todo', { next_status_key: 'done' }), step('qa'), step('done')], 'todo')).toBe('done');
    const draft = draftFrom(DELIVERY);
    expect(draft.backlog).toBe(false);
    draft.middle.push({ id: 'new:QA', new_name: 'QA', category: 'started' });
    draft.handoffs['todo'] = { handler: { type: 'member', id: 'u-bob' }, instructions: 'dropped', next_status_key: 'done' };
    expect(stepsBody(draft)).toEqual([
      { status_key: 'todo', handler: { type: 'member', id: 'u-bob' }, instructions: '' },
      { status_key: 'in_progress' },
      { status_key: 'in_review', handler: { type: 'employee', id: 'e1' }, instructions: 'Review', back_status_key: 'in_progress' },
      { new_status: { name: 'QA', category: 'started' } },
      { status_key: 'done' },
      { status_key: 'cancelled' },
    ]);
  });
});

describe('WorkflowsSettings', () => {
  it('lists workflows with their step chain and the status library', async () => {
    render(<MemoryRouter initialEntries={['/settings?space=s1&team=workflows']}><WorkflowsSettings /></MemoryRouter>);
    expect(await screen.findByText('Delivery')).toBeTruthy();
    expect(screen.getByText('defaultName')).toBeTruthy();
    expect(screen.getAllByText('· Sentinel').length).toBe(1);
    expect(screen.getByText('statuses.title')).toBeTruthy();
    const library = document.querySelector('#status-library')!;
    expect(library.textContent).toContain('QA');
    expect(library.querySelector('code')).toBeNull();
  });

  it('creates a workflow from a template, creating its new status on save', async () => {
    api.post.mockResolvedValue({ ...DELIVERY, id: 'wf-new' });
    render(<MemoryRouter initialEntries={['/settings?space=s1&team=workflows&workflow=new&template=content']}>
      <WorkflowsSettings />
    </MemoryRouter>);
    await waitFor(() => expect(screen.getAllByText('templates.content.statuses.drafting').length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('button', { name: 'editor.create' }));
    await waitFor(() => expect(api.post).toHaveBeenCalled());
    const [path, body] = api.post.mock.calls[0]!;
    expect(path).toBe('/team/v1/spaces/s1/workflows');
    expect(body.name).toBe('templates.content.name');
    expect(body.steps.map((s: Record<string, unknown>) => s.status_key ?? (s.new_status as { name: string }).name)).toEqual([
      'backlog', 'todo', 'templates.content.statuses.drafting', 'templates.content.statuses.editing',
      'templates.content.statuses.scheduled', 'blocked', 'done', 'cancelled',
    ]);
  });

  it('状态名超 64 字、描述超 256 字不静默截断：照实显示字数，超限给提示并禁用保存', async () => {
    render(<MemoryRouter initialEntries={['/settings?space=s1&team=workflows']}><WorkflowsSettings /></MemoryRouter>);
    fireEvent.click(await screen.findByText('statuses.add'));
    const name = (await screen.findByLabelText('statuses.name')) as HTMLInputElement;
    const description = screen.getByLabelText('statuses.description') as HTMLTextAreaElement;
    const save = screen.getByText('common.save').closest('button') as HTMLButtonElement;
    fireEvent.change(name, { target: { value: 'x'.repeat(65) } });
    expect(name.value).toHaveLength(65);
    expect(name.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByText('65 / 64')).toBeTruthy();
    expect(screen.getByText('statuses.nameTooLong')).toBeTruthy();
    expect(save.disabled).toBe(true);
    fireEvent.change(name, { target: { value: 'x'.repeat(64) } });
    expect(save.disabled).toBe(false);
    fireEvent.change(description, { target: { value: 'd'.repeat(257) } });
    expect(description.value).toHaveLength(257);
    expect(screen.getByText('257 / 256')).toBeTruthy();
    expect(screen.getByText('statuses.descriptionTooLong')).toBeTruthy();
    expect(save.disabled).toBe(true);
    expect(api.post).not.toHaveBeenCalled();
  });

  it('member: a template whose statuses the space lacks cannot be saved, and says which ones (照 Multica #9388)', async () => {
    space.role = 'member';
    api.post.mockResolvedValue({ ...DELIVERY, id: 'wf-new' });
    render(<MemoryRouter initialEntries={['/settings?space=s1&team=workflows&workflow=new&template=content']}>
      <WorkflowsSettings />
    </MemoryRouter>);
    await waitFor(() => expect(screen.getAllByText('templates.content.statuses.drafting').length).toBeGreaterThan(0));
    expect(screen.getByRole('alert').textContent).toBe('editor.statusNeedsAdmin');
    const create = screen.getByRole('button', { name: 'editor.create' }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    fireEvent.click(create);
    expect(api.post).not.toHaveBeenCalled();
  });

  it('新建保存成功后先把新工作流写进列表缓存再跳转，重取回来之前编辑器也找得到它', async () => {
    api.post.mockResolvedValue({ ...DELIVERY, id: 'wf-new' });
    render(<MemoryRouter initialEntries={['/settings?space=s1&team=workflows&workflow=new&template=content']}>
      <WorkflowsSettings />
    </MemoryRouter>);
    await waitFor(() => expect(screen.getAllByText('templates.content.statuses.drafting').length).toBeGreaterThan(0));
    // 保存之后的重取一直不回来：缓存里只有 post 写进去的那一份
    api.get.mockImplementation((path: string) => (path === '/team/v1/spaces/s1/workflows' ? new Promise(() => {}) : Promise.resolve([])));
    fireEvent.click(screen.getByRole('button', { name: 'editor.create' }));
    await waitFor(() => expect((teamQueryClient.getQueryData(issueWorkflowKeys.list('s1')) as Workflow[]).some((w) => w.id === 'wf-new')).toBe(true));
  });

  it('a new status is selected right away and takes a handoff before saving (照 Multica #9385)', async () => {
    api.patch.mockResolvedValue(DELIVERY);
    render(
      <IssueCatalogProvider spaceId="s1">
        <MemoryRouter initialEntries={['/settings?space=s1&team=workflows&workflow=wf-1']}><WorkflowsSettings /></MemoryRouter>
      </IssueCatalogProvider>,
    );
    await screen.findByRole('button', { name: /^statusName\.in_progress/ });
    openMenu('editor.addStep');
    fireEvent.click(await screen.findByText('editor.newStatus'));
    fireEvent.change(screen.getByRole('textbox', { name: 'editor.newStatusPlaceholder' }), { target: { value: 'Polish' } });
    fireEvent.click(screen.getByRole('button', { name: 'editor.add' }));
    // 加完直接选中它，右栏就能设交接（不用先保存）
    expect(screen.getByRole('heading', { name: 'Polish' })).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: /handoff.mode.employee/ }));
    fireEvent.click(screen.getByRole('button', { name: 'handoff.pickEmployee' }));
    // 左边 in_review 的卡片上也写着 Sentinel，菜单项是最后挂上的那个
    fireEvent.click((await screen.findAllByText('Sentinel')).at(-1)!);
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalled());
    const steps = api.patch.mock.calls[0]![1].steps as Record<string, unknown>[];
    expect(steps.find((s) => (s.new_status as { name?: string } | undefined)?.name === 'Polish'))
      .toMatchObject({ handler: { type: 'employee', id: 'e1' } });
  });

  it('the default next column counts an unsaved new status, like the server will after saving', async () => {
    render(<MemoryRouter initialEntries={['/settings?space=s1&team=workflows&workflow=wf-1']}><WorkflowsSettings /></MemoryRouter>);
    await screen.findByRole('button', { name: /^statusName\.in_progress/ });
    openMenu('editor.addStep');
    fireEvent.click(await screen.findByText('editor.newStatus'));
    fireEvent.change(screen.getByRole('textbox', { name: 'editor.newStatusPlaceholder' }), { target: { value: 'Polish' } });
    fireEvent.click(screen.getByRole('button', { name: 'editor.add' }));
    // 新列加在 in_review 之后：in_review 交给员工、没指定去向时，卡片写「然后 Polish」，不是「然后 done」
    expect(screen.getByText('· editor.cardThen:Polish')).toBeTruthy();
    expect(screen.queryByText(/editor.cardThen:statusName\.done/)).toBeNull();
  });

  it('asks for a mapping when saving removes a status issues still use', async () => {
    const plan = { required: [{ status_key: 'in_progress', issue_count: 2, suggested_status_key: 'todo' }],
      unchanged: [], total_issues: 2, affected_issues: 2 };
    api.patch
      .mockRejectedValueOnce(new TeamApiError('need mapping', 'workflow_status_mapping_required', 409, { plan }))
      .mockResolvedValueOnce(DELIVERY);
    render(<MemoryRouter initialEntries={['/settings?space=s1&team=workflows&workflow=wf-1']}><WorkflowsSettings /></MemoryRouter>);
    // 内置状态显示中文名（statusName.*），不再是库里的英文名
    fireEvent.click(await screen.findByRole('button', { name: /^statusName\.in_progress/ }));
    fireEvent.click(screen.getByRole('button', { name: 'editor.remove' }));
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));
    const confirm = await screen.findByRole('button', { name: 'mapping.confirmSaveCount' });
    fireEvent.click(confirm);
    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(2));
    expect(api.patch.mock.calls[1]![1].status_mapping).toEqual({ in_progress: 'todo' });
  });

  it('lets plain members create a workflow, but not statuses', async () => {
    space.role = 'member';
    render(<MemoryRouter initialEntries={['/settings?space=s1&team=workflows']}><WorkflowsSettings /></MemoryRouter>);
    await screen.findByText('Delivery');
    expect(screen.getByRole('button', { name: /settings.new/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'statuses.add' })).toBeNull();
  });

  it('lets a member edit and delete only the workflows they own (D-2041)', async () => {
    space.role = 'member';
    space.myId = 'u-bob';
    const get = api.get.getMockImplementation()!;
    const mine = { ...DELIVERY, owner_id: 'u-bob' };
    const theirs = { ...DELIVERY, id: 'wf-9', name: 'Theirs', owner_id: 'u-alice', project_ids: [] };
    api.get.mockImplementation(async (path: string) =>
      (path === '/team/v1/spaces/s1/workflows' ? { workflows: [DEFAULT, mine, theirs], total: 3 } : get(path)));
    const { unmount } = render(<MemoryRouter initialEntries={['/settings?space=s1&team=workflows&workflow=wf-1']}><WorkflowsSettings /></MemoryRouter>);
    expect(await screen.findByRole('button', { name: 'settings.delete' })).toBeTruthy();
    unmount();
    cleanup();
    render(<MemoryRouter initialEntries={['/settings?space=s1&team=workflows&workflow=wf-9']}><WorkflowsSettings /></MemoryRouter>);
    expect(await screen.findByDisplayValue('Theirs')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'settings.delete' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'editor.duplicate' })).toBeNull();
    cleanup();
    render(<MemoryRouter initialEntries={['/settings?space=s1&team=workflows&workflow=wf-default']}><WorkflowsSettings /></MemoryRouter>);
    expect(await screen.findByDisplayValue('Default')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'settings.delete' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'editor.duplicate' })).toBeNull();
  });
});

/** 把 `id` 拖到 `over` 上：所有 DndContext 都收到，不认识这个 id 的自己忽略 */
const dragOnto = (id: string, over: string) => act(() => dragEnds.forEach((end) => end({ active: { id }, over: { id: over } })));

describe('拖动排序', () => {
  const keys = () => Array.from(document.querySelectorAll('#status-library li[data-status-key]')).map((li) => li.getAttribute('data-status-key'));

  it('状态库：分类内拖抓手，立刻换序并把整分类的顺序存给服务端', async () => {
    api.patch.mockResolvedValue([]);
    render(<MemoryRouter initialEntries={['/settings?space=s1&team=workflows']}><WorkflowsSettings /></MemoryRouter>);
    await screen.findByText('Delivery');
    expect(keys()).toEqual(['backlog', 'todo', 'in_progress', 'in_review', 'blocked', 'qa', 'done', 'cancelled']);
    dragOnto('st-qa', 'st-in_progress');
    expect(keys()).toEqual(['backlog', 'todo', 'qa', 'in_progress', 'in_review', 'blocked', 'done', 'cancelled']);
    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(1));
    expect(api.patch).toHaveBeenCalledWith('/team/v1/spaces/s1/statuses/reorder', {
      category: 'started',
      ids: ['st-qa', 'st-in_progress', 'st-in_review', 'st-blocked'],
      include_system: true,
    });
  });

  it('状态库：保存失败时顺序回到原样并弹错误', async () => {
    api.patch.mockRejectedValue(new TeamApiError('stale', 'team_status_reorder_stale', 409));
    render(<MemoryRouter initialEntries={['/settings?space=s1&team=workflows']}><WorkflowsSettings /></MemoryRouter>);
    await screen.findByText('Delivery');
    dragOnto('st-qa', 'st-in_progress');
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(keys()).toEqual(['backlog', 'todo', 'in_progress', 'in_review', 'blocked', 'qa', 'done', 'cancelled']);
  });

  it('状态库：「⋯」里的上移 / 下移走同一个保存；成员没有抓手', async () => {
    api.patch.mockResolvedValue([]);
    render(<MemoryRouter initialEntries={['/settings?space=s1&team=workflows']}><WorkflowsSettings /></MemoryRouter>);
    await screen.findByText('Delivery');
    openMenu('statuses.actions:QA');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'statuses.moveUp' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(1));
    expect(api.patch.mock.calls[0]![1].ids).toEqual(['st-in_progress', 'st-in_review', 'st-qa', 'st-blocked']);
    cleanup();
    space.role = 'member';
    render(<MemoryRouter initialEntries={['/settings?space=s1&team=workflows']}><WorkflowsSettings /></MemoryRouter>);
    await screen.findByText('Delivery');
    expect(screen.queryByRole('button', { name: /^statuses.reorder/ })).toBeNull();
  });

  it('工作流编辑器：拖中间步骤换序，保存时按新顺序提交', async () => {
    api.patch.mockResolvedValue(DELIVERY);
    render(<MemoryRouter initialEntries={['/settings?space=s1&team=workflows&workflow=wf-1']}><WorkflowsSettings /></MemoryRouter>);
    await screen.findByRole('button', { name: 'common.save' });
    expect(screen.getAllByRole('button', { name: /^editor.reorder/ }).length).toBe(2);
    dragOnto('in_review', 'in_progress');
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalled());
    expect(api.patch.mock.calls[0]![1].steps.map((x: Record<string, unknown>) => x.status_key)).toEqual(['todo', 'in_review', 'in_progress', 'done', 'cancelled']);
  });
});

describe('ProjectWorkflowRow', () => {
  it('lets the member project lead switch, mapping statuses the new workflow lacks', async () => {
    space.role = 'member';
    space.myId = 'u-bob';
    const plan = { required: [{ status_key: 'in_review', issue_count: 1, suggested_status_key: 'in_progress' }],
      unchanged: [{ status_key: 'todo', issue_count: 3 }], total_issues: 4, affected_issues: 1 };
    api.post.mockImplementation(async (_path: string, body: Record<string, unknown>) =>
      (body.dry_run ? { plan } : { updated_issues: 1 }));
    render(<MemoryRouter><ProjectWorkflowRow spaceId="s1" project={PROJECTS[0]!} /></MemoryRouter>);
    await screen.findByRole('button', { name: 'project.label：Delivery' });
    openMenu('project.label：Delivery');
    const switchItem = await screen.findByRole('menuitem', { name: 'menu.switch' });
    expect(screen.queryByRole('menuitem', { name: 'project.manage' })).toBeNull();
    fireEvent.keyDown(switchItem, { key: 'ArrowRight' });
    fireEvent.click(await screen.findByText('defaultName'));
    fireEvent.click(await screen.findByRole('button', { name: 'mapping.confirmCount' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(2));
    expect(api.post.mock.calls[0]).toEqual(['/team/v1/projects/p1/workflow', { workflow_id: null, dry_run: true }]);
    expect(api.post.mock.calls[1]![1]).toEqual({ workflow_id: null, status_mapping: { in_review: 'in_progress' } });
  });

  it('keeps only the workflow name on the trigger; the handoff count is in its tooltip and the menu item (Multica #9387)', async () => {
    space.role = 'owner';
    render(<MemoryRouter><ProjectWorkflowRow spaceId="s1" project={PROJECTS[0]!} /></MemoryRouter>);
    const trigger = await screen.findByRole('button', { name: 'project.label：Delivery' });
    expect(trigger.getAttribute('title')).toBe('Delivery · settings.handoffs');
    expect(trigger.textContent).not.toContain('settings.handoffs');
    openMenu('project.label：Delivery');
    fireEvent.keyDown(await screen.findByRole('menuitem', { name: 'menu.switch' }), { key: 'ArrowRight' });
    const item = await screen.findByRole('menuitem', { name: /Delivery/ });
    expect(item.textContent).toContain('settings.handoffs');
  });

  it('lets other members view the flow with read-only handoffs', async () => {
    space.role = 'member';
    space.myId = 'u-carol';
    render(<MemoryRouter><ProjectWorkflowRow spaceId="s1" project={PROJECTS[0]!} /></MemoryRouter>);
    await screen.findByRole('button', { name: 'project.label：Delivery' });
    openMenu('project.label：Delivery');
    const viewItem = await screen.findByRole('menuitem', { name: 'menu.viewFlow' });
    expect(screen.queryByRole('menuitem', { name: 'menu.switch' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'project.manage' })).toBeNull();
    fireEvent.click(viewItem);
    const panel = await screen.findByRole('dialog');
    expect(panel.querySelector('[data-flow-step="in_review"]')?.textContent).toContain('Sentinel');
    fireEvent.click(panel.querySelector('[data-flow-step="in_review"] button')!);
    expect(await screen.findByText('handoff.readOnly')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull();
  });

  it('opens workflow settings from the project as a space administrator', async () => {
    space.role = 'admin';
    const Where = () => <span data-testid="where">{useLocation().pathname + useLocation().search}</span>;
    render(<MemoryRouter><ProjectWorkflowRow spaceId="s1" project={PROJECTS[0]!} /><Where /></MemoryRouter>);
    await screen.findByRole('button', { name: 'project.label：Delivery' });
    openMenu('project.label：Delivery');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'project.manage' }));
    expect(screen.getByTestId('where').textContent).toBe('/settings?space=s1&team=workflows');
  });

  it('opens the full flow with who each column hands to', async () => {
    render(<MemoryRouter><ProjectWorkflowRow spaceId="s1" project={PROJECTS[0]!} /></MemoryRouter>);
    await screen.findByRole('button', { name: 'project.label：Delivery' });
    openMenu('project.label：Delivery');
    fireEvent.click(await screen.findByText('menu.viewFlow'));
    const panel = await screen.findByRole('dialog');
    expect(panel.querySelectorAll('[data-flow-step]').length).toBe(5);
    expect(panel.querySelector('[data-flow-step="in_review"]')?.textContent).toContain('Sentinel');
    expect(panel.querySelector('[data-flow-step="done"]')?.textContent).toContain('flow.noHandoffHere');
    // 点开一列就是交接表单
    fireEvent.click(panel.querySelector('[data-flow-step="in_review"] button')!);
    expect(await screen.findByRole('radiogroup', { name: 'handoff.to' })).toBeTruthy();
  });
});

describe('WorkflowHandoffConfirm', () => {
  it('applies right away when the move hands nothing off', async () => {
    const onConfirm = vi.fn();
    const get = api.get.getMockImplementation()!;
    api.get.mockImplementation(async (path: string) => (path.includes('workflow-handoff')
      ? { handoff: false, from_status: 'todo', to_status: 'done', previous_assignee_type: null, previous_assignee_id: null,
        previous_runs: [] }
      : get(path)));
    render(<WorkflowHandoffConfirm spaceId="s1" issue={{ id: 'i1', identifier: 'S-1' }} toStatus="done"
      onCancel={() => {}} onConfirm={onConfirm} />);
    await waitFor(() => expect(onConfirm).toHaveBeenCalledWith({ stopPreviousRuns: false }));
  });

  it('names the target status in the title by its label, not its raw name', async () => {
    const get = api.get.getMockImplementation()!;
    api.get.mockImplementation(async (path: string) => (path.includes('workflow-handoff')
      ? { handoff: true, workflow_name: 'Delivery', from_status: 'in_progress', to_status: 'in_review',
        handler_type: 'employee', handler_id: 'e1', previous_assignee_type: null, previous_assignee_id: null,
        previous_runs: [] }
      : get(path)));
    tCalls.length = 0;
    render(<WorkflowHandoffConfirm spaceId="s1" issue={{ id: 'i1', identifier: 'S-1' }} toStatus="in_review"
      onCancel={() => {}} onConfirm={() => {}} />);
    // 状态名走 useStatusLabel（系统状态取 statusName.<key> 的译文），不直接用接口里的 name（IN_REVIEW）
    await waitFor(() => expect(tCalls.some(([k, o]) => k === 'confirm.title' && o?.status === 'statusName.in_review')).toBe(true));
    expect(tCalls.some(([, o]) => o?.status === 'IN_REVIEW')).toBe(false);
  });

  it('shows the receiver and stops the previous run by default', async () => {
    const onConfirm = vi.fn();
    const get = api.get.getMockImplementation()!;
    api.get.mockImplementation(async (path: string) => (path.includes('workflow-handoff')
      ? { handoff: true, workflow_name: 'Delivery', from_status: 'in_progress', to_status: 'in_review',
        handler_type: 'employee', handler_id: 'e1', previous_assignee_type: 'member', previous_assignee_id: 'u-bob',
        previous_runs: [{ run_id: 'r1', employee_id: 'e2', status: 'running', started_at: new Date().toISOString() }],
        brief: 'This project workflow' }
      : get(path)));
    render(<WorkflowHandoffConfirm spaceId="s1" issue={{ id: 'i1', identifier: 'S-1' }} toStatus="in_review"
      onCancel={() => {}} onConfirm={onConfirm} />);
    expect(await screen.findByText('confirm.reassignRun')).toBeTruthy();
    expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'confirm.briefToggle:Sentinel' }));
    expect(screen.getByText('This project workflow')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'confirm.confirm' }));
    expect(onConfirm).toHaveBeenCalledWith({ stopPreviousRuns: true });
  });
});

describe('StatusPicker with a project workflow', () => {
  const renderPicker = (onChange: (key: string, handoff?: { stopPreviousRuns: boolean }) => void) =>
    render(
      <StatusPicker value="in_progress" projectId="p1" issue={{ id: 'i1', identifier: 'S-1' }} onChange={onChange} />,
    );

  it('offers only the workflow columns, in order, naming who each hands off to', async () => {
    renderPicker(() => {});
    fireEvent.click(await screen.findByRole('button', { name: 'field.status' }));
    await waitFor(() => {
      expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
        'statusName.todo', 'statusName.in_progress', 'statusName.in_reviewSentinel', 'statusName.done', 'statusName.cancelled',
      ]);
      expect(screen.getByText('Delivery')).toBeTruthy();
    });
  });

  it('confirms the handoff before changing status, and changes plain columns directly', async () => {
    const onChange = vi.fn();
    const get = api.get.getMockImplementation()!;
    api.get.mockImplementation(async (path: string) => (path.includes('workflow-handoff')
      ? { handoff: true, workflow_name: 'Delivery', from_status: 'in_progress', to_status: 'in_review',
        handler_type: 'employee', handler_id: 'e1', previous_assignee_type: 'member', previous_assignee_id: 'u-bob',
        previous_runs: [] }
      : get(path)));
    renderPicker(onChange);
    fireEvent.click(await screen.findByRole('button', { name: 'field.status' }));
    fireEvent.click(await screen.findByRole('option', { name: /in_reviewSentinel/ }));
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'confirm.confirm' }));
    expect(onChange).toHaveBeenCalledWith('in_review', { stopPreviousRuns: false });

    fireEvent.click(screen.getByRole('button', { name: 'field.status' }));
    fireEvent.click(await screen.findByRole('option', { name: 'statusName.done' }));
    expect(onChange).toHaveBeenLastCalledWith('done');
  });
});

/** 团队外壳会挂字典；直接渲染这些组件时自己挂一份（名字、头像从字典取） */
function Catalog({ children }: { children: ReactNode }) {
  return <IssueCatalogProvider spaceId="s1">{children}</IssueCatalogProvider>;
}

it('keeps an existing task linked to its archived project and workflow while offering active projects for new work', async () => {
  const archiveDate = '2026-11-18T08:00:00Z';
  let loadArchive: (value: unknown) => void = () => {};
  const archiveResponse = new Promise((resolve) => { loadArchive = resolve; });
  const get = api.get.getMockImplementation()!;
  api.get.mockImplementation(async (path: string) => {
    if (path === '/team/v1/spaces/s1/projects') return [PROJECTS[1]];
    if (path === '/team/v1/spaces/s1/projects?archived=true') return archiveResponse;
    return get(path);
  });
  const setProject = vi.fn();
  const setStatus = vi.fn();
  const { rerender } = render(
    <>
      <ProjectPicker value="p1" onChange={setProject} showCurrentArchived />
      <StatusPicker value="todo" projectId="p1" onChange={setStatus} />
    </>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'field.status' }));
  expect(await screen.findByText('state.loading')).toBeTruthy();
  expect(screen.queryByText('statusName.backlog')).toBeNull();
  await act(async () => loadArchive([
    { ...PROJECTS[0], archived_at: archiveDate },
    { ...PROJECTS[0], id: 'p3', title: 'Other archived project', archived_at: archiveDate },
  ]));
  expect(await screen.findByText('Delivery')).toBeTruthy();
  const review = screen.getByText('statusName.in_review').closest('[role="option"]');
  expect(review?.textContent).toContain('Sentinel');
  expect(screen.queryByText('statusName.backlog')).toBeNull();
  fireEvent.click(document.querySelector('[role="option"][data-value="todo"]')!);

  const projectPicker = screen.getByRole('button', { name: 'field.project' });
  expect(projectPicker.textContent).toBe('Chip');
  fireEvent.click(projectPicker);
  const current = (await screen.findByText('page.archived')).closest('[role="option"]')!;
  expect(current.textContent).toContain('Chip');
  expect(current.getAttribute('aria-selected')).toBe('true');
  expect(screen.getByText('Docs')).toBeTruthy();
  expect(screen.queryByText('Other archived project')).toBeNull();
  fireEvent.click(current);
  expect(setProject).not.toHaveBeenCalled();

  rerender(<ProjectPicker key="new-project-choice" value={null} onChange={setProject} />);
  fireEvent.click(screen.getByRole('button', { name: 'field.project' }));
  expect(await screen.findByText('Docs')).toBeTruthy();
  expect(screen.queryByText(/Chip|Other archived project/)).toBeNull();
});

/** 项目看板的列头：和 IssuesView 一样从 useIssueStatuses 拿数据 */
function Board({ projectId, status, admin = true, manage = admin }: { projectId: string; status: string; admin?: boolean; manage?: boolean }) {
  const flow = useIssueStatuses('s1', projectId);
  if (!flow.workflow || !flow.project) return null;
  return (
    <MemoryRouter>
      <div data-testid="board-column">
        <ColumnHandoff data={flow.data} workflow={flow.workflow} project={flow.project} status={status} canEdit={admin}
          canManageProject={manage} />
      </div>
    </MemoryRouter>
  );
}

describe('ColumnHandoff', () => {
  it.each([false, true])('shows the scope of a shared workflow when the other project archived=%s', async (archived) => {
    // Delivery 同时给 Chip、Docs 用
    const shared = { ...DELIVERY, project_ids: ['p1', 'p2'] };
    const get = api.get.getMockImplementation()!;
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/spaces/s1/workflows') return { workflows: [DEFAULT, shared], total: 2 };
      if (archived && path === '/team/v1/spaces/s1/projects') return [PROJECTS[0]];
      if (archived && path === '/team/v1/spaces/s1/projects?archived=true') {
        return [{ ...PROJECTS[1], archived_at: '2026-11-18T08:00:00Z' }];
      }
      return get(path);
    });
    api.put.mockResolvedValue({ ...shared, id: 'wf-2', name: 'Delivery (Chip)', project_ids: ['p1'] });
    render(<Board projectId="p1" status="in_review" />);
    fireEvent.click(await screen.findByRole('button', { name: 'handsOffTo:Sentinel' }));
    expect(screen.getByText('handoff.scopeLineShared')).toBeTruthy();
    // 改成交给成员 → 项目负责人：问这次修改用在哪
    fireEvent.click(screen.getByRole('radio', { name: /handoff.mode.member/ }));
    fireEvent.click(screen.getByRole('button', { name: 'handoff.pickMember' }));
    fireEvent.click(await screen.findByText('handler.projectLead'));
    expect(screen.getByText('handoff.scopeQuestion')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: /handoff.scopeProject/ }));
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(api.put).toHaveBeenCalled());
    expect(api.put.mock.calls[0]).toEqual(['/team/v1/workflows/wf-1/handoffs/in_review', {
      handler: { type: 'project_lead' }, instructions: '', next_status_key: undefined, back_status_key: undefined,
      copy_for_project_id: 'p1' }]);
  });

  it('offers "hand to" only to admins on a column without a handoff, and never on done', async () => {
    const { unmount } = render(<Board projectId="p1" status="in_progress" />);
    expect(await screen.findByText('handoff.add')).toBeTruthy();
    unmount();
    render(<Board projectId="p1" status="in_progress" admin={false} />);
    await screen.findByTestId('board-column');
    expect(screen.queryByText('handoff.add')).toBeNull();
    cleanup();
    render(<Board projectId="p1" status="done" />);
    await screen.findByTestId('board-column');
    expect(screen.queryByText('handoff.add')).toBeNull();
  });

  it('is read-only for members, and saves on the workflow itself when only this project uses it', async () => {
    const { unmount } = render(<Board projectId="p1" status="in_review" admin={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'handsOffTo:Sentinel' }));
    expect(screen.getByText('handoff.readOnly')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull();
    unmount();
    api.put.mockResolvedValue(DELIVERY);
    render(<Board projectId="p1" status="in_progress" />);
    fireEvent.click(await screen.findByText('handoff.add'));
    fireEvent.click(screen.getByRole('radio', { name: /handoff.mode.employee/ }));
    fireEvent.click(screen.getByRole('button', { name: 'handoff.pickEmployee' }));
    fireEvent.click(await screen.findByText('Sentinel'));
    expect(screen.queryByText('handoff.scopeQuestion')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(api.put).toHaveBeenCalled());
    expect(api.put.mock.calls[0]![1]).not.toHaveProperty('copy_for_project_id');
    expect(api.put.mock.calls[0]![1]).toMatchObject({ handler: { type: 'employee', id: 'e1' } });
  });
});

describe('ColumnHandoff copy scope (D-2042)', () => {
  it('offers "only this project" only to admins and the project lead; a workflow owner who is neither saves the shared workflow', async () => {
    const shared = { ...DELIVERY, project_ids: ['p1', 'p2'], owner_id: 'u-bob' };
    const get = api.get.getMockImplementation()!;
    api.get.mockImplementation(async (path: string) =>
      (path === '/team/v1/spaces/s1/workflows' ? { workflows: [DEFAULT, shared], total: 2 } : get(path)));
    api.put.mockResolvedValue(shared);
    space.role = 'member';
    space.myId = 'u-bob';
    render(<Board projectId="p1" status="in_review" manage={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'handsOffTo:Sentinel' }));
    fireEvent.click(screen.getByRole('radio', { name: /handoff.mode.member/ }));
    fireEvent.click(screen.getByRole('button', { name: 'handoff.pickMember' }));
    fireEvent.click(await screen.findByText('handler.projectLead'));
    expect(screen.queryByText('handoff.scopeQuestion')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(api.put).toHaveBeenCalled());
    expect(api.put.mock.calls[0]![1]).not.toHaveProperty('copy_for_project_id');
  });
});

describe('CreateHandoffHint and IssueFlowCard', () => {
  it('names who a new issue is handed to when its project starts it on a handoff column', async () => {
    const leadTodo = { ...DELIVERY, steps: DELIVERY.steps.map((x) => (x.status_key === 'todo'
      ? { ...x, handler: { type: 'project_lead' as const } } : x)) };
    const get = api.get.getMockImplementation()!;
    api.get.mockImplementation(async (path: string) =>
      (path === '/team/v1/spaces/s1/workflows' ? { workflows: [DEFAULT, leadTodo], total: 2 } : get(path)));
    const { rerender } = render(<CreateHandoffHint spaceId="s1" projectId="p1" status="todo" />);
    expect(await screen.findByText('createHandoffHint:handler.projectLeadNamed:Bob')).toBeTruthy();
    rerender(<CreateHandoffHint spaceId="s1" projectId="p1" status="in_progress" />);
    expect(screen.queryByTestId('create-handoff-hint')).toBeNull();
    rerender(<CreateHandoffHint spaceId="s1" projectId={null} status="todo" />);
    expect(screen.queryByTestId('create-handoff-hint')).toBeNull();
  });

  it('shows the read-only flow the issue follows, marking where it is', async () => {
    render(<MemoryRouter><IssueFlowCard spaceId="s1" projectId="p1" currentStatus="in_review" /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /Delivery/ }));
    const current = await screen.findByRole('listitem', { current: 'step' });
    expect(current.textContent).toContain('Sentinel');
  });

  it('offers 「管理工作流…」 to whoever can edit the workflow, opening its editor (照 Multica #9352)', async () => {
    const Where = () => <span data-testid="where">{useLocation().pathname + useLocation().search}</span>;
    render(<MemoryRouter><IssueFlowCard spaceId="s1" projectId="p1" currentStatus="in_review" /><Where /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /Delivery/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'project.manage' }));
    expect(screen.getByTestId('where').textContent).toBe('/settings?space=s1&team=workflows&workflow=wf-1');
  });

  it('a plain member who does not own the workflow sees no manage entry', async () => {
    space.role = 'member';
    space.myId = 'u-bob';
    render(<MemoryRouter><IssueFlowCard spaceId="s1" projectId="p1" currentStatus="in_review" /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /Delivery/ }));
    await screen.findByRole('listitem', { current: 'step' });
    expect(screen.queryByRole('button', { name: 'project.manage' })).toBeNull();
  });
});

describe('StatusPicker on the Default workflow (D-2040)', () => {
  const pick = (value: string, projectId: string | null) =>
    render(
      <StatusPicker value={value} projectId={projectId} issue={{ id: 'i1', identifier: 'S-1' }} onChange={() => {}} />,
    );

  it('offers only the Default columns for a project on Default and for an issue with no project', async () => {
    const { unmount } = pick('in_progress', 'p2');
    fireEvent.click(await screen.findByRole('button', { name: 'field.status' }));
    await waitFor(() => expect(screen.getAllByRole('option').length).toBe(7));
    expect(screen.queryByRole('option', { name: /QA/ })).toBeNull();
    unmount();
    cleanup();
    pick('in_progress', null);
    fireEvent.click(await screen.findByRole('button', { name: 'field.status' }));
    await waitFor(() => expect(screen.getAllByRole('option').length).toBe(7));
    expect(screen.queryByRole('option', { name: /QA/ })).toBeNull();
  });

  it('still shows the current status when Default does not list it, checked', async () => {
    pick('qa', 'p2');
    fireEvent.click(await screen.findByRole('button', { name: 'field.status' }));
    await waitFor(() => {
      expect(screen.getAllByRole('option').length).toBe(8);
      expect(screen.getByRole('option', { name: /QA/ }).getAttribute('aria-selected')).toBe('true');
    });
  });
});
