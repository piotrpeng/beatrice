// Modified by the Kwork project.
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Session, SessionMeta } from '@cindy/maker-core';

/** 两个引擎各一条 resume 解析,断言时要能分辨哪一条被调用 —— 这正是曾经的缺陷:
 *  codex 会话走了 Claude 那条,Server 会话行被建成 engine='claude'。 */
type ResumeArgs = [sessionId: string, workdir: string, localSdkSessionId: string | null];
const resolveAwbClaudeResumeId = vi.fn(async (..._args: ResumeArgs) => 'claude-resume-from-server');
const resolveAwbCodexResumeId = vi.fn(async (..._args: ResumeArgs) => 'codex-resume-from-server');

vi.mock('../../awb/chatTransport.js', () => ({
  resolveAwbClaudeResumeId: (...args: ResumeArgs) => resolveAwbClaudeResumeId(...args),
  resolveAwbCodexResumeId: (...args: ResumeArgs) => resolveAwbCodexResumeId(...args),
}));

import { restoreSessionForGoal, type RestoreGoalSessionDeps } from '../sessionRestore';

const META: SessionMeta = {
  id: 'session-1',
  agentKind: 'codex',
  workDir: '/repo',
  title: 'Session',
  model: 'gpt-5',
  createdAt: 1,
  updatedAt: 1,
  sdkSessionId: 'thread-1',
};

function fakeSession(): Session {
  return {
    id: 'session-1',
    agentKind: 'codex',
    send: vi.fn(),
    onEvent: vi.fn(),
    isTurnRunning: vi.fn().mockReturnValue(false),
    abort: vi.fn(),
  } as unknown as Session;
}

function baseDeps({
  maker,
  ...overrides
}: Partial<Omit<RestoreGoalSessionDeps, 'maker'>> & {
  maker?: Partial<RestoreGoalSessionDeps['maker']>;
} = {}): RestoreGoalSessionDeps {
  return {
    maker: {
      getSession: vi.fn(),
      closeSession: vi.fn().mockResolvedValue(undefined),
      getSessionMeta: vi.fn().mockResolvedValue(META),
      createSession: vi.fn().mockResolvedValue(fakeSession()),
      ...maker,
    },
    warn: vi.fn(),
    getSessionRow: vi.fn().mockResolvedValue({ providerId: 'provider-1' }),
    hydrateProvider: vi.fn(),
    prepareOrcaStart: vi.fn().mockResolvedValue(true),
    markOrcaHydrated: vi.fn(),
    wireSession: vi.fn(),
    ...overrides,
  };
}

