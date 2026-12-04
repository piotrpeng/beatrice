/**
 * 已绑定的会话在复用时 session_get 抖了一下（超时 / 5xx），不能当成「会话不存在」另建：
 * 另建会让旧行的 resume_id 失联，这一轮按全新对话跑，上下文悄悄丢掉。
 * 只有 404 / not_found 才另建。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.hoisted(() => vi.fn());
const dbUpdateSet = vi.hoisted(() => vi.fn());
const ownerScope = vi.hoisted(() => ({ value: 'account-a' }));
const dbSelectRows = vi.hoisted(() => ({ current: [] as Array<Record<string, unknown>> }));

vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => ownerScope.value,
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../controlPlane.js', () => ({ createAwbNodeClient: () => ({ rpc }) }));
vi.mock('../store.js', () => ({ readAwbSessionCredentials: () => ({ token: 't', baseUrl: 'http://node' }) }));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => ({
    drizzle: {
      select: () => ({ from: () => ({ where: () => ({ limit: async () => dbSelectRows.current }) }) }),
      update: () => ({
        set: (patch: Record<string, unknown>) => {
          dbUpdateSet(patch);
          return { where: async () => {} };
        },
      }),
    },
  }),
}));
vi.mock('../../localDb/schema.js', () => ({ sessions: {} }));
vi.mock('drizzle-orm', () => ({ eq: () => ({}) }));
vi.mock('../../localDb/ipc/sessions.js', () => ({ broadcastSessionPatched: vi.fn() }));

const { ensureAwbServerSession } = await import('../chatTransport.js');

function boundRow(): Array<Record<string, unknown>> {
  return [{ sdkSessionId: 'awb:sess_old', workingDir: 'awb://demo', remoteHostId: 'awb', awbSessionId: 'sess_old' }];
}

describe('ensureAwbServerSession 复用已绑定会话', () => {
  beforeEach(() => {
    ownerScope.value = 'account-a';
    rpc.mockReset();
    dbUpdateSet.mockReset();
    dbSelectRows.current = boundRow();
  });

  it.each([
    ['rpc_timeout', { code: 'rpc_timeout' }],
    ['502', { status: 502, code: 'bad_gateway' }],
  ])('session_get 抖动（%s）时直接报错，不另建、不改绑定', async (_label, error) => {
    rpc.mockImplementation(async (method: string) => {
      if (method === 'session_get') throw Object.assign(new Error('flaky'), error);
      return { id: 'sess_new' };
    });
    await expect(ensureAwbServerSession('desk-transient', 'awb://demo', 'claude')).rejects.toThrow('flaky');
    expect(rpc.mock.calls.map((c) => c[0])).not.toContain('session_create');
    expect(dbUpdateSet).not.toHaveBeenCalled();
  });

  it('session_get 返回 not_found 时才另建', async () => {
    rpc.mockImplementation(async (method: string) => {
      if (method === 'session_get') throw Object.assign(new Error('gone'), { status: 404, code: 'not_found' });
      return { id: 'sess_new' };
    });
    await expect(ensureAwbServerSession('desk-missing', 'awb://demo', 'claude')).resolves.toBe('sess_new');
    expect(rpc.mock.calls.map((c) => c[0])).toContain('session_create');
  });

  it('rejects a delayed server binding before it writes to the incoming account DB', async () => {
    let finish!: (value: unknown) => void;
    rpc.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const operation = ensureAwbServerSession('shared-legacy-id', 'awb://demo', 'claude');
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith('session_get', { session_id: 'sess_old' }));
    ownerScope.value = 'account-b';
    finish({ id: 'sess_old', engine: 'claude', workspace_name: 'demo' });
    await expect(operation).rejects.toMatchObject({ code: 'account_changed' });
    expect(dbUpdateSet).not.toHaveBeenCalled();
  });
});
