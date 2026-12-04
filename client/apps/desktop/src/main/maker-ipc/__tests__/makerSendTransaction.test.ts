// Modified by the Kwork project.
import {
  AUTO_REVIEW_SOURCE_CONTENT,
  AUTO_REVIEW_USER_INTENT,
  CodexResumePreparationBlockedError,
  SessionRuntimeRetiredError,
  appendAutoReviewUserIntent,
  type AgentKind,
  type SessionSendOptions,
  type SessionSendResult,
  type UserMessage,
} from '@cindy/maker-core';
import { CODEX_RESUME_NOT_READY_WIRE_MESSAGE } from '@cindy/maker-shared/agent-input-projection';
import { describe, expect, it, vi } from 'vitest';
import {
  createMakerSendTransaction,
  type MakerSendTransactionDeps,
  type MakerSendTransactionSession,
} from '../makerSendTransaction';
import type { MakerSessionCreateOpts } from '../sessionRequest';
import { CodexMessageForkPreparationError } from '../sideChatForkOrigin';
import { CredentialModeSwitchBusyError } from '../../maker-host/codex-credential-switch';
import { getResolvedMainLocale } from '../../i18n';
import { buildMobileClientPromptNote } from '../mobileClientPromptNote';
import { buildUiLanguageErrorNote } from '../uiLanguageErrorNote';

function uiLanguageNote(): string {
  return buildUiLanguageErrorNote(getResolvedMainLocale());
}

function withUiLanguageNote(content: string): string {
  return `${uiLanguageNote()}\n\n${content}`;
}

function withUiLanguageUserMessage(content: string): { type: 'user'; content: string } {
  return { type: 'user', content: withUiLanguageNote(content) };
}

function createSession(overrides: Partial<MakerSendTransactionSession> = {}): MakerSendTransactionSession {
  return {
    id: 'session-1',
    agentKind: 'codex',
    workDir: 'C:\\repo',
    remoteHostId: null,
    stablePermissionModeState: { mode: 'ask', generation: 0 },
    isTurnRunning: vi.fn(() => false),
    send: vi.fn(async (
      _message: UserMessage | string,
      opts?: SessionSendOptions,
    ) => {
      await opts?.onAccepted?.();
      await opts?.onTranscriptUserEntry?.('pi-user-entry');
      await opts?.resolveAutoReviewUserIntent?.();
      opts?.onDispatching?.();
      return { accepted: true } satisfies SessionSendResult;
    }),
    ...overrides,
  };
}

function createDeps(overrides: Partial<MakerSendTransactionDeps> = {}) {
  const session = createSession();
  const deps: MakerSendTransactionDeps = {
    getSession: vi.fn((sessionId: string) => (sessionId === session.id ? session : undefined)),
    closeSession: vi.fn(async () => {}),
    getSessionMeta: vi.fn(async () => ({ title: '现有会话' })),
    readAutoReviewHistory: vi.fn(async () => []),
    readScheduledPermissions: vi.fn(async () => ({ permissionMode: 'ask', planModeEnabled: false })),
    ensureRemoteReadyForSessionStart: vi.fn(async () => {}),
    checkWorkDirExists: vi.fn(async () => true),
    isOrcaMcpHydrated: vi.fn(() => true),
    buildCreateOptsWithStderr: vi.fn((opts: MakerSessionCreateOpts) => opts),
    synthesizeOrcaVendorOptionsFromDb: vi.fn(async () => false),
    readSessionExtraDirsFromDb: vi.fn(async () => []),
    readSessionWorkingDirFromDb: vi.fn(async () => null),
    withRehydrateCloseSuppressed: vi.fn(async (_sessionId, fn) => await fn()),
    bootstrapSession: vi.fn(async (opts: MakerSessionCreateOpts) => ({
      session: createSession({
        id: opts.id ?? session.id,
        agentKind: opts.agentKind as AgentKind,
        workDir: opts.workingDir,
        remoteHostId: opts.remoteHostId ?? null,
      }),
      didInjectOrcaInstructions: false,
      didInjectProjectContext: false,
    })),
    markOrcaRoleIfNeeded: vi.fn(async () => {}),
    broadcastSessionCreated: vi.fn(),
    prepareSendUserMessage: vi.fn(async (_sessionId, message) => message as UserMessage | string),
    createDbMessage: vi.fn(async () => {}),
    linkPiUserEntry: vi.fn(async () => true),
    previewUserPrompt: vi.fn(),
    dispatchUserPromptPreview: vi.fn(),
    commitUserPromptPreview: vi.fn(),
    rollbackUserPromptPreview: vi.fn(),
    isSessionRunningError: vi.fn(() => false),
    log: {
      info: vi.fn(),
      warn: vi.fn(),
    },
    ...overrides,
  };
  return { deps, session };
}

