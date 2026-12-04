/**
 * 授权闸与上报目标的锁（需求 §4.3 / §4.4 / §6）。
 *
 * 现在的闸只有一条判据：登录着一台 Server。例行自动上报**没有开关**，所以这里不再有
 * 「用户偏好文件读不出来怎么办」那一类分支——那类性质随开关一起去掉了。
 */
// Modified by the Kwork project.
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { evaluateGate, isManualUploadAvailable, type ConsentGateDeps } from '../consentGate';
import { isTargetConfigured, resolveLogUploadTarget } from '../logUploadTarget';
import type { LogUploadTarget } from '../types';

const readAwbSessionCredentials = vi.hoisted(() => vi.fn());

vi.mock('../../awb/store', () => ({ readAwbSessionCredentials }));

function gate(overrides: Partial<ConsentGateDeps> = {}): ConsentGateDeps {
  return { isTargetConfigured: () => true, ...overrides };
}

describe('evaluateGate', () => {
  it('已登录 ⇒ 放行（四条路径同一把尺子，不再按 reason 分档）', () => {
    for (const reason of ['auto-daily', 'manual', 'crash-immediate', 'crash-backfill'] as const) {
      expect(evaluateGate(gate())).toEqual({ kind: 'allowed' });
      expect(reason).toBeTruthy();
    }
  });

  it('未登录 ⇒ denied(not-configured)', () => {
    expect(evaluateGate(gate({ isTargetConfigured: () => false }))).toEqual({
      kind: 'denied',
      reason: 'not-configured',
    });
  });

  it('未登录时也不去读任何别的持久状态（闸只有这一个依赖）', () => {
    const deps = gate({ isTargetConfigured: () => false });
    expect(Object.keys(deps)).toEqual(['isTargetConfigured']);
  });
});

describe('isManualUploadAvailable', () => {
  it('已登录 ⇒ true', () => {
    expect(isManualUploadAvailable(gate())).toBe(true);
  });

  it('未登录 ⇒ false', () => {
    expect(isManualUploadAvailable(gate({ isTargetConfigured: () => false }))).toBe(false);
  });
});

describe('isTargetConfigured', () => {
  const full: LogUploadTarget = { serverUrl: 'https://node.example.com', operator: 'marcus' };

  it('有目标 ⇒ true', () => {
    expect(isTargetConfigured(full)).toBe(true);
  });

  it('null ⇒ false（没有可传的服务器 = 功能整体关闭）', () => {
    expect(isTargetConfigured(null)).toBe(false);
  });
});

/**
 * 目标解析：上报去向 = 当前登录的那台 Server。
 *
 * 这一层的每种坏形态都必须落在「返回 null」而不是「照用」——未登录时产生任何字节都是错的，
 * 而抛异常会把启动路径和崩溃收尾路径一起拖下水。
 */
describe('resolveLogUploadTarget（当前登录的 Server）', () => {
  const profile = {
    user: 'marcus',
    operator: 'marcus',
    displayName: 'Marcus',
    nodeId: 'n1',
    nodeUrl: 'https://node.example.com',
    nodeAccessToken: 'n',
    nodeExpiresAt: 0,
  };

  beforeEach(() => {
    readAwbSessionCredentials.mockReset();
  });

  it('已登录 ⇒ 取当前会话的节点地址与 operator', () => {
    readAwbSessionCredentials.mockReturnValue(profile);
    expect(resolveLogUploadTarget()).toEqual({
      serverUrl: 'https://node.example.com',
      operator: 'marcus',
    });
  });

  it('⚠️ 产出对象只有两个字段：token 绝不进上报目标（它会被写进本机日志）', () => {
    readAwbSessionCredentials.mockReturnValue(profile);
    expect(Object.keys(resolveLogUploadTarget()!).sort()).toEqual(['operator', 'serverUrl']);
  });

  it('未登录 ⇒ null（功能整体关闭）', () => {
    readAwbSessionCredentials.mockReturnValue(null);
    expect(resolveLogUploadTarget()).toBeNull();
  });

  it('读取凭证抛异常 ⇒ null，不抛（调用点在启动与崩溃收尾路径上）', () => {
    readAwbSessionCredentials.mockImplementation(() => {
      throw new Error('keychain unavailable');
    });
    expect(resolveLogUploadTarget()).toBeNull();
  });

  it.each([
    ['nodeUrl 空串', { ...profile, nodeUrl: '' }],
    ['nodeUrl 纯空白', { ...profile, nodeUrl: '   ' }],
    ['operator 空串', { ...profile, operator: '' }],
  ])('%s ⇒ null（残缺会话不当成可用目标）', (_case, broken) => {
    readAwbSessionCredentials.mockReturnValue(broken);
    expect(resolveLogUploadTarget()).toBeNull();
  });
});
