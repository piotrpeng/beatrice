// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() }));
const space = vi.hoisted(() => ({ role: 'owner', settings: {} as Record<string, unknown>, refresh: vi.fn() }));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}:${JSON.stringify(o)}` : k),
    i18n: { language: 'zh-CN' },
  }),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: async () => true }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('../events', () => ({ useTeamEvents: () => {} }));
vi.mock('../nav', async (orig) => ({ ...(await orig<typeof import('../nav')>()), useTeamSpaceId: () => 's1' }));
vi.mock('../spaces/useSpace', () => ({
  useSpace: () => ({ space: { id: 's1', issue_prefix: 'ACM', role: space.role, settings: space.settings }, members: [], refresh: space.refresh }),
}));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));

import { TeamApiError } from '../api';
import { teamQueryClient } from '../query/client';
import { issueListKeys } from '../query/queries';
import { CodeSettings, connectErrorText, mergeStatusValue } from '../pages/settings/CodeSettings';
import { toast } from '@/lib/toast';
import type { IssuePullRequests } from '../vcs/types';
import { PullRequestsSection } from '../vcs/PullRequestsSection';

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function openMenu(trigger: HTMLElement) {
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.keyDown(trigger, { key: 'Enter' });
}

const PRS: IssuePullRequests = {
  pull_requests: [
    {
      id: 'pr1', provider: 'gitlab', repo: 'grp/app', repo_owner: 'grp', repo_name: 'app', number: 12, title: 'Fix login',
      state: 'open', html_url: 'http://g/grp/app/-/merge_requests/12', branch: 'acm-1', author_login: 'root',
      ci_state: 'failed', ci_url: 'http://g/p/1', changed_files: '3', merge_status: 'conflict', merged_at: null,
      linked_by_type: 'system', link_source: 'title',
    },
    {
      id: 'pr2', provider: 'gitlab', repo: 'grp/app', repo_owner: 'grp', repo_name: 'app', number: 13, title: 'Docs',
      state: 'merged', html_url: '', branch: '', author_login: '', ci_state: 'passed', ci_url: '', changed_files: '1',
      merge_status: '', merged_at: 'x',
    },
  ],
  auto_complete: {
    state: 'waiting', pull_request_ids: ['pr1'], pull_requests: '!12', issue_disabled: false, workspace_enabled: true,
    target_status: 'done', target_status_name: 'Done',
  },
};

beforeEach(() => {
  teamQueryClient.clear();
  Element.prototype.scrollIntoView ??= () => {};
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  Object.assign(window, { electronAPI: { openExternal: vi.fn() } });
  for (const fn of Object.values(api)) fn.mockReset();
  vi.mocked(toast.info).mockClear();
  space.role = 'owner';
  space.settings = {};
});
afterEach(cleanup);

describe('PullRequestsSection', () => {
  const renderSection = () =>
    render(
      <MemoryRouter>
        <PullRequestsSection issueId="i1" identifier="ACM-1" />
      </MemoryRouter>,
    );

  it('列出 MR、状态徽标、CI 条和合并说明', async () => {
    api.get.mockResolvedValue(PRS);
    renderSection();
    await screen.findByText('Fix login');
    expect(api.get).toHaveBeenCalledWith('/team/v1/issues/i1/pull-requests');
    const rows = screen.getAllByTestId('pr-row');
    expect(within(rows[0]).getByText('!12')).toBeTruthy();
    expect(within(rows[0]).getByText('pr.state.open')).toBeTruthy();
    expect(within(rows[0]).getByText('pr.ci.failed')).toBeTruthy();
    expect(within(rows[0]).getByTestId('pr-merge').textContent).toBe('pr.files:{"n":"3"}·pr.merge.conflict');
    // 合并后的 MR 不再显示 CI
    expect(within(rows[1]).getByText('pr.state.merged')).toBeTruthy();
    expect(within(rows[1]).queryByTestId('pr-ci')).toBeNull();
    expect(within(rows[1]).queryByTestId('pr-merge')).toBeNull(); // 合并后不再显示文件数和合并状态
    expect(screen.getByTestId('pr-auto-complete-line').textContent).toBe(
      'pr.waiting:{"prs":"!12","status":"Done"}',
    );
    fireEvent.click(within(rows[0]).getByText('Fix login'));
    expect(window.electronAPI.openExternal).toHaveBeenCalledWith('http://g/grp/app/-/merge_requests/12');
  });

  it('空间设置关了 MR 侧栏就整块不显示', async () => {
    api.get.mockResolvedValue(PRS);
    space.settings = { vcs_pr_sidebar: false };
    renderSection();
    await waitFor(() => expect(api.get).toHaveBeenCalled());
    expect(screen.queryByLabelText('pr.title')).toBeNull();
    expect(screen.queryByText('Fix login')).toBeNull();
  });

  it('⋯ 移除关联后刷新看板摘要，不依赖实时事件', async () => {
    const board = issueListKeys.list('s1', '/team/v1/spaces/s1/issues?group_by=status');
    teamQueryClient.setQueryData(board, [{ id: 'i1', merge_requests: { open: 1 } }]);
    api.get.mockResolvedValue(PRS);
    api.del.mockResolvedValue({ ...PRS, pull_requests: [PRS.pull_requests[1]] });
    renderSection();
    await screen.findByText('Fix login');
    openMenu(screen.getAllByRole('button', { name: 'pr.rowMenu' })[0]);
    fireEvent.click(await screen.findByText('pr.unlink'));
    await waitFor(() => expect(screen.queryByText('Fix login')).toBeNull());
    expect(api.del).toHaveBeenCalledWith('/team/v1/issues/i1/pull-requests/pr1');
    await waitFor(() => expect(teamQueryClient.getQueryState(board)?.isInvalidated).toBe(true));
  });

  it('同一条 MR 取消关联在途时再点不再发第二次 DELETE', async () => {
    api.get.mockResolvedValue(PRS);
    api.del.mockReturnValue(new Promise(() => {}));
    renderSection();
    await screen.findByText('Fix login');
    openMenu(screen.getAllByRole('button', { name: 'pr.rowMenu' })[0]);
    fireEvent.click(await screen.findByText('pr.unlink'));
    await waitFor(() => expect(api.del).toHaveBeenCalledTimes(1));
    openMenu(screen.getAllByRole('button', { name: 'pr.rowMenu' })[0]);
    fireEvent.click(await screen.findByText('pr.unlink'));
    expect(api.del).toHaveBeenCalledTimes(1);
  });

  it('移除关联后提示「已移除」并给撤销，撤销用 pull_request_id 重新关联', async () => {
    api.get.mockResolvedValue(PRS);
    api.del.mockResolvedValue({ ...PRS, pull_requests: [PRS.pull_requests[1]] });
    api.post.mockResolvedValue(PRS);
    renderSection();
    await screen.findByText('Fix login');
    openMenu(screen.getAllByRole('button', { name: 'pr.rowMenu' })[0]);
    fireEvent.click(await screen.findByText('pr.unlink'));
    await waitFor(() => expect(toast.info).toHaveBeenCalled());
    const [message, options] = vi.mocked(toast.info).mock.calls[0];
    expect(message).toBe('pr.unlinked:{"pr":"!12"}');
    expect(options?.action?.label).toBe('pr.undo');
    options?.action?.onClick();
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/issues/i1/pull-requests', { pull_request_id: 'pr1' }));
    await screen.findByText('Fix login');
  });

  it('移除最后一个未合并的 MR 让任务被改了状态：只说明新状态，不给撤销', async () => {
    api.get.mockResolvedValue(PRS);
    api.del.mockResolvedValue({
      pull_requests: [PRS.pull_requests[1]],
      auto_complete: { ...PRS.auto_complete, state: 'terminal', pull_requests: '', pull_request_ids: [] },
    });
    renderSection();
    await screen.findByText('Fix login');
    openMenu(screen.getAllByRole('button', { name: 'pr.rowMenu' })[0]);
    fireEvent.click(await screen.findByText('pr.unlink'));
    await waitFor(() => expect(toast.info).toHaveBeenCalled());
    const [message, options] = vi.mocked(toast.info).mock.calls[0];
    expect(message).toBe('pr.unlinkedMoved:{"pr":"!12","status":"Done"}');
    expect(options?.action).toBeUndefined();
  });

  it('粘贴链接关联；没镜像到时提示', async () => {
    api.get.mockResolvedValue({ ...PRS, pull_requests: [] });
    api.post.mockRejectedValueOnce(new TeamApiError('nf', 'team_vcs_pr_not_found', 404));
    renderSection();
    const addLink = await screen.findByRole('button', { name: 'pr.link' });
    expect(screen.queryByText('pr.empty')).toBeNull();
    fireEvent.click(addLink);
    const input = await screen.findByPlaceholderText('pr.linkPlaceholder');
    fireEvent.change(input, { target: { value: 'http://g/grp/app/-/merge_requests/12' } });
    fireEvent.click(screen.getByRole('button', { name: 'pr.linkSubmit' }));
    expect((await screen.findByRole('alert')).textContent).toBe('pr.linkNotFound');
    api.post.mockResolvedValueOnce(PRS);
    fireEvent.click(screen.getByRole('button', { name: 'pr.linkSubmit' }));
    await screen.findByText('Fix login');
    expect(api.post).toHaveBeenLastCalledWith('/team/v1/issues/i1/pull-requests', {
      url: 'http://g/grp/app/-/merge_requests/12',
    });
  });

  it('此任务合并后不改状态', async () => {
    api.get.mockResolvedValue(PRS);
    api.put.mockResolvedValue({ ...PRS, auto_complete: { ...PRS.auto_complete, state: 'issue_disabled', issue_disabled: true } });
    renderSection();
    await screen.findByText('Fix login');
    openMenu(screen.getByRole('button', { name: 'pr.sectionMenu' }));
    fireEvent.click(await screen.findByText('pr.disable'));
    await waitFor(() => expect(screen.getByTestId('pr-auto-complete-line').textContent).toContain('pr.issueDisabled'));
    expect(api.put).toHaveBeenCalledWith('/team/v1/issues/i1/pr-auto-complete', { disabled: true });
  });
});

describe('CodeSettings', () => {
  const STATUSES = [
    { id: '1', key: 'in_progress', name: 'In Progress', category: 'started', archived_at: null },
    { id: '2', key: 'in_review', name: 'In Review', category: 'started', archived_at: null },
    { id: '3', key: 'blocked', name: 'Blocked', category: 'started', archived_at: null },
    { id: '4', key: 'qa', name: '待回归', category: 'started', archived_at: null },
    { id: '5', key: 'done', name: 'Done', category: 'done', archived_at: null },
  ];
  const routeGet = (connections: unknown[]) =>
    api.get.mockImplementation((path: string) =>
      Promise.resolve(path.endsWith('/vcs/connections') ? connections : STATUSES),
    );

  it('连接后显示一次 Webhook 地址和密钥', async () => {
    routeGet([]);
    api.post.mockResolvedValue({
      id: 'c1', provider: 'gitlab', instance_url: 'https://g', account_login: 'bot', repo_namespace: '',
      webhook_url: 'http://cp/team/hooks/vcs/c1', webhook_secret: 'glwh_secret', created_at: '',
    });
    render(<CodeSettings />);
    fireEvent.click(await screen.findByRole('button', { name: 'code.connect' }));
    const dialog = await screen.findByRole('dialog', { name: 'code.connectTitle' });
    fireEvent.change(within(dialog).getByLabelText('code.instanceUrl'), { target: { value: 'https://g' } });
    fireEvent.change(within(dialog).getByLabelText('code.token'), { target: { value: 'glpat-x' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'code.connect' }));
    const reveal = await screen.findByRole('dialog', { name: 'code.setupTitle' });
    expect(screen.queryByRole('dialog', { name: 'code.connectTitle' })).toBeNull();
    expect(within(reveal).getByTestId('vcs-webhookSecret').textContent).toBe('glwh_secret');
    expect(within(reveal).getByTestId('vcs-webhookUrl').textContent).toBe('http://cp/team/hooks/vcs/c1');
    expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/vcs/connections', {
      instance_url: 'https://g', access_token: 'glpat-x',
    });
    fireEvent.click(within(reveal).getByRole('button', { name: 'code.webhookDone' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'code.setupTitle' })).toBeNull());
  });

  it('连接行的「…」：重新生成 Webhook 后弹窗显示新密钥；断开走 DELETE', async () => {
    const conn = { id: 'c1', provider: 'gitlab', instance_url: 'https://g', account_login: 'bot', repo_namespace: 'grp', webhook_url: 'u', created_at: '' };
    routeGet([conn]);
    api.post.mockResolvedValue({ ...conn, webhook_secret: 'glwh_new' });
    api.del.mockResolvedValue({});
    render(<CodeSettings />);
    expect((await screen.findByTestId('vcs-repo-group')).textContent).toContain('grp');
    openMenu(screen.getByRole('button', { name: 'code.actions:{"url":"https://g"}' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'code.rotate' }));
    const reveal = await screen.findByRole('dialog', { name: 'code.setupTitle' });
    expect(within(reveal).getByTestId('vcs-webhookSecret').textContent).toBe('glwh_new');
    expect(api.post).toHaveBeenCalledWith('/team/v1/vcs/connections/c1/rotate-webhook');
    fireEvent.click(within(reveal).getByRole('button', { name: 'code.webhookDone' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    openMenu(screen.getByRole('button', { name: 'code.actions:{"url":"https://g"}' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'code.disconnect' }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/vcs/connections/c1'));
  });

  it('断开后那一行连接从列表里消失，回到「连接」', async () => {
    const conn = { id: 'c1', provider: 'gitlab', instance_url: 'https://g', account_login: 'bot', repo_namespace: 'grp', webhook_url: 'u', created_at: '' };
    let connections: unknown[] = [conn];
    api.get.mockImplementation((path: string) => Promise.resolve(path.endsWith('/vcs/connections') ? connections : STATUSES));
    api.del.mockImplementation(async () => {
      connections = [];
      return {};
    });
    render(<CodeSettings />);
    expect(await screen.findByTestId('vcs-connection')).toBeTruthy();
    openMenu(screen.getByRole('button', { name: 'code.actions:{"url":"https://g"}' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'code.disconnect' }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/vcs/connections/c1'));
    await waitFor(() => expect(screen.queryByTestId('vcs-connection')).toBeNull());
    expect(screen.getByRole('button', { name: 'code.connect' })).toBeTruthy();
  });

  it('设新建仓库放在哪个组：存之前由控制面向 GitLab 查实，查不到在输入框下写原因', async () => {
    routeGet([{ id: 'c1', provider: 'gitlab', instance_url: 'https://g', account_login: 'bot', repo_namespace: '', webhook_url: 'u', created_at: '' }]);
    api.patch.mockRejectedValueOnce(new TeamApiError('not found', 'team_gitlab_namespace_not_found', 400));
    render(<CodeSettings />);
    expect((await screen.findByTestId('vcs-repo-group')).textContent).toContain('code.repoGroupUnset');
    fireEvent.click(screen.getByRole('button', { name: 'code.repoGroupSet' }));
    const dialog = await screen.findByRole('dialog', { name: 'code.repoGroup' });
    const input = within(dialog).getByLabelText('code.repoGroupPath');
    fireEvent.change(input, { target: { value: ' nope ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'code.repoGroupSave' }));
    expect(await within(dialog).findByText('code.repoGroupNotFound')).toBeTruthy();
    expect(api.patch).toHaveBeenCalledWith('/team/v1/vcs/connections/c1', { repo_namespace: 'nope' });
    api.patch.mockResolvedValueOnce({});
    fireEvent.change(input, { target: { value: 'kwork-projects' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'code.repoGroupSave' }));
    await waitFor(() => expect(api.patch).toHaveBeenLastCalledWith('/team/v1/vcs/connections/c1', { repo_namespace: 'kwork-projects' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('合并后状态：选项不含 blocked，改值写空间设置；自动关联开关', async () => {
    routeGet([{ id: 'c1', provider: 'gitlab', instance_url: 'https://g', account_login: 'bot', repo_namespace: '', webhook_url: 'u', created_at: '' }]);
    api.patch.mockResolvedValue({});
    render(<CodeSettings />);
    await screen.findByText('GitLab · https://g');
    const select = await screen.findByRole('combobox', { name: 'code.mergeStatus' });
    expect(select.getAttribute('data-value')).toBe('done');
    fireEvent.keyDown(select, { key: 'ArrowDown', code: 'ArrowDown' });
    await waitFor(() => expect(document.querySelector('[role="option"][data-value="qa"]')).toBeTruthy());
    expect(document.querySelector('[role="option"][data-value="blocked"]')).toBeNull();
    fireEvent.click(document.querySelector('[role="option"][data-value="qa"]')!);
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/spaces/s1', { settings: { pr_merge_status: 'qa' } }));
    fireEvent.click(screen.getByRole('switch', { name: 'code.autoLink' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/spaces/s1', { settings: { vcs_auto_link: false } }));
  });

  it('MR 侧栏、Co-authored-by 开关缺省开，改值写空间设置', async () => {
    routeGet([]);
    api.patch.mockResolvedValue({});
    render(<CodeSettings />);
    for (const [name, key] of [['code.prSidebar', 'vcs_pr_sidebar'], ['code.coAuthor', 'vcs_co_author']]) {
      const toggle = await screen.findByRole('switch', { name });
      expect(toggle.getAttribute('aria-checked')).toBe('true');
      fireEvent.click(toggle);
      await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/spaces/s1', { settings: { [key]: false } }));
    }
  });

  it('连不上时在实例地址下面写中文原因，原文收进详情，不弹 toast；未连接时自动关联旁有提示', async () => {
    routeGet([]);
    api.post.mockRejectedValue(new TeamApiError(
      'cannot reach GitLab at https://acc-ux.invalid: [Errno -2] Name or service not known', 'team_vcs_unreachable', 502));
    render(<CodeSettings />);
    expect(await screen.findByText('code.notConnected')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'code.connect' }));
    const dialog = await screen.findByRole('dialog', { name: 'code.connectTitle' });
    const url = within(dialog).getByLabelText('code.instanceUrl');
    fireEvent.change(url, { target: { value: 'https://acc-ux.invalid' } });
    fireEvent.change(within(dialog).getByLabelText('code.token'), { target: { value: 'glpat-x' } });
    const connect = within(dialog).getByRole('button', { name: 'code.connect' });
    expect(connect.className).toContain('accent-cta');
    fireEvent.click(connect);
    const message = await screen.findByText('code.connectError.dns:{"url":"https://acc-ux.invalid"}');
    expect(url.getAttribute('aria-describedby')).toContain(message.id);
    const detail = screen.getByRole('button', { name: 'code.connectError.detail' });
    expect(detail.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(detail);
    expect(detail.closest('div')?.textContent).toContain('[Errno -2]');
    expect(toast.error).not.toHaveBeenCalled();
    // 改地址后提示消失
    fireEvent.change(url, { target: { value: 'https://g' } });
    expect(screen.queryByText(/code.connectError.dns/)).toBeNull();
  });

  it('令牌或地址留空、离开输入框时写「必填」，按钮保持禁用；填上就消失，没碰过的框不提示', async () => {
    routeGet([]);
    render(<CodeSettings />);
    fireEvent.click(await screen.findByRole('button', { name: 'code.connect' }));
    const dialog = await screen.findByRole('dialog', { name: 'code.connectTitle' });
    const url = within(dialog).getByLabelText('code.instanceUrl');
    const token = within(dialog).getByLabelText('code.token');
    const connect = within(dialog).getByRole('button', { name: 'code.connect' }) as HTMLButtonElement;
    expect(within(dialog).queryByText('code.connectError.tokenRequired')).toBeNull();
    fireEvent.blur(token);
    expect(within(dialog).getByText('code.connectError.tokenRequired')).toBeTruthy();
    expect(token.getAttribute('aria-invalid')).toBe('true');
    fireEvent.blur(url);
    expect(within(dialog).getByText('code.connectError.urlRequired')).toBeTruthy();
    expect(url.getAttribute('aria-invalid')).toBe('true');
    expect(connect.disabled).toBe(true);
    fireEvent.change(token, { target: { value: 'glpat-x' } });
    expect(within(dialog).queryByText('code.connectError.tokenRequired')).toBeNull();
    fireEvent.change(url, { target: { value: 'https://g' } });
    expect(within(dialog).queryByText('code.connectError.urlRequired')).toBeNull();
    expect(connect.disabled).toBe(false);
    expect(api.post).not.toHaveBeenCalled();
  });

  it('connectErrorText 按错误码和原文归类', () => {
    const t = ((k: string) => k) as never;
    const e = (msg: string, code = 'team_vcs_unreachable') => connectErrorText(t, new TeamApiError(msg, code, 502), 'https://g');
    expect(e('cannot reach GitLab at https://timeout.example: timed out').message).toBe('code.connectError.timeout');
    expect(e('cannot reach GitLab at https://g: [Errno 111] Connection refused').message).toBe('code.connectError.refused');
    expect(e('cannot reach GitLab at https://g: [SSL: CERTIFICATE_VERIFY_FAILED]').message).toBe('code.connectError.tls');
    expect(e('GitLab returned HTTP 404 for /api/v4/user').message).toBe('code.connectError.notGitlab');
    expect(e('GitLab returned HTTP 500 for /api/v4/user').message).toBe('code.connectError.http');
    expect(e('nope', 'team_vcs_unauthorized')).toMatchObject({ field: 'token', message: 'code.connectError.token' });
    expect(e('bad', 'team_vcs_instance_invalid').message).toBe('code.connectError.invalidUrl');
  });

  it('成员只读：没有连接表单', async () => {
    space.role = 'member';
    routeGet([]);
    render(<CodeSettings />);
    await screen.findByText('code.hostingTitle');
    expect(screen.getByText('code.contactAdmin')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'code.connect' })).toBeNull();
  });

  it('成员看已有连接：看得到新建仓库放在哪，没有「…」和「设置」', async () => {
    space.role = 'member';
    routeGet([{ id: 'c1', provider: 'gitlab', instance_url: 'https://g', account_login: 'bot', repo_namespace: 'grp', webhook_url: 'u', created_at: '' }]);
    render(<CodeSettings />);
    expect((await screen.findByTestId('vcs-repo-group')).textContent).toContain('grp');
    expect(screen.queryByRole('button', { name: /code.actions/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'code.repoGroupEdit' })).toBeNull();
    expect(screen.queryByText('code.selfHosted')).toBeNull();
  });

  it('MR 侧栏只有标题，其余联动项有说明，自动关联的例子用空间自己的任务前缀', async () => {
    routeGet([]);
    render(<CodeSettings />);
    expect(await screen.findByText('code.prSidebar')).toBeTruthy();
    expect(screen.queryByText('code.prSidebarDesc')).toBeNull();
    expect(screen.getByText('code.autoLinkDesc:{"example":"ACM-123"}')).toBeTruthy();
    expect(screen.getByText('code.coAuthorTrailer')).toBeTruthy();
    expect(screen.getByText('code.mergeStatusDesc')).toBeTruthy();
  });

  it('mergeStatusValue 缺省 done，读不懂当 none', () => {
    expect(mergeStatusValue({})).toBe('done');
    expect(mergeStatusValue({ pr_merge_status: 'NONE' })).toBe('none');
    expect(mergeStatusValue({ pr_merge_status: 3 })).toBe('none');
    expect(mergeStatusValue({ pr_merge_status: 'in_review' })).toBe('in_review');
  });
});
