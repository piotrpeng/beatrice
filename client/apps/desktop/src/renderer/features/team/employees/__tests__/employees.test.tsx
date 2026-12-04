// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { teamQueryClient } from '../../query/client';
import { mockViewport } from '../../__tests__/virtualViewport';
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() }));
const refreshHosts = vi.hoisted(() => vi.fn(async () => {}));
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
vi.mock('@/components/settings/AwbRemoteHostsSection', () => ({
  AwbRemoteHostsSection: ({ renderHeader }: NonNullable<import('react').ComponentProps<
    typeof import('@/components/settings/AwbRemoteHostsSection').AwbRemoteHostsSection
  >>) => <div>ssh-hosts{renderHeader?.({
    toggleManualAdd: vi.fn(),
    hosts: [{ id: 'existing', host: 'existing.example.com', port: 22, user: 'deploy', auth: 'key', projects: [] }],
    loading: false,
    refresh: refreshHosts,
  })}</div>,
}));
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
import { fallbackPreset } from '@/components/avatar/library';
import { splitRuns } from '../EmployeeRuns';
import { plainSummary } from '../../issues/mentions';
import { EmployeesPage } from '../../pages/EmployeesPage';
import { TeamApiError } from '../../api';
import { toast } from '@/lib/toast';
import { SshTab } from '../EmployeeTabs';
import { employeeSshCall, workloadOf, type TeamEmployee } from '../types';

// 指令框是所见即所得编辑器（Tiptap），jsdom 里没有版面：量位置的接口补空实现
const noRect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
for (const proto of [Range.prototype, Element.prototype] as unknown as Record<string, unknown>[]) {
  proto.getClientRects = () => [];
  proto.getBoundingClientRect = () => noRect;
}
type InstructionsEd = HTMLElement & { editor: { commands: { insertContent: (t: string) => void; focus: (at: string) => void }; getText: () => string } };
const instructionsBox = () => screen.getByLabelText('form.instructions') as InstructionsEd;
const expectInstructions = (text: string) => waitFor(() => expect(instructionsBox().editor.getText()).toBe(text), { timeout: 8000 });
async function typeInstructions(text: string) {
  await waitFor(() => expect(instructionsBox().editor).toBeTruthy(), { timeout: 8000 });
  act(() => {
    instructionsBox().editor.commands.focus('end');
    instructionsBox().editor.commands.insertContent(text);
  });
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

function openMenu(trigger: HTMLElement) {
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.keyDown(trigger, { key: 'Enter' });
}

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

describe('workloadOf', () => {
  it('counts running before queued', () => {
    const runs = [
      { id: 'r1', employee_id: 'e1', issue_id: null, kind: 'issue', status: 'queued', created_at: '' },
      { id: 'r2', employee_id: 'e1', issue_id: null, kind: 'issue', status: 'running', created_at: '' },
      { id: 'r3', employee_id: 'e2', issue_id: null, kind: 'issue', status: 'queued', created_at: '' },
    ];
    expect(workloadOf(runs, 'e1')).toEqual({ state: 'working', running: 1, queued: 1 });
    expect(workloadOf(runs, 'e2').state).toBe('queued');
    expect(workloadOf(runs, 'e3').state).toBe('idle');
  });
});

it('copies an available Solo host in one menu selection and filters existing aliases', async () => {
  const hosts = [
    { id: 'existing', host: 'existing.example.com', port: 22, user: 'deploy' },
    { id: 'lab-runner', host: 'lab.example.com', port: 22, user: 'deploy' },
  ];
  vi.stubGlobal('electronAPI', { awb: { rpc: vi.fn(async () => ({ result: { hosts } })) } });
  api.post.mockResolvedValue({ id: 'lab-runner' });
  render(<SshTab employee={emp({ id: 'e1' })} />);
  const add = screen.getByRole('button', { name: 'common:settings.remote.button.add' });
  openMenu(add);
  const item = await screen.findByRole('menuitem', { name: 'lab-runner' });
  expect(screen.queryByRole('menuitem', { name: 'existing' })).toBeNull();
  fireEvent.click(item);
  await waitFor(() => expect(add.getAttribute('aria-expanded')).toBe('false'));
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(api.post).toHaveBeenCalledWith('/team/v1/employees/e1/ssh-hosts', { source_host_id: 'lab-runner' });
  expect(refreshHosts).toHaveBeenCalled();
});

it.each([
  ['All configured authentication methods failed', 'copyAuthFailed'],
  ['Timed out while waiting for handshake', 'copyHandshakeTimeout'],
  ['host id already exists', 'copyDuplicate'],
  ['host key for lab.example.com:22 changed; refusing to connect (potential MITM)', 'copyHostKey'],
])('shows the SSH copy error for %s', async (message, key) => {
  const hosts = [{ id: 'lab-runner', host: 'lab.example.com', port: 22, user: 'deploy' }];
  vi.stubGlobal('electronAPI', { awb: { rpc: vi.fn(async () => ({ result: { hosts } })) } });
  api.post.mockRejectedValue(new TeamApiError(`execution node returned HTTP 400: ${message}`, 'team_node_error', 502));
  render(<SshTab employee={emp({ id: 'e1' })} />);
  openMenu(screen.getByRole('button', { name: 'common:settings.remote.button.add' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'lab-runner' }));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith(`common:teamSoloSsh.${key}`));
});

describe('employeeSshCall', () => {
  it('maps the SSH host component calls onto the employee endpoints', async () => {
    api.get.mockResolvedValue({ hosts: [] });
    const call = employeeSshCall('e1');
    await call('ssh_host_list');
    await call('ssh_host_add', { id: 'web', host: 'h' });
    await call('ssh_host_update', { id: 'web', new_id: 'web2' });
    await call('ssh_host_test', { id: 'web' });
    await call('ssh_host_remove', { id: 'web' });
    expect(await call('ssh_host_secret', { id: 'web' })).toEqual({});
    expect(api.get).toHaveBeenCalledWith('/team/v1/employees/e1/ssh-hosts');
    expect(api.post).toHaveBeenCalledWith('/team/v1/employees/e1/ssh-hosts', { id: 'web', host: 'h' });
    expect(api.put).toHaveBeenCalledWith('/team/v1/employees/e1/ssh-hosts/web', { id: 'web', new_id: 'web2' });
    expect(api.post).toHaveBeenCalledWith('/team/v1/employees/e1/ssh-hosts/test', { id: 'web' });
    expect(api.del).toHaveBeenCalledWith('/team/v1/employees/e1/ssh-hosts/web');
  });
});

/** 新建时头像不预设：点开头像弹层，选弹层里第一张 */
function pickAvatar() {
  fireEvent.click(screen.getByRole('button', { name: 'avatar.change' }));
  fireEvent.click(document.querySelector<HTMLElement>('[data-avatar-popover] [role="tabpanel"] button')!);
}

/** 头像位当前显示的预设（选好之前是 null） */
function pickedAvatar() {
  return screen.getByRole('button', { name: 'avatar.change' }).querySelector('[data-avatar]')?.getAttribute('data-avatar-preset') ?? null;
}

