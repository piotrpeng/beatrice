/**
 * 根因复现:`sessions.sdkSessionId` 这一列在 Codex 会话上存的是 app-server
 * threadId、不是 `awb:` 绑定标记(冷启动 resume 全靠它,`DesktopSessionStorage`
 * 故意不为 codex 保留 `awb:` 前缀,见 session-storage.ts)。thread 一回填
 * threadId 就会把 `attachAwbServerSession`/`ensureAwbServerSession` 刚写进去
 * 的绑定盖掉,`readAwbSessionIdBinding` 若只读这一列,常年落空,记账被 Server
 * 拒收——不是绑定真的丢了,是读的地方选错了。
 *
 * 修法:`readAwbSessionIdBinding` 先查进程内 `sessionMap`(本轮 send 前
 * `ensureRemoteReadyForSessionStart` 已经 attach 过,不受这一列被覆盖影响),
 * 查不到才落回 `known.live` / `known.db` / 本地 DB。本文件用真实的
 * `ensureAwbServerSession`(mock 掉 RPC / 凭证 / 本地 DB)先把绑定"attach" 进
 * 内存,再模拟 DB 那一列被 threadId 覆盖,断言 `readAwbSessionIdBinding`
 * 仍能从内存拿到正确的 `sess_*`,且这次读**不产生任何副作用**:不写 DB、
 * 不发 `session_create`。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.hoisted(() => vi.fn());
const dbUpdateSet = vi.hoisted(() => vi.fn());
const dbSelectRows = vi.hoisted(() => ({ current: [] as Array<Record<string, unknown>> }));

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
          where: () => ({ limit: async () => dbSelectRows.current }),
        }),
      }),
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

const { ensureAwbServerSession, readAwbSessionIdBinding } = await import('../chatTransport.js');

describe('readAwbSessionIdBinding 优先读进程内 sessionMap', () => {
  beforeEach(() => {
    rpc.mockReset();
    dbUpdateSet.mockReset();
    dbSelectRows.current = [];
  });

  it('Codex: DB 那一列已被 threadId 覆盖时,仍能从内存缓存拿到 sess_*,且读取本身没有副作用', async () => {
    const desktopSessionId = 'codex-session-1';

    // 模拟本轮 send 前的 attach:第一次 ensureAwbServerSession 走 session_create,
    // 把绑定写进内存 sessionMap(也顺带持久化到 DB,这是 attach 阶段该有的副作用)。
    rpc.mockResolvedValueOnce({ id: 'sess_cached' });
    const attached = await ensureAwbServerSession(desktopSessionId, 'awb://demo', 'codex');
    expect(attached).toBe('sess_cached');
    expect(dbUpdateSet).toHaveBeenCalledTimes(1);
    expect(dbUpdateSet.mock.calls[0][0]).toMatchObject({ sdkSessionId: 'awb:sess_cached' });

    // 现在模拟 codex app-server 把 threadId 回填进同一列,盖掉刚才的绑定
    // (DesktopSessionStorage.update 对 codex 故意不保留 awb: 前缀)。
    dbSelectRows.current = [
      { sdkSessionId: 'raw-thread-id-not-a-binding', workingDir: 'awb://demo', remoteHostId: 'awb' },
    ];
    rpc.mockReset();
    dbUpdateSet.mockReset();

    // 上报入口这次的读取:不带 known.live / known.db,逼它走 sessionMap → DB 的顺序。
    const resolved = await readAwbSessionIdBinding(desktopSessionId, {});

    expect(resolved).toBe('sess_cached');
    // 关键断言:这次纯读取,不写库、不建新 Server 会话——不能拿"修记账"的名义
    // 把 Codex 冷启动 resume 依赖的 threadId 顶掉,也不能凭空多建一条会话。
    expect(dbUpdateSet).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('内存缓存没有时才落回 known.db 解析出的绑定', async () => {
    const resolved = await readAwbSessionIdBinding('never-attached-session', {
      db: 'awb:sess_from_db',
    });
    expect(resolved).toBe('sess_from_db');
    expect(rpc).not.toHaveBeenCalled();
  });

  it('内存缓存和 known 都没有时落回本地 DB 读取,依旧不产生副作用', async () => {
    dbSelectRows.current = [
      { sdkSessionId: 'awb:sess_from_disk', workingDir: 'awb://demo', remoteHostId: 'awb' },
    ];
    const resolved = await readAwbSessionIdBinding('cold-start-session', {});
    expect(resolved).toBe('sess_from_disk');
    expect(dbUpdateSet).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });
});
