/**
 * 员工工位作用域（ADR-0028）：`awb-employee:<id>` 的调用换回 'awb'，作用域里取到的节点连接是员工那张
 * 工位票；作用域外照旧是登录用户自己的票。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../store.js', () => ({
  readAwbSessionCredentials: () => ({ nodeUrl: 'http://own-node', nodeAccessToken: 'own-token' }),
}));
vi.mock('../controlPlane.js', () => ({ refreshAwbSession: vi.fn(async () => ({})) }));

import { employeeRemoteHostId } from '../../../shared/awbProfile.js';
import { currentNodeConnection } from '../nodeConnection.js';
import { dropEmployeeTickets, setEmployeeTicket, withEmployeeScopeArgs } from '../nodeScope.js';

afterEach(() => dropEmployeeTickets());

describe('employee workspace scope', () => {
  it('leaves ordinary calls on the signed-in user', () => {
    const args = { workdir: 'awb://default', remoteHostId: 'awb' };
    const seen = withEmployeeScopeArgs(args, (a) => ({ a, node: currentNodeConnection() }));
    expect(seen.a).toBe(args);
    expect(seen.node.key).toBe('');
    expect(seen.node.endpoint()).toEqual({ baseUrl: 'http://own-node', accessToken: 'own-token' });
  });

  it('routes employee calls as awb with the employee ticket, across awaits', async () => {
    const refresh = vi.fn(async () => {
      setEmployeeTicket('emp1', { endpoint: { baseUrl: 'http://emp-node', accessToken: 'fresh' }, refresh });
    });
    setEmployeeTicket('emp1', { endpoint: { baseUrl: 'http://emp-node', accessToken: 'ws-ticket' }, refresh });
    const result = await withEmployeeScopeArgs(
      { workdir: 'awb://team-acme-1', remoteHostId: employeeRemoteHostId('emp1') },
      async (a) => {
        await Promise.resolve();
        const node = currentNodeConnection();
        const before = node.endpoint();
        await node.refresh();
        return { remoteHostId: a.remoteHostId, key: node.key, before, after: node.endpoint() };
      },
    );
    expect(result.remoteHostId).toBe('awb');
    expect(result.key).toBe('employee:emp1');
    expect(result.before).toEqual({ baseUrl: 'http://emp-node', accessToken: 'ws-ticket' });
    expect(result.after.accessToken).toBe('fresh');
    // 作用域结束后回到自己的票
    expect(currentNodeConnection().key).toBe('');
  });

  it('fails closed when the workspace was never opened (or the account switched)', () => {
    const node = withEmployeeScopeArgs({ remoteHostId: employeeRemoteHostId('emp2') }, () => currentNodeConnection());
    expect(() => node.endpoint()).toThrow(/not open/);
  });
});