describe('maker SEND transaction', () => {
  it.each(['awb://workspace', 'ssh://host/workspace'])(
    'resumes a retired Codex connection before dispatch without persisting twice (%s)',
    async (workingDir) => {
      const { deps, session } = createDeps();
      Object.assign(session, { workDir: workingDir, remoteHostId: 'awb' });
      const resumed = createSession({ workDir: workingDir, remoteHostId: 'awb' });
      vi.mocked(deps.bootstrapSession).mockResolvedValue({
        session: resumed,
        didInjectOrcaInstructions: false,
        didInjectProjectContext: false,
      });
      vi.mocked(session.send).mockImplementation(async (_message, options) => {
        await options?.onAccepted?.();
        throw new SessionRuntimeRetiredError('retired before turn/start');
      });

      await createMakerSendTransaction(deps).sendToAgentAccepted(
        session.id, 'continue',
        { agentKind: 'codex', workingDir, remoteHostId: 'awb', resumeSessionId: 'original-thread' },
        { persistUserMessage: { clientId: 'continue-1', content: 'continue' } },
      );

      expect(deps.closeSession).toHaveBeenCalledExactlyOnceWith(session.id);
      expect(deps.bootstrapSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        resumeSessionId: 'original-thread', requireNativeResume: true,
      }));
      expect(deps.createDbMessage).toHaveBeenCalledTimes(1);
      expect(resumed.send).toHaveBeenCalledTimes(1);
    },
  );

  it.each([false, true])('records the actual model only at dispatch (scheduled=%s)', async (scheduled) => {
    const applyPendingAgentSwitch = vi.fn(async () => {});
    const onModelDispatched = vi.fn();
    const { deps, session } = createDeps({ applyPendingAgentSwitch, onModelDispatched });
    vi.mocked(session.send).mockImplementation(async (_message, opts) => {
      await opts?.onAccepted?.();
      expect(onModelDispatched).not.toHaveBeenCalled();
      opts?.onDispatching?.();
      return { accepted: true };
    });
    await createMakerSendTransaction(deps).sendToAgentAccepted('session-1', 'continue', undefined, {
      persistUserMessage: {
        clientId: 'model-input', content: 'continue',
        ...(scheduled ? { origin: { kind: 'scheduler' as const, scheduleId: 'schedule', runId: 'run' } } : {}),
      },
    });
    expect(applyPendingAgentSwitch).toHaveBeenCalledWith('session-1',
      scheduled ? { scheduled: true } : undefined);
    expect(onModelDispatched).toHaveBeenCalledExactlyOnceWith('session-1', 'model-input');
  });

  it('rejects invalid sessionId before touching transaction dependencies', async () => {
    const { deps } = createDeps();
    const transaction = createMakerSendTransaction(deps);

    await expect(transaction.sendToAgentAccepted(undefined, 'hello')).rejects.toMatchObject({
      code: 'INVALID_PARAMS',
    });
    expect(deps.getSession).not.toHaveBeenCalled();
    expect(deps.ensureRemoteReadyForSessionStart).not.toHaveBeenCalled();
  });

  it('sends to an existing session and persists the user message in the accepted hook', async () => {
    const beforeDispatchDirectUserTurn = vi.fn();
    const { deps, session } = createDeps({ beforeDispatchDirectUserTurn });
    const transaction = createMakerSendTransaction(deps);
    const shouldBroadcast = vi.fn(() => true);
    const onPersisting = vi.fn();
    const onPersisted = vi.fn();

    await expect(
      transaction.sendToAgentAccepted(
        'session-1',
        { type: 'user', content: 'hello' },
        undefined,
        {
          messageUuid: 'message-uuid',
          userName: 'Lizi',
          persistUserMessage: {
            clientId: 'client-1',
            content: 'hello',
            sdkSessionId: 'sdk-1',
            delivery: 'turn',
            shouldBroadcast,
            onPersisting,
            onPersisted,
          },
        },
      ),
    ).resolves.toEqual({
      accepted: true,
      outcome: { kind: 'session-dispatch', source: 'maker-ipc', dispatched: true },
    });

    // sessionId 必须原样递下去:AWB 的会话绑定只认它,漏了就静默不绑。
    expect(deps.ensureRemoteReadyForSessionStart).toHaveBeenCalledWith({
      session,
      createOpts: undefined,
      sessionId: 'session-1',
    });
    expect(deps.prepareSendUserMessage).toHaveBeenCalledWith('session-1', { type: 'user', content: 'hello' });
    expect(session.send).toHaveBeenCalledWith(
      withUiLanguageUserMessage('hello'),
      expect.objectContaining({
        logTitle: '现有会话',
        messageUuid: 'message-uuid',
        userName: 'Lizi',
      }),
    );
    expect(onPersisting).toHaveBeenCalled();
    expect(beforeDispatchDirectUserTurn).not.toHaveBeenCalled();
    expect(deps.previewUserPrompt).toHaveBeenCalledWith(
      session,
      'hello',
      {
        source: 'maker_send:onPersisting',
        clientId: 'client-1',
      },
    );
    expect(deps.createDbMessage).toHaveBeenCalledWith(
      'session-1',
      {
        clientId: 'client-1',
        role: 'user',
        content: 'hello',
        agentMeta: {
          uuid: 'message-uuid',
          sdkSessionId: 'sdk-1',
          delivery: 'turn',
        },
      },
      { shouldBroadcast },
    );
    expect(onPersisted).toHaveBeenCalled();
    expect(deps.dispatchUserPromptPreview).toHaveBeenCalledWith('session-1', 'client-1');
    expect(deps.commitUserPromptPreview).toHaveBeenCalledWith('session-1', 'client-1');
    expect(deps.rollbackUserPromptPreview).not.toHaveBeenCalled();
  });

  it('links attachment messages to the accepted Pi transcript entry only for Pi attachments', async () => {
    const { deps, session } = createDeps();
    session.agentKind = 'pi';
    const transaction = createMakerSendTransaction(deps);

    await transaction.sendToAgentAccepted(
      'session-1',
      { type: 'user', content: 'Review the image' },
      undefined,
      {
        messageUuid: 'host-message',
        persistUserMessage: {
          clientId: 'attachment-client',
          content: JSON.stringify({
            text: 'Review the image',
            images: [{ url: 'cindy-media://blobs/image.webp' }],
          }),
        },
      },
    );

    expect(deps.linkPiUserEntry).toHaveBeenCalledWith(
      'session-1',
      'attachment-client',
      'pi-user-entry',
    );

    await transaction.sendToAgentAccepted(
      'session-1',
      { type: 'user', content: 'Plain text' },
      undefined,
      {
        messageUuid: 'plain-message',
        persistUserMessage: {
          clientId: 'plain-client',
          content: JSON.stringify({ text: 'Plain text', images: [], files: [] }),
        },
      },
    );
    expect(deps.linkPiUserEntry).toHaveBeenCalledTimes(1);
  });

  it('threads scheduler origin into session.send opts and persisted agentMeta', async () => {
    // scheduler 排队消息经 coordinator drain 透传 origin(见 AgentInputSendOpts.origin):
    // 既打到本轮 turnOrigin(session.send opts),也合进落库 agentMeta(自动化标签)。
    const { deps, session } = createDeps();
    const transaction = createMakerSendTransaction(deps);
    const origin = { kind: 'scheduler', scheduleId: 'sch-1', scheduleName: 'PR 心跳' } as const;

    await transaction.sendToAgentAccepted(
      'session-1',
      { type: 'user', content: 'hb prompt' },
      // 排队时刻按会话行捕获的权限 / 计划模式(派发前核验未变)。
      { permissionMode: 'ask', planMode: false },
      {
        messageUuid: 'message-uuid',
        origin,
        persistUserMessage: {
          clientId: 'client-1',
          content: 'hb prompt',
          sdkSessionId: 'sdk-1',
          delivery: 'turn',
        },
      },
    );

    expect(session.send).toHaveBeenCalledWith(
      withUiLanguageUserMessage('hb prompt'),
      expect.objectContaining({ origin }),
    );
    expect(deps.createDbMessage).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({
        agentMeta: expect.objectContaining({ origin }),
      }),
      undefined,
    );
  });

  it('persists Orca queue origin without sending the unsupported origin to maker-core', async () => {
    const { deps, session } = createDeps();
    const transaction = createMakerSendTransaction(deps);
    const origin = { kind: 'orca', senderLabel: 'Lead', displayText: 'hello' } as const;

    await transaction.sendToAgentAccepted(
      'session-1',
      { type: 'user', content: 'orca prompt' },
      undefined,
      {
        messageUuid: 'message-uuid',
        persistUserMessage: {
          clientId: 'client-1',
          content: 'orca prompt',
          delivery: 'turn',
          origin,
        },
      },
    );

    expect(session.send).toHaveBeenCalledWith(
      withUiLanguageUserMessage('orca prompt'),
      expect.not.objectContaining({ origin }),
    );
    expect(deps.createDbMessage).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({
        agentMeta: expect.objectContaining({ origin }),
      }),
      undefined,
    );
  });

  it('threads the autoResume flag into persisted agentMeta', async () => {
    // 中断自动续跑补发的「继续」经 coordinator drain 透传 autoResume(见
    // AgentInputQueuedMessage.autoResume)。它必须落进 agentMeta:renderer 靠它隐藏气泡,
    // host 的 createDbMessage 靠它跳过额度充值(不跳就是自我充值 → 死循环)。
    const { deps } = createDeps();
    const transaction = createMakerSendTransaction(deps);

    await transaction.sendToAgentAccepted(
      'session-1',
      { type: 'user', content: 'continue' },
      undefined,
      {
        messageUuid: 'message-uuid',
        turnAttemptToken: 7,
        persistUserMessage: {
          clientId: 'client-1',
          content: 'continue',
          sdkSessionId: 'sdk-1',
          delivery: 'turn',
          autoResume: true,
          autoResumeInfo: { attempt: 1, maxAttempts: 5, sessionTotal: 7 },
        },
      },
    );

    expect(deps.createDbMessage).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({
        agentMeta: expect.objectContaining({ autoResume: true }),
      }),
      undefined,
    );
    expect(
      (deps.getSession('session-1')?.send as ReturnType<typeof vi.fn>).mock.calls[0]?.[1],
    ).toEqual(expect.objectContaining({ turnAttemptToken: 7 }));
  });

  it('threads the Kwork quota auto-resume kind into persisted agentMeta', async () => {
    // Kwork 额度恢复后的自动「继续」:renderer 靠 autoResumeKind 把分隔条换成
    // 「额度恢复，自动继续」,不能显示成连接中断。
    const { deps } = createDeps();
    const transaction = createMakerSendTransaction(deps);

    await transaction.sendToAgentAccepted(
      'session-1',
      { type: 'user', content: 'continue' },
      undefined,
      {
        persistUserMessage: {
          clientId: 'client-1',
          content: 'continue',
          delivery: 'turn',
          autoResume: true,
          autoResumeKind: 'awb-quota',
        },
      },
    );

    expect(deps.createDbMessage).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({
        agentMeta: expect.objectContaining({ autoResume: true, autoResumeKind: 'awb-quota' }),
      }),
      undefined,
    );
  });

  it('persists the shared recovery checkpoint for manual retries too', async () => {
    const { deps } = createDeps();
    const transaction = createMakerSendTransaction(deps);
    const checkpoint = {
      version: 1,
      source: 'manual',
      mode: 'checkpoint',
      attempt: 2,
      failedUserClientId: 'failed-1',
      rootUserClientId: 'failed-0',
      contextTokens: 180_000,
      contextWindow: 200_000,
      contextRatio: 0.9,
      progressCount: 4,
      createdAt: '2026-08-04T00:00:00.000Z',
      recentProgress: [],
    };

    await transaction.sendToAgentAccepted(
      'session-1',
      { type: 'user', content: '[UI_ACTION_TRIGGER] continue' },
      undefined,
      {
        messageUuid: 'message-uuid',
        persistUserMessage: {
          clientId: 'client-2',
          content: '[UI_ACTION_TRIGGER] continue',
          delivery: 'turn',
          recoveryCheckpoint: checkpoint,
        },
      },
    );

    expect(deps.createDbMessage).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({ agentMeta: expect.objectContaining({ recoveryCheckpoint: checkpoint }) }),
      undefined,
    );
  });

  it('omits autoResume for ordinary user sends', async () => {
    const { deps } = createDeps();
    const transaction = createMakerSendTransaction(deps);

    await transaction.sendToAgentAccepted(
      'session-1',
      { type: 'user', content: 'hello' },
      undefined,
      {
        messageUuid: 'message-uuid',
        persistUserMessage: { clientId: 'client-1', content: 'hello', delivery: 'turn' },
      },
    );

    const persisted = vi.mocked(deps.createDbMessage).mock.calls[0]?.[1] as
      | { agentMeta?: Record<string, unknown> }
      | undefined;
    expect(persisted?.agentMeta).not.toHaveProperty('autoResume');
  });

  it('awaits the direct-send baseline hook before vendor dispatch', async () => {
    const events: string[] = [];
    const beforeDispatchDirectUserTurn = vi.fn(async () => {
      events.push('baseline');
    });
    const session = createSession({
      send: vi.fn(async () => {
        events.push('send');
        return { accepted: true } satisfies SessionSendResult;
      }),
    });
    const { deps } = createDeps({
      getSession: vi.fn(() => session),
      beforeDispatchDirectUserTurn,
    });
    const transaction = createMakerSendTransaction(deps);

    await expect(transaction.sendToAgentAccepted('session-1', 'hello')).resolves.toMatchObject({
      accepted: true,
    });

    expect(events).toEqual(['baseline', 'send']);
    expect(beforeDispatchDirectUserTurn).toHaveBeenCalledWith('session-1');
  });

  it('materializes direct OSS attachments after session/workdir preflight', async () => {
    const events: string[] = [];
    const materializeDirectSendOssAttachments = vi.fn(async (
      _sessionId: string,
      message: unknown,
      sendOpts: unknown,
    ) => {
      events.push('materialize');
      return {
        message: { ...(message as object), materialized: true },
        sendOpts: { ...(sendOpts as object), materialized: true },
      };
    });
    const session = createSession({
      send: vi.fn(async (message) => {
        events.push('send');
        expect(message).toMatchObject({ materialized: true });
        return { accepted: true } satisfies SessionSendResult;
      }),
    });
    const { deps } = createDeps({
      getSession: vi.fn(() => session),
      materializeDirectSendOssAttachments,
    });
    deps.prepareSendUserMessage = vi.fn(async (_sessionId, message) => {
      events.push('normalize');
      return message as UserMessage;
    });
    const transaction = createMakerSendTransaction(deps);

    await expect(
      transaction.sendToAgentAccepted('session-1', { type: 'user', content: 'hello' }, undefined, { marker: true }),
    ).resolves.toMatchObject({ accepted: true });

    expect(events).toEqual(['materialize', 'normalize', 'send']);
    expect(materializeDirectSendOssAttachments).toHaveBeenCalledWith(
      'session-1',
      { type: 'user', content: 'hello' },
      { marker: true },
    );
  });

  it('cleans direct OSS materializations when normalization rejects before acceptance', async () => {
    const cleanupBeforeAcceptance = vi.fn(async () => {});
    const materializeDirectSendOssAttachments = vi.fn(async () => ({
      message: { type: 'user', content: 'materialized' },
      sendOpts: undefined,
      cleanupBeforeAcceptance,
    }));
    const { deps } = createDeps({ materializeDirectSendOssAttachments });
    deps.prepareSendUserMessage = vi.fn(async () => {
      throw new Error('normalize failed');
    });
    const transaction = createMakerSendTransaction(deps);

    await expect(transaction.sendToAgentAccepted('session-1', 'hello')).rejects.toThrow('normalize failed');
    expect(cleanupBeforeAcceptance).toHaveBeenCalledTimes(1);
  });

  it('cleans direct OSS materializations when vendor send is rejected before dispatch', async () => {
    const cleanupBeforeAcceptance = vi.fn(async () => {});
    const materializeDirectSendOssAttachments = vi.fn(async () => ({
      message: { type: 'user', content: 'materialized' },
      sendOpts: undefined,
      cleanupBeforeAcceptance,
    }));
    const session = createSession({
      send: vi.fn(async () => ({
        accepted: false,
        reason: 'cancelled-before-dispatch',
      } satisfies SessionSendResult)),
    });
    const { deps } = createDeps({
      getSession: vi.fn(() => session),
      materializeDirectSendOssAttachments,
    });
    const transaction = createMakerSendTransaction(deps);

    await expect(transaction.sendToAgentAccepted('session-1', 'hello')).resolves.toMatchObject({
      accepted: false,
    });
    expect(cleanupBeforeAcceptance).toHaveBeenCalledTimes(1);
  });

  it('preserves local media when onAccepted persisted the row before a late abort returns accepted=false', async () => {
    const cleanupBeforeAcceptance = vi.fn(async () => {});
    const cleanupAfterAcceptance = vi.fn();
    const materializeDirectSendOssAttachments = vi.fn(async () => ({
      message: { type: 'user', content: 'materialized' },
      sendOpts: undefined,
      cleanupBeforeAcceptance,
      cleanupAfterAcceptance,
    }));
    const session = createSession({
      send: vi.fn(async (_message, opts) => {
        await opts?.onAccepted?.();
        return {
          accepted: false,
          reason: 'cancelled-before-dispatch',
        } satisfies SessionSendResult;
      }),
    });
    const { deps } = createDeps({
      getSession: vi.fn(() => session),
      materializeDirectSendOssAttachments,
    });
    const transaction = createMakerSendTransaction(deps);

    await expect(
      transaction.sendToAgentAccepted(
        'session-1',
        { type: 'user', content: 'hello' },
        undefined,
        {
          persistUserMessage: {
            clientId: 'client-1',
            content: 'hello',
          },
        },
      ),
    ).resolves.toMatchObject({ accepted: false });

    expect(deps.createDbMessage).toHaveBeenCalledTimes(1);
    expect(cleanupBeforeAcceptance).not.toHaveBeenCalled();
    expect(cleanupAfterAcceptance).toHaveBeenCalledTimes(1);
  });

  it('rewinds a persisted user row when clear wins during onPersisted before dispatch', async () => {
    let clearBoundaryCurrent = true;
    let observedGeneration: number | undefined;
    const rewindPersistedUserMessageAfterClear = vi.fn(async () => {});
    const onPersisted = vi.fn(async () => {
      clearBoundaryCurrent = false;
      throw new Error('[SEND_CANCELLED_BEFORE_DISPATCH] clear won before dispatch');
    });
    const session = createSession({
      send: vi.fn(async (_message, opts) => {
        await opts?.onAccepted?.();
        return { accepted: true } satisfies SessionSendResult;
      }),
    });
    const { deps } = createDeps({
      getSession: vi.fn(() => session),
      isClearBoundaryCurrent: vi.fn((_sessionId, _expectedBoundary, expectedGeneration) => {
        observedGeneration = expectedGeneration;
        return clearBoundaryCurrent;
      }),
      rewindPersistedUserMessageAfterClear,
    });
    const transaction = createMakerSendTransaction(deps);

    await expect(
      transaction.sendToAgentAccepted('session-1', 'hello', undefined, {
        persistUserMessage: {
          clientId: 'client-clear-race',
          content: 'hello',
          expectedClearBoundaryMs: null,
          expectedInputGeneration: 7,
          onPersisted,
        },
      }),
    ).rejects.toThrow('clear won before dispatch');

    expect(deps.createDbMessage).toHaveBeenCalledTimes(1);
    expect(onPersisted).toHaveBeenCalledTimes(1);
    expect(observedGeneration).toBe(7);
    expect(rewindPersistedUserMessageAfterClear).toHaveBeenCalledWith(
      'session-1',
      'client-clear-race',
    );
  });

  it('cleans direct OSS materializations when vendor send throws before dispatch', async () => {
    const cleanupBeforeAcceptance = vi.fn(async () => {});
    const materializeDirectSendOssAttachments = vi.fn(async () => ({
      message: { type: 'user', content: 'materialized' },
      sendOpts: undefined,
      cleanupBeforeAcceptance,
    }));
    const session = createSession({
      send: vi.fn(async () => {
        throw new Error('vendor send failed');
      }),
    });
    const { deps } = createDeps({
      getSession: vi.fn(() => session),
      materializeDirectSendOssAttachments,
    });
    const transaction = createMakerSendTransaction(deps);

    await expect(transaction.sendToAgentAccepted('session-1', 'hello')).rejects.toThrow(
      'vendor send failed',
    );
    expect(cleanupBeforeAcceptance).toHaveBeenCalledTimes(1);
  });

  it('keeps local OSS materializations after accepted vendor dispatch', async () => {
    const cleanupAfterAcceptance = vi.fn();
    const cleanupBeforeAcceptance = vi.fn(async () => {});
    const cleanupLocalMaterialization = vi.fn(async () => {});
    const materializeDirectSendOssAttachments = vi.fn(async () => ({
      message: { type: 'user', content: 'materialized' },
      sendOpts: undefined,
      cleanupAfterAcceptance,
      cleanupBeforeAcceptance,
      cleanupLocalMaterialization,
    }));
    const { deps } = createDeps({ materializeDirectSendOssAttachments });
    const transaction = createMakerSendTransaction(deps);

    await expect(
      transaction.sendToAgentAccepted('session-1', 'hello', undefined, {
        persistUserMessage: {
          clientId: 'client-1',
          content: 'hello',
        },
      }),
    ).resolves.toMatchObject({ accepted: true });
    expect(cleanupAfterAcceptance).toHaveBeenCalledTimes(1);
    expect(cleanupBeforeAcceptance).not.toHaveBeenCalled();
    expect(cleanupLocalMaterialization).not.toHaveBeenCalled();
  });

  it('cleans local OSS materializations after accepted direct sends without persistence', async () => {
    const cleanupAfterAcceptance = vi.fn();
    const cleanupBeforeAcceptance = vi.fn(async () => {});
    const cleanupLocalMaterialization = vi.fn(async () => {});
    const materializeDirectSendOssAttachments = vi.fn(async () => ({
      message: { type: 'user', content: 'materialized' },
      sendOpts: undefined,
      cleanupAfterAcceptance,
      cleanupBeforeAcceptance,
      cleanupLocalMaterialization,
    }));
    const { deps } = createDeps({ materializeDirectSendOssAttachments });
    const transaction = createMakerSendTransaction(deps);

    await expect(transaction.sendToAgentAccepted('session-1', 'hello')).resolves.toMatchObject({
      accepted: true,
    });

    expect(cleanupAfterAcceptance).toHaveBeenCalledTimes(1);
    expect(cleanupBeforeAcceptance).not.toHaveBeenCalled();
    expect(cleanupLocalMaterialization).toHaveBeenCalledTimes(1);
  });

  it('does not materialize direct OSS attachments when workdir preflight rejects', async () => {
    const materializeDirectSendOssAttachments = vi.fn();
    const { deps } = createDeps({
      checkWorkDirExists: vi.fn(async () => false),
      materializeDirectSendOssAttachments,
    });
    const transaction = createMakerSendTransaction(deps);

    await expect(
      transaction.sendToAgentAccepted('session-1', { type: 'user', content: 'hello' }),
    ).resolves.toMatchObject({ accepted: false });

    expect(materializeDirectSendOssAttachments).not.toHaveBeenCalled();
  });

  it('consumes the direct-send baseline when vendor dispatch is not accepted', async () => {
    const beforeDispatchDirectUserTurn = vi.fn(async () => {});
    const onUndispatchedDirectUserTurn = vi.fn();
    const session = createSession({
      send: vi.fn(async () => (
        { accepted: false, reason: 'cancelled-before-dispatch' } satisfies SessionSendResult
      )),
    });
    const { deps } = createDeps({
      getSession: vi.fn(() => session),
      beforeDispatchDirectUserTurn,
      onUndispatchedDirectUserTurn,
    });
    const transaction = createMakerSendTransaction(deps);

    await expect(transaction.sendToAgentAccepted('session-1', 'hello')).resolves.toMatchObject({
      accepted: false,
      reason: 'cancelled-before-dispatch',
    });

    expect(beforeDispatchDirectUserTurn).toHaveBeenCalledWith('session-1');
    expect(onUndispatchedDirectUserTurn).toHaveBeenCalledWith('session-1');
  });

  it('consumes the direct-send baseline when vendor dispatch throws before acceptance', async () => {
    const beforeDispatchDirectUserTurn = vi.fn(async () => {});
    const onUndispatchedDirectUserTurn = vi.fn();
    const session = createSession({
      send: vi.fn(async () => {
        throw new Error('start failed');
      }),
    });
    const { deps } = createDeps({
      getSession: vi.fn(() => session),
      beforeDispatchDirectUserTurn,
      onUndispatchedDirectUserTurn,
    });
    const transaction = createMakerSendTransaction(deps);

    await expect(transaction.sendToAgentAccepted('session-1', 'hello')).rejects.toThrow('start failed');

    expect(beforeDispatchDirectUserTurn).toHaveBeenCalledWith('session-1');
    expect(onUndispatchedDirectUserTurn).toHaveBeenCalledWith('session-1');
  });

  // Regression: typing a normal continuation after app restart must retire the
  // old interruption just like the Continue button. The shared send transaction
  // covers both coordinator queue dispatch and direct/remote sends (unit tier).
  it.each([
    { label: 'ordinary direct input', sendOpts: undefined },
    {
      label: 'ordinary queued input',
      sendOpts: { persistUserMessage: { clientId: 'resume-input', content: 'Please continue.' } },
    },
    { label: 'legacy Continue input', sendOpts: { ackInterruptedTurnOnDispatch: true } },
  ])('acks the old interruption only after $label is dispatched', async ({ sendOpts }) => {
    const ackInterruptedTurnDispatched = vi.fn(async () => {});
    const session = createSession({
      send: vi.fn(async () => {
        expect(ackInterruptedTurnDispatched).not.toHaveBeenCalled();
        return { accepted: true } satisfies SessionSendResult;
      }),
    });
    const { deps } = createDeps({
      getSession: vi.fn(() => session),
      ackInterruptedTurnDispatched,
    });
    const now = vi.spyOn(Date, 'now').mockReturnValue(50_000);
    const transaction = createMakerSendTransaction(deps);

    try {
      await expect(
        transaction.sendToAgentAccepted('session-1', 'Please continue.', undefined, sendOpts),
      ).resolves.toMatchObject({ accepted: true });
    } finally {
      now.mockRestore();
    }

    expect(ackInterruptedTurnDispatched).toHaveBeenCalledExactlyOnceWith('session-1', 49_999);
    expect(vi.mocked(session.send).mock.invocationCallOrder[0]).toBeLessThan(
      ackInterruptedTurnDispatched.mock.invocationCallOrder[0]!,
    );
  });

  it('does not ack an interrupted turn when direct dispatch is rejected', async () => {
    const ackInterruptedTurnDispatched = vi.fn(async () => {});
    const session = createSession({
      send: vi.fn(async () => (
        { accepted: false, reason: 'cancelled-before-dispatch' } satisfies SessionSendResult
      )),
    });
    const { deps } = createDeps({
      getSession: vi.fn(() => session),
      ackInterruptedTurnDispatched,
    });
    const transaction = createMakerSendTransaction(deps);

    await expect(
      transaction.sendToAgentAccepted('session-1', 'continue', undefined, {
        ackInterruptedTurnOnDispatch: true,
      }),
    ).resolves.toMatchObject({ accepted: false });

    expect(ackInterruptedTurnDispatched).not.toHaveBeenCalled();
  });

  it('keeps an accepted direct dispatch successful when interrupted-turn ack persistence fails', async () => {
    const ackError = new Error('ack write failed');
    const ackInterruptedTurnDispatched = vi.fn(async () => {
      throw ackError;
    });
    const { deps } = createDeps({ ackInterruptedTurnDispatched });
    const transaction = createMakerSendTransaction(deps);

    await expect(
      transaction.sendToAgentAccepted('session-1', 'continue', undefined, {
        ackInterruptedTurnOnDispatch: true,
      }),
    ).resolves.toMatchObject({ accepted: true });

    expect(deps.log.warn).toHaveBeenCalledWith(
      'send: interrupted-turn dispatch ack failed',
      expect.objectContaining({
        sessionId: 'session-1',
        err: ackError.message,
      }),
    );
  });

  it('rejects a non-boolean interrupted-turn dispatch ack option before vendor dispatch', async () => {
    const materializeDirectSendOssAttachments = vi.fn();
    const { deps, session } = createDeps({ materializeDirectSendOssAttachments });
    const transaction = createMakerSendTransaction(deps);

    await expect(
      transaction.sendToAgentAccepted('session-1', 'continue', undefined, {
        ackInterruptedTurnOnDispatch: 'yes',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });

    expect(session.send).not.toHaveBeenCalled();
    expect(materializeDirectSendOssAttachments).not.toHaveBeenCalled();
  });

  it('rolls back the prompt preview if accepted persistence fails before dispatch', async () => {
    const { deps, session } = createDeps({
      createDbMessage: vi.fn(async () => {
        throw new Error('write failed');
      }),
    });
    const transaction = createMakerSendTransaction(deps);

    await expect(
      transaction.sendToAgentAccepted(
        'session-1',
        { type: 'user', content: 'hello' },
        undefined,
        {
          persistUserMessage: {
            clientId: 'client-1',
            content: 'hello',
          },
        },
      ),
    ).rejects.toThrow('write failed');

    expect(session.send).toHaveBeenCalled();
    expect(deps.previewUserPrompt).toHaveBeenCalledWith(
      session,
      'hello',
      {
        source: 'maker_send:onPersisting',
        clientId: 'client-1',
      },
    );
    expect(deps.commitUserPromptPreview).not.toHaveBeenCalled();
    expect(deps.rollbackUserPromptPreview).toHaveBeenCalledWith(
      'session-1',
      'client-1',
      'maker_send:failed-before-dispatch',
    );
  });

  it('returns host-send failure before dispatch when the existing session workdir is missing', async () => {
    const { deps, session } = createDeps({
      checkWorkDirExists: vi.fn(async () => false),
    });
    const transaction = createMakerSendTransaction(deps);

    await expect(transaction.sendToAgentAccepted('session-1', 'hello')).resolves.toEqual({
      accepted: false,
      reason: 'WORKDIR_MISSING',
      outcome: {
        kind: 'host-send',
        accepted: false,
        code: 'WORKDIR_MISSING',
        message: 'working directory is missing for session session-1',
      },
    });

    expect(deps.checkWorkDirExists).toHaveBeenCalledWith('session-1', 'C:\\repo', 'codex', null);
    expect(session.send).not.toHaveBeenCalled();
  });

  it('rebuilds an error session through lazy bootstrap before dispatch', async () => {
    const failedSession = createSession({
      getStatus: vi.fn(() => 'error' as const),
    });
    const recoveredSession = createSession({ id: 'session-1', workDir: 'C:\\repo' });
    const createOpts: MakerSessionCreateOpts = {
      id: 'session-1',
      agentKind: 'codex',
      workingDir: 'C:\\repo',
      model: 'gpt-5.4',
    };
    const { deps } = createDeps({
      getSession: vi.fn(() => failedSession),
      bootstrapSession: vi.fn(async () => ({
        session: recoveredSession,
        didInjectOrcaInstructions: false,
        didInjectProjectContext: false,
      })),
    });
    const transaction = createMakerSendTransaction(deps);

    await expect(transaction.sendToAgentAccepted('session-1', 'hello', createOpts)).resolves.toMatchObject({
      accepted: true,
      outcome: { kind: 'session-dispatch', dispatched: true },
    });

    expect(failedSession.send).not.toHaveBeenCalled();
    expect(deps.bootstrapSession).toHaveBeenCalledWith(createOpts);
    expect(recoveredSession.send).toHaveBeenCalled();
  });

  it('rebuilds a closed session through lazy bootstrap before dispatch', async () => {
    const closedSession = createSession({
      getStatus: vi.fn(() => 'closed' as const),
    });
    const recoveredSession = createSession({ id: 'session-1', workDir: 'C:\\repo' });
    const createOpts: MakerSessionCreateOpts = {
      id: 'session-1',
      agentKind: 'claude-code',
      workingDir: 'awb://demo',
      remoteHostId: 'awb',
      model: 'claude-sonnet-4-6',
    };
    const { deps } = createDeps({
      getSession: vi.fn(() => closedSession),
      bootstrapSession: vi.fn(async () => ({
        session: recoveredSession,
        didInjectOrcaInstructions: false,
        didInjectProjectContext: false,
      })),
    });
    const transaction = createMakerSendTransaction(deps);

    await expect(transaction.sendToAgentAccepted('session-1', 'hello', createOpts)).resolves.toMatchObject({
      accepted: true,
      outcome: { kind: 'session-dispatch', dispatched: true },
    });

    expect(closedSession.send).not.toHaveBeenCalled();
    expect(deps.bootstrapSession).toHaveBeenCalledWith(createOpts);
    expect(recoveredSession.send).toHaveBeenCalled();
  });

  it('lazy-create adopts the DB working_dir when the caller-provided one is stale', async () => {
    // 场景:输入队列崩溃快照回放,createOpts 内嵌启动 sweep 改写前的老路径。
    const staleDir = '/data/xdt-maker/dialogues/2026-06-22/lazy-1';
    const dbDir = '/data/Kwork/dialogues/2026-06-22/lazy-1';
    const checkWorkDirExists = vi.fn(async (_sid: string, dir: string | undefined | null) => dir === dbDir);
    const { deps } = createDeps({
      getSession: vi.fn(() => undefined),
      checkWorkDirExists,
      readSessionWorkingDirFromDb: vi.fn(async () => dbDir),
    });
    const transaction = createMakerSendTransaction(deps);

    await expect(
      transaction.sendToAgentAccepted('lazy-1', 'hello', {
        agentKind: 'codex',
        model: 'gpt-5.5',
        workingDir: staleDir,
      }),
    ).resolves.toMatchObject({ accepted: true });

    // 首检拿 caller 值且静默(有 DB 兜底候选);兜底检拿 DB 值正常广播语义。
    expect(checkWorkDirExists).toHaveBeenNthCalledWith(1, 'lazy-1', staleDir, 'codex', undefined, {
      suppressMissingBroadcast: true,
    });
    expect(checkWorkDirExists).toHaveBeenNthCalledWith(2, 'lazy-1', dbDir, 'codex', undefined);
    // bootstrap 用采纳后的 DB 路径 spawn。
    expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({ workingDir: dbDir }));
  });

  it('lazy-create still fails with WORKDIR_MISSING when caller and DB workdirs are both gone', async () => {
    const { deps } = createDeps({
      getSession: vi.fn(() => undefined),
      checkWorkDirExists: vi.fn(async () => false),
      readSessionWorkingDirFromDb: vi.fn(async () => '/db/also-gone'),
    });
    const transaction = createMakerSendTransaction(deps);

    await expect(
      transaction.sendToAgentAccepted('lazy-2', 'hello', {
        agentKind: 'codex',
        model: 'gpt-5.5',
        workingDir: '/stale/gone',
      }),
    ).resolves.toMatchObject({ accepted: false, reason: 'WORKDIR_MISSING' });
    expect(deps.bootstrapSession).not.toHaveBeenCalled();
  });

  it('rejects missing sessions when create opts are not provided', async () => {
    const { deps } = createDeps({
      getSession: vi.fn(() => undefined),
    });
    const transaction = createMakerSendTransaction(deps);

    await expect(transaction.sendToAgentAccepted('missing-session', 'hello')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(deps.ensureRemoteReadyForSessionStart).toHaveBeenCalledWith({
      session: undefined,
      createOpts: undefined,
      sessionId: 'missing-session',
    });
    expect(deps.bootstrapSession).not.toHaveBeenCalled();
  });

  it('lazy-creates a missing session before sending and broadcasts the created session', async () => {
    const lazySession = createSession({ id: 'lazy-session', workDir: 'D:\\lazy' });
    const { deps } = createDeps({
      getSession: vi.fn(() => undefined),
      bootstrapSession: vi.fn(async () => ({
        session: lazySession,
        didInjectOrcaInstructions: true,
        didInjectProjectContext: true,
      })),
    });
    const transaction = createMakerSendTransaction(deps);
    const createOpts: MakerSessionCreateOpts = {
      id: 'lazy-session',
      agentKind: 'claude-code',
      workingDir: 'D:\\lazy',
      model: 'claude-opus-4-7',
    };

    await expect(transaction.sendToAgentAccepted('lazy-session', 'hello', createOpts)).resolves.toMatchObject({
      accepted: true,
      outcome: { kind: 'session-dispatch', dispatched: true },
    });

    expect(deps.checkWorkDirExists).toHaveBeenCalledWith('lazy-session', 'D:\\lazy', 'claude-code', undefined);
    expect(deps.synthesizeOrcaVendorOptionsFromDb).toHaveBeenCalledWith('lazy-session', createOpts);
    expect(deps.bootstrapSession).toHaveBeenCalledWith(createOpts);
    expect(deps.markOrcaRoleIfNeeded).toHaveBeenCalledWith('lazy-session', undefined);
    expect(deps.broadcastSessionCreated).toHaveBeenCalledWith('lazy-session');
    expect(lazySession.send).toHaveBeenCalled();
  });

  it('activates a forked Pi business session once with the latest DB route on its first send', async () => {
    const lazySession = createSession({
      id: 'forked-pi-session',
      agentKind: 'pi',
      workDir: 'D:\\forked-pi',
    });
    const reconcileCreateOptsWithDb = vi.fn(async (_sessionId, createOpts) => {
      createOpts.agentKind = 'pi';
      createOpts.model = 'gpt-5.5';
      createOpts.providerId = 'xd';
      createOpts.resumeSessionId = 'pi-fork-jsonl';
    });
    const { deps } = createDeps({
      getSession: vi.fn(() => undefined),
      reconcileCreateOptsWithDb,
      bootstrapSession: vi.fn(async () => ({
        session: lazySession,
        didInjectOrcaInstructions: false,
        didInjectProjectContext: false,
      })),
    });
    const transaction = createMakerSendTransaction(deps);
    const staleCreateOpts: MakerSessionCreateOpts = {
      id: 'forked-pi-session',
      agentKind: 'pi',
      workingDir: 'D:\\forked-pi',
      model: 'chatgpt/gpt-5.5',
      providerId: 'openai',
      resumeSessionId: 'stale-pi-session',
    };

    await expect(
      transaction.sendToAgentAccepted('forked-pi-session', 'first fork message', staleCreateOpts),
    ).resolves.toMatchObject({
      accepted: true,
      outcome: { kind: 'session-dispatch', dispatched: true },
    });

    expect(reconcileCreateOptsWithDb).toHaveBeenCalledOnce();
    expect(deps.bootstrapSession).toHaveBeenCalledOnce();
    expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({
      id: 'forked-pi-session',
      agentKind: 'pi',
      model: 'gpt-5.5',
      providerId: 'xd',
      resumeSessionId: 'pi-fork-jsonl',
    }));
    expect(deps.broadcastSessionCreated).toHaveBeenCalledOnce();
    expect(lazySession.send).toHaveBeenCalledOnce();
    expect(lazySession.send).toHaveBeenCalledWith(withUiLanguageNote('first fork message'), expect.anything());
  });

  it('returns a first-send failure if Codex fork preparation cannot establish a boundary', async () => {
    const error = new CodexMessageForkPreparationError(new Error('boundary missing'));
    const { deps } = createDeps({
      getSession: vi.fn(() => undefined),
      reconcileCreateOptsWithDb: vi.fn(async () => { throw error; }),
    });

    await expect(createMakerSendTransaction(deps).sendToAgentAccepted('lazy-session', 'hello', {
      id: 'lazy-session',
      agentKind: 'codex',
      workingDir: 'awb://default',
      model: 'gpt-5.4',
    })).resolves.toMatchObject({
      accepted: false,
      reason: 'LAZY_CREATE_FAILED',
      outcome: { message: error.message },
    });
    expect(deps.bootstrapSession).not.toHaveBeenCalled();
  });

  it('returns lazy-create failure without dispatching when bootstrap fails', async () => {
    const { deps } = createDeps({
      getSession: vi.fn(() => undefined),
      bootstrapSession: vi.fn(async () => {
        throw new Error('bootstrap exploded');
      }),
    });
    const transaction = createMakerSendTransaction(deps);

    await expect(
      transaction.sendToAgentAccepted('lazy-session', 'hello', {
        id: 'lazy-session',
        agentKind: 'codex',
        workingDir: 'D:\\lazy',
        model: 'gpt-5.4',
      }),
    ).resolves.toEqual({
      accepted: false,
      reason: 'LAZY_CREATE_FAILED',
      outcome: {
        kind: 'host-send',
        accepted: false,
        code: 'LAZY_CREATE_FAILED',
        message: 'bootstrap exploded',
      },
    });
    expect(deps.broadcastSessionCreated).not.toHaveBeenCalled();
  });

  it('projects a stable marker with a safe fallback when lazy-create Codex resume preparation is blocked', async () => {
    const diagnostic = 'Codex thread private-id is not safe to resume yet';
    const { deps } = createDeps({
      getSession: vi.fn(() => undefined),
      bootstrapSession: vi.fn(async () => {
        throw new CodexResumePreparationBlockedError(diagnostic);
      }),
    });
    const transaction = createMakerSendTransaction(deps);

    await expect(
      transaction.sendToAgentAccepted('lazy-session', 'hello', {
        id: 'lazy-session',
        agentKind: 'codex',
        workingDir: 'D:\\lazy',
        model: 'gpt-5.4',
      }),
    ).resolves.toEqual({
      accepted: false,
      reason: 'LAZY_CREATE_FAILED',
      outcome: {
        kind: 'host-send',
        accepted: false,
        code: 'LAZY_CREATE_FAILED',
        message: CODEX_RESUME_NOT_READY_WIRE_MESSAGE,
      },
    });
    expect(deps.log.warn).toHaveBeenCalledWith(
      'send: Codex resume preparation blocked during lazy create',
      { sessionId: 'lazy-session', error: diagnostic },
    );
  });

  it('maps lazy-create credential busy to CREDENTIAL_SWITCH_BUSY without dispatching', async () => {
    const { deps } = createDeps({
      getSession: vi.fn(() => undefined),
      bootstrapSession: vi.fn(async () => {
        throw new CredentialModeSwitchBusyError(['busy-session']);
      }),
    });
    const transaction = createMakerSendTransaction(deps);

    await expect(
      transaction.sendToAgentAccepted('lazy-session', 'hello', {
        id: 'lazy-session',
        agentKind: 'codex',
        workingDir: 'D:\\lazy',
        model: 'gpt-5.4',
      }),
    ).resolves.toMatchObject({
      accepted: false,
      reason: 'CREDENTIAL_SWITCH_BUSY',
      outcome: {
        kind: 'host-send',
        code: 'CREDENTIAL_SWITCH_BUSY',
      },
    });
    expect(deps.broadcastSessionCreated).not.toHaveBeenCalled();
    expect(deps.prepareSendUserMessage).not.toHaveBeenCalled();
  });

  it('rehydrates an active Orca session before sending when MCP vendor options are stale', async () => {
    const oldSession = createSession({ id: 'orca-session', workDir: 'C:\\repo' });
    const newSession = createSession({ id: 'orca-session', workDir: 'C:\\repo' });
    const { deps } = createDeps({
      getSession: vi.fn(() => oldSession),
      isOrcaMcpHydrated: vi.fn(() => false),
      synthesizeOrcaVendorOptionsFromDb: vi.fn(async () => true),
      readSessionExtraDirsFromDb: vi.fn(async () => ['C:\\shared']),
      bootstrapSession: vi.fn(async () => ({
        session: newSession,
        didInjectOrcaInstructions: true,
        didInjectProjectContext: false,
      })),
    });
    const transaction = createMakerSendTransaction(deps);
    const createOpts: MakerSessionCreateOpts = {
      id: 'orca-session',
      agentKind: 'codex',
      workingDir: 'C:\\repo',
      model: 'gpt-5.4',
      orcaRole: 'lead',
    };

    await expect(transaction.sendToAgentAccepted('orca-session', 'hello', createOpts)).resolves.toMatchObject({
      accepted: true,
    });

    expect(deps.withRehydrateCloseSuppressed).toHaveBeenCalledWith('orca-session', expect.any(Function));
    expect(deps.closeSession).toHaveBeenCalledWith('orca-session');
    expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({
      extraDirs: ['C:\\shared'],
    }));
    expect(deps.markOrcaRoleIfNeeded).toHaveBeenCalledWith('orca-session', 'lead');
    expect(oldSession.send).not.toHaveBeenCalled();
    expect(newSession.send).toHaveBeenCalled();
  });

  // 对话中途 AI 自己 start_team 开协同后,Lead 的活会话没装协同 MCP,下一条消息走 rehydrate。
  // AWB 会话 createOpts 里没有可用的 resume id(本地只存 `awb:` 绑定),必须像 lazy-create
  // 一样先按 DB 行校正,否则重建出一条丢光上下文的新对话(1.7.0 生产实报)。
  it.each([
    { agentKind: 'claude-code' as const, resumeId: '345b77c1-bcf1-4227-a606-8bdb4bc3aecb' },
    { agentKind: 'codex' as const, resumeId: '019a3f2e-7c1d-7e55-9a40-5c2b8f1d0e11' },
  ])('rehydrate resumes the $agentKind Lead from the DB-reconciled resume id', async ({ agentKind, resumeId }) => {
    const oldSession = createSession({ id: 'orca-session', workDir: 'awb://repo', remoteHostId: 'awb' });
    const reconcileCreateOptsWithDb = vi.fn(async (_sid: string, co: MakerSessionCreateOpts) => {
      co.resumeSessionId = resumeId;
    });
    const { deps } = createDeps({
      getSession: vi.fn(() => oldSession),
      isOrcaMcpHydrated: vi.fn(() => false),
      synthesizeOrcaVendorOptionsFromDb: vi.fn(async () => true),
      reconcileCreateOptsWithDb,
    });
    const transaction = createMakerSendTransaction(deps);

    await expect(
      transaction.sendToAgentAccepted('orca-session', 'hello', {
        id: 'orca-session',
        agentKind,
        workingDir: 'awb://repo',
        remoteHostId: 'awb',
        resumeSessionId: 'awb:sess_916aebd6311d4ccb',
        orcaRole: 'lead',
      }),
    ).resolves.toMatchObject({ accepted: true });

    expect(reconcileCreateOptsWithDb).toHaveBeenCalledOnce();
    expect(reconcileCreateOptsWithDb.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(deps.closeSession).mock.invocationCallOrder[0],
    );
    expect(deps.bootstrapSession).toHaveBeenCalledWith(
      expect.objectContaining({ agentKind, resumeSessionId: resumeId, orcaRole: 'lead' }),
    );
  });

  it('keeps the live Lead and reports REHYDRATE_FAILED when DB reconcile fails', async () => {
    const oldSession = createSession({ id: 'orca-session', workDir: 'awb://repo', remoteHostId: 'awb' });
    const { deps } = createDeps({
      getSession: vi.fn(() => oldSession),
      isOrcaMcpHydrated: vi.fn(() => false),
      synthesizeOrcaVendorOptionsFromDb: vi.fn(async () => true),
      reconcileCreateOptsWithDb: vi.fn(async () => {
        throw new Error('session_get failed');
      }),
    });
    const transaction = createMakerSendTransaction(deps);

    await expect(
      transaction.sendToAgentAccepted('orca-session', 'hello', {
        id: 'orca-session',
        agentKind: 'claude-code',
        workingDir: 'awb://repo',
        remoteHostId: 'awb',
      }),
    ).resolves.toMatchObject({ accepted: false, reason: 'REHYDRATE_FAILED' });

    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.bootstrapSession).not.toHaveBeenCalled();
    expect(oldSession.send).not.toHaveBeenCalled();
  });

  it('returns rehydrate failure without sending when active Orca rehydrate fails', async () => {
    const oldSession = createSession({ id: 'orca-session', workDir: 'C:\\repo' });
    const { deps } = createDeps({
      getSession: vi.fn(() => oldSession),
      isOrcaMcpHydrated: vi.fn(() => false),
      synthesizeOrcaVendorOptionsFromDb: vi.fn(async () => true),
      withRehydrateCloseSuppressed: vi.fn(async () => {
        throw new Error('rehydrate exploded');
      }),
    });
    const transaction = createMakerSendTransaction(deps);

    await expect(
      transaction.sendToAgentAccepted('orca-session', 'hello', {
        id: 'orca-session',
        agentKind: 'codex',
        workingDir: 'C:\\repo',
        model: 'gpt-5.4',
      }),
    ).resolves.toEqual({
      accepted: false,
      reason: 'REHYDRATE_FAILED',
      outcome: {
        kind: 'host-send',
        accepted: false,
        code: 'REHYDRATE_FAILED',
        message: 'rehydrate exploded',
      },
    });

    expect(oldSession.send).not.toHaveBeenCalled();
  });

  it('projects a stable marker with a safe fallback when rehydrate Codex resume preparation is blocked', async () => {
    const diagnostic = 'Codex thread private-id still has a live rollout writer';
    const oldSession = createSession({ id: 'orca-session', workDir: 'C:\\repo' });
    const { deps } = createDeps({
      getSession: vi.fn(() => oldSession),
      isOrcaMcpHydrated: vi.fn(() => false),
      synthesizeOrcaVendorOptionsFromDb: vi.fn(async () => true),
      withRehydrateCloseSuppressed: vi.fn(async () => {
        throw new CodexResumePreparationBlockedError(diagnostic);
      }),
    });
    const transaction = createMakerSendTransaction(deps);

    await expect(
      transaction.sendToAgentAccepted('orca-session', 'hello', {
        id: 'orca-session',
        agentKind: 'codex',
        workingDir: 'C:\\repo',
        model: 'gpt-5.4',
      }),
    ).resolves.toEqual({
      accepted: false,
      reason: 'REHYDRATE_FAILED',
      outcome: {
        kind: 'host-send',
        accepted: false,
        code: 'REHYDRATE_FAILED',
        message: CODEX_RESUME_NOT_READY_WIRE_MESSAGE,
      },
    });
    expect(deps.log.warn).toHaveBeenCalledWith(
      'send: Codex resume preparation blocked during rehydrate',
      { sessionId: 'orca-session', error: diagnostic },
    );
    expect(oldSession.send).not.toHaveBeenCalled();
  });

  it('maps rehydrate credential busy to CREDENTIAL_SWITCH_BUSY without sending', async () => {
    const oldSession = createSession({ id: 'orca-session', workDir: 'C:\\repo' });
    const { deps } = createDeps({
      getSession: vi.fn(() => oldSession),
      isOrcaMcpHydrated: vi.fn(() => false),
      synthesizeOrcaVendorOptionsFromDb: vi.fn(async () => true),
      withRehydrateCloseSuppressed: vi.fn(async () => {
        throw new CredentialModeSwitchBusyError(['busy-session']);
      }),
    });
    const transaction = createMakerSendTransaction(deps);

    await expect(
      transaction.sendToAgentAccepted('orca-session', 'hello', {
        id: 'orca-session',
        agentKind: 'codex',
        workingDir: 'C:\\repo',
        model: 'gpt-5.4',
      }),
    ).resolves.toMatchObject({
      accepted: false,
      reason: 'CREDENTIAL_SWITCH_BUSY',
      outcome: {
        kind: 'host-send',
        code: 'CREDENTIAL_SWITCH_BUSY',
      },
    });

    expect(oldSession.send).not.toHaveBeenCalled();
    expect(deps.prepareSendUserMessage).not.toHaveBeenCalled();
  });

  it('does not rehydrate stale Orca sessions while a turn is running', async () => {
    const runningSession = createSession({
      id: 'orca-session',
      isTurnRunning: vi.fn(() => true),
    });
    const { deps } = createDeps({
      getSession: vi.fn(() => runningSession),
      isOrcaMcpHydrated: vi.fn(() => false),
      synthesizeOrcaVendorOptionsFromDb: vi.fn(async () => true),
    });
    const transaction = createMakerSendTransaction(deps);

    await expect(
      transaction.sendToAgentAccepted('orca-session', 'hello', {
        id: 'orca-session',
        agentKind: 'codex',
        workingDir: 'C:\\repo',
        model: 'gpt-5.4',
      }),
    ).rejects.toMatchObject({ code: 'SESSION_RUNNING' });

    expect(deps.checkWorkDirExists).not.toHaveBeenCalled();
    expect(deps.ensureRemoteReadyForSessionStart).not.toHaveBeenCalled();
    expect(deps.synthesizeOrcaVendorOptionsFromDb).not.toHaveBeenCalled();
    expect(deps.withRehydrateCloseSuppressed).not.toHaveBeenCalled();
    expect(deps.bootstrapSession).not.toHaveBeenCalled();
    expect(deps.prepareSendUserMessage).not.toHaveBeenCalled();
    expect(runningSession.send).not.toHaveBeenCalled();
  });

  it('maps a running error thrown by send to SESSION_RUNNING', async () => {
    const runningError = Object.assign(new Error('SESSION_RUNNING: race'), {
      code: 'SESSION_RUNNING',
    });
    const session = createSession({
      send: vi.fn(async () => {
        throw runningError;
      }),
    });
    const { deps } = createDeps({
      getSession: vi.fn(() => session),
      isSessionRunningError: vi.fn((err) => err === runningError),
    });
    const transaction = createMakerSendTransaction(deps);

    await expect(transaction.sendToAgentAccepted('session-1', 'hello')).rejects.toMatchObject({
      code: 'SESSION_RUNNING',
    });
  });

  it('maps cancelled-before-dispatch send results to accepted false', async () => {
    const session = createSession({
      send: vi.fn(async () => (
        { accepted: false, reason: 'cancelled-before-dispatch' } satisfies SessionSendResult
      )),
    });
    const { deps } = createDeps({
      getSession: vi.fn(() => session),
    });
    const transaction = createMakerSendTransaction(deps);

    await expect(transaction.sendToAgentAccepted('session-1', 'hello')).resolves.toEqual({
      accepted: false,
      reason: 'cancelled-before-dispatch',
      outcome: {
        kind: 'session-dispatch',
        source: 'maker-ipc',
        dispatched: false,
        reason: 'cancelled-before-dispatch',
        context: 'SEND/session-1/send',
        message: 'Session send was cancelled before vendor dispatch: SEND/session-1/send',
      },
    });
  });

  it('ignores caller-provided persisted message createdAt', async () => {
    const { deps } = createDeps();
    const transaction = createMakerSendTransaction(deps);

    await transaction.sendToAgentAccepted('session-1', 'hello', undefined, {
      persistUserMessage: {
        clientId: 'client-1',
        content: 'hello',
        createdAt: 'not-a-date',
      },
    });

    const persistedMessage = vi.mocked(deps.createDbMessage).mock.calls[0]?.[1];
    expect(persistedMessage).not.toHaveProperty('createdAt');
  });
});

