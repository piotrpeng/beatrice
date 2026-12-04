/**
 * 管理者打开数字员工工位时（ADR-0028），文件 / 终端 / 监听要连员工归属的节点、带员工那张工位票，
 * 而不是登录用户自己的节点票。
 *
 * 渲染层用 `awb-employee:<id>` 这个 remoteHostId 表示「这是某个员工的工位」；main 在入口
 * （file-browser IPC、终端创建）把它换回 `'awb'`，并在这里开一个异步作用域，作用域里所有取节点
 * 连接的地方（`currentNodeConnection`）拿到的就是员工那张票。这样底下的 AWB / SSH 文件桥一行不用改。
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import { AWB_REMOTE_HOST_ID, parseEmployeeRemoteHostId } from '../../shared/awbProfile.js';

export interface NodeEndpoint {
  baseUrl: string;
  accessToken: string;
}

interface EmployeeTicket {
  endpoint: NodeEndpoint;
  /** 票过期时找控制面重签（同一个打开工位的端点） */
  refresh: () => Promise<void>;
}

const tickets = new Map<string, EmployeeTicket>();
const scope = new AsyncLocalStorage<string>();

export function setEmployeeTicket(employeeId: string, ticket: EmployeeTicket): void {
  tickets.set(employeeId, ticket);
}

/** 换账号时清掉：票是上一个人的权限签出来的。 */
export function dropEmployeeTickets(): void {
  tickets.clear();
}

/** 作用域里的员工票；不在员工作用域里回 null。 */
export function scopedEmployeeTicket(): { employeeId: string; ticket: () => EmployeeTicket } | null {
  const employeeId = scope.getStore();
  if (!employeeId) return null;
  return {
    employeeId,
    ticket: () => {
      const ticket = tickets.get(employeeId);
      if (!ticket) {
        throw Object.assign(new Error('employee workspace is not open'), {
          code: 'EMPLOYEE_WORKSPACE_NOT_OPEN',
        });
      }
      return ticket;
    },
  };
}

/**
 * `remoteHostId` 是员工工位时，在员工作用域里跑 `fn`，并把它换回 `'awb'` 交给底下的 AWB 路由；
 * 否则原样跑。
 */
export function withEmployeeScope<T>(
  remoteHostId: string | null | undefined,
  fn: (remoteHostId: string | null | undefined) => T,
): T {
  const employeeId = parseEmployeeRemoteHostId(remoteHostId);
  if (!employeeId) return fn(remoteHostId);
  return scope.run(employeeId, () => fn(AWB_REMOTE_HOST_ID));
}

/** 只给 `args.remoteHostId` 的 IPC 入参用：员工工位就换成 `'awb'` 并进作用域。 */
export function withEmployeeScopeArgs<A, T>(args: A, fn: (args: A) => T): T {
  const remoteHostId =
    args && typeof args === 'object' ? (args as { remoteHostId?: unknown }).remoteHostId : undefined;
  if (typeof remoteHostId !== 'string' || !parseEmployeeRemoteHostId(remoteHostId)) return fn(args);
  return withEmployeeScope(remoteHostId, (awb) => fn({ ...args, remoteHostId: awb }));
}
