/**
 * 管理者打开数字员工的工位（ADR-0028）。工位票只留在 main：渲染层拿到的是 `awb-employee:<id>`
 * 这个 remoteHostId，文件浏览和终端拿它走员工归属节点（见 `awb/nodeScope.ts`）。
 */

import {
  employeeRemoteHostId,
  type EmployeeSshHost,
  type EmployeeWorkspaceEntry,
  type EmployeeWorkspaceOpenResult,
} from '../../shared/awbProfile.js';
import { createAwbNodeClient } from '../awb/controlPlane.js';
import { setEmployeeTicket, withEmployeeScope } from '../awb/nodeScope.js';
import { teamRequest, TeamHttpError } from './teamHttp.js';

interface AccessResponse {
  node: { id: string; url: string };
  token: string;
  workspaces: EmployeeWorkspaceEntry[];
  ssh_hosts: EmployeeSshHost[];
  focus: EmployeeWorkspaceOpenResult['focus'];
}

function assertEmployeeId(employeeId: string): void {
  if (!/^[\w-]+$/.test(employeeId)) throw new TeamHttpError('invalid employee id', 'invalid_params', 400);
}

export async function openEmployeeWorkspace(
  employeeId: string,
  runId: string | null,
): Promise<EmployeeWorkspaceOpenResult> {
  assertEmployeeId(employeeId);
  const res = await teamRequest<AccessResponse>(
    'POST',
    `/team/v1/employees/${employeeId}/workspace-access`,
    runId ? { run_id: runId } : {},
  );
  setEmployeeTicket(employeeId, {
    endpoint: { baseUrl: res.node.url, accessToken: res.token },
    // 票过期（4401 / 401）时重签；控制面会再判一次能不能管
    refresh: async () => {
      await openEmployeeWorkspace(employeeId, null);
    },
  });
  return {
    remoteHostId: employeeRemoteHostId(employeeId),
    workspaces: res.workspaces,
    sshHosts: res.ssh_hosts,
    focus: res.focus,
  };
}

/**
 * 员工在某台 SSH 主机上的家目录（绝对路径）。文件树要绝对根，节点只认 `~` 这种写法，
 * 所以用工位票列一次 `~`，拿回节点展开后的路径。
 */
export async function employeeSshHome(employeeId: string, host: string): Promise<string> {
  assertEmployeeId(employeeId);
  if (!host || /[\s/]/.test(host)) throw new TeamHttpError('invalid host', 'invalid_params', 400);
  const res = await withEmployeeScope(employeeRemoteHostId(employeeId), () =>
    createAwbNodeClient().rpc<{ path?: unknown } | null>('ssh_fs_list', { host, path: '~' }),
  );
  const path = typeof res?.path === 'string' ? res.path : '';
  if (!path.startsWith('/')) throw new TeamHttpError('could not resolve remote home', 'ssh_home_unresolved', 502);
  return path;
}