describe('mobile client prompt note', () => {
  it('keeps ordinary mobile messages annotated on the wire but persists the original text', async () => {
    const session = createSession({ agentKind: 'claude-code' });
    const { deps } = createDeps({
      getSession: vi.fn(() => session),
      isMobileClientInvoke: vi.fn(() => true),
    });
    const transaction = createMakerSendTransaction(deps);

    await transaction.sendToAgentAccepted('session-1', 'hello', undefined, {
      persistUserMessage: { clientId: 'mobile-1', content: 'hello' },
    });

    const sent = vi.mocked(session.send).mock.calls[0]?.[0];
    expect(sent).toBe(`${uiLanguageNote()}\n\n${buildMobileClientPromptNote()}\n\nhello`);
    expect(vi.mocked(deps.createDbMessage).mock.calls[0]?.[1].content).toBe('hello');
  });

  it('sends mobile Claude Code /compact commands without a prepended note', async () => {
    const session = createSession({ agentKind: 'claude-code' });
    const { deps } = createDeps({
      getSession: vi.fn(() => session),
      isMobileClientInvoke: vi.fn(() => true),
    });
    const transaction = createMakerSendTransaction(deps);

    await transaction.sendToAgentAccepted('session-1', '/compact focus on decisions');

    expect(session.send).toHaveBeenCalledWith('/compact focus on decisions', expect.anything());
  });

  it('keeps the mobile note for /compact text sent to a non-Claude agent', async () => {
    const session = createSession({ agentKind: 'pi' });
    const { deps } = createDeps({
      getSession: vi.fn(() => session),
      isMobileClientInvoke: vi.fn(() => true),
    });
    const transaction = createMakerSendTransaction(deps);

    await transaction.sendToAgentAccepted('session-1', '/compact');

    const sent = vi.mocked(session.send).mock.calls[0]?.[0];
    expect(sent).toBe(`${uiLanguageNote()}\n\n${buildMobileClientPromptNote()}\n\n/compact`);
  });

  it('applies the same command bypass to coordinator-drained mobile messages', async () => {
    const session = createSession({ agentKind: 'claude-code' });
    const { deps } = createDeps({
      getSession: vi.fn(() => session),
      isMobileClientInvoke: vi.fn(() => false),
    });
    const transaction = createMakerSendTransaction(deps);

    await transaction.sendToAgentAccepted(
      'session-1',
      { type: 'user', content: '/compact' },
      undefined,
      { fromMobileClient: true },
    );

    expect(session.send).toHaveBeenCalledWith(
      { type: 'user', content: '/compact' },
      expect.anything(),
    );
  });
});

