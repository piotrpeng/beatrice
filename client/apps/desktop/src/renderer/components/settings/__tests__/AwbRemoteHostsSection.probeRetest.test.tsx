// @vitest-environment jsdom
/**
 * 改一台 SSH 主机不该重测全部主机。
 *
 * 自动探测此前用「全部已存主机 id 拼接」当比对键:任意一台增删都会让这个 key
 * 变化,连带对没变过、刚测过的主机也重新发一轮 ssh_host_test。这里钉住修复后的
 * 不变量:删除一台主机后,剩下没变的主机不会被重新探测。
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AwbRemoteHostsSection } from '../AwbRemoteHostsSection';
import { employeeSshCall } from '@/features/team/employees/types';

const toastMocks = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/lib/toast', () => ({ toast: toastMocks }));
vi.mock('@/hooks/useKnownAwbProjects', () => ({ refreshKnownAwbProjects: vi.fn() }));

const HOST_A = { id: 'host-a', host: '10.0.0.1', port: 22, user: 'ubuntu', projects: [] };
const HOST_B = { id: 'host-b', host: '10.0.0.2', port: 22, user: 'ubuntu', projects: [] };

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('删除一台主机后,没变的另一台不会被重新探测', async () => {
  let listResult = [HOST_A, HOST_B];
  const rpc = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === 'ssh_host_list') return { result: { hosts: listResult } };
    if (method === 'ssh_host_test') return { result: { ok: true } };
    if (method === 'ssh_host_remove') {
      listResult = listResult.filter((h) => h.id !== params?.id);
      return { result: { id: params?.id, removed: true } };
    }
    return { result: {} };
  });
  (window as unknown as { electronAPI: unknown }).electronAPI = { awb: { rpc } };

  render(<AwbRemoteHostsSection />);

  // 首次挂载:两台主机各测一次。
  await waitFor(() => {
    const testCalls = rpc.mock.calls.filter(([method]) => method === 'ssh_host_test');
    expect(testCalls).toHaveLength(2);
  });
  const testCallsBeforeRemove = rpc.mock.calls.filter(([method]) => method === 'ssh_host_test').length;

  // 删除 host-a:定位到它所在的行,点该行的删除按钮(两行共用同一个 aria-label)。
  const rows = screen.getAllByRole('listitem');
  const rowA = rows.find((row) => within(row).queryByText('host-a'));
  if (!rowA) throw new Error('host-a row not found');
  const removeButton = within(rowA).getByLabelText<HTMLButtonElement>('settings.remote.button.remove');
  await waitFor(() => expect(removeButton.disabled).toBe(false));
  fireEvent.click(removeButton);

  await waitFor(() =>
    expect(rpc).toHaveBeenCalledWith('ssh_host_remove', { id: 'host-a' }),
  );
  await waitFor(() => expect(screen.queryByText('host-a')).toBeNull());

  // host-b 没变过、之前已经测过 —— 删除 host-a 不应该再给它补一次探测。
  await new Promise((resolve) => setTimeout(resolve, 0));
  const testCallsAfterRemove = rpc.mock.calls.filter(([method]) => method === 'ssh_host_test').length;
  expect(testCallsAfterRemove).toBe(testCallsBeforeRemove);
});

it.each(['Solo', 'Team'])('%s keeps the host key failure on its own row until a successful retest', async (surface) => {
  const failure = new Error('host key changed');
  let failing = true;
  const rpc = vi.fn(async (method: string) => {
    if (method === 'ssh_host_list') return { result: { hosts: [HOST_A] } };
    if (failing) {
      throw new Error('Error invoking remote method \'awb:rpc\': Error: [SSH_HOST_KEY_UNVERIFIED] host key changed');
    }
    return { result: { ok: true } };
  });
  const request = vi.fn(async (verb: string) => {
    if (verb === 'GET') return { hosts: [HOST_A] };
    if (failing) {
      throw new Error('Error: ' + JSON.stringify({
        team: true,
        message: failure.message,
        code: 'host_key_unverified',
        status: 502,
      }));
    }
    return { ok: true };
  });
  (window as unknown as { electronAPI: unknown }).electronAPI = { awb: { rpc }, team: { request } };
  render(surface === 'Solo'
    ? <AwbRemoteHostsSection />
    : <AwbRemoteHostsSection call={employeeSshCall('employee-a')} allowBrowse={false} />);

  const row = within(await screen.findByRole('listitem'));
  expect((await row.findByRole('status')).textContent).toBe('settings.remoteControl.awbHosts.hostKeyChanged');
  failing = false;
  fireEvent.click(row.getByRole('button', { name: 'settings.remoteControl.awbHosts.retest' }));
  await waitFor(() => expect(row.queryByRole('status')).toBeNull());
  expect(row.getByText('settings.remoteControl.awbHosts.status.ready')).toBeTruthy();
  if (surface === 'Solo') {
    expect(rpc).toHaveBeenLastCalledWith('ssh_host_test', { id: HOST_A.id });
  } else {
    expect(request).toHaveBeenLastCalledWith('POST', '/team/v1/employees/employee-a/ssh-hosts/test', { id: HOST_A.id });
  }
});
