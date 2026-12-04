// @vitest-environment jsdom
/** 「工位」页签（ADR-0028）：分组清单、SSH 项目两边切换、SSH 主机、从运行记录定位、改动记录上报。文件树 / 终端本身是 Solo 的组件，这里只看传给它们什么。 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, string>) => (o ? `${k}:${Object.values(o).join('|')}` : k),
    i18n: { language: 'en' },
  }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../../../right-sidebar/plugins/file-browser/FileBrowserBody', () => ({
  FileBrowserBody: ({ ctx, state, treeSide }: { ctx: { workdir: string; remoteHostId: string }; state: { revealDirPath?: string }; treeSide?: string }) => (
    <div data-testid="browser" data-workdir={ctx.workdir} data-host={ctx.remoteHostId} data-reveal={state.revealDirPath ?? ''} data-tree={treeSide} />
  ),
}));
vi.mock('../../../workspace-terminal/TerminalTabBody', () => ({
  TerminalTabBody: ({ ctx }: { ctx: { workdir: string; remoteHostId: string } }) => (
    <div data-testid="terminal" data-workdir={ctx.workdir} data-host={ctx.remoteHostId} />
  ),
}));
const dispose = vi.fn();
vi.mock('../../../workspace-terminal/disposeTerminal', () => ({ disposeTerminalResources: (id: string) => dispose(id) }));

import { EmployeeWorkspaceTab } from '../EmployeeWorkspaceTab';
import type { TeamEmployee } from '../types';

const open = vi.fn();
const sshHome = vi.fn();
const request = vi.fn();
const employee = { id: 'emp1' } as TeamEmployee;
const HOST = 'awb-employee:emp1';
const HOUR = 3600_000;
const at = (ms: number) => new Date(Date.now() + ms).toISOString();

beforeEach(() => {
  open.mockResolvedValue({
    remoteHostId: HOST,
    focus: null,
    workspaces: [
      { name: 'team-acme-1', kind: 'issue', title: '修登录', identifier: 'ACME-1', running: true, last_run_at: at(-HOUR), cleanup_at: null, ssh: null, scratch: true },
      { name: 'tp-a-b', kind: 'project', title: '板卡验证', identifier: null, running: false, last_run_at: at(-HOUR), cleanup_at: null, ssh: { host: 'lab-02', dir: '/srv/board' }, scratch: true },
      { name: 'tp-c-d', kind: 'project', title: '支付服务', identifier: null, running: false, last_run_at: null, cleanup_at: null, ssh: { host: 'lab-02', dir: '/srv/pay' }, scratch: false },
      { name: 'team-acme-2', kind: 'issue', title: '周报', identifier: 'ACME-2', running: false, last_run_at: at(-20 * HOUR), cleanup_at: at(6 * HOUR), ssh: null, scratch: true },
      { name: 'team-acme-3', kind: 'issue', title: '回归检查', identifier: 'ACME-3', running: false, last_run_at: at(-HOUR), cleanup_at: null, ssh: null, scratch: true },
      { name: 'acc-ws', kind: 'other', title: '', identifier: null, running: false, last_run_at: null, cleanup_at: null, ssh: null, scratch: true },
    ],
    sshHosts: [{ id: 'lab-02', user: 'deploy', host: '10.0.0.2' }],
  });
  sshHome.mockResolvedValue('/home/deploy');
  request.mockResolvedValue({ recorded: true });
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    team: { openEmployeeWorkspace: open, employeeSshHome: sshHome, request },
  };
});

const events = () =>
  request.mock.calls
    .filter(([, path]) => path === '/team/v1/employees/emp1/workspace-events')
    .map(([, , body]) => body as Record<string, unknown>);
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('EmployeeWorkspaceTab', () => {
  it('groups projects, hosts, tasks and the rest, and starts on what the employee is doing', async () => {
    render(<EmployeeWorkspaceTab employee={employee} runId={null} />);
    expect(await screen.findByText('workspace.groups.project')).toBeTruthy();
    const groups = [...document.querySelectorAll('[data-workspace-group]')].map((g) => g.getAttribute('data-workspace-group'));
    expect(groups).toEqual(['project', 'host', 'task', 'other']);
    const names = (group: string) =>
      [...document.querySelectorAll(`[data-workspace-group="${group}"] [data-workspace], [data-workspace-group="${group}"] [data-ssh-host]`)].map(
        (el) => el.getAttribute('data-workspace') ?? el.getAttribute('data-ssh-host'),
      );
    expect(names('project')).toEqual(['tp-a-b', 'tp-c-d']);
    expect(names('host')).toEqual(['lab-02']);
    expect(names('task')).toEqual(['team-acme-1', 'team-acme-2', 'team-acme-3']);
    expect(names('other')).toEqual(['acc-ws']);
    // 关闭的任务写清什么时候被清理，没在跑的写多久前跑过
    expect(screen.getByText(/^workspace\.closed · workspace\.cleanupAt:in 6 hours$/)).toBeTruthy();
    expect(screen.getByText('workspace.idle:1 hour ago')).toBeTruthy();

    expect(screen.getByText('workspace.runningWarning')).toBeTruthy();
    // 左栏已标明选的是哪个，右侧文件树上方不再重复「标题 + 路径」
    expect(screen.queryByTitle(/ · team-acme-1$/)).toBeNull();
    expect(document.body.textContent?.split('ACME-1 修登录team-acme-1')).toHaveLength(2); // 只在左栏出现一次
    const browser = screen.getByTestId('browser');
    expect(browser.dataset.workdir).toBe('awb://team-acme-1');
    expect(browser.dataset.host).toBe(HOST);
    expect(browser.dataset.tree).toBe('left');
    expect(open).toHaveBeenCalledWith('emp1', null);
    await waitFor(() => expect(events()).toEqual([{ action: 'dir', workspace: 'team-acme-1' }]));
  });

  it('关闭的任务在「任务与目标」组里，那一行写着多久后清理', async () => {
    render(<EmployeeWorkspaceTab employee={employee} runId={null} />);
    await screen.findByText('workspace.groups.project');
    const row = document.querySelector('[data-workspace-group="task"] [data-workspace="team-acme-2"]') as HTMLElement;
    expect(row).toBeTruthy();
    expect(row.textContent).toMatch(/workspace\.closed · workspace\.cleanupAt:in 6 hours/);
    const running = document.querySelector('[data-workspace-group="task"] [data-workspace="team-acme-1"]') as HTMLElement;
    expect(running.textContent).not.toMatch(/cleanupAt/);
  });

  it('folds a group by its header', async () => {
    render(<EmployeeWorkspaceTab employee={employee} runId={null} />);
    fireEvent.click(await screen.findByText('workspace.groups.task'));
    const list = within(screen.getByRole('listbox'));
    expect(list.queryByText('ACME-1 修登录')).toBeNull();
    fireEvent.click(screen.getByText('workspace.groups.task'));
    expect(list.getByText('ACME-1 修登录')).toBeTruthy();
  });

  it('browses a registered SSH host from the remote home, without running a task first', async () => {
    render(<EmployeeWorkspaceTab employee={employee} runId={null} />);
    fireEvent.click(await screen.findByText('deploy@10.0.0.2'));
    await waitFor(() => expect(screen.getByTestId('browser').dataset.workdir).toBe('ssh://lab-02/home/deploy'));
    expect(sshHome).toHaveBeenCalledWith('emp1', 'lab-02');
    fireEvent.click(screen.getByText('workspace.openTerminal'));
    expect((await screen.findByTestId('terminal')).dataset.workdir).toBe('ssh://lab-02/home/deploy');
    await waitFor(() =>
      expect(events().slice(-2)).toEqual([
        { action: 'dir', ssh: { host: 'lab-02', dir: '/home/deploy' } },
        { action: 'terminal', ssh: { host: 'lab-02', dir: '/home/deploy' } },
      ]),
    );
  });

  it('opens an SSH project nobody has run yet on the remote machine only', async () => {
    render(<EmployeeWorkspaceTab employee={employee} runId={null} />);
    fireEvent.click(await screen.findByText('支付服务'));
    expect(screen.getByTestId('browser').dataset.workdir).toBe('ssh://lab-02/srv/pay');
    expect(screen.queryByText('workspace.scratch')).toBeNull();
  });

  it('opens an SSH project on the remote machine, with the server scratch directory one click away', async () => {
    render(<EmployeeWorkspaceTab employee={employee} runId={null} />);
    fireEvent.click(await screen.findByText('板卡验证'));
    expect(screen.getAllByText('lab-02:/srv/board').length).toBeGreaterThan(0);
    expect(screen.getByTestId('browser').dataset.workdir).toBe('ssh://lab-02/srv/board');
    fireEvent.click(screen.getByText('workspace.openTerminal'));
    expect((await screen.findByTestId('terminal')).dataset.workdir).toBe('ssh://lab-02/srv/board');
    expect(screen.getByTestId('terminal').dataset.host).toBe(HOST);
    fireEvent.click(screen.getByText('workspace.scratch'));
    expect(screen.getByTestId('browser').dataset.workdir).toBe('awb://tp-a-b');
    // 换目录时上一条远端 shell 一起关掉
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('lands on the directory of the run it was opened from', async () => {
    const base = await open();
    open.mockClear();
    open.mockResolvedValueOnce({ ...base, workspaces: [...base.workspaces].reverse(), focus: { workspace: 'team-acme-1', path: 'src' } });
    render(<EmployeeWorkspaceTab employee={employee} runId="trun_1" />);
    await waitFor(() => expect(screen.getByTestId('browser').dataset.reveal).toBe('src'));
    expect(screen.getByTestId('browser').dataset.workdir).toBe('awb://team-acme-1');
    expect(open).toHaveBeenCalledWith('emp1', 'trun_1');
  });

  it('refreshes the workspace list from the list header, not from the page top', async () => {
    render(<EmployeeWorkspaceTab employee={employee} runId={null} />);
    await screen.findByText('workspace.groups.project');
    expect(open).toHaveBeenCalledTimes(1);
    const refresh = screen.getByRole('button', { name: 'workspace.refresh' });
    expect(screen.getByRole('listbox').contains(refresh)).toBe(false);
    fireEvent.click(refresh);
    await waitFor(() => expect(open).toHaveBeenCalledTimes(2));
    expect(open).toHaveBeenLastCalledWith('emp1', null);
  });
});
