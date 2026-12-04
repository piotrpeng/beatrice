// @vitest-environment jsdom

/**
 * 终态 error 的稳定 reason 必须在 coordinator 的 input projection 之后**存活**。
 *
 * 时序（实测，lab 抽到 503 时复现）：终态 error 先在 maker:event 上带着注入的 reason
 * （model-unavailable 等）到达 renderer，紧接着 coordinator 会发一条 input projection，
 * 带上**同一段** error 文本覆盖 state —— projection 本身没有 reason 字段。此前无条件
 * `errorReason: null`，于是刚注入的 reason 被抹掉，红条退回网络类文案（判据在
 * ErrorBanner 里按 reason 走，reason 没了就只剩文案匹配）。
 *
 * 锁两点：同一条 error 的投影保留 reason；error 换了或清了则照旧清 reason
 * （避免 silent-stop 的「继续」按钮挂在一条不相干的错误上）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []),
  create: vi.fn(async () => ({}) as unknown),
  updateContent: vi.fn(async () => ({}) as unknown),
}));

vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => ({
    agentKind: 'cc',
    remoteHostId: null,
    sdkSessionId: null,
    contextTokens: 0,
    contextWindow: 0,
    totalCostUsd: 0,
  })),
  update: vi.fn(async () => ({})),
  touchUserSend: vi.fn(async () => ({})),
}));

vi.mock('@/lib/sessionsBus', () => ({ emitPatch: vi.fn() }));
vi.mock('@/lib/userPromptStore', () => ({ getUserPrompt: () => '' }));
vi.mock('@/lib/imageRef', () => ({
  parseUserContent: vi.fn((c: string) => ({ text: c, images: [], files: [] })),
  stringifyUserContent: vi.fn((text: string) => text),
}));
vi.mock('@/lib/composerDraftStore', () => ({
  saveDraft: vi.fn(),
  setRemoteOptimisticAttachmentUrls: vi.fn(),
  plainTextToTiptapDoc: (s: string) => ({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: s }] }],
  }),
}));

import { makerChatStore } from '@/lib/makerChatStore';
import { MODEL_UNAVAILABLE_REASON } from '../../shared/modelUnavailableError';

const SID = 'projection-reason-session';
const ERROR_TEXT =
  'API Error: 503 No available channel for model grok-4.6 under group vip (distributor)';

let inputProjectionCb: ((projection: unknown) => void) | null = null;
let makerEventCb: ((payload: unknown) => void) | null = null;

function makeElectronApiStub() {
  const fanOut = () => () => () => {};
  return {
    maker: {
      onEvent: (cb: (payload: unknown) => void) => {
        makerEventCb = cb;
        return () => {
          makerEventCb = null;
        };
      },
      onStatusChanged: fanOut(),
      onInputProjection: (cb: (projection: unknown) => void) => {
        inputProjectionCb = cb;
        return () => {
          inputProjectionCb = null;
        };
      },
      onInteractionRequest: fanOut(),
      onInteractionDismissed: fanOut(),
      input: {
        getProjection: vi.fn(async () => Promise.reject(new Error('n/a in test'))),
        stop: vi.fn(async () => undefined),
      },
    },
    localDb: { messages: { onCreated: fanOut() } },
    deviceLink: { onRemotePush: fanOut() },
    onUsageMessageTurnCost: fanOut(),
  };
}

/** 一份最小可用的 input projection；只覆盖本测试关心的字段。 */
function projection(over: Record<string, unknown> = {}) {
  return {
    sessionId: SID,
    pendingQueue: [],
    steeringQueueClientIds: [],
    queuePaused: false,
    queueExpanded: false,
    queueInteractionLocks: [],
    queueEditLocks: [],
    queueAbortPending: false,
    continuationInFlightClientId: null,
    continuationTurnClientId: null,
    error: null,
    recovery: null,
    errorRetryText: null,
    credentialSwitchWait: null,
    ...over,
  };
}

/** error 事件：落一条带稳定 reason 的终态错误。 */
function emitTerminalError() {
  makerEventCb?.({
    sessionId: SID,
    event: {
      type: 'error',
      source: 'claude-code',
      data: { message: ERROR_TEXT, reason: MODEL_UNAVAILABLE_REASON, sdkError: 'server_error' },
    },
  });
}

describe('input projection 不抹掉同一条 error 的稳定 reason', () => {
  beforeEach(() => {
    (globalThis as { window?: unknown }).window = { electronAPI: makeElectronApiStub() };
    makerChatStore.initGlobalListeners();
  });

  afterEach(() => {
    makerChatStore.purgeSession(SID);
    makerChatStore.__teardownGlobalListeners();
    delete (globalThis as { window?: unknown }).window;
    vi.clearAllMocks();
  });

  it('keeps the reason when the projection carries the same error', () => {
    emitTerminalError();
    expect(makerChatStore.getSnapshot(SID)?.errorReason).toBe(MODEL_UNAVAILABLE_REASON);

    inputProjectionCb?.(projection({ error: ERROR_TEXT }));

    expect(makerChatStore.getSnapshot(SID)?.errorReason).toBe(MODEL_UNAVAILABLE_REASON);
  });

  it('clears the reason when the projection carries a different error', () => {
    emitTerminalError();
    inputProjectionCb?.(projection({ error: 'process exited with code 1' }));
    expect(makerChatStore.getSnapshot(SID)?.errorReason).toBeNull();
  });

  it('clears the reason when the projection clears the error', () => {
    emitTerminalError();
    inputProjectionCb?.(projection({ error: null }));
    expect(makerChatStore.getSnapshot(SID)?.errorReason).toBeNull();
  });
});