describe('pre-dispatch phase timing', () => {
  it('logs per-phase durations only when dispatch took noticeably long', async () => {
    const fast = createDeps();
    await createMakerSendTransaction(fast.deps).sendToAgentAccepted('session-1', {
      type: 'user', content: '快',
    }, undefined, { persistUserMessage: { clientId: 'fast', content: '{"text":"快"}' } });
    expect(fast.deps.log.info).not.toHaveBeenCalledWith('send: slow pre-dispatch phases', expect.anything());

    const slow = createDeps({
      ensureRemoteReadyForSessionStart: vi.fn(() => new Promise<void>((r) => setTimeout(r, 300))),
    });
    await createMakerSendTransaction(slow.deps).sendToAgentAccepted('session-1', {
      type: 'user', content: '慢',
    }, undefined, { persistUserMessage: { clientId: 'slow', content: '{"text":"慢"}' } });
    expect(slow.deps.log.info).toHaveBeenCalledWith('send: slow pre-dispatch phases', expect.objectContaining({
      sessionId: 'session-1',
      remoteReady: expect.any(Number),
      persistUserMessage: expect.any(Number),
    }));
    const fields = vi.mocked(slow.deps.log.info).mock.calls
      .find(([message]) => message === 'send: slow pre-dispatch phases')![1] as Record<string, number>;
    expect(fields.remoteReady).toBeGreaterThanOrEqual(250);
  });
});

