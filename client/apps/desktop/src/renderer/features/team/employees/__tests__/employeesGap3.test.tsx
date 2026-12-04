// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { teamQueryClient } from '../../query/client';
import { mockViewport } from '../../__tests__/virtualViewport';
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() }));
const dialog = vi.hoisted(() => ({
  confirm: null as null | ((o: { confirmText?: string }) => Promise<boolean>),
  confirmThree: null as null | ((o: { confirmText?: string; tertiaryText?: string }) => Promise<'confirm' | 'tertiary' | 'cancel'>),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../../api', async (orig) => ({ ...(await orig<typeof import('../../api')>()), teamApi: api }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('@/components/settings/AwbRemoteHostsSection', () => ({ AwbRemoteHostsSection: () => <div>ssh-hosts</div> }));
// 新建员工页按用户存手填草稿（CreateEmployeePage → useAuth）
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: 'awb:alice', user: { id: 'awb:alice' } }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useOptionalConfirmDialog: () =>
    dialog.confirm || dialog.confirmThree ? { confirm: dialog.confirm, confirmThree: dialog.confirmThree } : null,
}));
vi.mock('@/hooks/useAwbRemoteCatalog', () => ({
  useAwbRemoteCatalog: (_host: unknown, agent: string) => ({
    providers: [],
    capabilities: { availableModels: [{ id: `${agent}-m`, efforts: ['medium', 'high'], defaultEffort: 'medium' }] },
    startModel: `${agent}-m`,
    loading: false,
    error: null,
  }),
}));
// Solo 的模型选择器自己读本机供应商；这里换成一个按钮，点了选 `<引擎>-m`
vi.mock('@/components/new-chat/ModelSelector', () => ({
  ModelSelector: ({ modelId, vendorKey, onModelChange }: { modelId: string; vendorKey: string; onModelChange: (id: string) => void }) => (
    <button type="button" aria-label="form.model" onClick={() => onModelChange(`${vendorKey === 'codex' ? 'codex' : 'claude-code'}-m`)}>
      {modelId || 'default'}
    </button>
  ),
}));
vi.mock('../../issues/catalog', () => ({
  IssueCatalogProvider: ({ children }: { children: unknown }) => children,
  useIssueCatalog: () => ({ spaceId: 's1', employees: [], actorName: () => '', actorAvatar: () => undefined, status: () => undefined }),
}));
vi.mock('../../issues/CreateIssueDialog', () => ({
  CreateIssueDialog: ({ defaults }: { defaults: Record<string, unknown> }) => (
    <div role="dialog" aria-label="create-issue">
      {JSON.stringify(defaults)}
    </div>
  ),
}));
vi.mock('../../issues/detail/ExecutionLog', () => ({
  RunTranscriptDialog: ({ run }: { run: { id: string } | null }) => (run ? <div role="dialog" aria-label="transcript">{run.id}</div> : null),
}));

import { EmployeeDetailPage } from '../../pages/EmployeeDetailPage';
import { EmployeesPage } from '../../pages/EmployeesPage';
import { TeamApiError } from '../../api';
import type { TeamEmployee } from '../types';

// 指令框是所见即所得编辑器（Tiptap），jsdom 里没有版面：量位置的接口补空实现
const noRect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
for (const proto of [Range.prototype, Element.prototype] as unknown as Record<string, unknown>[]) {
  proto.getClientRects = () => [];
  proto.getBoundingClientRect = () => noRect;
}

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function emp(over: Partial<TeamEmployee>): TeamEmployee {
  return {
    id: 'e1', space_id: 's1', number: 1, owner_id: 'u1', owner_name: 'Alice', name: 'Reviewer',
    avatar: '', description: '', instructions: '', starters: [], engine: 'claude', model: 'claude-code-m', effort: 'medium',
    access: 'private', access_members: [], memory_enabled: true, ssh_enabled: true, docs_enabled: true, host_enabled: true, max_concurrent: 6, system_key: null,
    custom_env_count: 0, mcp_config: {}, mcp_config_redacted: false, skills: [], archived_at: null,
    archived_by: null, created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z',
    can_manage: true, can_invoke: true, is_owner: true, ...over,
  };
}

const MEMBERS = [
  { user_id: 'u1', role: 'owner', username: 'alice', display_name: 'Alice', kind: 'human' },
  { user_id: 'u2', role: 'member', username: 'bob', display_name: 'Bob', kind: 'human' },
];