describe('EmployeesPage', () => {
  it('scopes to mine by default, shows workload, and lists others under all', async () => {
    routes({
      '/team/v1/spaces/s1/employees': [
        emp({ id: 'e1', name: 'Mine' }),
        emp({ id: 'e2', name: 'Theirs', is_owner: false, owner_name: 'Bob' }),
        emp({ id: 'e3', name: 'Old', archived_at: '2026-10-02T00:00:00Z' }),
      ],
      '/team/v1/spaces/s1/runs': [{ id: 'r', employee_id: 'e1', issue_id: null, kind: 'issue', status: 'running', created_at: '' }],
      '/team/v1/spaces/s1/members': MEMBERS,
    });
    at('/team/s1/employees');
    expect(await screen.findByText('Mine')).toBeTruthy();
    expect(screen.queryByText('Theirs')).toBeNull();
    expect(screen.queryByText('Old')).toBeNull();
    expect(screen.getByText('workload.working')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /scope.all/ }));
    expect(screen.getByText('Theirs')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /scope.archived/ }));
    expect(screen.getByText('Old')).toBeTruthy();
    expect(screen.queryByText('Mine')).toBeNull();
    // 已归档的不算工作负载
    const row = screen.getByText('Old').closest('[role="row"]') as HTMLElement;
    expect(within(row).getByText('—')).toBeTruthy();
    expect(within(row).queryByText('workload.idle')).toBeNull();
  });

  it('right-clicking an employee row opens the same menu as 「⋯」', async () => {
    routes({
      '/team/v1/spaces/s1/employees': [emp({ id: 'e1', name: 'Mine' })],
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
    });
    at('/team/s1/employees');
    fireEvent.contextMenu(await screen.findByText('Mine'), { clientX: 5, clientY: 5 });
    expect((await screen.findAllByRole('menuitem')).map((n) => n.textContent)).toEqual(['actions.edit', 'actions.copy', 'actions.archive', 'actions.delete']);
  });

  it('drafts with AI, lets the user edit, then creates with the edited values', async () => {
    routes({
      '/team/v1/spaces/s1/employees': [],
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/employees/e9': emp({ id: 'e9' }),
    });
    api.post.mockImplementation(async (path: string, body: Record<string, unknown>) => {
      if (path.endsWith('/employees/draft')) {
        return {
          session_id: 'd1',
          reply: '先给你一版',
          patch: { name: 'PR 审查', description: '审 PR', instructions: '只审不改', starters: [{ label: '审查', prompt: '审一下' }] },
          messages: [
            { role: 'user', text: '帮我审 PR', at: '' },
            { role: 'assistant', text: '先给你一版', at: '' },
          ],
        };
      }
      if (path.endsWith('/employees')) return emp({ ...(body as Partial<TeamEmployee>), id: 'e9' });
      throw new Error(path);
    });
    api.put.mockResolvedValue({ saved: true });
    api.del.mockResolvedValue({ deleted: true });
    at('/team/s1/employees');
    await screen.findByText('emptyTitle');
    fireEvent.click(screen.getByRole('button', { name: /new/ }));
    fireEvent.click(screen.getByRole('radio', { name: 'Codex' }));
    fireEvent.change(await screen.findByLabelText('create.chat.input'), { target: { value: '帮我审 PR' } });
    fireEvent.click(screen.getByRole('button', { name: 'create.chat.send' }));
    const name = (await screen.findByLabelText('form.name')) as HTMLInputElement;
    await waitFor(() => expect(name.value).toBe('PR 审查'));
    await expectInstructions('只审不改');
    expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/employees/draft', expect.objectContaining({ message: '帮我审 PR', engine: 'codex', turn_id: expect.any(String) }));
    expect(screen.getByText('先给你一版')).toBeTruthy();
    fireEvent.change(name, { target: { value: 'PR 审查员' } });
    fireEvent.click(screen.getByRole('radio', { name: 'access.space' }));
    fireEvent.click(screen.getByRole('button', { name: 'form.model' }));
    fireEvent.click(screen.getByRole('radio', { name: 'effortLevels.high' }));
    pickAvatar();
    fireEvent.click(screen.getByRole('button', { name: 'create.submit' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/employees', expect.anything()));
    const body = api.post.mock.calls.find(([p]) => p === '/team/v1/spaces/s1/employees')![1];
    expect(body).toMatchObject({
      name: 'PR 审查员', engine: 'codex', model: 'codex-m', effort: 'high', access: 'space', access_members: [],
      instructions: '只审不改', starters: [{ label: '审查', prompt: '审一下' }],
    });
    await screen.findByRole('tab', { name: 'tabs.overview' });
    // 建好了，这段起草不再算没建完
    expect(api.del).toHaveBeenCalledWith('/team/v1/employee-draft-sessions/d1');
  });

  it('keeps chatting with AI: sends the hand-edited draft, applies only what AI changed, then discards', async () => {
    routes({
      '/team/v1/spaces/s1/employees': [],
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
    });
    dialog.confirm = async () => true;
    const turn = (patch: Record<string, unknown>, reply: string) => ({
      session_id: 'd1',
      reply,
      patch,
      messages: [
        { role: 'user', text: '帮我审 PR', at: '' },
        { role: 'assistant', text: '先给你一版', at: '' },
        { role: 'user', text: '只审不改', at: '' },
        { role: 'assistant', text: reply, at: '' },
      ],
    });
    api.post.mockImplementationOnce(async () => ({
      ...turn({ name: 'PR 审查', instructions: '审 PR' }, '先给你一版'),
      messages: [
        { role: 'user', text: '帮我审 PR', at: '' },
        { role: 'assistant', text: '先给你一版', at: '' },
      ],
    }));
    api.post.mockImplementationOnce(async () => turn({ instructions: '只审不改' }, '好，已改指令'));
    api.put.mockResolvedValue({ saved: true });
    api.del.mockResolvedValue({ deleted: true });
    at('/team/s1/employees');
    await screen.findByText('emptyTitle');
    fireEvent.click(screen.getByRole('button', { name: /new/ }));
    fireEvent.change(await screen.findByLabelText('create.chat.input'), { target: { value: '帮我审 PR' } });
    fireEvent.click(screen.getByRole('button', { name: 'create.chat.send' }));
    // 等第一版回来再手改，免得它晚到把手改的名字盖掉
    await screen.findByText('先给你一版');
    const name = (await screen.findByLabelText('form.name')) as HTMLInputElement;
    fireEvent.change(name, { target: { value: '我改的名字' } });
    fireEvent.change(screen.getByLabelText('create.chat.input'), { target: { value: '只审不改' } });
    fireEvent.click(screen.getByRole('button', { name: 'create.chat.send' }));
    await screen.findByText('好，已改指令');
    expect(api.post).toHaveBeenLastCalledWith(
      '/team/v1/spaces/s1/employees/draft',
      expect.objectContaining({ message: '只审不改', engine: 'claude', session_id: 'd1', draft: expect.objectContaining({ name: '我改的名字' }) }),
    );
    await expectInstructions('只审不改');
    expect((screen.getByLabelText('form.name') as HTMLInputElement).value).toBe('我改的名字');
    // 手改和 AI 改的都自动存到 Server
    await waitFor(() => expect(api.put).toHaveBeenCalledWith('/team/v1/employee-draft-sessions/d1/draft', { draft: expect.objectContaining({ name: '我改的名字', instructions: '只审不改' }) }));
    fireEvent.click(screen.getByRole('button', { name: 'create.chat.discard' }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/employee-draft-sessions/d1'));
    expect(await screen.findByText('create.ai')).toBeTruthy();
  });

  it('lists unfinished AI drafts in the empty chat column and resumes one with its conversation and edits', async () => {
    routes({
      '/team/v1/spaces/s1/employees/draft-sessions': [
        { id: 'd1', engine: 'codex', name: '审查员', last_message: '好，已改指令', updated_at: '2026-10-02T00:00:00Z' },
      ],
      '/team/v1/employee-draft-sessions/d1': {
        id: 'd1', space_id: 's1', engine: 'codex',
        messages: [{ role: 'user', text: '帮我审 PR', at: '' }, { role: 'assistant', text: '好，已改指令', at: '' }],
        draft: { name: '审查员', instructions: '只审不改', engine: 'codex', model: 'codex-m' },
      },
      '/team/v1/spaces/s1/employees': [],
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
    });
    api.put.mockResolvedValue({ saved: true });
    at('/team/s1/employees');
    await screen.findByText('emptyTitle');
    fireEvent.click(screen.getByRole('button', { name: /new/ }));
    // 只有一份：点一下直接接着做
    fireEvent.click(await screen.findByRole('button', { name: /create.drafts.banner/ }));
    expect(((await screen.findByLabelText('form.name')) as HTMLInputElement).value).toBe('审查员');
    await expectInstructions('只审不改');
    expect(screen.getByRole('radio', { name: 'Codex' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText('好，已改指令')).toBeTruthy();
  });

  it('manual create starts on Claude Code, waits for a name and an avatar', async () => {
    routes({
      '/team/v1/spaces/s1/employees': [],
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/spaces/s1/skills': [{ id: 'sk1', name: 'review', description: 'Review code' }],
    });
    api.post.mockImplementation(async (_path: string, body: Record<string, unknown>) => emp({ ...(body as Partial<TeamEmployee>), id: 'e9' }));
    at('/team/s1/employees');
    expect(await screen.findByText('emptyTitle')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /new/ }));
    await screen.findByLabelText('form.name');
    const submit = screen.getByRole('button', { name: 'create.submit' }) as HTMLButtonElement;
    expect(screen.getByRole('radio', { name: 'Claude Code' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('button', { name: 'form.model' })).toBeTruthy();
    expect(submit.disabled).toBe(true);
    expect(screen.getByText('create.needName')).toBeTruthy();
    // 头像不预设：填了名称也建不了，直到自己选好一张
    expect(pickedAvatar()).toBeNull();
    fireEvent.change(screen.getByLabelText('form.name'), { target: { value: 'Bot' } });
    expect(submit.disabled).toBe(true);
    expect(screen.getByText('create.needAvatar')).toBeTruthy();
    pickAvatar();
    const picked = pickedAvatar();
    expect(picked).toBeTruthy();
    fireEvent.click(await screen.findByRole('switch', { name: /review/ }));
    expect(submit.disabled).toBe(false);
    expect(screen.queryByText('create.needName')).toBeNull();
    expect(screen.queryByText('create.needAvatar')).toBeNull();
    fireEvent.click(submit);
    await waitFor(() => expect(api.post).toHaveBeenCalled());
    const body = api.post.mock.calls[0][1];
    expect(body.avatar).toBe(`preset:${picked}`);
    expect(body.skill_ids).toEqual(['sk1']);
    // 模型、思考强度一开始就是目录第一个模型和它的推荐档，没有「默认」
    expect(body).toMatchObject({ engine: 'claude', model: 'claude-code-m', effort: 'medium' });
  });

  it('新建表单：模型自动取目录第一个，换引擎后重新取，思考强度没有「默认」项', async () => {
    routes({
      '/team/v1/spaces/s1/employees': [],
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/spaces/s1/skills': [],
    });
    api.post.mockImplementation(async (_path: string, body: Record<string, unknown>) => emp({ ...(body as Partial<TeamEmployee>), id: 'e9' }));
    at('/team/s1/employees?new');
    await screen.findByLabelText('form.name');
    const submit = screen.getByRole('button', { name: 'create.submit' }) as HTMLButtonElement;
    fireEvent.change(screen.getByLabelText('form.name'), { target: { value: 'Bot' } });
    pickAvatar();
    await waitFor(() => expect(screen.getByRole('button', { name: 'form.model' }).textContent).toBe('claude-code-m'));
    expect(screen.getByRole('radio', { name: 'effortLevels.medium' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByRole('radio', { name: 'form.effortDefault' })).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'Codex' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'form.model' }).textContent).toBe('codex-m'));
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(api.post).toHaveBeenCalled());
    expect(api.post.mock.calls[0][1]).toMatchObject({ engine: 'codex', model: 'codex-m', effort: 'medium' });
  });

  it('手填的表单切走再回来还在，创建成功后清掉；空白表单不留草稿', async () => {
    routes({
      '/team/v1/spaces/s1/employees': [],
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/spaces/s1/skills': [],
    });
    api.post.mockImplementation(async (_path: string, body: Record<string, unknown>) => emp({ ...(body as Partial<TeamEmployee>), id: 'e9' }));
    at('/team/s1/employees?new');
    await screen.findByLabelText('form.name');
    expect(localStorage.length).toBe(0);
    fireEvent.change(screen.getByLabelText('form.name'), { target: { value: 'Draftie' } });
    await typeInstructions('只审不改');
    expect(localStorage.getItem('team.employeeDraft.s1.awb%3Aalice')).toContain('Draftie');
    // 离开再回来：刚才填的还在
    cleanup();
    teamQueryClient.clear();
    at('/team/s1/employees?new=1');
    expect(((await screen.findByLabelText('form.name')) as HTMLInputElement).value).toBe('Draftie');
    await expectInstructions('只审不改');
    pickAvatar();
    fireEvent.click(screen.getByRole('button', { name: 'create.submit' }));
    await waitFor(() => expect(api.post).toHaveBeenCalled());
    expect(api.post.mock.calls[0][1].instructions).toBe('只审不改');
    await waitFor(() => expect(localStorage.getItem('team.employeeDraft.s1.awb%3Aalice')).toBeNull());
  });

  it('flags a name already used in the space (archived too), blocks create, and lands a server-side clash on the name field', async () => {
    routes({
      '/team/v1/spaces/s1/employees': [emp({ id: 'e5', name: 'Taken', archived_at: '2026-10-01T00:00:00Z' })],
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/spaces/s1/skills': [],
    });
    api.post.mockRejectedValue(
      new TeamApiError("a digital employee named 'Hidden' already exists in this team space", 'team_employee_name_taken', 409),
    );
    at('/team/s1/employees?new');
    await screen.findByLabelText('form.name');
    const name = screen.getByLabelText('form.name') as HTMLInputElement;
    const submit = screen.getByRole('button', { name: 'create.submit' }) as HTMLButtonElement;
    fireEvent.change(name, { target: { value: ' TAKEN ' } });
    expect(await screen.findByText('form.nameTaken')).toBeTruthy();
    expect(name.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByText('create.nameTaken')).toBeTruthy();
    expect(submit.disabled).toBe(true);
    // 本地看不到的员工撞名：服务端报重名，同一句提示回到名称框，不露英文原文
    fireEvent.change(name, { target: { value: 'Hidden' } });
    pickAvatar();
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    expect(await screen.findByText('form.nameTaken')).toBeTruthy();
    expect(document.activeElement).toBe(name);
    expect(submit.disabled).toBe(true);
    expect(screen.queryByText(/already exists/)).toBeNull();
  });

  it('名称、描述超限不静默截断：照实显示字数，超限给提示并禁用创建；并发超范围不夹取', async () => {
    routes({
      '/team/v1/spaces/s1/employees': [],
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/spaces/s1/skills': [],
    });
    at('/team/s1/employees?new');
    await screen.findByLabelText('form.name');
    const name = screen.getByLabelText('form.name') as HTMLInputElement;
    const desc = screen.getByLabelText('form.description') as HTMLTextAreaElement;
    const concurrency = screen.getByLabelText('form.concurrency') as HTMLInputElement;
    const submit = screen.getByRole('button', { name: 'create.submit' }) as HTMLButtonElement;
    pickAvatar();
    fireEvent.change(name, { target: { value: 'n'.repeat(129) } });
    expect(name.value).toHaveLength(129);
    expect(name.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByText('129 / 128')).toBeTruthy();
    expect(screen.getByText('form.nameTooLong')).toBeTruthy();
    expect(submit.disabled).toBe(true);
    fireEvent.change(name, { target: { value: 'Bot' } });
    expect(screen.queryByText('form.nameTooLong')).toBeNull();
    expect(submit.disabled).toBe(false);

    fireEvent.change(desc, { target: { value: 'd'.repeat(256) } });
    expect(desc.value).toHaveLength(256);
    expect(screen.getByText('256 / 255')).toBeTruthy();
    expect(screen.getByText('form.descriptionTooLong')).toBeTruthy();
    expect(submit.disabled).toBe(true);
    fireEvent.change(desc, { target: { value: 'd'.repeat(255) } });
    expect(submit.disabled).toBe(false);

    // 并发：60 不夹成 50，也不发出去；0 同理；合法值照常
    fireEvent.change(concurrency, { target: { value: '60' } });
    expect(concurrency.value).toBe('60');
    expect(screen.getByText('form.concurrencyRange')).toBeTruthy();
    expect(submit.disabled).toBe(true);
    fireEvent.change(concurrency, { target: { value: '0' } });
    expect(concurrency.value).toBe('0');
    expect(submit.disabled).toBe(true);
    fireEvent.change(concurrency, { target: { value: '12' } });
    expect(screen.queryByText('form.concurrencyRange')).toBeNull();
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(api.post).toHaveBeenCalled());
    expect(api.post.mock.calls[0][1]).toMatchObject({ max_concurrent: 12 });
  });

  it('shows server errors in Chinese with the raw message only as a tooltip', async () => {
    routes({ '/team/v1/spaces/s1/employees': [], '/team/v1/spaces/s1/members': MEMBERS, '/team/v1/spaces/s1/skills': [] });
    api.post.mockRejectedValue(new TeamApiError('your account has no home execution node', 'team_no_home_node', 400));
    at('/team/s1/employees?new');
    await screen.findByLabelText('form.name');
    fireEvent.change(screen.getByLabelText('form.name'), { target: { value: 'Bot' } });
    pickAvatar();
    fireEvent.click(screen.getByRole('button', { name: 'create.submit' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('errors.team_no_home_node');
    expect(alert.getAttribute('title')).toBe('your account has no home execution node');
  });

  it('新建页单页：左栏对话带示例、右栏表单；不发话也能直接建。默认 Claude Code，模型和思考强度直接可见，缺名称写原因', async () => {
    routes({
      '/team/v1/spaces/s1/employees': [],
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/spaces/s1/skills': [],
    });
    api.post.mockImplementation(async (_path: string, body: Record<string, unknown>) => emp({ ...(body as Partial<TeamEmployee>), id: 'e9' }));
    at('/team/s1/employees?new');
    const chat = await screen.findByRole('complementary', { name: 'create.chat.title' });
    expect(within(chat).getByRole('group', { name: 'create.examples.title' })).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'Claude Code' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('button', { name: 'form.model' })).toBeTruthy();
    expect(screen.getByRole('radiogroup', { name: 'form.effort' })).toBeTruthy();
    const submit = screen.getByRole('button', { name: 'create.submit' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    expect(screen.getByText('create.needName')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('form.name'), { target: { value: 'Solo' } });
    pickAvatar();
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/employees', expect.objectContaining({ name: 'Solo', engine: 'claude' })));
    expect(api.post.mock.calls.some(([p]) => String(p).includes('draft'))).toBe(false);
  });

  it('没建完的 AI 草稿从入口接着做，对话栏「丢弃草稿」确认后：右栏清空、入口的草稿提示消失、服务端草稿作废', async () => {
    const drafts = [{ id: 'd1', engine: 'codex', name: '审查员', last_message: '好，已改指令', updated_at: '2026-10-02T00:00:00Z' }];
    routes({
      '/team/v1/spaces/s1/employees/draft-sessions': drafts,
      '/team/v1/employee-draft-sessions/d1': {
        id: 'd1', space_id: 's1', engine: 'codex',
        messages: [{ role: 'user', text: '帮我审 PR', at: '' }, { role: 'assistant', text: '好，已改指令', at: '' }],
        draft: { name: '审查员', instructions: '只审不改', engine: 'codex', model: 'codex-m' },
      },
      '/team/v1/spaces/s1/employees': [],
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
    });
    api.del.mockImplementation(async () => {
      drafts.length = 0;
      return { deleted: true };
    });
    dialog.confirm = async () => true;
    at('/team/s1/employees');
    await screen.findByText('emptyTitle');
    fireEvent.click(screen.getByRole('button', { name: /new/ }));
    fireEvent.click(await screen.findByRole('button', { name: /create.drafts.banner/ }));
    expect(((await screen.findByLabelText('form.name')) as HTMLInputElement).value).toBe('审查员');
    fireEvent.click(screen.getByRole('button', { name: 'create.chat.discard' }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/employee-draft-sessions/d1'));
    await waitFor(() => expect(((screen.getByLabelText('form.name')) as HTMLInputElement).value).toBe(''));
    expect(screen.queryByRole('button', { name: /create.drafts.banner/ })).toBeNull();
    expect(screen.getByRole('group', { name: 'create.examples.title' })).toBeTruthy();
  });

  it('AI 起草的草稿改了名字再创建：详情标题是改过的名称，属性栏引擎是 Codex', async () => {
    routes({
      '/team/v1/employees/e9/skills': [],
      '/team/v1/employees/e9/local-skills': [],
      '/team/v1/employees/e9/usage': { employee_id: 'e9', days: 30, totals: null, daily: [] },
      '/team/v1/employees/e9': emp({ id: 'e9', name: 'PR 审查员', engine: 'codex', model: 'codex-m', effort: 'high' }),
      '/team/v1/spaces/s1/employees': [],
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/spaces/s1/skills': [],
    });
    api.post.mockImplementation(async (_path: string, body: Record<string, unknown>) => emp({ ...(body as Partial<TeamEmployee>), id: 'e9' }));
    at('/team/s1/employees?new');
    await screen.findByLabelText('form.name');
    fireEvent.click(screen.getByRole('radio', { name: 'Codex' }));
    fireEvent.change(screen.getByLabelText('form.name'), { target: { value: 'PR 审查员' } });
    pickAvatar();
    fireEvent.click(screen.getByRole('button', { name: 'create.submit' }));
    await screen.findByRole('tab', { name: 'tabs.overview' });
    expect((await screen.findAllByText('PR 审查员')).length).toBeGreaterThan(0);
    expect(within(screen.getByRole('region', { name: 'detail.properties' })).getByText('Codex · codex-m')).toBeTruthy();
  });

  it('filters by engine from a pill menu and hides owner / access columns when narrow', async () => {
    routes({
      '/team/v1/spaces/s1/employees': [emp({ id: 'e1', name: 'Claudy' }), emp({ id: 'e2', name: 'Codexy', engine: 'codex' })],
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
    });
    at('/team/s1/employees');
    await screen.findByText('Claudy');
    expect(screen.getByText('Codexy').getAttribute('title')).toBe('Codexy');
    expect(screen.getAllByRole('columnheader').map((h) => h.textContent)).toContain('columns.owner');
    fireEvent.click(screen.getByRole('button', { name: 'filter.engine' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Codex' }));
    expect(screen.queryByText('Claudy')).toBeNull();
    expect(screen.getByText('Codexy')).toBeTruthy();
  });
});

describe('EmployeeDetailPage', () => {
  it('opens straight on the settings tab from ?tab=settings (the failure card\'s "switch model group")', async () => {
    routes({
      '/team/v1/employees/e1/skills': [],
      '/team/v1/employees/e1/local-skills': [],
      '/team/v1/employees/e1': emp({ can_manage: true }),
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
    });
    at('/team/s1/employees/e1?tab=settings');
    const tab = await screen.findByRole('tab', { name: 'tabs.settings' });
    expect(tab.getAttribute('aria-selected')).toBe('true');
  });

  it('keeps the header and top tabs out of the scrolling body, and pins the settings sub-nav while the form scrolls', async () => {
    routes({
      '/team/v1/employees/e1/skills': [],
      '/team/v1/employees/e1/local-skills': [],
      '/team/v1/employees/e1': emp({ can_manage: true }),
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
    });
    at('/team/s1/employees/e1?tab=settings');
    const settings = await screen.findByRole('tab', { name: 'tabs.settings' });
    const scroller = document.querySelector('[data-team-page-body]')!;
    expect(scroller.contains(settings)).toBe(false);
    expect(scroller.contains(screen.getByRole('button', { name: 'actions.assign' }))).toBe(false);
    const subNav = screen.getByRole('tablist', { name: 'tabs.settings' });
    expect(scroller.contains(subNav)).toBe(true);
    expect(subNav.className).toContain('md:sticky');
  });

  it('hides environment and SSH from people who cannot manage it', async () => {
    routes({
      '/team/v1/employees/e1/skills': [],
      '/team/v1/employees/e1/local-skills': [],
      '/team/v1/employees/e1': emp({ can_manage: false, is_owner: false, mcp_config: null, mcp_config_redacted: true }),
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
    });
    at('/team/s1/employees/e1');
    await screen.findByRole('tab', { name: 'tabs.overview' });
    expect(screen.queryByRole('tab', { name: 'tabs.env' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'tabs.ssh' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'actions.assign' })).toBeTruthy();
    openMenu(screen.getByRole('button', { name: 'actions.more' }));
    expect(await screen.findByRole('menuitem', { name: 'actions.copy' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: /actions.transfer/ })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: /actions.archive/ })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: /actions.delete/ })).toBeNull();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    fireEvent.click(screen.getByRole('tab', { name: 'tabs.settings' }));
    expect(screen.queryByRole('tab', { name: 'tabs.env' })).toBeNull();
    expect(screen.getByRole('tab', { name: 'tabs.history' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'tabs.access' }));
    expect(within(screen.getByRole('region', { name: 'form.access' })).getByRole('radio', { name: 'access.space' })).toHaveProperty('disabled', true);
    fireEvent.click(screen.getByRole('tab', { name: 'tabs.capabilities' }));
    expect(screen.getByRole('tab', { name: 'tabs.instructions' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByRole('textbox', { name: 'form.instructions' })).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'tabs.mcp' }));
    expect(screen.getByText('settings.mcpRedacted')).toBeTruthy();
  });

  it('env values are masked and saved as a map', async () => {
    routes({
      '/team/v1/employees/e1/env': { env: { GITLAB_TOKEN: 'glpat-secret' } },
      '/team/v1/employees/e1': emp({}),
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
    });
    api.put.mockResolvedValue({ env: { GITLAB_TOKEN: 'glpat-new' } });
    at('/team/s1/employees/e1');
    fireEvent.click(await screen.findByRole('tab', { name: 'tabs.settings' }));
    fireEvent.click(screen.getByRole('tab', { name: 'tabs.env' }));
    const value = (await screen.findByDisplayValue('glpat-secret')) as HTMLInputElement;
    expect(value.type).toBe('password');
    const save = screen.getByRole('button', { name: 'common.save' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(value, { target: { value: 'glpat-new' } });
    fireEvent.click(save);
    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith('/team/v1/employees/e1/env', { env: { GITLAB_TOKEN: 'glpat-new' } }),
    );
  });

  it('详情顶栏只有「对话」和实心「分配任务」，编辑 / 复制 / 归档收在「⋯」里，「⋯」顺序固定', async () => {
    routes({
      '/team/v1/employees/e1/skills': [],
      '/team/v1/employees/e1/local-skills': [],
      '/team/v1/employees/e1/usage': { employee_id: 'e1', days: 30, totals: null, daily: [] },
      '/team/v1/employees/e1': emp({}),
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
    });
    at('/team/s1/employees/e1');
    const chat = await screen.findByRole('button', { name: 'actions.chat' });
    const head = chat.closest('header') as HTMLElement;
    expect(within(head).getByRole('button', { name: 'actions.assign' })).toBeTruthy();
    for (const name of ['actions.edit', 'actions.copy', 'actions.archive']) {
      expect(within(head).queryByRole('button', { name })).toBeNull();
    }
    openMenu(within(head).getByRole('button', { name: 'actions.more' }));
    expect((await screen.findAllByRole('menuitem')).map((i) => i.textContent)).toEqual([
      'actions.edit', 'actions.copy', 'actions.copyToSpace', 'actions.transfer', 'actions.archive', 'actions.delete',
    ]);
  });

  it('指令直接在大框里改，保存后重新打开换行还在', async () => {
    let server = emp({ instructions: '第一行' });
    const serve = () =>
      routes({
        '/team/v1/employees/e1/skills': [],
        '/team/v1/employees/e1/local-skills': [],
        '/team/v1/employees/e1/usage': { employee_id: 'e1', days: 30, totals: null, daily: [] },
        '/team/v1/employees/e1': server,
        '/team/v1/spaces/s1/runs': [],
        '/team/v1/spaces/s1/members': MEMBERS,
      });
    serve();
    api.patch.mockImplementation(async (_path: string, body: Partial<TeamEmployee>) => {
      server = emp({ instructions: body.instructions });
      serve();
      return server;
    });
    at('/team/s1/employees/e1');
    fireEvent.click(await screen.findByRole('tab', { name: 'tabs.capabilities' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'form.instructions' }), { target: { value: '第一行\n第二行' } });
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/employees/e1', { instructions: '第一行\n第二行' }));
    fireEvent.click(await screen.findByRole('tab', { name: 'tabs.overview' }));
    fireEvent.click(screen.getByRole('tab', { name: 'tabs.capabilities' }));
    expect((screen.getByRole('textbox', { name: 'form.instructions' }) as HTMLTextAreaElement).value).toBe('第一行\n第二行');
  });

  it('指令改了没保存就离开会先问：「继续编辑」留住改动；保存后出现「已保存」；再改、「放弃修改」回到已保存的内容', async () => {
    let saved = '原文';
    const serve = () =>
      routes({
        '/team/v1/employees/e1/skills': [],
        '/team/v1/employees/e1/local-skills': [],
        '/team/v1/employees/e1/usage': { employee_id: 'e1', days: 30, totals: null, daily: [] },
        '/team/v1/employees/e1': emp({ instructions: saved }),
        '/team/v1/spaces/s1/runs': [],
        '/team/v1/spaces/s1/members': MEMBERS,
      });
    serve();
    api.patch.mockImplementation(async (_path: string, body: Partial<TeamEmployee>) => {
      saved = body.instructions ?? saved;
      serve();
      return emp({ instructions: saved });
    });
    const answers: ('confirm' | 'tertiary')[] = ['confirm', 'tertiary'];
    dialog.confirmThree = async () => answers.shift()!;
    at('/team/s1/employees/e1');
    fireEvent.click(await screen.findByRole('tab', { name: 'tabs.capabilities' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'form.instructions' }), { target: { value: '改过' } });
    fireEvent.click(screen.getByRole('tab', { name: 'tabs.overview' }));
    await waitFor(() => expect(answers).toHaveLength(1));
    expect(screen.getByRole('tab', { name: 'tabs.capabilities' }).getAttribute('aria-selected')).toBe('true');
    expect((screen.getByRole('textbox', { name: 'form.instructions' }) as HTMLTextAreaElement).value).toBe('改过');
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/employees/e1', { instructions: '改过' }));
    expect((await screen.findByRole('status')).textContent).toBe('common.saved');
    fireEvent.change(screen.getByRole('textbox', { name: 'form.instructions' }), { target: { value: '不要了' } });
    fireEvent.click(screen.getByRole('tab', { name: 'tabs.overview' }));
    await waitFor(() => expect(screen.getByRole('tab', { name: 'tabs.overview' }).getAttribute('aria-selected')).toBe('true'));
    fireEvent.click(screen.getByRole('tab', { name: 'tabs.capabilities' }));
    expect((screen.getByRole('textbox', { name: 'form.instructions' }) as HTMLTextAreaElement).value).toBe('改过');
  });

  it('远端刷新改了名字和指令：页面显示新名字，编辑框里没存的字还在', async () => {
    let server = emp({ instructions: '原指令' });
    const serve = () =>
      routes({
        '/team/v1/employees/e1/skills': [],
        '/team/v1/employees/e1/local-skills': [],
        '/team/v1/employees/e1/usage': { employee_id: 'e1', days: 30, totals: null, daily: [] },
        '/team/v1/employees/e1': server,
        '/team/v1/spaces/s1/runs': [],
        '/team/v1/spaces/s1/members': MEMBERS,
      });
    serve();
    at('/team/s1/employees/e1');
    fireEvent.click(await screen.findByRole('tab', { name: 'tabs.capabilities' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'form.instructions' }), { target: { value: '刚打还没保存' } });
    server = emp({ name: 'Renamed', instructions: '远端改过的指令' });
    serve();
    await act(async () => {
      await teamQueryClient.invalidateQueries();
    });
    await waitFor(() => expect(screen.getAllByText('Renamed').length).toBeGreaterThan(0));
    expect((screen.getByRole('textbox', { name: 'form.instructions' }) as HTMLTextAreaElement).value).toBe('刚打还没保存');
  });

  it('详情顶部页签依次是概览 / 工作 / 能力 / 工位 / 设置；能力的小导航是指令 / Skill / MCP / 工具', async () => {
    routes({
      '/team/v1/employees/e1/skills': [],
      '/team/v1/employees/e1/local-skills': [],
      '/team/v1/employees/e1/usage': { employee_id: 'e1', days: 30, totals: null, daily: [] },
      '/team/v1/employees/e1': emp({}),
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
    });
    at('/team/s1/employees/e1');
    const top = (await screen.findByRole('tab', { name: 'tabs.overview' })).closest('[role="tablist"]') as HTMLElement;
    expect(within(top).getAllByRole('tab').map((t) => t.textContent)).toEqual([
      'tabs.overview', 'tabs.work', 'tabs.capabilities', 'tabs.workspace', 'tabs.settings',
    ]);
    fireEvent.click(within(top).getByRole('tab', { name: 'tabs.capabilities' }));
    const sub = screen.getByRole('tablist', { name: 'tabs.capabilities' });
    expect(within(sub).getAllByRole('tab').map((t) => t.textContent)).toEqual(['tabs.instructions', 'tabs.skills', 'tabs.mcp', 'tabs.tools']);
    expect(within(sub).getByRole('tab', { name: 'tabs.instructions' }).getAttribute('aria-selected')).toBe('true');
  });

  it('不是空间管理员的人：「允许管理员工」灰着并写明只有 owner / admin 能改；改同页别的开关，存好后页顶「已保存」，它不动', async () => {
    let server = emp({ is_space_admin: false, allow_manage_employees: false });
    const serve = () =>
      routes({
        '/team/v1/employees/e1/skills': [],
        '/team/v1/employees/e1/local-skills': [],
        '/team/v1/employees/e1/usage': { employee_id: 'e1', days: 30, totals: null, daily: [] },
        '/team/v1/employees/e1': server,
        '/team/v1/spaces/s1/runs': [],
        '/team/v1/spaces/s1/members': MEMBERS,
      });
    serve();
    api.patch.mockImplementation(async (_path: string, body: Partial<TeamEmployee>) => {
      server = emp({ is_space_admin: false, allow_manage_employees: false, ...body });
      serve();
      return server;
    });
    at('/team/s1/employees/e1');
    fireEvent.click(await screen.findByRole('tab', { name: 'tabs.capabilities' }));
    fireEvent.click(screen.getByRole('tab', { name: 'tabs.tools' }));
    const sw = screen.getByRole('switch', { name: 'settings.manageEmployees' }) as HTMLButtonElement;
    expect(sw.disabled).toBe(true);
    expect(screen.getByText('settings.manageEmployeesAdminOnly')).toBeTruthy();
    fireEvent.click(screen.getByRole('switch', { name: 'form.memory' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(1), { timeout: 3000 });
    expect((await screen.findByRole('status')).textContent).toBe('common.saved');
    expect(api.patch.mock.calls[0][1]).not.toHaveProperty('allow_manage_employees');
  });

  it('空间 owner / admin 打开「允许管理员工」自动存：页顶「已保存」，概览的「能力」一行跟着写上它', async () => {
    let server = emp({ is_space_admin: true, allow_manage_employees: false });
    const serve = () =>
      routes({
        '/team/v1/employees/e1/skills': [],
        '/team/v1/employees/e1/local-skills': [],
        '/team/v1/employees/e1/usage': { employee_id: 'e1', days: 30, totals: null, daily: [] },
        '/team/v1/employees/e1': server,
        '/team/v1/spaces/s1/runs': [],
        '/team/v1/spaces/s1/members': MEMBERS,
      });
    serve();
    api.patch.mockImplementation(async (_path: string, body: Partial<TeamEmployee>) => {
      server = emp({ is_space_admin: true, ...body });
      serve();
      return server;
    });
    at('/team/s1/employees/e1');
    fireEvent.click(await screen.findByRole('tab', { name: 'tabs.capabilities' }));
    fireEvent.click(screen.getByRole('tab', { name: 'tabs.tools' }));
    const sw = screen.getByRole('switch', { name: 'settings.manageEmployees' }) as HTMLButtonElement;
    expect(sw.disabled).toBe(false);
    expect(sw.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(sw);
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/employees/e1', expect.objectContaining({ allow_manage_employees: true })), { timeout: 3000 });
    expect((await screen.findByRole('status')).textContent).toBe('common.saved');
    fireEvent.click(screen.getByRole('tab', { name: 'tabs.overview' }));
    expect(within(screen.getByRole('region', { name: 'tabs.capabilities' })).getByText(/detail\.toolShort\.manage/)).toBeTruthy();
  });

  it('transfers ownership to another human member after confirming', async () => {
    routes({
      '/team/v1/employees/e1': emp({}),
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': [...MEMBERS, { user_id: 'ai1', role: 'member', username: 'emp-x', display_name: 'X', kind: 'ai' }],
    });
    api.post.mockResolvedValue(emp({ owner_id: 'u2', owner_name: 'Bob', is_owner: false }));
    at('/team/s1/employees/e1');
    openMenu(await screen.findByRole('button', { name: 'actions.more' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /actions.transfer/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'transfer.to' }).textContent).toBe('transfer.pick');
    fireEvent.click(within(dialog).getByRole('button', { name: 'transfer.to' }));
    const options = await screen.findAllByRole('option');
    expect(options).toHaveLength(1);
    expect(options[0].textContent).toContain('Bob');
    fireEvent.click(options[0]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'transfer.confirm' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/employees/e1/transfer', { owner_id: 'u2' }));
  });
});

describe('EmployeeDetailPage · runs and actions', () => {
  const RUNS = [
    { id: 'r-run', employee_id: 'e1', employee_name: 'Reviewer', issue_id: 'i1', issue_identifier: 'UX-9', issue_title: '演示 sleep', kind: 'issue', status: 'running', trigger_source: 'mention',
      trigger_summary: null, created_at: '2026-10-25T09:00:00Z', started_at: '2026-10-25T09:00:00Z', completed_at: null },
    { id: 'r-fail', employee_id: 'e1', employee_name: 'Reviewer', issue_id: null, kind: 'issue', status: 'failed', trigger_source: 'assign',
      trigger_summary: '[@Reviewer](mention://employee/e1) 看一下\n登录页', created_at: '2026-10-25T08:00:00Z',
      started_at: '2026-10-25T08:00:00Z', completed_at: '2026-10-25T08:15:11Z', usage: { input_tokens: 1000, output_tokens: 500, cache_read_tokens: 0, cache_creation_tokens: 0 } },
    { id: 'r-done', employee_id: 'e1', employee_name: 'Reviewer', issue_id: 'i1', issue_identifier: 'UX-9', issue_title: '演示 sleep', kind: 'issue', status: 'completed', trigger_source: 'assign',
      trigger_summary: null, created_at: '2026-10-25T07:00:00Z', started_at: '2026-10-25T07:00:00Z', completed_at: '2026-10-25T07:01:00Z' },
  ];

  it('shows what it is doing now and what it finished, opens the transcript from a row', async () => {
    routes({
      '/team/v1/employees/e1': emp({}),
      '/team/v1/spaces/s1/runs': RUNS,
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/employees/e1/usage': { employee_id: 'e1', days: 30, totals: null, daily: [] },
    });
    at('/team/s1/employees/e1');
    const now = await screen.findByRole('region', { name: 'runs.now' });
    expect(await within(now).findByText('UX-9')).toBeTruthy();
    expect(within(now).getByText('演示 sleep')).toBeTruthy();
    // 编号和标题随运行列表一起来，不逐个取任务
    expect(api.get.mock.calls.some(([p]) => String(p).startsWith('/team/v1/issues/'))).toBe(false);
    // 标题旁是「工作中 n / 并发上限」，和任务上的「工作中」同一个橙
    expect(screen.getByText('workload.runningOf').getAttribute('data-workload')).toBe('working');
    expect(screen.getByText('workload.runningOf').className).toContain('warning-accent');
    const recent = screen.getByRole('region', { name: 'runs.recent' });
    // 失败的那条没有任务：标题是触发摘要，提及换成名字，不露出 mention:// 链接
    expect(within(recent).getByText('@Reviewer 看一下 登录页')).toBeTruthy();
    expect(within(recent).queryByText(/mention:\/\//)).toBeNull();
    expect(recent.querySelector('[data-run-status="failed"]')).toBeTruthy();
    fireEvent.click(within(recent).getByText('@Reviewer 看一下 登录页'));
    expect((await screen.findByRole('dialog', { name: 'transcript' })).textContent).toBe('r-fail');
  });

  it('stops one in-progress run from its row and all of them from the 「⋯」 menu (only while it has active runs)', async () => {
    const queued = { ...RUNS[0], id: 'r-queued', status: 'queued' };
    routes({
      '/team/v1/employees/e1': emp({}),
      '/team/v1/spaces/s1/runs': [...RUNS, queued],
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/employees/e1/usage': { employee_id: 'e1', days: 30, totals: null, daily: [] },
    });
    const confirm = vi.fn(async () => true);
    dialog.confirm = confirm;
    api.post.mockResolvedValue({ cancelled: 2 });
    at('/team/s1/employees/e1');
    const now = await screen.findByRole('region', { name: 'runs.now' });
    // 进行中每行一个停止按钮，最近完成里没有
    expect(within(now).getAllByRole('button', { name: 'runs.stop' })).toHaveLength(2);
    expect(within(screen.getByRole('region', { name: 'runs.recent' })).queryByRole('button', { name: 'runs.stop' })).toBeNull();
    fireEvent.click(within(now).getAllByRole('button', { name: 'runs.stop' })[0]);
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/runs/r-run/cancel'));
    expect(screen.queryByRole('dialog', { name: 'transcript' })).toBeNull(); // 停止不打开执行记录

    openMenu(screen.getByRole('button', { name: 'actions.more' }));
    const items = (await screen.findAllByRole('menuitem')).map((i) => i.textContent);
    expect(items).toEqual(['actions.edit', 'actions.copy', 'actions.copyToSpace', 'actions.transfer', 'actions.stopAll', 'actions.archive', 'actions.delete']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'actions.stopAll' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/employees/e1/cancel-tasks'));
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
      title: 'actions.stopAllConfirmTitle',
      description: 'actions.stopAllConfirmBodyactions.stopAllRunningNoteactions.stopAllIrreversible',
      confirmText: 'actions.stopAll',
    }));
  });

  it('hides 「停止全部运行」 from people who cannot manage the employee', async () => {
    routes({
      '/team/v1/employees/e1': emp({ can_manage: false, is_owner: false }),
      '/team/v1/spaces/s1/runs': RUNS,
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/employees/e1/usage': { employee_id: 'e1', days: 30, totals: null, daily: [] },
    });
    at('/team/s1/employees/e1');
    const now = await screen.findByRole('region', { name: 'runs.now' });
    expect(within(now).getByRole('button', { name: 'runs.stop' })).toBeTruthy(); // 停一次运行任何成员都能按
    openMenu(screen.getByRole('button', { name: 'actions.more' }));
    expect((await screen.findAllByRole('menuitem')).map((i) => i.textContent)).not.toContain('actions.stopAll');
  });

  it('lists every run on the runs tab and filters failed ones', async () => {
    routes({
      '/team/v1/employees/e1': emp({}),
      '/team/v1/spaces/s1/runs': RUNS,
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/employees/e1/usage': { employee_id: 'e1', days: 30, totals: null, daily: [] },
    });
    at('/team/s1/employees/e1');
    fireEvent.click(await screen.findByRole('button', { name: /runs.showAll/ }));
    expect(document.querySelectorAll('tr[data-run-id]')).toHaveLength(3);
    expect(screen.getByText(/^1\.5k$/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: /runs.filters.failed/ }));
    expect([...document.querySelectorAll('tr[data-run-id]')].map((r) => r.getAttribute('data-run-id'))).toEqual(['r-fail']);
  });

  it('runs tab: task title links to the issue, own chat runs link to the chat, the row opens the transcript', async () => {
    const chatRun = {
      id: 'r-chat', employee_id: 'e1', employee_name: 'Reviewer', issue_id: null, chat_id: 'c1', chat_title: '排查测试', kind: 'chat',
      status: 'completed', trigger_source: 'chat', trigger_summary: null, created_at: '2026-10-25T10:00:00Z',
      started_at: '2026-10-25T10:00:00Z', completed_at: '2026-10-25T10:01:00Z',
    };
    routes({
      '/team/v1/employees/e1': emp({}),
      '/team/v1/spaces/s1/runs': [chatRun, ...RUNS],
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/employees/e1/usage': { employee_id: 'e1', days: 30, totals: null, daily: [] },
    });
    const router = at('/team/s1/employees/e1');
    fireEvent.click(await screen.findByRole('button', { name: /runs.showAll/ }));
    expect(api.get).toHaveBeenCalledWith(expect.stringContaining('include_chats=true'));
    const chatRow = document.querySelector('tr[data-run-id="r-chat"]') as HTMLElement;
    // 窄窗口时收起的「触发方式 · tokens」在标题下一行
    expect(chatRow.textContent).toContain('trigger.chat · runs.tokensInline');
    fireEvent.click(within(chatRow).getByText('排查测试'));
    expect(screen.queryByRole('dialog', { name: 'transcript' })).toBeNull();
    await waitFor(() => expect(router.state.location.pathname).toBe('/team/s1/chat'));
    expect(router.state.location.search).toBe('?session=c1&employee=e1');

    await router.navigate('/team/s1/employees/e1');
    fireEvent.click(await screen.findByRole('button', { name: /runs.showAll/ }));
    const done = await waitFor(() => {
      const row = document.querySelector('tr[data-run-id="r-done"]') as HTMLElement;
      within(row).getByText('演示 sleep');
      return row;
    });
    fireEvent.click(within(done).getByText('trigger.assign'));
    expect((await screen.findByRole('dialog', { name: 'transcript' })).textContent).toBe('r-done');
    fireEvent.click(within(done).getByText('演示 sleep'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/team/s1/issues/i1'));
  });

  it('运行失败、有任务：「最近完成」行带任务编号、标题和「失败」；点行开执行记录；「运行」页签筛「失败」后那一行仍有编号', async () => {
    const failed = {
      id: 'r-fi', employee_id: 'e1', employee_name: 'Reviewer', issue_id: 'i2', issue_identifier: 'UX-12', issue_title: '修登录页',
      kind: 'issue', status: 'failed', trigger_source: 'assign', trigger_summary: null,
      created_at: '2026-10-25T11:00:00Z', started_at: '2026-10-25T11:00:00Z', completed_at: '2026-10-25T11:02:00Z',
    };
    routes({
      '/team/v1/employees/e1': emp({}),
      '/team/v1/spaces/s1/runs': [failed],
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/employees/e1/usage': { employee_id: 'e1', days: 30, totals: null, daily: [] },
    });
    at('/team/s1/employees/e1');
    const recent = await screen.findByRole('region', { name: 'runs.recent' });
    const row = recent.querySelector('[data-run-id="r-fi"]') as HTMLElement;
    expect(row).toBeTruthy();
    expect(within(row).getByText('UX-12')).toBeTruthy();
    expect(within(row).getByText('修登录页')).toBeTruthy();
    expect(within(row).getByText('status.failed')).toBeTruthy();
    expect(row.textContent).not.toContain('mention://');
    expect(within(screen.getByRole('region', { name: 'runs.now' })).getByText('runs.nowEmpty')).toBeTruthy();
    fireEvent.click(within(row).getByText('修登录页'));
    expect((await screen.findByRole('dialog', { name: 'transcript' })).textContent).toBe('r-fi');
    fireEvent.click(screen.getByRole('button', { name: /runs.showAll/ }));
    fireEvent.click(screen.getByRole('radio', { name: /runs.filters.failed/ }));
    const tr = document.querySelector('tr[data-run-id="r-fi"]') as HTMLElement;
    expect(tr).toBeTruthy();
    expect(within(tr).getByText('UX-12')).toBeTruthy();
    expect(within(tr).getByRole('button', { name: 'transcript' })).toBeTruthy();
    // 编号和标题都随运行列表来，「运行」页签不逐个取任务
    expect(api.get.mock.calls.some(([p]) => String(p).startsWith('/team/v1/issues/'))).toBe(false);
  });

  it('a row in the 「运行」 tab takes focus and Enter opens its transcript', async () => {
    routes({
      '/team/v1/employees/e1': emp({}),
      '/team/v1/spaces/s1/runs': RUNS,
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/employees/e1/usage': { employee_id: 'e1', days: 30, totals: null, daily: [] },
    });
    at('/team/s1/employees/e1');
    fireEvent.click(await screen.findByRole('button', { name: /runs.showAll/ }));
    const row = document.querySelector('tr[data-run-id="r-done"]') as HTMLElement;
    expect(row.tabIndex).toBe(0);
    fireEvent.keyDown(row, { key: 'Enter' });
    expect((await screen.findByRole('dialog', { name: 'transcript' })).textContent).toBe('r-done');
  });

  it('assign work opens a new issue with this employee as assignee; edit jumps to settings', async () => {
    routes({
      '/team/v1/employees/e1': emp({}),
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/employees/e1/usage': { employee_id: 'e1', days: 30, totals: null, daily: [] },
    });
    at('/team/s1/employees/e1');
    fireEvent.click(await screen.findByRole('button', { name: 'actions.assign' }));
    expect(JSON.parse((await screen.findByRole('dialog', { name: 'create-issue' })).textContent!)).toEqual({
      assignee_type: 'employee',
      assignee_id: 'e1',
    });
    openMenu(screen.getByRole('button', { name: 'actions.more' }));
    const items = (await screen.findAllByRole('menuitem')).map((i) => i.textContent);
    expect(items).toEqual(['actions.edit', 'actions.copy', 'actions.copyToSpace', 'actions.transfer', 'actions.archive', 'actions.delete']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'actions.edit' }));
    expect(screen.getByRole('tab', { name: 'tabs.settings' }).getAttribute('aria-selected')).toBe('true');
  });

  it('edits instructions in place with a single save', async () => {
    routes({
      '/team/v1/employees/e1': emp({ instructions: '第一行' }),
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/employees/e1/usage': { employee_id: 'e1', days: 30, totals: null, daily: [] },
    });
    api.patch.mockResolvedValue(emp({ instructions: '第一行\n第二行' }));
    at('/team/s1/employees/e1');
    fireEvent.click(await screen.findByRole('tab', { name: 'tabs.capabilities' }));
    const box = screen.getByRole('textbox', { name: 'form.instructions' });
    const save = screen.getByRole('button', { name: 'common.save' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(box, { target: { value: '第一行\n第二行' } });
    fireEvent.click(save);
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/employees/e1', { instructions: '第一行\n第二行' }));
    expect(screen.queryByRole('button', { name: 'actions.edit' })).toBeNull();
    expect((await screen.findByRole('status')).textContent).toBe('common.saved');
  });

  it('设置分页：小导航是常规 / 谁能用 / 环境变量 / SSH 主机 / 改动记录，能力多一页「工具」；常规里没有谁能用和工具开关', async () => {
    routes({
      '/team/v1/employees/e1/skills': [],
      '/team/v1/employees/e1/local-skills': [],
      '/team/v1/employees/e1': emp({}),
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/spaces/s1/employees': [emp({})],
      '/team/v1/employees/e1/usage': { employee_id: 'e1', days: 30, totals: null, daily: [] },
    });
    at('/team/s1/employees/e1');
    fireEvent.click(await screen.findByRole('tab', { name: 'tabs.settings' }));
    const subNav = (label: string) =>
      within(screen.getByRole('tablist', { name: label })).getAllByRole('tab').map((t) => t.textContent);
    expect(subNav('tabs.settings')).toEqual(['tabs.general', 'tabs.access', 'tabs.env', 'tabs.ssh', 'tabs.history']);
    expect(screen.getByLabelText('form.name')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'form.access' })).toBeNull();
    expect(screen.queryByRole('switch', { name: 'form.memory' })).toBeNull();
    expect(screen.queryByRole('switch', { name: 'settings.manageEmployees' })).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'tabs.capabilities' }));
    expect(subNav('tabs.capabilities')).toEqual(['tabs.instructions', 'tabs.skills', 'tabs.mcp', 'tabs.tools']);
    fireEvent.click(screen.getByRole('tab', { name: 'tabs.tools' }));
    for (const name of ['form.memory', 'form.sshTool', 'form.docsTool', 'form.hostTool', 'settings.manageEmployees']) {
      expect(screen.getByRole('switch', { name })).toBeTruthy();
    }
  });

  it('settings 没有保存按钮：改完停手自动存本页字段，页顶显示保存中 / 已保存；谁能用在自己那页单独存', async () => {
    routes({
      '/team/v1/employees/e1': emp({}),
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/spaces/s1/employees': [emp({})],
      '/team/v1/employees/e1/usage': { employee_id: 'e1', days: 30, totals: null, daily: [] },
    });
    api.patch.mockImplementation(async (_path: string, body: Partial<TeamEmployee>) => emp({ ...body }));
    at('/team/s1/employees/e1');
    fireEvent.click(await screen.findByRole('tab', { name: 'tabs.settings' }));
    expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull();
    fireEvent.change(screen.getByLabelText('form.name'), { target: { value: 'Renamed' } });
    expect(screen.getByRole('status').textContent).toBe('common.saving');
    expect(api.patch).not.toHaveBeenCalled();
    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(1), { timeout: 3000 });
    expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull();
    const body = api.patch.mock.calls[0][1];
    expect(body).toMatchObject({ name: 'Renamed' });
    for (const k of ['instructions', 'mcp_config', 'access', 'access_members', 'memory_enabled', 'allow_manage_employees']) {
      expect(body).not.toHaveProperty(k);
    }
    expect((await screen.findByRole('status')).textContent).toBe('common.saved');
    fireEvent.click(screen.getByRole('tab', { name: 'tabs.access' }));
    const access = screen.getByRole('region', { name: 'form.access' });
    fireEvent.click(within(access).getByRole('radio', { name: 'access.space' }));
    expect(within(access).queryByRole('button', { name: 'common.save' })).toBeNull();
    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(2), { timeout: 3000 });
    expect(api.patch.mock.calls[1][1]).toEqual({ access: 'space', access_members: [] });
  });

  it('谁能用选「指定成员」：成员从带头像的弹出列表里勾，框里列出选中的人，保存带上名单', async () => {
    routes({
      '/team/v1/employees/e1': emp({}),
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/spaces/s1/employees': [emp({})],
      '/team/v1/employees/e1/usage': { employee_id: 'e1', days: 30, totals: null, daily: [] },
    });
    api.patch.mockImplementation(async (_path: string, body: Partial<TeamEmployee>) => emp({ ...body }));
    at('/team/s1/employees/e1');
    fireEvent.click(await screen.findByRole('tab', { name: 'tabs.settings' }));
    fireEvent.click(screen.getByRole('tab', { name: 'tabs.access' }));
    const access = screen.getByRole('region', { name: 'form.access' });
    expect(within(access).getAllByRole('radio').map((radio) => (radio as HTMLInputElement).value))
      .toEqual(['private', 'space', 'members']);
    fireEvent.click(within(access).getByRole('radio', { name: 'access.members' }));
    const field = within(access).getByRole('button', { name: 'access.members' });
    expect(field.textContent).toBe('access.pickMembers');
    expect(within(access).queryByRole('checkbox')).toBeNull();
    fireEvent.click(field);
    const bob = await screen.findByRole('option', { name: 'Bob' });
    expect(bob.querySelector('[data-avatar]')).toBeTruthy();
    fireEvent.click(bob);
    expect(field.textContent).toContain('Bob');
    await waitFor(() => expect(api.patch).toHaveBeenCalled(), { timeout: 3000 });
    expect(api.patch.mock.calls.at(-1)![1]).toMatchObject({ access: 'members', access_members: ['u2'] });
  });

  it('a space admin who is not the owner saves without touching 谁能用', async () => {
    routes({
      '/team/v1/employees/e1': emp({ is_owner: false }),
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/spaces/s1/employees': [emp({})],
      '/team/v1/employees/e1/usage': { employee_id: 'e1', days: 30, totals: null, daily: [] },
    });
    api.patch.mockImplementation(async (_path: string, body: Partial<TeamEmployee>) => emp({ is_owner: false, ...body }));
    at('/team/s1/employees/e1');
    fireEvent.click(await screen.findByRole('tab', { name: 'tabs.settings' }));
    fireEvent.change(screen.getByLabelText('form.name'), { target: { value: 'Renamed' } });
    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(1), { timeout: 3000 });
    expect(api.patch.mock.calls[0][1]).not.toHaveProperty('access');
    expect(api.patch.mock.calls[0][1]).not.toHaveProperty('access_members');
  });

  it('settings 自动存：离开输入框立刻存；名称为空不存并提示；存失败显示报错且不自动重试', async () => {
    routes({
      '/team/v1/employees/e1': emp({}),
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/spaces/s1/employees': [emp({})],
      '/team/v1/employees/e1/usage': { employee_id: 'e1', days: 30, totals: null, daily: [] },
    });
    api.patch.mockImplementation(async (_path: string, body: Partial<TeamEmployee>) => emp({ ...body }));
    at('/team/s1/employees/e1');
    fireEvent.click(await screen.findByRole('tab', { name: 'tabs.settings' }));
    const name = screen.getByLabelText('form.name');
    fireEvent.change(name, { target: { value: '' } });
    expect(screen.getByText('settings.needName')).toBeTruthy();
    fireEvent.blur(name);
    await new Promise((r) => setTimeout(r, 800));
    expect(api.patch).not.toHaveBeenCalled();
    // 失焦不等防抖，马上存
    fireEvent.change(name, { target: { value: 'Quick' } });
    fireEvent.blur(name);
    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(1), { timeout: 300 });
    expect((await screen.findByRole('status')).textContent).toBe('common.saved');
    // 存失败：报错，不自己重试
    api.patch.mockRejectedValue(new Error('boom'));
    fireEvent.change(name, { target: { value: 'Quick2' } });
    expect(await screen.findByRole('alert', {}, { timeout: 3000 })).toBeTruthy();
    await new Promise((r) => setTimeout(r, 900));
    expect(api.patch).toHaveBeenCalledTimes(2);
  });

  it('settings 自动存：刚改完就切到别的页签，没等到防抖也会补存，不弹放弃修改', async () => {
    routes({
      '/team/v1/employees/e1': emp({}),
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/spaces/s1/employees': [emp({})],
      '/team/v1/employees/e1/usage': { employee_id: 'e1', days: 30, totals: null, daily: [] },
    });
    api.patch.mockImplementation(async (_path: string, body: Partial<TeamEmployee>) => emp({ ...body }));
    at('/team/s1/employees/e1');
    fireEvent.click(await screen.findByRole('tab', { name: 'tabs.settings' }));
    fireEvent.change(screen.getByLabelText('form.name'), { target: { value: 'Leaving' } });
    fireEvent.click(screen.getByRole('tab', { name: 'tabs.overview' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(1));
    expect(api.patch.mock.calls[0][1]).toMatchObject({ name: 'Leaving' });
  });

  it('空间 owner / admin 能打开「允许管理员工」，保存时带上它', async () => {
    const open = async (over: Partial<TeamEmployee>) => {
      routes({
        '/team/v1/employees/e1': emp(over),
        '/team/v1/spaces/s1/runs': [],
        '/team/v1/spaces/s1/members': MEMBERS,
        '/team/v1/spaces/s1/employees': [emp({})],
        '/team/v1/employees/e1/usage': { employee_id: 'e1', days: 30, totals: null, daily: [] },
      });
      api.patch.mockImplementation(async (_path: string, body: Partial<TeamEmployee>) => emp({ ...over, ...body }));
      at('/team/s1/employees/e1');
      fireEvent.click(await screen.findByRole('tab', { name: 'tabs.capabilities' }));
      fireEvent.click(screen.getByRole('tab', { name: 'tabs.tools' }));
      return screen.getByRole('switch', { name: 'settings.manageEmployees' }) as HTMLButtonElement;
    };
    const sw = await open({ is_space_admin: true });
    expect(sw.disabled).toBe(false);
    fireEvent.click(sw);
    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(1), { timeout: 3000 });
    expect(api.patch.mock.calls[0][1]).toEqual({ memory_enabled: true, ssh_enabled: true, docs_enabled: true, host_enabled: true, allow_manage_employees: true });
  });

  it('员工所有者不是空间管理员时「允许管理员工」不可改、保存也不带它', async () => {
    routes({
      '/team/v1/employees/e1': emp({ is_space_admin: false, allow_manage_employees: true }),
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/spaces/s1/employees': [emp({})],
      '/team/v1/employees/e1/usage': { employee_id: 'e1', days: 30, totals: null, daily: [] },
    });
    api.patch.mockImplementation(async (_path: string, body: Partial<TeamEmployee>) => emp({ allow_manage_employees: true, ...body }));
    at('/team/s1/employees/e1');
    fireEvent.click(await screen.findByRole('tab', { name: 'tabs.capabilities' }));
    fireEvent.click(screen.getByRole('tab', { name: 'tabs.tools' }));
    const sw = screen.getByRole('switch', { name: 'settings.manageEmployees' }) as HTMLButtonElement;
    expect(sw.disabled).toBe(true);
    expect(sw.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('switch', { name: 'form.hostTool' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(1), { timeout: 3000 });
    expect(api.patch.mock.calls[0][1]).toMatchObject({ host_enabled: false });
    expect(api.patch.mock.calls[0][1]).not.toHaveProperty('allow_manage_employees');
  });

  it('an archived employee says so under the header and restores from there', async () => {
    routes({
      '/team/v1/employees/e1': emp({ archived_at: '2026-10-02T00:00:00Z' }),
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/employees/e1/usage': { employee_id: 'e1', days: 30, totals: null, daily: [] },
    });
    api.post.mockResolvedValue(emp({}));
    at('/team/s1/employees/e1');
    expect(await screen.findByText('detail.archivedBanner')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'actions.assign' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'actions.restore' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/employees/e1/restore'));
  });

  it('deletes an archived employee after confirming, showing how much disk it frees', async () => {
    routes({
      '/team/v1/employees/e1/disk-usage': { bytes: 3 * 1024 ** 3 },
      '/team/v1/employees/e1': emp({ archived_at: '2026-10-02T00:00:00Z' }),
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/employees/e1/usage': { employee_id: 'e1', days: 30, totals: null, daily: [] },
      '/team/v1/spaces/s1/employees': [],
    });
    const confirm = vi.fn(async () => true);
    dialog.confirm = confirm;
    api.del.mockResolvedValue({ id: 'e1', deleted: true });
    const router = at('/team/s1/employees/e1');
    await screen.findByText('detail.archivedBanner');
    openMenu(screen.getByRole('button', { name: 'actions.more' }));
    const items = (await screen.findAllByRole('menuitem')).map((i) => i.textContent);
    expect(items.slice(-1)).toEqual(['actions.delete']);
    expect(items).not.toContain('actions.archive');
    fireEvent.click(screen.getByRole('menuitem', { name: 'actions.delete' }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/employees/e1'));
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
      description: 'actions.deleteConfirmBody actions.deleteFrees', confirmText: 'actions.delete',
    }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/team/s1/employees'));
  });

  it('flags a rename that clashes with another employee and keeps save off', async () => {
    routes({
      '/team/v1/employees/e1': emp({}),
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/spaces/s1/employees': [emp({}), emp({ id: 'e2', name: 'Other' })],
      '/team/v1/employees/e1/usage': { employee_id: 'e1', days: 30, totals: null, daily: [] },
    });
    at('/team/s1/employees/e1');
    fireEvent.click(await screen.findByRole('tab', { name: 'tabs.settings' }));
    const name = screen.getByLabelText('form.name');
    fireEvent.change(name, { target: { value: 'Other' } });
    expect(await screen.findByText('form.nameTaken')).toBeTruthy();
    expect(screen.getByText('settings.nameTaken')).toBeTruthy();
    // 重名不存，哪怕等过了防抖时间
    await new Promise((r) => setTimeout(r, 800));
    expect(api.patch).not.toHaveBeenCalled();
    // 只差大小写、首尾空格也算重名，和服务端一样
    fireEvent.change(name, { target: { value: ' other ' } });
    await waitFor(() => expect(screen.getByText('form.nameTaken')).toBeTruthy());
    await new Promise((r) => setTimeout(r, 800));
    expect(api.patch).not.toHaveBeenCalled();
    // 改回自己的名字不算重名
    fireEvent.change(name, { target: { value: 'Reviewer' } });
    await waitFor(() => expect(screen.queryByText('form.nameTaken')).toBeNull());
  });

  it('properties panel: owner, model, last 7 days, created with number, tools on; rows jump to their tabs', async () => {
    routes({
      '/team/v1/employees/e1/skills': [],
      '/team/v1/employees/e1/local-skills': [],
      '/team/v1/employees/e1/usage': { employee_id: 'e1', days: 30, totals: null, daily: [] },
      '/team/v1/employees/e1': emp({
        number: 7,
        docs_enabled: false,
        allow_manage_employees: true,
        skills: [{ id: 'sk1', name: 'review', description: '', enabled: true }],
      }),
      '/team/v1/spaces/s1/usage': [],
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
    });
    at('/team/s1/employees/e1');
    const props = await screen.findByRole('region', { name: 'detail.properties' });
    // 引擎 · 模型、所有者挪到属性栏，标题区不再重复
    expect(within(props).getByText('Claude Code · claude-code-m')).toBeTruthy();
    expect(within(props).getByText('Alice')).toBeTruthy();
    expect(screen.queryByText('detail.ownedBy')).toBeNull();
    expect(within(props).getByText('detail.runCount')).toBeTruthy();
    // 工号跟在创建时间后面，不露出 emp- 登录名
    expect(within(props).getByText('· detail.number 7')).toBeTruthy();
    expect(within(props).queryByText(/emp-/)).toBeNull();
    // 能力：只列开着的工具
    const caps = screen.getByRole('region', { name: 'tabs.capabilities' });
    expect(within(caps).getByText('detail.toolShort.memory · detail.toolShort.ssh · detail.toolShort.host · detail.toolShort.manage')).toBeTruthy();
    fireEvent.click(within(caps).getByRole('button', { name: 'detail.skillCount' }));
    expect(screen.getByRole('tab', { name: 'tabs.skills' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(within(props).getByRole('button', { name: 'detail.allSettings' }));
    expect(screen.getByRole('tab', { name: 'tabs.general' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(within(caps).getByRole('button', { name: /detail\.toolShort\.memory/ }));
    expect(screen.getByRole('tab', { name: 'tabs.tools' }).getAttribute('aria-selected')).toBe('true');
  });

  it('change history: who changed what, tool changes link to the run, env reads stand out, long text expands to a diff', async () => {
    const base = { space_id: 's1', employee_id: 'e1', users: {}, run_id: null, run: null, action: 'update' };
    routes({
      '/team/v1/employees/e1/revisions': {
        has_more: false,
        next_cursor: null,
        revisions: [
          { ...base, id: 'v3', actor_type: 'member', actor_id: 'u1', actor_name: 'Alice', action: 'env_read', field: 'custom_env',
            old: null, new: { keys: ['GITLAB_TOKEN'] }, created_at: '2026-10-26T03:00:00Z' },
          { ...base, id: 'v2', actor_type: 'employee', actor_id: 'e2', actor_name: 'Helper', field: 'instructions', old: 'a\nb', new: 'a\nc',
            run_id: 'r9', run: { id: 'r9', kind: 'issue', issue_id: 'i1', chat_id: null, issue_identifier: 'UX-9', issue_title: '调指令' },
            created_at: '2026-10-26T02:00:00Z' },
          { ...base, id: 'v1', actor_type: 'member', actor_id: 'u1', actor_name: 'Alice', field: 'model', old: 'm1', new: 'm2',
            created_at: '2026-10-26T01:00:00Z' },
        ],
      },
      '/team/v1/runs/r9': { id: 'r9' },
      '/team/v1/employees/e1': emp({}),
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/employees/e1/usage': { employee_id: 'e1', days: 30, totals: null, daily: [] },
    });
    at('/team/s1/employees/e1');
    fireEvent.click(await screen.findByRole('tab', { name: 'tabs.settings' }));
    fireEvent.click(screen.getByRole('tab', { name: 'tabs.history' }));
    const env = await screen.findByText('revisions.envRead');
    expect(env.closest('[data-revision-action="env_read"]')?.textContent).toContain('GITLAB_TOKEN');
    const model = document.querySelector('[data-revision-field="model"]') as HTMLElement;
    expect(model.textContent).toContain('m1');
    expect(model.textContent).toContain('m2');
    const ins = document.querySelector('[data-revision-field="instructions"]') as HTMLElement;
    expect(within(ins).getByText('revisions.byEmployee')).toBeTruthy();
    expect(ins.querySelector<HTMLElement>('[data-avatar="employee"]')?.style.borderRadius).toBe('4px');
    expect(ins.querySelector('time')?.dateTime).toBe('2026-10-26T02:00:00Z');
    expect(ins.querySelector('time')?.title).toBeTruthy();
    fireEvent.click(within(ins).getByText('revisions.showDiff'));
    expect([...ins.querySelectorAll('[data-diff]')].map((n) => n.getAttribute('data-diff'))).toEqual(['same', 'del', 'add']);
    fireEvent.click(within(ins).getByText('revisions.openRun'));
    expect((await screen.findByRole('dialog', { name: 'transcript' })).textContent).toBe('r9');
    fireEvent.click(within(ins).getByText('UX-9 调指令'));
    expect(await screen.findByText('issue-page')).toBeTruthy();
  });

  it('asks before leaving instructions with unsaved changes; the main button keeps editing', async () => {
    routes({
      '/team/v1/employees/e1': emp({ instructions: '第一行' }),
      '/team/v1/spaces/s1/runs': [],
      '/team/v1/spaces/s1/members': MEMBERS,
      '/team/v1/employees/e1/usage': { employee_id: 'e1', days: 30, totals: null, daily: [] },
    });
    const answers: ('confirm' | 'tertiary')[] = ['confirm', 'tertiary'];
    const asked: string[] = [];
    dialog.confirmThree = async (o) => {
      asked.push(`${o.confirmText}|${o.tertiaryText}`);
      return answers.shift()!;
    };
    at('/team/s1/employees/e1');
    fireEvent.click(await screen.findByRole('tab', { name: 'tabs.capabilities' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'form.instructions' }), { target: { value: '改了没存' } });
    // 主按钮「继续编辑」：留在指令页，改动还在
    fireEvent.click(screen.getByRole('tab', { name: 'tabs.overview' }));
    await waitFor(() => expect(asked).toEqual(['unsaved.keep|unsaved.discard']));
    expect((screen.getByRole('textbox', { name: 'form.instructions' }) as HTMLTextAreaElement).value).toBe('改了没存');
    // 「放弃修改」：切走
    fireEvent.click(screen.getByRole('tab', { name: 'tabs.overview' }));
    await waitFor(() => expect(screen.getByRole('tab', { name: 'tabs.overview' }).getAttribute('aria-selected')).toBe('true'));
    expect(asked).toHaveLength(2);
    // 没改动时不问
    fireEvent.click(screen.getByRole('tab', { name: 'tabs.settings' }));
    fireEvent.click(screen.getByRole('tab', { name: 'tabs.history' }));
    expect(asked).toHaveLength(2);
  });
});

describe('employee helpers', () => {
  it('gives same-prefix names different fallback avatars', () => {
    const a = fallbackPreset('acc-ux-前端助手').key;
    const b = fallbackPreset('acc-ux-后端工程师').key;
    expect(a).not.toEqual(b);
    expect(fallbackPreset('acc-ux-前端助手').key).toEqual(a);
  });

  it('puts running before queued and sorts finished runs newest first', () => {
    const run = (id: string, status: string, created: string, completed: string | null = null) =>
      ({ id, status, created_at: created, completed_at: completed }) as never;
    const { active, done } = splitRuns([
      run('q', 'queued', '1'),
      run('r', 'running', '2'),
      run('old', 'completed', '0', '2026-10-01'),
      run('new', 'failed', '0', '2026-10-02'),
    ]);
    expect(active.map((r: { id: string }) => r.id)).toEqual(['r', 'q']);
    expect(done.map((r: { id: string }) => r.id)).toEqual(['new', 'old']);
    expect(plainSummary('[@A](mention://member/u1) 和 [UX-1](mention://issue/i1)\n看看')).toBe('@A 和 UX-1 看看');
  });
});