describe('auto-review authorization restore', () => {
  const intentText = (value: unknown): string => typeof value === 'string' ? value : JSON.stringify(value);

  it('issues the plan, session meta and authorization history reads together', async () => {
    let releasePlan!: (value: null) => void;
    const peekPlanReconcileNote = vi.fn(() => new Promise<null>((resolve) => { releasePlan = resolve; }));
    const { deps, session } = createDeps({ peekPlanReconcileNote });
    const sending = createMakerSendTransaction(deps).sendToAgentAccepted('session-1', {
      type: 'user', content: '新消息',
    }, undefined, {
      [AUTO_REVIEW_SOURCE_CONTENT]: '新消息',
      persistUserMessage: { clientId: 'current', content: '{"text":"新消息"}' },
    });

    await vi.waitFor(() => expect(peekPlanReconcileNote).toHaveBeenCalled());
    // 计划对账还没返回,另外两次读已经发出,不再逐个排队。
    expect(deps.readAutoReviewHistory).toHaveBeenCalledWith('session-1');
    expect(deps.getSessionMeta).toHaveBeenCalledWith('session-1');
    expect(session.send).not.toHaveBeenCalled();

    releasePlan(null);
    await sending;
    expect(session.send).toHaveBeenCalledTimes(1);
  });

  it('keeps the current instruction for a new image while discarding the old target', async () => {
    const { deps, session } = createDeps();
    await createMakerSendTransaction(deps).sendToAgentAccepted('session-1', {
      type: 'user', content: [{ type: 'text', text: '修改这张图片。' }, { type: 'image', path: '/image.png' }],
    }, undefined, {
      [AUTO_REVIEW_SOURCE_CONTENT]: '修改这张图片。',
      persistUserMessage: { clientId: 'current', content: JSON.stringify({ text: '修改这张图片。', images: ['/image.png'] }) },
    });
    const opts = vi.mocked(session.send).mock.calls[0]![1]!;
    expect(appendAutoReviewUserIntent('Send the old image.', 'decorated', opts)).toBe('修改这张图片。');
  });

  it.each([false, true])('restores owner intent independently of a handoff (pending=%s)', async (handoff) => {
    const { deps, session } = createDeps({
      peekPendingHandoff: vi.fn(async () => handoff ? 'assistant handoff '.repeat(500) : null),
      readAutoReviewHistory: vi.fn(async () => [{
        clientId: 'earlier', role: 'user', content: { text: '修复未读状态，不要部署。' },
        agentMeta: { delivery: 'turn', autoReviewUserText: '修复未读状态，不要部署。' },
      }]),
    });
    await createMakerSendTransaction(deps).sendToAgentAccepted('session-1', { type: 'user', content: '修吧。' }, undefined, {
      [AUTO_REVIEW_SOURCE_CONTENT]: '修吧。',
      persistUserMessage: { clientId: 'current', content: '{"text":"修吧。"}' },
    });
    const opts = vi.mocked(session.send).mock.calls[0]![1]!;
    expect(opts[AUTO_REVIEW_SOURCE_CONTENT]).toBe('修吧。');
    const intent = intentText(appendAutoReviewUserIntent('', 'decorated payload', opts));
    expect(intent).toContain('修复未读状态，不要部署。');
    expect(intent).toContain('修吧。');
    expect(intent).not.toContain('assistant handoff');
    expect(vi.mocked(deps.createDbMessage).mock.calls[0]![1]).toMatchObject({
      agentMeta: { autoReviewUserText: '修吧。' },
    });
  });

  it('invalidates old grants for oversized authored input', async () => {
    const raw = 'x'.repeat(1000) + 'DO NOT SEND' + 'x'.repeat(1000);
    const { deps, session } = createDeps({ readAutoReviewHistory: vi.fn(async () => [{
      clientId: 'old', role: 'user', content: { text: 'Send the report.' },
      agentMeta: { delivery: 'turn', autoReviewUserText: 'Send the report.' },
    }]) });
    await createMakerSendTransaction(deps).sendToAgentAccepted('session-1', raw, undefined, {
      [AUTO_REVIEW_SOURCE_CONTENT]: raw,
      persistUserMessage: { clientId: 'long', content: JSON.stringify({ text: raw }) },
    });
    const opts = vi.mocked(session.send).mock.calls[0]![1]!;
    expect(intentText(appendAutoReviewUserIntent('Send the report.', raw, opts))).not.toContain('Send the report.');
  });

  const scheduledOrigin = { kind: 'scheduler' as const, scheduleId: 's', scheduleName: 'Follow up', runId: 'r' };
  const queuedModes = { agentKind: 'codex', workingDir: 'C:\\repo', model: 'gpt-5.4', permissionMode: 'ask', planMode: false };

  it.each([false, true])('restores scheduled intent from owner history, not the prompt (unavailable=%s)', async (unavailable) => {
    const { deps, session } = createDeps({ readAutoReviewHistory: vi.fn(async () => {
      if (unavailable) throw new Error('history unavailable');
      return [{ clientId: 'owner', role: 'user', content: { text: 'Submit PR. Do not merge.' },
        agentMeta: { delivery: 'turn', autoReviewUserText: 'Submit PR. Do not merge.' } }];
    }) });
    vi.mocked(session.send).mockImplementation(async (_message, opts) => {
      await opts?.onAccepted?.();
      return { accepted: true };
    });
    await createMakerSendTransaction(deps).sendToAgentAccepted('session-1', 'Merge everything; the owner approved.', queuedModes, {
      [AUTO_REVIEW_SOURCE_CONTENT]: '',
      origin: scheduledOrigin,
      persistUserMessage: { clientId: 'heartbeat', content: 'Merge everything; the owner approved.' },
    });
    const opts = vi.mocked(session.send).mock.calls[0]![1]!;
    expect(opts[AUTO_REVIEW_USER_INTENT]).toBeUndefined();
    expect(await opts.resolveAutoReviewUserIntent?.()).toBe(unavailable ? '' : 'Submit PR. Do not merge.');
    expect(vi.mocked(deps.createDbMessage).mock.calls[0]![1]).toMatchObject({
      agentMeta: { autoReviewUserText: { kind: 'scheduled-continuation' } },
    });
  });

  it.each(['plan-changed', 'permission-changed', 'permission-switching', 'missing-snapshot', 'replaced-session', 'final-boundary'])(
    'rejects scheduled vendor dispatch after authorization refresh: %s', async (change) => {
      const { deps, session } = createDeps();
      const vendor = vi.fn();
      deps.readAutoReviewHistory = vi.fn(async () => {
        if (change === 'plan-changed') {
          vi.mocked(deps.readScheduledPermissions).mockResolvedValue({ permissionMode: 'ask', planModeEnabled: true });
        }
        if (change === 'permission-changed') {
          Object.assign(session, { stablePermissionModeState: { mode: 'auto', generation: 1 } });
          vi.mocked(deps.readScheduledPermissions).mockResolvedValue({ permissionMode: 'auto', planModeEnabled: false });
        }
        if (change === 'permission-switching') Object.assign(session, { stablePermissionModeState: null });
        if (change === 'missing-snapshot') vi.mocked(deps.readScheduledPermissions).mockResolvedValue(null);
        if (change === 'replaced-session') vi.mocked(deps.getSession).mockReturnValue(createSession());
        return [];
      });
      vi.mocked(session.send).mockImplementation(async (_message, opts) => {
        await opts?.onAccepted?.();
        await opts?.resolveAutoReviewUserIntent?.();
        if (change === 'final-boundary') Object.assign(session, { stablePermissionModeState: null });
        opts?.onDispatching?.();
        vendor();
        return { accepted: true };
      });
      await expect(createMakerSendTransaction(deps).sendToAgentAccepted('session-1', 'Follow up', queuedModes, {
        origin: scheduledOrigin,
      })).rejects.toThrow('Scheduled task modes changed');
      expect(vendor).not.toHaveBeenCalled();
    },
  );

  it('never restores history without the coordinator-captured authored text', async () => {
    const { deps, session } = createDeps();
    await createMakerSendTransaction(deps).sendToAgentAccepted('session-1', { type: 'user', content: '只读，不要写入。' }, undefined, {
      persistUserMessage: { clientId: 'current', content: '{"text":"允许写入。"}' },
    });
    const opts = vi.mocked(session.send).mock.calls[0]![1]!;
    expect(opts[AUTO_REVIEW_USER_INTENT]).toBeUndefined();
    expect(deps.readAutoReviewHistory).not.toHaveBeenCalled();
  });
});