function routes(table: Record<string, unknown>) {
  api.get.mockImplementation(async (path: string) => {
    const key = Object.keys(table).find((k) => path.startsWith(k));
    if (key === undefined) throw new Error(`unexpected GET ${path}`);
    return table[key];
  });
}

beforeEach(() => {
  teamQueryClient.clear();
  mockViewport();
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  Element.prototype.scrollIntoView ??= () => {};
  localStorage.clear();
  for (const fn of Object.values(api)) fn.mockReset();
  dialog.confirm = null;
  dialog.confirmThree = null;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** 详情页用 useBlocker 拦「有没保存的修改就离开」，要数据路由 */
function at(path: string) {
  const router = createMemoryRouter(
    [
      { path: '/team/:spaceId/employees', element: <EmployeesPage /> },
      { path: '/team/:spaceId/employees/:employeeId', element: <EmployeeDetailPage /> },
      { path: '/team/:spaceId/issues/:issueId', element: <div>issue-page</div> },
      { path: '/team/:spaceId/chat', element: <div>chat-page</div> },
    ],
    { initialEntries: [path] },
  );
  render(<RouterProvider router={router} />);
  return router;
}

import { toast } from '@/lib/toast';

describe('复制数字员工：先进预填好的新建表单', () => {
  const source = emp({
    id: 'e1', name: 'Reviewer', instructions: '只审不改', engine: 'codex', model: 'codex-m', access: 'space',
    skills: [{ id: 'k1', name: 'review', description: '' }] as TeamEmployee['skills'], allow_manage_employees: true,
  });
  const base = { '/team/v1/spaces/s1/employees': [source], '/team/v1/spaces/s1/runs': [], '/team/v1/spaces/s1/members': MEMBERS };

  it('菜单里点「复制」不直接建，进表单：名称加副本后缀、配置照抄、提示不复制环境变量，确认后才创建', async () => {
    routes({ ...base, '/team/v1/employees/e1': source });
    api.post.mockImplementation(async (path: string, body: Record<string, unknown>) => {
      if (path === '/team/v1/spaces/s1/employees') return emp({ ...(body as Partial<TeamEmployee>), id: 'e9' });
      throw new Error(path);
    });
    const router = at('/team/s1/employees');
    fireEvent.contextMenu(await screen.findByText('Reviewer'), { clientX: 5, clientY: 5 });
    fireEvent.click(await screen.findByRole('menuitem', { name: /actions.copy/ }));
    const name = (await screen.findByLabelText('form.name')) as HTMLInputElement;
    expect(router.state.location.search).toBe('?new=1&duplicate=e1');
    expect(api.post).not.toHaveBeenCalled();
    expect(name.value).toBe('Reviewercreate.duplicateSuffix');
    // 编辑器是懒加载的，等它挂上来
    await waitFor(() => expect(screen.getByLabelText('form.instructions').textContent).toBe('只审不改'), { timeout: 8000 });
    expect(screen.getByText('create.duplicateNotice')).toBeTruthy();
    // 复制也是同一个页面：左边对话栏照常在
    expect(screen.getByRole('complementary', { name: 'create.chat.title' })).toBeTruthy();
    // 头像不沿用源员工，没选就建不了
    expect(screen.getByRole('button', { name: 'create.submit' }).hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'avatar.change' }));
    fireEvent.click(document.querySelector<HTMLElement>('[data-avatar-popover] [role="tabpanel"] button')!);
    fireEvent.click(screen.getByRole('button', { name: 'create.submit' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    const [path, body] = api.post.mock.calls[0];
    expect(path).toBe('/team/v1/spaces/s1/employees');
    expect(body).toMatchObject({ name: 'Reviewercreate.duplicateSuffix', engine: 'codex', model: 'codex-m', access: 'space', instructions: '只审不改', skill_ids: ['k1'] });
    // 复制不沿用源员工的头像，头像要在这里自己选
    expect(body.avatar).toMatch(/^preset:/);
    expect((body as Record<string, unknown>).allow_manage_employees).toBeUndefined();
    expect(body).not.toHaveProperty('custom_env');
    expect(body).not.toHaveProperty('mcp_config');
  });

  it('原员工不存在：显示「未找到」页，能回列表；取失败：显示失败页和重试', async () => {
    routes({ ...base });
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/employees/gone') throw new TeamApiError('digital employee not found', 'team_employee_not_found', 404);
      if (path === '/team/v1/employees/flaky') throw new TeamApiError('node busy', 'x', 500);
      return path.includes('/members') ? MEMBERS : [];
    });
    const router = at('/team/s1/employees?new=1&duplicate=gone');
    expect(await screen.findByText('detail.notFoundTitle')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'detail.backToList' }));
    await waitFor(() => expect(router.state.location.search).toBe(''));
    cleanup();
    teamQueryClient.clear();

    at('/team/s1/employees?new=1&duplicate=flaky');
    expect(await screen.findByText('detail.loadFailedTitle', {}, { timeout: 4000 })).toBeTruthy();
    expect(screen.getByText('node busy')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'state.retry' })).toBeTruthy();
  });
});

