// Modified by the Kwork project.
import { describe, expect, it, vi } from 'vitest';
import type { InteractionDecision, InteractionRequest, InteractionResolver } from '@cindy/maker-core';

import {
  beginInteractionRoute,
  requestHostInteraction,
  installDesktopInteractionHandler,
  installInteractionLifecycleObserver,
  type InteractionHandler,
} from '../interactionRouter';
import { beginUnattendedTurn } from '../../mcp-integrations/unattendedTurn';
import { takeUnattendedPlanReviewDeclines } from '../../mcp-integrations/unattendedTurn';

function permission(requestId: string): InteractionRequest {
  return {
    kind: 'permission',
    requestId,
    toolName: 'Read',
    input: {},
  } as InteractionRequest;
}

function ask(requestId: string): InteractionRequest {
  return {
    kind: 'ask_user_question',
    requestId,
    questions: [{ question: 'Which?', options: [] }],
  } as InteractionRequest;
}

function makeSession() {
  let listener: InteractionResolver | null = null;
  const setInteractionListener = vi.fn((next: InteractionResolver | null) => {
    listener = next;
  });
  return {
    session: { id: 'session-1', setInteractionListener },
    setInteractionListener,
    dispatch: (request: InteractionRequest) => {
      if (!listener) throw new Error('listener not installed');
      return listener(request);
    },
  };
}

