// @vitest-environment jsdom
// 「Worker 列表注意力」的判定口径：本机 Worker 以任务告警为准，远程 Worker 只看自身状态。
import { describe, expect, it, vi } from 'vitest';

import { resolveWorkerListAttention } from '../features/cc-agent/RolePillDropdown';

const REMOTE_SESSION_ID = 'remote-worker-session';

vi.mock('@/lib/makerTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/makerTransport')>()),
  isRemoteSessionSticky: (sessionId: string) => sessionId === REMOTE_SESSION_ID,
}));

const localWorker = { sessionId: 'local-worker-session', status: 'running' as const };
const remoteWorker = { sessionId: REMOTE_SESSION_ID, status: 'running' as const };

describe('resolveWorkerListAttention', () => {
  it('本机 Worker 的任务报错显示为 error，即使 Worker 状态仍是 running', () => {
    expect(resolveWorkerListAttention(localWorker, 'error', false, false)).toBe('error');
  });

  it('本机 Worker 的状态为 error 但任务没有告警时，不叠加 error 标记', () => {
    expect(
      resolveWorkerListAttention({ ...localWorker, status: 'error' }, undefined, false, false),
    ).toBeUndefined();
  });

  it('远程 Worker 忽略本机任务告警，只看自身 error 状态', () => {
    expect(resolveWorkerListAttention(remoteWorker, 'error', false, false)).toBeUndefined();
    expect(
      resolveWorkerListAttention({ ...remoteWorker, status: 'error' }, undefined, false, false),
    ).toBe('error');
  });

  it('本机 Worker 等待确认显示为 awaiting，远程 Worker 的等待告警不显示', () => {
    expect(resolveWorkerListAttention(localWorker, 'awaiting', false, false)).toBe('awaiting');
    expect(resolveWorkerListAttention(remoteWorker, 'awaiting', false, false)).toBeUndefined();
  });

  it('未聚焦且有未读完成时显示 done；聚焦时不显示', () => {
    expect(resolveWorkerListAttention(localWorker, undefined, false, true)).toBe('done');
    expect(resolveWorkerListAttention(localWorker, undefined, true, true)).toBeUndefined();
  });
});
