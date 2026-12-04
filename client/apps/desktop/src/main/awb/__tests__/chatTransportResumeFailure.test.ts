/**
 * Server resume 标识的读回:查询失败不能等同于「这条会话没有历史」。
 *
 * 返回 undefined 时调用方会静默开一条全新对话,之前聊的全丢且不报错;所以 RPC 失败
 * 要抛给这次发送,只有 Server 明确没有 resume_id 才走新对话。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.hoisted(() => vi.fn());

vi.mock('../controlPlane.js', () => ({
  createAwbNodeClient: () => ({ rpc }),
}));
vi.mock('../store.js', () => ({
  readAwbSessionCredentials: () => ({ token: 't', baseUrl: 'http://node' }),
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => ({
    drizzle: {
      select: () => ({
        from: () => ({
          where: () => ({ limit: async () => [] }),
        }),
      }),
      update: () => ({
        set: () => ({ where: async () => {} }),
      }),
    },
  }),
}));
vi.mock('../../localDb/schema.js', () => ({ sessions: {} }));
vi.mock('drizzle-orm', () => ({ eq: () => ({}) }));
vi.mock('../../localDb/ipc/sessions.js', () => ({ broadcastSessionPatched: vi.fn() }));

const { clearAwbSessionMap, readAwbNativeHistoryResumeId, resolveAwbClaudeResumeId, resolveAwbCodexResumeId } = await import(
  '../chatTransport.js'
);

const UUID = '11111111-2222-3333-4444-555555555555';

function serverAnswers(sessionGet: () => unknown): void {
  rpc.mockImplementation(async (method: string) => {
    if (method === 'session_get') return sessionGet();
    return { id: 'sess_abc', title: 't', workspace: 'w' };
  });
}

describe.each([
  ['claude', resolveAwbClaudeResumeId],
  ['codex', resolveAwbCodexResumeId],
])('%s resume 标识读回', (_engine, resolve) => {
  describe.each(['awb://acc-ws', 'ssh://web-1/srv/app'])('%s', (workdir) => {
    beforeEach(async () => {
      rpc.mockReset();
      await clearAwbSessionMap();
    });

    it('session_get 失败时抛出,不当成没有历史', async () => {
      serverAnswers(() => {
        throw new Error('invalid/empty json for session_get (502)');
      });
      await expect(resolve('d1', workdir, 'awb:sess_abc')).rejects.toThrow('502');
    });

    it('Server 明确没有 resume_id 时返回 undefined', async () => {
      serverAnswers(() => ({ resume_id: null }));
      await expect(resolve('d1', workdir, 'awb:sess_abc')).resolves.toBeUndefined();
    });

    it('Server 有 resume_id 时返回它', async () => {
      serverAnswers(() => ({ resume_id: UUID }));
      await expect(resolve('d1', workdir, 'awb:sess_abc')).resolves.toBe(UUID);
    });
  });
});

describe('readAwbNativeHistoryResumeId', () => {
  beforeEach(() => rpc.mockReset());

  it.each([
    ['awb://acc-ws', 'awb', 'acc-ws'],
    ['ssh://web-1/srv/app', 'web-1', 'ssh-web-1-srv-app'],
    ['/srv/app', 'web-1', 'ssh-web-1-srv-app'],
  ])('reads the existing native history in %s', async (workingDir, remoteHostId, workspace) => {
    rpc.mockResolvedValue({ engine: 'codex', workspace_name: workspace, resume_id: UUID });
    await expect(readAwbNativeHistoryResumeId('codex', {
      workingDir, remoteHostId, sdkSessionId: 'awb:sess_bound', awbSessionId: null,
    })).resolves.toBe(UUID);
    expect(rpc.mock.calls).toEqual([['session_get', { session_id: 'sess_bound' }]]);
  });

  it.each([
    { engine: 'claude', workspace_name: 'acc-ws', resume_id: UUID },
    { engine: 'codex', workspace_name: 'other', resume_id: UUID },
    { engine: 'codex', workspace_name: 'acc-ws', resume_id: null },
  ])('refuses to restore missing or mismatched history (%j)', async (response) => {
    rpc.mockResolvedValue(response);
    await expect(readAwbNativeHistoryResumeId('codex', {
      workingDir: 'awb://acc-ws', remoteHostId: 'awb', sdkSessionId: UUID, awbSessionId: 'sess_bound',
    })).resolves.toBeUndefined();
    expect(rpc.mock.calls).toEqual([['session_get', { session_id: 'sess_bound' }]]);
  });

  it('supports Claude history and uses the dedicated binding when present', async () => {
    rpc.mockResolvedValue({ engine: 'claude', workspace_name: 'acc-ws', resume_id: UUID });
    await expect(readAwbNativeHistoryResumeId('claude', {
      workingDir: 'awb://acc-ws', remoteHostId: 'awb', sdkSessionId: 'awb:sess_old', awbSessionId: 'sess_bound',
    })).resolves.toBe(UUID);
    expect(rpc.mock.calls).toEqual([['session_get', { session_id: 'sess_bound' }]]);
  });
});