describe('session interaction router', () => {
  it('resolves questions and plan reviews for an unattended scheduled turn instead of opening a card', async () => {
    const host = makeSession();
    const desktop = vi.fn<InteractionHandler>(async (): Promise<InteractionDecision> => ({
      kind: 'permission', behavior: 'allow',
    }));
    installDesktopInteractionHandler(host.session, desktop);
    const release = beginUnattendedTurn(host.session.id);
    try {
      await expect(requestHostInteraction(host.session, ask('ask-1'), new AbortController().signal))
        .resolves.toEqual({ kind: 'ask_user_question', answers: {}, dismissed: true });
      await expect(requestHostInteraction(
        host.session,
        { kind: 'plan_review', requestId: 'plan-1', plan: 'do it' } as InteractionRequest,
        new AbortController().signal,
      )).resolves.toEqual({
        kind: 'plan_review', behavior: 'deny', dismissed: true, reason: 'unattended_scheduled_run',
      });
      // 拒绝要能被 run 结果引用，否则 plan 模式的定时任务看起来就像“什么也没做”。
      expect(takeUnattendedPlanReviewDeclines(host.session.id)).toBe(1);
      expect(takeUnattendedPlanReviewDeclines(host.session.id)).toBe(0);
      expect(desktop).not.toHaveBeenCalled();
      // Permissions keep their own card and timeout semantics.
      await expect(requestHostInteraction(host.session, permission('perm-1'), new AbortController().signal))
        .resolves.toMatchObject({ kind: 'permission', behavior: 'allow' });
      expect(desktop).toHaveBeenCalledOnce();
    } finally {
      release();
    }
  });






  it('owns one listener and falls back to the Desktop handler', async () => {
    const harness = makeSession();
    const desktop = vi.fn(async (): Promise<InteractionDecision> => ({
      kind: 'permission',
      behavior: 'allow',
    }));

    installDesktopInteractionHandler(harness.session, desktop);
    installDesktopInteractionHandler(harness.session, desktop);

    await expect(harness.dispatch(permission('desktop-1'))).resolves.toMatchObject({
      behavior: 'allow',
    });
    expect(harness.setInteractionListener).toHaveBeenCalledTimes(1);
    expect(desktop).toHaveBeenCalledTimes(1);
  });


  it('routes an admitted personal WeChat turn to Desktop without a channel handler', async () => {
    const harness = makeSession();
    const desktop = vi.fn(async (): Promise<InteractionDecision> => ({
      kind: 'permission',
      behavior: 'allow',
    }));
    installDesktopInteractionHandler(harness.session, desktop);

    const lease = beginInteractionRoute(harness.session, {
      route: {
        sessionId: 'session-1',
        turnId: 'wechat-task-1',
        origin: { kind: 'im', channel: 'wechat', taskId: 'wechat-task-1' },
        interactionSurface: 'desktop',
      },
    });

    await expect(harness.dispatch(permission('wechat-1'))).resolves.toMatchObject({
      behavior: 'allow',
    });
    expect(desktop).toHaveBeenCalledOnce();
    lease.release();
  });

  it('fails a Desktop-routed confirmation closed when its turn timeout expires', async () => {
    vi.useFakeTimers();
    try {
      const harness = makeSession();
      installDesktopInteractionHandler(
        harness.session,
        async () => new Promise<InteractionDecision>(() => {}),
      );
      const states: string[] = [];
      const lease = beginInteractionRoute(harness.session, {
        route: {
          sessionId: 'session-1',
          turnId: 'wechat-task-timeout',
          origin: {
            kind: 'im',
            channel: 'wechat',
            taskId: 'wechat-task-timeout',
          },
          interactionSurface: 'desktop',
          timeoutMs: 100,
          onStateChange: (state) => states.push(state),
        },
      });

      const decision = harness.dispatch(permission('wechat-timeout'));
      await vi.advanceTimersByTimeAsync(100);

      await expect(decision).resolves.toMatchObject({
        kind: 'permission',
        behavior: 'deny',
        reason: 'interaction_timeout',
      });
      expect(states).toEqual(['waiting', 'cancelled']);
      lease.release();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels pending requests with a kind-correct safe decision on release', async () => {
    const harness = makeSession();
    let keepPending!: () => void;
    const never = new Promise<void>((resolve) => {
      keepPending = resolve;
    });
    const onCancel = vi.fn();
    const states: string[] = [];
    const lease = beginInteractionRoute(harness.session, {
      route: {
        sessionId: 'session-1',
        turnId: 'slack-turn-1',
        origin: { kind: 'im', channel: 'slack' },
        interactionSurface: 'channel-card',
        onStateChange: (state) => states.push(state),
      },
      handle: async () => {
        await never;
        return { kind: 'ask_user_question', answers: { Which: 'late' } };
      },
      onCancel,
    });

    const decision = harness.dispatch(ask('ask-1'));
    await vi.waitFor(() => expect(states).toEqual(['waiting']));
    lease.release('turn_terminal');

    await expect(decision).resolves.toEqual({
      kind: 'ask_user_question',
      answers: {},
    });
    expect(onCancel).toHaveBeenCalledWith('ask-1', {
      kind: 'ask_user_question',
      answers: {},
    });
    expect(states).toEqual(['waiting', 'cancelled']);
    keepPending();
  });

  it('notifies lifecycle observer on resolve, timeout, release, and handler throw', async () => {
    vi.useFakeTimers();
    try {
      const harness = makeSession();
      const starts: string[] = [];
      const ends: string[] = [];
      installInteractionLifecycleObserver(harness.session, {
        onStart: (request) => starts.push(request.requestId),
        onEnd: (request) => ends.push(request.requestId),
      });
      installDesktopInteractionHandler(harness.session, async (request) => {
        if (request.requestId === 'throw') throw new Error('boom');
        if (request.requestId === 'release' || request.requestId === 'timeout') {
          return new Promise<InteractionDecision>(() => {});
        }
        return { kind: 'permission', behavior: 'allow' };
      });

      await expect(harness.dispatch(permission('resolve'))).resolves.toMatchObject({ behavior: 'allow' });
      await expect(harness.dispatch(permission('throw'))).resolves.toMatchObject({
        reason: 'interaction_handler_failed',
      });
      const timeoutLease = beginInteractionRoute(harness.session, {
        route: {
          sessionId: 'session-1',
          turnId: 'timeout-observer',
          origin: { kind: 'im', channel: 'wechat' },
          interactionSurface: 'desktop',
          timeoutMs: 50,
        },
      });
      const timeoutPromise = harness.dispatch(permission('timeout'));
      await vi.advanceTimersByTimeAsync(50);
      await expect(timeoutPromise).resolves.toMatchObject({ reason: 'interaction_timeout' });
      timeoutLease.release();
      const releaseLease = beginInteractionRoute(harness.session, {
        route: {
          sessionId: 'session-1',
          turnId: 'release-observer',
          origin: { kind: 'im', channel: 'wechat' },
          interactionSurface: 'desktop',
        },
      });
      const releasePromise = harness.dispatch(permission('release'));
      await vi.waitFor(() => expect(starts).toContain('release'));
      releaseLease.release('turn_terminal');
      await expect(releasePromise).resolves.toMatchObject({ reason: 'turn_terminal' });
      expect(starts).toEqual(['resolve', 'throw', 'timeout', 'release']);
      expect(ends).toEqual(['resolve', 'throw', 'timeout', 'release']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects overlapping routes before provider dispatch', () => {
    const harness = makeSession();
    const handle = vi.fn(async (): Promise<InteractionDecision> => ({
      kind: 'permission',
      behavior: 'allow',
    }));
    const first = beginInteractionRoute(harness.session, {
      route: {
        sessionId: 'session-1',
        turnId: 'turn-1',
        origin: { kind: 'hook', source: 'slack' },
        interactionSurface: 'channel-card',
      },
      handle,
    });

    expect(() =>
      beginInteractionRoute(harness.session, {
        route: {
          sessionId: 'session-1',
          turnId: 'turn-2',
          origin: { kind: 'im', channel: 'discord' },
          interactionSurface: 'channel-card',
        },
        handle,
      }),
    ).toThrow(/already active/);

    first.release();
  });
});
