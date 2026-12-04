/** 工位里浏览 SSH 主机：用员工那张工位票去员工的节点列一次 `~`，拿回家目录的绝对路径。 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.fn();
vi.mock('../../awb/controlPlane.js', () => ({
  createAwbNodeClient: () => {
    // 必须在员工作用域里建客户端，才会连员工的节点、带工位票
    const scoped = scopedEmployeeTicketMock();
    return { rpc: (method: string, params: unknown) => rpc(scoped?.employeeId ?? null, method, params) };
  },
}));
const teamRequest = vi.fn();
vi.mock('../teamHttp.js', async (orig) => ({ ...(await orig<object>()), teamRequest: (...a: unknown[]) => teamRequest(...a) }));

import { scopedEmployeeTicket } from '../../awb/nodeScope.js';
import { employeeSshHome } from '../employeeWorkspace.js';

const scopedEmployeeTicketMock = () => scopedEmployeeTicket();

beforeEach(() => rpc.mockReset());

describe('employeeSshHome', () => {
  it('lists ~ on the host as the employee and returns the expanded path', async () => {
    rpc.mockResolvedValue({ path: '/home/deploy', entries: [] });
    await expect(employeeSshHome('emp1', 'lab-02')).resolves.toBe('/home/deploy');
    expect(rpc).toHaveBeenCalledWith('emp1', 'ssh_fs_list', { host: 'lab-02', path: '~' });
  });

  it('rejects odd host ids and unexpanded answers', async () => {
    await expect(employeeSshHome('emp1', 'a/b')).rejects.toThrow();
    await expect(employeeSshHome('../x', 'lab-02')).rejects.toThrow();
    expect(rpc).not.toHaveBeenCalled();
    rpc.mockResolvedValue({ path: '~' });
    await expect(employeeSshHome('emp1', 'lab-02')).rejects.toThrow('could not resolve remote home');
  });
});