describe('AI 起草：示例、停止、等待提示', () => {
  const turn = (message: string) => ({
    session_id: 'd1', reply: '好', patch: { name: 'PR 审查' },
    messages: [{ role: 'user', text: message, at: '' }, { role: 'assistant', text: '好', at: '' }],
  });
  const lists = { '/team/v1/spaces/s1/employees': [], '/team/v1/spaces/s1/runs': [], '/team/v1/spaces/s1/members': MEMBERS };

  it('空输入时三条示例，点一条就按它生成', async () => {
    routes(lists);
    api.post.mockImplementation(async (_p: string, body: { message: string }) => turn(body.message));
    api.put.mockResolvedValue({ saved: true });
    at('/team/s1/employees?new=1');
    expect(['review', 'research', 'assistant'].map((k) => screen.getByRole('button', { name: `create.examples.${k}` }))).toHaveLength(3);
    fireEvent.click(screen.getByRole('button', { name: 'create.examples.review' }));
    expect(((await screen.findByLabelText('form.name')) as HTMLInputElement).value).toBe('PR 审查');
    // 用表单里选的模型起草
    expect(api.post).toHaveBeenCalledWith(
      '/team/v1/spaces/s1/employees/draft',
      expect.objectContaining({ message: 'create.examples.review', model: 'claude-code-m' }),
    );
    // 有字之后示例消失
  });

  it('生成中点「停止」：放弃这一轮、话还在输入框、通知 Server 作废；迟到的结果不进表单', async () => {
    routes(lists);
    let finish: (v: unknown) => void = () => {};
    api.post.mockImplementation(async (path: string) => {
      if (path.endsWith('/draft/cancel')) return { cancelled: true };
      return new Promise((resolve) => (finish = resolve));
    });
    at('/team/s1/employees?new=1');
    fireEvent.change(await screen.findByLabelText('create.chat.input'), { target: { value: '审 PR' } });
    fireEvent.click(screen.getByRole('button', { name: 'create.chat.send' }));
    fireEvent.click(await screen.findByRole('button', { name: 'create.stop' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'create.chat.send' })).toBeTruthy());
    const draftCall = api.post.mock.calls.find(([p]) => p.endsWith('/employees/draft'))!;
    const cancelCall = api.post.mock.calls.find(([p]) => p.endsWith('/employees/draft/cancel'))!;
    expect(cancelCall[1]).toEqual({ turn_id: draftCall[1].turn_id });
    expect((screen.getByLabelText('create.chat.input') as HTMLTextAreaElement).value).toBe('审 PR');
    finish(turn('审 PR'));
    await new Promise((r) => setTimeout(r, 20));
    expect(((screen.getByLabelText('form.name')) as HTMLInputElement).value).toBe('');
    expect(api.put).not.toHaveBeenCalled();
  });

  it('对话里：发出去的话先显示、写「正在更新草稿」；点停止后话回输入框，迟到的回复不并进草稿', async () => {
    routes(lists);
    let finish: (v: unknown) => void = () => {};
    api.post.mockImplementationOnce(async () => turn('帮我审 PR'));
    api.put.mockResolvedValue({ saved: true });
    at('/team/s1/employees?new=1');
    fireEvent.change(await screen.findByLabelText('create.chat.input'), { target: { value: '帮我审 PR' } });
    fireEvent.click(screen.getByRole('button', { name: 'create.chat.send' }));
    await screen.findByText('好');
    api.post.mockImplementation(async (path: string) => {
      if (path.endsWith('/draft/cancel')) return { cancelled: true };
      return new Promise((resolve) => (finish = resolve));
    });
    const input = screen.getByLabelText('create.chat.input') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '只审不改' } });
    fireEvent.click(screen.getByRole('button', { name: 'create.chat.send' }));
    const log = screen.getByRole('log');
    await waitFor(() => expect(within(log).getByText('只审不改')).toBeTruthy());
    expect(within(log).getByText(/create.chat.thinking/)).toBeTruthy();
    expect(input.value).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'create.stop' }));
    await waitFor(() => expect(input.value).toBe('只审不改'));
    expect(within(log).queryByText('只审不改')).toBeNull();
    finish({ ...turn('只审不改'), patch: { name: '不该出现' } });
    await new Promise((r) => setTimeout(r, 20));
    expect((screen.getByLabelText('form.name') as HTMLInputElement).value).toBe('PR 审查');
  });
});