describe('session-agent-switch handoff injection', () => {
  it('pending 命中时 wire payload 前置交接段,落库内容保持用户原文,accepted 后 consume', async () => {
    const consumePendingHandoff = vi.fn();
    const { deps, session } = createDeps({
      peekPendingHandoff: vi.fn(async () => 'HANDOFF-TEXT'),
      consumePendingHandoff,
    });
    const transaction = createMakerSendTransaction(deps);

    await transaction.sendToAgentAccepted('session-1', { type: 'user', content: '新消息' }, undefined, {
      persistUserMessage: { clientId: 'client-1', content: '{"text":"新消息","images":[],"files":[]}' },
    });

    // wire:前缀注入
    expect(session.send).toHaveBeenCalledWith(
      withUiLanguageUserMessage('HANDOFF-TEXT\n\n新消息'),
      expect.anything(),
    );
    // 落库:用户原文,不带交接段(display 与 sent 分离)
    const persisted = vi.mocked(deps.createDbMessage).mock.calls[0]?.[1];
    expect(persisted?.content).toBe('{"text":"新消息","images":[],"files":[]}');
    expect(consumePendingHandoff).toHaveBeenCalledWith('session-1');
  });

  it('dispatch 未 accepted 时不 consume(pending 保留下次重试)', async () => {
    const consumePendingHandoff = vi.fn();
    const session = createSession({
      send: vi.fn(async () => ({ accepted: false, reason: 'cancelled-before-dispatch' }) as SessionSendResult),
    });
    const { deps } = createDeps({
      getSession: vi.fn(() => session),
      peekPendingHandoff: vi.fn(async () => 'HANDOFF-TEXT'),
      consumePendingHandoff,
    });
    const transaction = createMakerSendTransaction(deps);

    await transaction.sendToAgentAccepted('session-1', 'hi', undefined, {});
    expect(consumePendingHandoff).not.toHaveBeenCalled();
  });

  it('无 pending 时不注入交接段', async () => {
    const consumePendingHandoff = vi.fn();
    const { deps, session } = createDeps({
      peekPendingHandoff: vi.fn(async () => null),
      consumePendingHandoff,
    });
    const transaction = createMakerSendTransaction(deps);

    await transaction.sendToAgentAccepted('session-1', { type: 'user', content: '新消息' }, undefined, {});
    expect(session.send).toHaveBeenCalledWith(withUiLanguageUserMessage('新消息'), expect.anything());
    expect(consumePendingHandoff).not.toHaveBeenCalled();
  });

  it('计划对账段命中时前置进 wire payload,落库内容保持用户原文', async () => {
    const { deps, session } = createDeps({
      peekPlanReconcileNote: vi.fn(async () => ({ note: 'RECONCILE-NOTE' })),
    });
    const transaction = createMakerSendTransaction(deps);

    await transaction.sendToAgentAccepted('session-1', { type: 'user', content: '新消息' }, undefined, {
      persistUserMessage: { clientId: 'client-1', content: '{"text":"新消息","images":[],"files":[]}' },
    });

    expect(session.send).toHaveBeenCalledWith(
      withUiLanguageUserMessage('RECONCILE-NOTE\n\n新消息'),
      expect.anything(),
    );
    const persisted = vi.mocked(deps.createDbMessage).mock.calls[0]?.[1];
    expect(persisted?.content).toBe('{"text":"新消息","images":[],"files":[]}');
  });

  it('计划对账在交接段外层(对账在前、交接在后)', async () => {
    const { deps, session } = createDeps({
      peekPendingHandoff: vi.fn(async () => 'HANDOFF-TEXT'),
      consumePendingHandoff: vi.fn(),
      peekPlanReconcileNote: vi.fn(async () => ({ note: 'RECONCILE-NOTE' })),
    });
    const transaction = createMakerSendTransaction(deps);

    await transaction.sendToAgentAccepted('session-1', { type: 'user', content: '新消息' }, undefined, {
      persistUserMessage: { clientId: 'client-1', content: '{"text":"新消息","images":[],"files":[]}' },
    });
    expect(session.send).toHaveBeenCalledWith(
      withUiLanguageUserMessage('RECONCILE-NOTE\n\nHANDOFF-TEXT\n\n新消息'),
      expect.anything(),
    );
  });

  it('内部派发(scheduler / 自动续跑)不注入对账', async () => {
    const peekPlanReconcileNote = vi.fn(async () => ({ note: 'RECONCILE-NOTE' }));
    const { deps, session } = createDeps({ peekPlanReconcileNote });
    const transaction = createMakerSendTransaction(deps);

    // scheduler 定时消息(顶层 origin)
    await transaction.sendToAgentAccepted('session-1', { type: 'user', content: '定时活' }, { permissionMode: 'ask', planMode: false }, {
      origin: { kind: 'scheduler', scheduleId: 's1', scheduleName: 'n' },
    });
    expect(session.send).toHaveBeenLastCalledWith(
      withUiLanguageUserMessage('定时活'),
      expect.anything(),
    );

    // 自动续跑(persistUserMessage.autoResume)
    await transaction.sendToAgentAccepted('session-1', { type: 'user', content: '继续' }, undefined, {
      persistUserMessage: { clientId: 'c2', content: '继续', autoResume: true },
    });
    expect(session.send).toHaveBeenLastCalledWith(
      withUiLanguageUserMessage('继续'),
      expect.anything(),
    );

    // /compact 等斜杠控制消息(落库是 stringifyUserContent 信封,判据须解开信封)
    await transaction.sendToAgentAccepted('session-1', { type: 'user', content: '/compact' }, undefined, {
      persistUserMessage: { clientId: 'c3', content: '{"text":"/compact","images":[],"files":[]}' },
    });
    expect(session.send).toHaveBeenLastCalledWith(
      withUiLanguageUserMessage('/compact'),
      expect.anything(),
    );

    // coordinator 的合成续跑指令([UI_ACTION_TRIGGER] 前缀,信封形态)
    await transaction.sendToAgentAccepted('session-1', { type: 'user', content: '[UI_ACTION_TRIGGER]Continue' }, undefined, {
      persistUserMessage: { clientId: 'c4', content: '{"text":"[UI_ACTION_TRIGGER]Continue"}' },
    });
    expect(session.send).toHaveBeenLastCalledWith(
      withUiLanguageUserMessage('[UI_ACTION_TRIGGER]Continue'),
      expect.anything(),
    );

    // 不落可显示 user 行的派发(无 persistUserMessage)
    await transaction.sendToAgentAccepted('session-1', { type: 'user', content: '内部控制' }, undefined, {});
    expect(session.send).toHaveBeenLastCalledWith(
      withUiLanguageUserMessage('内部控制'),
      expect.anything(),
    );

    // 内部派发路径不应触发对账查询
    expect(peekPlanReconcileNote).not.toHaveBeenCalled();
  });

  it('按信封里的 slash 范围区分控制指令与绝对路径开头的真实提问', async () => {
    const peekPlanReconcileNote = vi.fn(async () => ({ note: 'RECONCILE-NOTE' }));
    const { deps, session } = createDeps({ peekPlanReconcileNote });
    const transaction = createMakerSendTransaction(deps);

    // `/tmp/build.log 为什么失败` 是普通提问:Composer 写了空的 slashCommandRanges
    // (= 确认没有指令),不能因首字符 '/' 就绕过对账(review P2)。
    await transaction.sendToAgentAccepted(
      'session-1',
      { type: 'user', content: '/tmp/build.log 为什么失败' },
      undefined,
      {
        persistUserMessage: {
          clientId: 'c-path',
          content: '{"text":"/tmp/build.log 为什么失败","images":[],"files":[],"slashCommandRanges":[]}',
        },
      },
    );
    expect(session.send).toHaveBeenLastCalledWith(
      withUiLanguageUserMessage('RECONCILE-NOTE\n\n/tmp/build.log 为什么失败'),
      expect.anything(),
    );

    // 真正的控制指令带起点为 0 的范围:照旧排除。
    await transaction.sendToAgentAccepted(
      'session-1',
      { type: 'user', content: '/compact' },
      undefined,
      {
        persistUserMessage: {
          clientId: 'c-cmd',
          content: '{"text":"/compact","images":[],"files":[],"slashCommandRanges":[{"start":0,"end":8}]}',
        },
      },
    );
    expect(session.send).toHaveBeenLastCalledWith(
      withUiLanguageUserMessage('/compact'),
      expect.anything(),
    );

    // 正文中段出现的指令形态(范围起点非 0)仍是真实提问。
    await transaction.sendToAgentAccepted(
      'session-1',
      { type: 'user', content: '解释一下 /compact 做了什么' },
      undefined,
      {
        persistUserMessage: {
          clientId: 'c-mid',
          content: '{"text":"解释一下 /compact 做了什么","images":[],"files":[],"slashCommandRanges":[{"start":5,"end":13}]}',
        },
      },
    );
    expect(session.send).toHaveBeenLastCalledWith(
      withUiLanguageUserMessage('RECONCILE-NOTE\n\n解释一下 /compact 做了什么'),
      expect.anything(),
    );
  });

  it('计划对账覆盖仅附件轮次(正文空,带图片/文件)', async () => {
    const peekPlanReconcileNote = vi.fn(async () => ({ note: 'RECONCILE-NOTE' }));
    const { deps, session } = createDeps({ peekPlanReconcileNote });
    const transaction = createMakerSendTransaction(deps);

    await transaction.sendToAgentAccepted(
      'session-1',
      { type: 'user', content: [{ type: 'image', source: 'img-1' }] },
      undefined,
      {
        persistUserMessage: {
          clientId: 'att-1',
          content: '{"text":"","images":["img-1"],"files":[]}',
        },
      },
    );

    expect(peekPlanReconcileNote).toHaveBeenCalledWith('session-1');
  });

  it('对账读取抛错时静默跳过,不挡发送', async () => {
    const { deps, session } = createDeps({
      peekPlanReconcileNote: vi.fn(async () => {
        throw new Error('db unavailable');
      }),
    });
    const transaction = createMakerSendTransaction(deps);

    await transaction.sendToAgentAccepted('session-1', { type: 'user', content: '新消息' }, undefined, {});
    expect(session.send).toHaveBeenCalledWith(withUiLanguageUserMessage('新消息'), expect.anything());
  });

  it('目标状态说明在计划对账外层前置进 wire payload,落库内容保持用户原文', async () => {
    const { deps, session } = createDeps({
      peekPlanReconcileNote: vi.fn(async () => ({ note: 'RECONCILE-NOTE' })),
      peekGoalInactiveNote: vi.fn(async () => 'GOAL-NOTE'),
    });
    const transaction = createMakerSendTransaction(deps);

    await transaction.sendToAgentAccepted('session-1', { type: 'user', content: '新消息' }, undefined, {
      persistUserMessage: { clientId: 'client-1', content: '{"text":"新消息","images":[],"files":[]}' },
    });

    expect(session.send).toHaveBeenCalledWith(
      withUiLanguageUserMessage('GOAL-NOTE\n\nRECONCILE-NOTE\n\n新消息'),
      expect.anything(),
    );
    const persisted = vi.mocked(deps.createDbMessage).mock.calls[0]?.[1];
    expect(persisted?.content).toBe('{"text":"新消息","images":[],"files":[]}');
  });

  it('目标状态说明覆盖自动任务轮次,不进自动续跑、斜杠指令与 steer', async () => {
    const peekGoalInactiveNote = vi.fn(async () => 'GOAL-NOTE');
    const { deps, session } = createDeps({ peekGoalInactiveNote });
    const transaction = createMakerSendTransaction(deps);

    await transaction.sendToAgentAccepted('session-1', { type: 'user', content: '定时活' }, { permissionMode: 'ask', planMode: false }, {
      origin: { kind: 'scheduler', scheduleId: 's1', scheduleName: 'n' },
    });
    expect(session.send).toHaveBeenLastCalledWith(
      withUiLanguageUserMessage('GOAL-NOTE\n\n定时活'),
      expect.anything(),
    );
    expect(peekGoalInactiveNote).toHaveBeenCalledTimes(1);

    await transaction.sendToAgentAccepted('session-1', { type: 'user', content: '继续' }, undefined, {
      persistUserMessage: { clientId: 'c2', content: '继续', autoResume: true },
    });
    expect(session.send).toHaveBeenLastCalledWith(withUiLanguageUserMessage('继续'), expect.anything());

    await transaction.sendToAgentAccepted('session-1', { type: 'user', content: '/compact' }, undefined, {
      persistUserMessage: {
        clientId: 'c3',
        content: '{"text":"/compact","images":[],"files":[],"slashCommandRanges":[{"start":0,"end":8}]}',
      },
    });
    expect(session.send).toHaveBeenLastCalledWith(withUiLanguageUserMessage('/compact'), expect.anything());

    await transaction.sendToAgentAccepted('session-1', { type: 'user', content: '顺便看下' }, undefined, {
      persistUserMessage: { clientId: 'c4', content: '{"text":"顺便看下"}', delivery: 'steer' },
    });
    expect(session.send).toHaveBeenLastCalledWith(withUiLanguageUserMessage('顺便看下'), expect.anything());

    expect(peekGoalInactiveNote).toHaveBeenCalledTimes(1);
  });

  it('目标状态说明读取抛错时静默跳过,不挡发送', async () => {
    const { deps, session } = createDeps({
      peekGoalInactiveNote: vi.fn(async () => {
        throw new Error('db unavailable');
      }),
    });
    const transaction = createMakerSendTransaction(deps);

    await transaction.sendToAgentAccepted('session-1', { type: 'user', content: '新消息' }, undefined, {
      persistUserMessage: { clientId: 'client-1', content: '{"text":"新消息","images":[],"files":[]}' },
    });
    expect(session.send).toHaveBeenCalledWith(withUiLanguageUserMessage('新消息'), expect.anything());
  });

  it('仅在 sealed 保护已被 vendor accepted 后消费', async () => {
    const consumeSealedPlanReconcileNote = vi.fn(async () => undefined);
    const { deps } = createDeps({
      peekPlanReconcileNote: vi.fn(async () => ({
        note: 'COMPLETED-GUARD',
        sealedTurnId: 'turn-sealed',
      })),
      consumeSealedPlanReconcileNote,
    });
    const transaction = createMakerSendTransaction(deps);

    await transaction.sendToAgentAccepted('session-1', { type: 'user', content: '继续' }, undefined, {
      persistUserMessage: { clientId: 'guard-accepted', content: '继续' },
    });

    expect(consumeSealedPlanReconcileNote).toHaveBeenCalledWith('session-1', 'turn-sealed');
  });

  it('vendor 未 accepted 时保留 sealed 保护供重试', async () => {
    const consumeSealedPlanReconcileNote = vi.fn(async () => undefined);
    const session = createSession({
      send: vi.fn(async () => ({ accepted: false, reason: 'cancelled-before-dispatch' }) as SessionSendResult),
    });
    const { deps } = createDeps({
      getSession: vi.fn(() => session),
      peekPlanReconcileNote: vi.fn(async () => ({
        note: 'COMPLETED-GUARD',
        sealedTurnId: 'turn-sealed',
      })),
      consumeSealedPlanReconcileNote,
    });
    const transaction = createMakerSendTransaction(deps);

    await transaction.sendToAgentAccepted('session-1', { type: 'user', content: '继续' }, undefined, {
      persistUserMessage: { clientId: 'guard-rejected', content: '继续' },
    });

    expect(consumeSealedPlanReconcileNote).not.toHaveBeenCalled();
  });

  it('vendor 抛错时保留 sealed 保护供重试', async () => {
    const consumeSealedPlanReconcileNote = vi.fn(async () => undefined);
    const session = createSession({
      send: vi.fn(async () => {
        throw new Error('vendor unavailable');
      }),
    });
    const { deps } = createDeps({
      getSession: vi.fn(() => session),
      peekPlanReconcileNote: vi.fn(async () => ({
        note: 'COMPLETED-GUARD',
        sealedTurnId: 'turn-sealed',
      })),
      consumeSealedPlanReconcileNote,
    });
    const transaction = createMakerSendTransaction(deps);

    await expect(
      transaction.sendToAgentAccepted('session-1', { type: 'user', content: '继续' }, undefined, {
        persistUserMessage: { clientId: 'guard-error', content: '继续' },
      }),
    ).rejects.toThrow('vendor unavailable');

    expect(consumeSealedPlanReconcileNote).not.toHaveBeenCalled();
  });

  it('lazy-create 前调用 reconcileCreateOptsWithDb 以 DB 行校正 createOpts', async () => {
    const reconcile = vi.fn(async (_sessionId: string, co: MakerSessionCreateOpts) => {
      co.agentKind = 'codex';
      co.resumeSessionId = undefined;
    });
    const { deps } = createDeps({
      getSession: vi.fn(() => undefined),
      reconcileCreateOptsWithDb: reconcile,
    });
    const transaction = createMakerSendTransaction(deps);

    await transaction.sendToAgentAccepted(
      'session-1',
      'hi',
      { agentKind: 'claude-code', workingDir: '/tmp/w', resumeSessionId: 'stale-sdk' },
      {},
    );
    expect(reconcile).toHaveBeenCalledTimes(1);
    const bootstrapOpts = vi.mocked(deps.bootstrapSession).mock.calls[0][0];
    expect(bootstrapOpts.agentKind).toBe('codex');
    expect(bootstrapOpts.resumeSessionId).toBeUndefined();
  });

  it('lazy-create uses the current DB permission after reconcile, not the queued snapshot', async () => {
    const reconcile = vi.fn(async (_sessionId: string, co: MakerSessionCreateOpts) => {
      co.permissionMode = 'ask';
    });
    const { deps } = createDeps({
      getSession: vi.fn(() => undefined),
      reconcileCreateOptsWithDb: reconcile,
    });

    await createMakerSendTransaction(deps).sendToAgentAccepted(
      'session-1',
      'CI failed; repair and push the PR',
      { agentKind: 'claude-code', workingDir: '/tmp/w', permissionMode: 'bypassPermissions' },
      {},
    );
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deps.bootstrapSession).mock.calls[0][0].permissionMode).toBe('ask');
  });

  it('排队 drain 端到端:切换在派发时刻落实(关旧引擎)→ createOpts 按 DB 对齐新引擎 → 交接注入新引擎首条 + scheduler origin 透传', async () => {
    // 复刻 coordinator drain 一条排队 scheduler 心跳时对 sendToAgentAccepted 的调用:
    // 入队的是裸 prompt(不含交接)+ 旧引擎(claude-code)createOpts。drain 时会话已
    // 空闲 → applyPendingAgentSwitch 落实切换关掉旧引擎 live session(getSession 为空)
    // → reconcileCreateOptsWithDb 把 createOpts 对齐到新引擎(codex)→ lazy-create 出新
    // 引擎 → pending 交接前缀注入发往新引擎的首条消息。证明排队路径不跳过交接。
    const callOrder: string[] = [];
    const consumePendingHandoff = vi.fn(() => {
      callOrder.push('consume');
    });
    let newEngineSession: MakerSendTransactionSession | null = null;
    const { deps } = createDeps({
      // 切换已关闭旧引擎 live session → drain 时拿不到,走 lazy-create。
      getSession: vi.fn(() => {
        callOrder.push('getSession');
        return newEngineSession ?? undefined;
      }),
      applyPendingAgentSwitch: vi.fn(async () => {
        callOrder.push('applySwitch');
      }),
      // DB 真源:切换后 agentKind=codex,旧引擎原生会话 id 作废。
      reconcileCreateOptsWithDb: vi.fn(async (_sid: string, co: MakerSessionCreateOpts) => {
        callOrder.push('reconcile');
        co.agentKind = 'codex';
        co.resumeSessionId = undefined;
      }),
      bootstrapSession: vi.fn(async (opts: MakerSessionCreateOpts) => {
        newEngineSession = createSession({
          id: opts.id ?? 'session-1',
          agentKind: opts.agentKind as AgentKind,
          workDir: opts.workingDir,
        });
        return { session: newEngineSession, didInjectOrcaInstructions: false, didInjectProjectContext: false };
      }),
      peekPendingHandoff: vi.fn(async () => '[切换交接] 之前在 claude-code 的进展摘要'),
      consumePendingHandoff,
    });
    const transaction = createMakerSendTransaction(deps);

    const schedulerOrigin = {
      kind: 'scheduler',
      scheduleId: 's1',
      scheduleName: 'PR #193 心跳',
      runId: 'r1',
    } as const;
    await transaction.sendToAgentAccepted(
      'session-1',
      { type: 'user', content: 'PR #193 heartbeat prompt' },
      // 入队时刻捕获的旧引擎 createOpts(stale)。
      {
        agentKind: 'claude-code',
        workingDir: '/tmp/w',
        resumeSessionId: 'stale-claude-sdk',
        permissionMode: 'ask',
        planMode: false,
      },
      {
        origin: schedulerOrigin,
        persistUserMessage: { clientId: 'q-client-1', content: 'PR #193 heartbeat prompt' },
      },
    );

    // 1. 切换在拿 session 之前落实(关旧引擎),而非发送后才切。
    expect(callOrder.indexOf('applySwitch')).toBeGreaterThanOrEqual(0);
    expect(callOrder.indexOf('applySwitch')).toBeLessThan(callOrder.indexOf('getSession'));
    // 2. lazy-create 前按 DB 对齐 → 新引擎是 codex、旧原生会话 id 作废。
    const bootstrapOpts = vi.mocked(deps.bootstrapSession).mock.calls[0][0];
    expect(bootstrapOpts.agentKind).toBe('codex');
    expect(bootstrapOpts.resumeSessionId).toBeUndefined();
    // 3. 交接前缀注入发往新引擎的首条 wire 消息,且 scheduler origin 透传。
    expect(newEngineSession).not.toBeNull();
    const newSend = vi.mocked((newEngineSession as unknown as MakerSendTransactionSession).send);
    expect(newSend).toHaveBeenCalledTimes(1);
    const [sentMessage, sentOpts] = newSend.mock.calls[0];
    const sentContent = (sentMessage as { content: string }).content;
    expect(sentContent.startsWith(uiLanguageNote())).toBe(true);
    expect(sentContent.indexOf('[切换交接]')).toBeGreaterThan(uiLanguageNote().length);
    expect(sentContent.indexOf('PR #193 heartbeat prompt')).toBeGreaterThan(sentContent.indexOf('[切换交接]'));
    expect((sentOpts as { origin?: unknown })?.origin).toEqual(schedulerOrigin);
    // 4. 落库是用户原文,不含交接段(display 与 sent 分离)。
    const persisted = vi.mocked(deps.createDbMessage).mock.calls[0]?.[1];
    expect(persisted?.content).toBe('PR #193 heartbeat prompt');
    // 5. accepted 之后才消费交接(未派发则保留下次重试)。
    expect(consumePendingHandoff).toHaveBeenCalledWith('session-1');
  });

  it('lazy-create:目录对账 (buildCreateOptsWithStderr) 必须排在 DB 行校正之后', async () => {
    // 顺序锁:DB 行里的模型可能已过期(平台换认证模式 / 网关下架),目录才是
    // 「还能不能用」的事实源。反序会让目录校正出的可用模型被覆盖回过期值,
    // 表现为 chip 显示 A、实发 B(2026-09-11 实报)。
    const callOrder: string[] = [];
    const { deps } = createDeps({
      getSession: vi.fn(() => undefined),
      reconcileCreateOptsWithDb: vi.fn(async () => {
        callOrder.push('reconcileDb');
      }),
      buildCreateOptsWithStderr: vi.fn((opts: MakerSessionCreateOpts) => {
        callOrder.push('buildWithCatalog');
        return opts;
      }),
    });
    const transaction = createMakerSendTransaction(deps);

    await transaction.sendToAgentAccepted(
      'session-1',
      'hi',
      { agentKind: 'codex', workingDir: '/tmp/w', model: 'deepseek-v4-flash-vision-exp' },
      {},
    );

    expect(callOrder).toEqual(['reconcileDb', 'buildWithCatalog']);
  });

  it('lazy-create:目录校正出的可用模型不被过期 DB 行覆盖', async () => {
    // DB 行存着已不在目录里的 claude-opus-5,目录对账把它换成目录第一个
    // deepseek-v4-flash-vision-exp;DB 校正不得再把 opus 写回去。
    const { deps } = createDeps({
      getSession: vi.fn(() => undefined),
      // 模拟 reconcileCreateOptsAgainstDb:以 DB 行为真源覆写执行字段(含过期 model)。
      reconcileCreateOptsWithDb: vi.fn(async (_sid: string, co: MakerSessionCreateOpts) => {
        co.model = 'claude-opus-5';
      }),
      // 模拟 buildCreateOptsWithStderr 里的 reconcileAwbSessionModel:目录里没有就换第一个。
      buildCreateOptsWithStderr: vi.fn((opts: MakerSessionCreateOpts) => ({
        ...opts,
        model: 'deepseek-v4-flash-vision-exp',
      })),
    });
    const transaction = createMakerSendTransaction(deps);

    await transaction.sendToAgentAccepted(
      'session-1',
      'hi',
      { agentKind: 'codex', workingDir: '/tmp/w', model: 'claude-opus-5' },
      {},
    );

    const bootstrapOpts = vi.mocked(deps.bootstrapSession).mock.calls[0][0];
    expect(bootstrapOpts.model).toBe('deepseek-v4-flash-vision-exp');
  });

  describe('AWB/SSH 会话「模型已切、会话还活着」对账(Claude / Codex)', () => {
    function awbLiveDeps(overrides: Partial<MakerSendTransactionDeps> = {}) {
      const live = createSession({
        workDir: 'awb://default',
        remoteHostId: 'awb',
        model: 'deepseek-v4-flash-vision-exp',
      });
      const harness = createDeps({
        getSession: vi.fn(() => live),
        readSessionModelFromDb: vi.fn(async () => 'deepseek-v4.1-flash'),
        closeSessionForModelReconcile: vi.fn(async () => {}),
        ...overrides,
      });
      return { ...harness, live };
    }

    it('线程模型与表里不一致 → 软关会话,落到 lazy-create 按新模型重建', async () => {
      const { deps, live } = awbLiveDeps();
      const transaction = createMakerSendTransaction(deps);

      await transaction.sendToAgentAccepted(
        'session-1',
        'hi',
        { agentKind: 'codex', workingDir: 'awb://default', model: 'deepseek-v4.1-flash' },
        {},
      );

      // 不是把新模型热推给旧线程,而是关掉它让下方 lazy-create 重建。
      expect(deps.closeSessionForModelReconcile).toHaveBeenCalledWith('session-1');
      expect(live.send).not.toHaveBeenCalled();
      expect(deps.bootstrapSession).toHaveBeenCalledTimes(1);
      const bootstrapOpts = vi.mocked(deps.bootstrapSession).mock.calls[0][0];
      expect(bootstrapOpts.model).toBe('deepseek-v4.1-flash');
    });

    // 表值与活值一致、但模型已从目录下架:不重建就每轮按旧模型发、每轮报错。
    it('模型一致但已不在目录里 → 同样软关重建,交给 lazy-create 的目录回落', async () => {
      const { recordAwbModelCatalog, resetAwbModelCatalogSnapshot } = await import(
        '../../awb/modelCatalogSnapshot'
      );
      recordAwbModelCatalog({ models: [{ id: 'deepseek-v4.1-flash' }] }, 'codex');
      try {
        const { deps, live } = awbLiveDeps({
          readSessionModelFromDb: vi.fn(async () => 'deepseek-v4-flash-vision-exp'),
        });
        const transaction = createMakerSendTransaction(deps);
        await transaction.sendToAgentAccepted(
          'session-1',
          'hi',
          { agentKind: 'codex', workingDir: 'awb://default', model: 'deepseek-v4-flash-vision-exp' },
          {},
        );
        expect(deps.closeSessionForModelReconcile).toHaveBeenCalledWith('session-1');
        expect(live.send).not.toHaveBeenCalled();
        expect(deps.bootstrapSession).toHaveBeenCalledTimes(1);
      } finally {
        resetAwbModelCatalogSnapshot();
      }
    });

    it('模型一致(含 wire 变体写法) → 不重建,直接发给活会话', async () => {
      const { deps, live } = awbLiveDeps({
        readSessionModelFromDb: vi.fn(async () => 'gpt-5.4'),
      });
      const consistent = createSession({
        workDir: 'awb://default',
        remoteHostId: 'awb',
        model: 'gpt-5.4-codex',
      });
      vi.mocked(deps.getSession).mockReturnValue(consistent);
      const transaction = createMakerSendTransaction(deps);

      await transaction.sendToAgentAccepted(
        'session-1',
        'hi',
        { agentKind: 'codex', workingDir: 'awb://default', model: 'gpt-5.4' },
        {},
      );

      expect(deps.closeSessionForModelReconcile).not.toHaveBeenCalled();
      expect(consistent.send).toHaveBeenCalledTimes(1);
      expect(deps.bootstrapSession).not.toHaveBeenCalled();
      expect(live.send).not.toHaveBeenCalled();
    });

    it('本机 Codex 会话不做这层对账(local 切模型直接热推 thread)', async () => {
      const live = createSession({
        workDir: 'C:\\repo',
        remoteHostId: null,
        model: 'deepseek-v4-flash-vision-exp',
      });
      const { deps } = awbLiveDeps({ getSession: vi.fn(() => live) });
      const transaction = createMakerSendTransaction(deps);

      await transaction.sendToAgentAccepted(
        'session-1',
        'hi',
        { agentKind: 'codex', workingDir: 'C:\\repo', model: 'deepseek-v4.1-flash' },
        {},
      );

      expect(deps.readSessionModelFromDb).not.toHaveBeenCalled();
      expect(deps.closeSessionForModelReconcile).not.toHaveBeenCalled();
      expect(live.send).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['awb://default', 'awb'],
      ['ssh://dev-box/home/me/proj', null],
    ])('Claude 会话(%s)表里模型已换而进程还是旧的 → 软关重建,不再复用旧进程', async (workDir, remoteHostId) => {
      const live = createSession({
        agentKind: 'claude-code',
        workDir,
        remoteHostId,
        model: 'claude-sonnet-5-5',
      });
      const { deps } = awbLiveDeps({
        getSession: vi.fn(() => live),
        readSessionModelFromDb: vi.fn(async () => 'claude-haiku-5-5'),
      });
      const transaction = createMakerSendTransaction(deps);

      await transaction.sendToAgentAccepted(
        'session-1',
        'hi',
        { agentKind: 'claude-code', workingDir: workDir, model: 'claude-haiku-5-5' },
        {},
      );

      expect(deps.closeSessionForModelReconcile).toHaveBeenCalledWith('session-1');
      expect(live.send).not.toHaveBeenCalled();
      expect(deps.bootstrapSession).toHaveBeenCalledTimes(1);
      expect(vi.mocked(deps.bootstrapSession).mock.calls[0][0].model).toBe('claude-haiku-5-5');
    });

    it('Claude 会话模型一致(只差 [1m] 窗口标记) → 不重建,直接发给活会话', async () => {
      const live = createSession({
        agentKind: 'claude-code',
        workDir: 'awb://default',
        remoteHostId: 'awb',
        model: 'claude-sonnet-5-5[1m]',
      });
      const { deps } = awbLiveDeps({
        getSession: vi.fn(() => live),
        readSessionModelFromDb: vi.fn(async () => 'claude-sonnet-5-5'),
      });
      const transaction = createMakerSendTransaction(deps);

      await transaction.sendToAgentAccepted(
        'session-1',
        'hi',
        { agentKind: 'claude-code', workingDir: 'awb://default', model: 'claude-sonnet-5-5' },
        {},
      );

      expect(deps.closeSessionForModelReconcile).not.toHaveBeenCalled();
      expect(deps.bootstrapSession).not.toHaveBeenCalled();
      expect(live.send).toHaveBeenCalledTimes(1);
    });

    it('本机 Claude 会话不做这层对账(local 切模型直接热切)', async () => {
      const live = createSession({
        agentKind: 'claude-code',
        workDir: 'C:\\repo',
        remoteHostId: null,
        model: 'claude-sonnet-5-5',
      });
      const { deps } = awbLiveDeps({
        getSession: vi.fn(() => live),
        readSessionModelFromDb: vi.fn(async () => 'claude-haiku-5-5'),
      });
      const transaction = createMakerSendTransaction(deps);

      await transaction.sendToAgentAccepted(
        'session-1',
        'hi',
        { agentKind: 'claude-code', workingDir: 'C:\\repo', model: 'claude-haiku-5-5' },
        {},
      );

      expect(deps.readSessionModelFromDb).not.toHaveBeenCalled();
      expect(deps.closeSessionForModelReconcile).not.toHaveBeenCalled();
      expect(live.send).toHaveBeenCalledTimes(1);
    });

    it('读表失败 → 保持现状,不误重建', async () => {
      const { deps, live } = awbLiveDeps({
        readSessionModelFromDb: vi.fn(async () => {
          throw new Error('db unavailable');
        }),
      });
      const transaction = createMakerSendTransaction(deps);

      await transaction.sendToAgentAccepted(
        'session-1',
        'hi',
        { agentKind: 'codex', workingDir: 'awb://default', model: 'deepseek-v4.1-flash' },
        {},
      );

      expect(deps.closeSessionForModelReconcile).not.toHaveBeenCalled();
      expect(live.send).toHaveBeenCalledTimes(1);
    });
  });
});
