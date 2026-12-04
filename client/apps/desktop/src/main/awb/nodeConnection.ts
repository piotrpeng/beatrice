/**
 * 当前调用链该连的节点：在员工工位作用域里（ADR-0028，见 `nodeScope.ts`）是员工归属节点和那张
 * 工位票，否则是登录用户自己的。`key` 区分两者，给按工作区 / 主机缓存连接的地方拼键用。
 */

import { refreshAwbSession } from './controlPlane.js';
import { type NodeEndpoint, scopedEmployeeTicket } from './nodeScope.js';
import { readAwbSessionCredentials } from './store.js';

export interface NodeConnection {
  key: string;
  endpoint(): NodeEndpoint;
  refresh(): Promise<unknown>;
}

export function currentNodeConnection(): NodeConnection {
  const scoped = scopedEmployeeTicket();
  if (scoped) {
    return {
      key: `employee:${scoped.employeeId}`,
      endpoint: () => scoped.ticket().endpoint,
      refresh: () => scoped.ticket().refresh(),
    };
  }
  return {
    key: '',
    endpoint: () => {
      const current = readAwbSessionCredentials();
      if (!current) throw new Error('AWB session not configured');
      return { baseUrl: current.nodeUrl, accessToken: current.nodeAccessToken };
    },
    refresh: refreshAwbSession,
  };
}