describe('详情页加载状态与「对话」按钮', () => {
  it('404 显示「未找到」页和返回列表；其他失败显示服务端原因和重试，重试成功后进详情', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/employees/gone') throw new TeamApiError('digital employee not found', 'team_employee_not_found', 404);
      throw new TeamApiError('node busy', 'x', 500);
    });
    const router = at('/team/s1/employees/gone');
    expect(await screen.findByText('detail.notFoundTitle')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'detail.backToList' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/team/s1/employees'));
    cleanup();
    teamQueryClient.clear();

    let fail = true;
    api.get.mockImplementation(async (path: string) => {
      if (path === '/team/v1/employees/e1') {
        if (fail) throw new TeamApiError('node busy', 'x', 500);
        return emp({});
      }
      return path.includes('/members') ? MEMBERS : [];
    });
    at('/team/s1/employees/e1');
    expect(await screen.findByText('node busy', {}, { timeout: 4000 })).toBeTruthy();
    expect(toast.error).not.toHaveBeenCalled();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'state.retry' }));
    expect(await screen.findByRole('tab', { name: 'tabs.overview' })).toBeTruthy();
  });

  it('没有调用权限：「对话」仍在、点了提示原因，没有「分配任务」；归档的两个都没有', async () => {
    const lists = { '/team/v1/spaces/s1/runs': [], '/team/v1/spaces/s1/members': MEMBERS };
    routes({ ...lists, '/team/v1/employees/e1': emp({ can_invoke: false, can_manage: false, is_owner: false }) });
    const router = at('/team/s1/employees/e1');
    const chat = await screen.findByRole('button', { name: 'actions.chat' });
    expect(chat.getAttribute('aria-disabled')).toBe('true');
    expect(screen.queryByRole('button', { name: 'actions.assign' })).toBeNull();
    fireEvent.click(chat);
    expect(toast.error).toHaveBeenCalledWith('detail.noInvokeToast');
    expect(router.state.location.pathname).toBe('/team/s1/employees/e1');
    cleanup();
    teamQueryClient.clear();

    routes({ ...lists, '/team/v1/employees/e1': emp({ archived_at: '2026-10-02T00:00:00Z' }) });
    at('/team/s1/employees/e1');
    await screen.findByRole('tab', { name: 'tabs.overview' });
    expect(screen.queryByRole('button', { name: 'actions.chat' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'actions.assign' })).toBeNull();
  });
});

describe('列表的加载中、失败与无结果', () => {
  it('取失败：显示失败页和重试，不写「还没有数字员工」；重试成功后列出', async () => {
    let fail = true;
    api.get.mockImplementation(async (path: string) => {
      if (path.startsWith('/team/v1/spaces/s1/employees')) {
        if (fail) throw new TeamApiError('node busy', 'x', 500);
        return [emp({ name: 'Mine' })];
      }
      return path.includes('/members') ? MEMBERS : [];
    });
    at('/team/s1/employees');
    expect(await screen.findByText('list.loadFailedTitle', {}, { timeout: 3000 })).toBeTruthy();
    expect(screen.queryByText('emptyTitle')).toBeNull();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'state.retry' }));
    expect(await screen.findByText('Mine')).toBeTruthy();
  });

  it('搜索没有结果：标题「无匹配项」，文案回显搜索词；归档页另有文案', async () => {
    routes({
      '/team/v1/spaces/s1/employees': [emp({ name: 'Mine' }), emp({ id: 'e3', name: 'Old', archived_at: '2026-10-02T00:00:00Z' })],
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
    });
    at('/team/s1/employees');
    await screen.findByText('Mine');
    fireEvent.change(screen.getByLabelText('search'), { target: { value: 'zzz' } });
    expect(await screen.findByText('noMatches.title')).toBeTruthy();
    expect(screen.getByText('noMatches.query')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /scope.archived/ }));
    expect(await screen.findByText('noMatches.archivedQuery')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('search'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('tab', { name: /scope.archived/ }));
  });
});