describe('Goal dormant session restore', () => {
  beforeEach(() => {
    resolveAwbClaudeResumeId.mockClear();
    resolveAwbCodexResumeId.mockClear();
  });

  it('prepares persisted Orca context before entering Maker singleflight', async () => {
    const order: string[] = [];
    const deps = baseDeps({
      prepareOrcaStart: vi.fn().mockImplementation(async (_sessionId, opts) => {
        order.push('prepare');
        opts.vendorOptions = { orcaRole: 'lead', orcaLeadSessionId: 'session-1' };
        opts.userPrompt = 'orca lead instructions';
        return true;
      }),
    });
    vi.mocked(deps.maker.createSession).mockImplementation(async (opts) => {
      order.push('create');
      expect(opts.vendorOptions).toMatchObject({ orcaRole: 'lead' });
      expect(opts.userPrompt).toBe('orca lead instructions');
      return fakeSession();
    });
    vi.mocked(deps.markOrcaHydrated!).mockImplementation(() => {
      order.push('mark');
    });

    await expect(restoreSessionForGoal('session-1', deps)).resolves.toMatchObject({
      id: 'session-1',
    });

    expect(order).toEqual(['prepare', 'create', 'mark']);
    expect(deps.hydrateProvider).toHaveBeenCalledWith('session-1', 'provider-1');
    expect(deps.wireSession).toHaveBeenCalledOnce();
  });

  it('rebuilds an error Session instead of returning the poisoned live object', async () => {
    const poisoned = {
      ...fakeSession(),
      getStatus: vi.fn().mockReturnValue('error'),
    } as unknown as Session;
    const replacement = fakeSession();
    const deps = baseDeps({
      maker: {
        getSession: vi.fn().mockReturnValue(poisoned),
        getSessionMeta: vi.fn().mockResolvedValue(META),
        createSession: vi.fn().mockResolvedValue(replacement),
      },
    });

    await expect(restoreSessionForGoal('session-1', deps)).resolves.toBe(replacement);

    expect(deps.maker.createSession).toHaveBeenCalledOnce();
    expect(deps.wireSession).toHaveBeenCalledWith(replacement);
  });

  it.each(['awb://workspace', 'ssh://host/workspace'])(
    'closes a retired binding and requires the original Codex thread (%s)',
    async (workDir) => {
      const retired = Object.assign(fakeSession(), { isRuntimeRetired: () => true, workDir });
      const replacement = fakeSession();
      const deps = baseDeps({
        maker: {
          getSession: vi.fn().mockReturnValue(retired),
          getSessionMeta: vi.fn().mockResolvedValue({ ...META, workDir, remoteHostId: 'awb' }),
          createSession: vi.fn().mockResolvedValue(replacement),
        },
      });

      await expect(restoreSessionForGoal('session-1', deps)).resolves.toBe(replacement);
      expect(deps.maker.closeSession).toHaveBeenCalledExactlyOnceWith('session-1');
      expect(deps.maker.createSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        workingDir: workDir, resumeSessionId: 'thread-1', requireNativeResume: true,
      }));
    },
  );

  it('preserves a persisted null provider route when restoring a Pi session', async () => {
    const deps = baseDeps({
      maker: {
        getSession: vi.fn(),
        getSessionMeta: vi.fn().mockResolvedValue({ ...META, agentKind: 'pi' }),
        createSession: vi.fn().mockResolvedValue(fakeSession()),
      },
      getSessionRow: vi.fn().mockResolvedValue({ providerId: null }),
    });

    await restoreSessionForGoal('session-1', deps);

    expect(deps.maker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ agentKind: 'pi', providerId: null }),
    );
    expect(deps.hydrateProvider).toHaveBeenCalledWith('session-1', null);
  });

  it('marks Orca hydration only after successful session creation', async () => {
    const markOrcaHydrated = vi.fn();
    const warn = vi.fn();
    const deps = baseDeps({
      maker: {
        getSession: vi.fn(),
        getSessionMeta: vi.fn().mockResolvedValue(META),
        createSession: vi.fn().mockRejectedValue(new Error('start failed')),
      },
      markOrcaHydrated,
      warn,
    });

    await expect(restoreSessionForGoal('session-1', deps)).resolves.toBeUndefined();

    expect(markOrcaHydrated).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[goal-host] ensureSession createSession failed',
      expect.objectContaining({ sessionId: 'session-1' }),
    );
  });

  it('AWB prefers live maker Session (cc-mgr) without createSession', async () => {
    const liveShell = {
      id: 'awb-1',
      agentKind: 'claude-code',
      remoteHostId: 'awb',
      workDir: 'awb://ws',
      send: vi.fn(),
      onEvent: vi.fn(),
      isTurnRunning: vi.fn().mockReturnValue(false),
      abort: vi.fn(),
    };
    const deps = baseDeps({
      maker: {
        getSession: vi.fn().mockReturnValue(liveShell),
        getSessionMeta: vi.fn().mockResolvedValue({
          ...META,
          id: 'awb-1',
          agentKind: 'claude-code',
          workDir: 'awb://ws',
          remoteHostId: 'awb',
        }),
        createSession: vi.fn(),
      },
    });

    const session = await restoreSessionForGoal('awb-1', deps);
    expect(session).toBe(liveShell);
    expect(deps.maker.createSession).not.toHaveBeenCalled();
  });

  it('AWB product sessions create maker Session via DB row', async () => {
    const created = {
      id: 'awb-product',
      agentKind: 'claude-code',
      remoteHostId: 'awb',
      send: vi.fn(),
      onEvent: vi.fn(),
    };
    const deps = baseDeps({
      maker: {
        getSession: vi.fn(),
        getSessionMeta: vi.fn().mockResolvedValue(null),
        createSession: vi.fn().mockResolvedValue(created),
      },
      getSessionRow: vi.fn().mockResolvedValue({
        providerId: 'awb-server',
        remoteHostId: 'awb',
        workingDir: 'awb://default',
      }),
    });

    const session = await restoreSessionForGoal('awb-product', deps);
    expect(session).toBe(created);
    expect(deps.maker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'awb-product',
        remoteHostId: 'awb',
        providerId: 'awb-server',
        resumeSessionId: 'claude-resume-from-server',
      }),
    );
  });

  /**
   * meta 缺失(AWB 产品会话在本进程内从未活化过)时,引擎只能从会话行的 agentKind
   * 取。之前这里硬编码 'claude-code',会把 Codex 目标错存成 claude-code —— goal
   * controller 随后按 ensured.agentKind 存 GoalState.agentKind,再据此读账号配额
   * (getAccountLimit),读错账号会让 Codex 限流的 reset/auto-resume 全部错位。
   *
   * resume 标识同样按引擎分流:走 Claude 那条不只是拿错 id,它还会先于 attach 把
   * Server 会话行按 engine='claude' 建出来,这条 codex 会话之后每一轮 token 在管理端
   * 都记到 Claude 头上。
   */
  it('AWB product sessions restore with the row agentKind (codex), not a hardcoded default', async () => {
    const created = {
      id: 'awb-codex',
      agentKind: 'codex',
      remoteHostId: 'awb',
      send: vi.fn(),
      onEvent: vi.fn(),
    };
    const deps = baseDeps({
      maker: {
        getSession: vi.fn(),
        getSessionMeta: vi.fn().mockResolvedValue(null),
        createSession: vi.fn().mockResolvedValue(created),
      },
      getSessionRow: vi.fn().mockResolvedValue({
        providerId: 'awb-server',
        remoteHostId: 'awb',
        workingDir: 'awb://default',
        agentKind: 'codex',
      }),
    });

    const session = await restoreSessionForGoal('awb-codex', deps);
    expect(session).toBe(created);
    expect(deps.maker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        agentKind: 'codex',
        // 没有会话行里的 model 时按引擎兜底,不能沿用 Claude 的 sonnet 默认。
        model: 'gpt-5.5',
        resumeSessionId: 'codex-resume-from-server',
      }),
    );
    expect(resolveAwbClaudeResumeId).not.toHaveBeenCalled();
  });

  /** `ssh://` 项目的 codex 与 `awb://` 同一条判据,漏掉它整类都会记到 Claude 头上。 */
  it('SSH codex product rows resolve the codex resume id, not the Claude one', async () => {
    const created = { id: 'ssh-codex', agentKind: 'codex', send: vi.fn(), onEvent: vi.fn() };
    const deps = baseDeps({
      maker: {
        getSession: vi.fn(),
        getSessionMeta: vi.fn().mockResolvedValue(null),
        createSession: vi.fn().mockResolvedValue(created),
      },
      getSessionRow: vi.fn().mockResolvedValue({
        providerId: null,
        remoteHostId: 'web-1',
        workingDir: 'ssh://web-1/srv/app',
        agentKind: 'codex',
      }),
    });

    await restoreSessionForGoal('ssh-codex', deps);

    expect(deps.maker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        agentKind: 'codex',
        workingDir: 'ssh://web-1/srv/app',
        resumeSessionId: 'codex-resume-from-server',
      }),
    );
    expect(resolveAwbClaudeResumeId).not.toHaveBeenCalled();
    expect(resolveAwbCodexResumeId).toHaveBeenCalledWith('ssh-codex', 'ssh://web-1/srv/app', null);
  });

  /** pi 在 Server 上没有 resume 通道:碰任一条都会凭空建出一条引擎错的会话行。 */
  it('does not touch either resume channel for a pi session', async () => {
    const deps = baseDeps({
      maker: {
        getSession: vi.fn(),
        getSessionMeta: vi.fn().mockResolvedValue(null),
        createSession: vi.fn().mockResolvedValue({ id: 'awb-pi', agentKind: 'pi' }),
      },
      getSessionRow: vi.fn().mockResolvedValue({
        providerId: 'awb-server',
        remoteHostId: 'awb',
        workingDir: 'awb://default',
        agentKind: 'pi',
      }),
    });

    await restoreSessionForGoal('awb-pi', deps);

    expect(deps.maker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ agentKind: 'pi', resumeSessionId: undefined }),
    );
    expect(resolveAwbClaudeResumeId).not.toHaveBeenCalled();
    expect(resolveAwbCodexResumeId).not.toHaveBeenCalled();
  });

  it('AWB product sessions keep a row model even when the agent is codex', async () => {
    const deps = baseDeps({
      maker: {
        getSession: vi.fn(),
        getSessionMeta: vi.fn().mockResolvedValue(null),
        createSession: vi.fn().mockResolvedValue({ id: 'awb-codex-2', agentKind: 'codex' }),
      },
      getSessionRow: vi.fn().mockResolvedValue({
        providerId: 'awb-server',
        remoteHostId: 'awb',
        workingDir: 'awb://default',
        agentKind: 'codex',
        model: 'gpt-5-codex',
      }),
    });

    await restoreSessionForGoal('awb-codex-2', deps);
    expect(deps.maker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ agentKind: 'codex', model: 'gpt-5-codex' }),
    );
  });

  /**
   * `ssh://host/dir` 项目的 Claude 跑在 Server 的 scratch 工作区里, resume 标识
   * 存在 Server 侧。只按 remoteHostId==='awb' 判会让它恢复成空会话 —— 目标模式
   * 中途重启后，之前聊的全丢。
   */
  it('SSH projects resume from the Server like any other AWB session', async () => {
    const deps = baseDeps({
      maker: {
        getSession: vi.fn(),
        getSessionMeta: vi.fn().mockResolvedValue({
          ...META,
          agentKind: 'claude-code',
          remoteHostId: 'web-1',
          workDir: 'ssh://web-1/srv/app',
          sdkSessionId: null,
        }),
        createSession: vi.fn().mockResolvedValue(fakeSession()),
      },
      getSessionRow: vi.fn().mockResolvedValue({ providerId: null }),
    });

    await restoreSessionForGoal('session-1', deps);

    expect(deps.maker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        remoteHostId: 'web-1',
        workingDir: 'ssh://web-1/srv/app',
        resumeSessionId: 'claude-resume-from-server',
      }),
    );
  });

  it('SSH product rows keep their own host id when maker meta is gone', async () => {
    const created = { id: 'ssh-product', agentKind: 'claude-code', send: vi.fn(), onEvent: vi.fn() };
    const deps = baseDeps({
      maker: {
        getSession: vi.fn(),
        getSessionMeta: vi.fn().mockResolvedValue(null),
        createSession: vi.fn().mockResolvedValue(created),
      },
      getSessionRow: vi.fn().mockResolvedValue({
        providerId: null,
        remoteHostId: 'web-1',
        workingDir: 'ssh://web-1/srv/app',
      }),
    });

    const session = await restoreSessionForGoal('ssh-product', deps);
    expect(session).toBe(created);
    expect(deps.maker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        // 压成 'awb' 会让工作区解析错到别的项目上。
        remoteHostId: 'web-1',
        workingDir: 'ssh://web-1/srv/app',
        resumeSessionId: 'claude-resume-from-server',
      }),
    );
  });

  /**
   * attach 会把 codex 的 threadId 写成 `awb:<serverSessionId>` 绑定,所以 meta 里
   * 拿不到本地 resume —— 只能回 Server 取,而且必须走 codex 那条。
   */
  it('resolves the codex resume id when maker meta only holds the awb: binding', async () => {
    const deps = baseDeps({
      maker: {
        getSession: vi.fn(),
        getSessionMeta: vi.fn().mockResolvedValue({
          ...META,
          agentKind: 'codex',
          remoteHostId: 'awb',
          workDir: 'awb://ws',
          sdkSessionId: 'awb:sess_bound',
        }),
        createSession: vi.fn().mockResolvedValue(fakeSession()),
      },
    });

    await restoreSessionForGoal('session-1', deps);

    expect(deps.maker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ agentKind: 'codex', resumeSessionId: 'codex-resume-from-server' }),
    );
    expect(resolveAwbClaudeResumeId).not.toHaveBeenCalled();
  });

  it('drops awb: binding markers from resumeSessionId', async () => {
    const deps = baseDeps({
      maker: {
        getSession: vi.fn(),
        getSessionMeta: vi.fn().mockResolvedValue({
          ...META,
          agentKind: 'claude-code',
          remoteHostId: 'awb',
          sdkSessionId: 'awb:sess_bound',
          workDir: 'awb://ws',
        }),
        createSession: vi.fn().mockResolvedValue(fakeSession()),
      },
    });
    await restoreSessionForGoal('session-1', deps);
    expect(deps.maker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        resumeSessionId: 'claude-resume-from-server',
      }),
    );
  });

});

