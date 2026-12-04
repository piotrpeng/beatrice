/**
 * 切账号丢弃旧 Maker 时,桌面侧的会话绑定必须和 provider `closed` 走同一个收口:
 * 断线的远端句柄 detach 失败不发 closed,只靠状态监听会把旧的「派发忙」和中止边界
 * 留给重新登录后的同 id 会话。register.ts 体量太大无法单独加载,按源码锁接线。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const read = (rel: string) => readFileSync(resolve(__dirname, rel), 'utf8').replace(/\r\n?/g, '\n');
const registerSource = read('../register.ts');
const makerHostSource = read('../../maker-host/index.ts');

function body(source: string, signature: string): string {
  const start = source.indexOf(signature);
  expect(start).toBeGreaterThanOrEqual(0);
  return source.slice(start, source.indexOf('\n}\n', start));
}

describe('owner-boundary session binding release', () => {
  it('routes closed status and owner-boundary release through one close boundary', () => {
    expect(registerSource).toContain(
      "if (status === 'closed') releaseWiredSessionRegistration(registration);",
    );
    const release = body(registerSource, 'export function releaseSessionBindingsForOwnerBoundary(');
    expect(release).toContain('[...wiredSessionsById.values()]');
    expect(release).toContain('releaseWiredSessionRegistration(registration)');
    const boundary = body(registerSource, 'function releaseWiredSessionRegistration(');
    // 只收口仍是当前绑定的那一份,迟到的旧回调不能二次进入。
    expect(boundary).toContain('if (wiredSessionsById.get(session.id) !== registration) return;');
    expect(boundary).toContain('agentInputCoordinatorHolder?.onSessionClosed(session.id');
    expect(boundary).toContain('wiredSessionsById.delete(session.id);');
    expect(boundary).toContain('sessionTurnActivityTracker.deleteSession(session.id);');
  });

  it('resetMaker releases bindings before dropping the Maker', () => {
    const reset = body(makerHostSource, 'export function resetMaker(): void {');
    const release = reset.indexOf('releaseSessionBindingsForOwnerBoundary();');
    expect(release).toBeGreaterThan(-1);
    expect(release).toBeLessThan(reset.indexOf('_maker = null;'));
  });
});