describe('数字员工页补充（组件层迁自桌面用例）', () => {
  const lists = { '/team/v1/spaces/s1/runs': [], '/team/v1/spaces/s1/members': MEMBERS };

  it('无权查看别人「仅自己」的数字员工：写「你没有访问该数字员工的权限」，没有详情页签，不写成「未找到」，能回列表', async () => {
    routes({ ...lists, '/team/v1/spaces/s1/employees': [] });
    const base = api.get.getMockImplementation()!;
    api.get.mockImplementation(async (p: string) => {
      if (p === '/team/v1/employees/e1') throw new TeamApiError('forbidden', 'team_employee_access_forbidden', 403);
      return base(p);
    });
    const router = at('/team/s1/employees/e1');
    expect(await screen.findByText('detail.noAccessTitle')).toBeTruthy();
    expect(screen.getByText('detail.noAccess')).toBeTruthy();
    expect(screen.queryByText('detail.notFoundTitle')).toBeNull();
    expect(screen.queryByRole('tab', { name: 'tabs.overview' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'detail.backToList' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/team/s1/employees'));
  });

  it('复制：标题带原员工名、描述带过来；建好后原员工不被改（没有 PATCH）', async () => {
    const source = emp({ id: 'e1', name: 'Reviewer', description: 'acc-复制描述', instructions: 'acc-复制指令' });
    routes({ ...lists, '/team/v1/spaces/s1/employees': [source], '/team/v1/employees/e1': source });
    api.post.mockImplementation(async (_path: string, body: Record<string, unknown>) => emp({ ...(body as Partial<TeamEmployee>), id: 'e9' }));
    at('/team/s1/employees?new=1&duplicate=e1');
    expect(await screen.findByText('create.duplicateTitle')).toBeTruthy();
    expect(screen.queryByText('create.fromBlank')).toBeNull();
    await waitFor(() => expect((screen.getByLabelText('form.description') as HTMLInputElement).value).toBe('acc-复制描述'));
    expect((screen.getByLabelText('form.name') as HTMLInputElement).value).toBe('Reviewercreate.duplicateSuffix');
    fireEvent.click(screen.getByRole('button', { name: 'avatar.change' }));
    fireEvent.click(document.querySelector<HTMLElement>('[data-avatar-popover] [role="tabpanel"] button')!);
    fireEvent.click(screen.getByRole('button', { name: 'create.submit' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/employees', expect.objectContaining({ description: 'acc-复制描述' })));
    expect(api.patch).not.toHaveBeenCalled();
  });

  it('归档为空、没在搜索：写「还没有已归档的数字员工。」', async () => {
    routes({ ...lists, '/team/v1/spaces/s1/employees': [emp({ name: 'Mine' })] });
    at('/team/s1/employees');
    await screen.findByText('Mine');
    fireEvent.click(screen.getByRole('tab', { name: /scope.archived/ }));
    expect(await screen.findByText('noMatches.archivedNone')).toBeTruthy();
  });

  it('起草中（示例一点就生成）写「正在更新草稿」；点停止后这一轮作废，话回到输入框，名称不被填', async () => {
    routes({ '/team/v1/spaces/s1/employees': [], '/team/v1/spaces/s1/runs': [], '/team/v1/spaces/s1/members': MEMBERS });
    api.post.mockImplementation(async (path: string) => {
      if (path.endsWith('/draft/cancel')) return { cancelled: true };
      return new Promise(() => {});
    });
    at('/team/s1/employees?new=1');
    fireEvent.click(await screen.findByRole('button', { name: 'create.examples.review' }));
    expect(await screen.findByText(/create.chat.thinking/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'create.stop' }));
    await waitFor(() => expect(screen.queryByText(/create.chat.thinking/)).toBeNull());
    expect((screen.getByLabelText('create.chat.input') as HTMLTextAreaElement).value).toBe('create.examples.review');
    expect((screen.getByLabelText('form.name') as HTMLInputElement).value).toBe('');
    expect(api.post.mock.calls.some(([p]) => String(p).endsWith('/draft/cancel'))).toBe(true);
  });
});