// 目标续跑直接拿活会话派发，绕过了普通发送的模型对账：用户切了模型（或旧模型已下架）
// 后目标一直用旧模型跑、按旧模型计费。两个引擎、awb:// 与 ssh:// 都要覆盖。
describe('Goal restore reconciles the live session model', () => {
  function liveSession(agentKind: 'codex' | 'claude-code', workDir: string, model: string): Session {
    return {
      ...fakeSession(),
      agentKind,
      workDir,
      remoteHostId: workDir.startsWith('ssh://') ? 'host-1' : 'awb',
      model,
      getStatus: () => 'idle',
    } as unknown as Session;
  }

  it.each([
    ['codex', 'awb://demo'],
    ['claude-code', 'awb://demo'],
    ['codex', 'ssh://box/srv/app'],
    ['claude-code', 'ssh://box/srv/app'],
  ] as const)('%s on %s: rebuilds when the table model changed', async (agentKind, workDir) => {
    const live = liveSession(agentKind, workDir, 'model-a');
    const deps = baseDeps({
      readSessionModel: vi.fn().mockResolvedValue('model-b'),
      catalogIds: () => ['model-a', 'model-b'],
    });
    vi.mocked(deps.maker.getSession).mockReturnValue(live);
    vi.mocked(deps.maker.getSessionMeta).mockResolvedValue({ ...META, agentKind, workDir, model: 'model-b' });

    const restored = await restoreSessionForGoal('session-1', deps);
    expect(deps.maker.closeSession).toHaveBeenCalledWith('session-1');
    expect(deps.maker.createSession).toHaveBeenCalledWith(expect.objectContaining({ model: 'model-b' }));
    expect(restored).not.toBe(live);
  });

  it('rebuilds on the catalog fallback when the model is no longer offered', async () => {
    const live = liveSession('codex', 'awb://demo', 'retired');
    const deps = baseDeps({
      readSessionModel: vi.fn().mockResolvedValue('retired'),
      catalogIds: () => ['model-b'],
    });
    vi.mocked(deps.maker.getSession).mockReturnValue(live);
    vi.mocked(deps.maker.getSessionMeta).mockResolvedValue({ ...META, workDir: 'awb://demo', model: 'retired' });

    await restoreSessionForGoal('session-1', deps);
    expect(deps.maker.closeSession).toHaveBeenCalled();
    expect(deps.maker.createSession).toHaveBeenCalledWith(expect.objectContaining({ model: 'model-b' }));
  });

  it('keeps the live session when the model still matches', async () => {
    const live = liveSession('claude-code', 'awb://demo', 'model-a');
    const deps = baseDeps({
      readSessionModel: vi.fn().mockResolvedValue('model-a'),
      catalogIds: () => ['model-a'],
    });
    vi.mocked(deps.maker.getSession).mockReturnValue(live);

    await expect(restoreSessionForGoal('session-1', deps)).resolves.toBe(live);
    expect(deps.maker.closeSession).not.toHaveBeenCalled();
  });
});
