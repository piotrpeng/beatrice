// Modified by the Kwork project.
import { describe, expect, it } from 'vitest';

import { resolveDisplayContextWindow } from '@/lib/contextWindow';
import { makerChatStore } from '@/lib/makerChatStore';

describe('resolveDisplayContextWindow', () => {
  it.each([272_000, 500_000, 1_050_000])(
    'keeps the applied runtime window %s even when the verified route disagrees',
    (sdkContextWindow) => {
      expect(resolveDisplayContextWindow({
        sdkContextWindow,
        modelContextWindow: 1_050_000,
        verifiedContextWindow: 272_000,
      })).toBe(sdkContextWindow);
    },
  );

  it('uses verified route metadata only before runtime usage is available', () => {
    expect(resolveDisplayContextWindow({
      sdkContextWindow: 0,
      modelContextWindow: 1_050_000,
      verifiedContextWindow: 272_000,
    })).toBe(272_000);
    for (const verifiedContextWindow of [null, 0, -1, NaN, Infinity]) {
      expect(resolveDisplayContextWindow({ sdkContextWindow: 872_000, verifiedContextWindow }))
        .toBe(872_000);
      expect(resolveDisplayContextWindow({
        sdkContextWindow: 0,
        modelContextWindow: 262_144,
        verifiedContextWindow,
      })).toBe(262_144);
    }
  });

  it('prefers maker capability when SDK reports the unknown-model 200K default', () => {
    expect(resolveDisplayContextWindow({
      modelContextWindow: 992_000,
      sdkContextWindow: 200_000,
    })).toBe(992_000);
  });

  it('does not let a stale 200K value from the previous model hide DeepSeek 1M context', () => {
    expect(resolveDisplayContextWindow({
      modelContextWindow: 1_048_576,
      sdkContextWindow: 200_000,
    })).toBe(1_048_576);
  });

  it('keeps non-default SDK values as runtime ground truth', () => {
    expect(resolveDisplayContextWindow({
      modelContextWindow: 992_000,
      sdkContextWindow: 1_000_000,
    })).toBe(1_000_000);
  });

  it('falls back to the model capability before the hardcoded default', () => {
    expect(resolveDisplayContextWindow({
      modelContextWindow: 262_144,
      sdkContextWindow: 0,
    })).toBe(262_144);
  });
});

describe('makerChatStore context window refresh', () => {
  it('can retain the latest token count when resetting model-specific context data', () => {
    const sessionId = 'context-window-compact-after-model-switch';
    try {
      makerChatStore.__applyStatusUpdateForTest(sessionId, {
        sessionId, status: 'Done', isRunning: false, tokenUsage: 100,
        costUsd: 0, contextTokens: 20_000, contextWindow: 100_000,
      });
      makerChatStore.clearContextSnapshot(sessionId, { preserveTokens: true });
      makerChatStore.setContextWindow(sessionId, 200_000);
      expect(makerChatStore.getSnapshot(sessionId).agentStatus)
        .toMatchObject({ contextTokens: 20_000, contextWindow: 200_000, contextUsage: null, cacheStats: null });

      makerChatStore.clearContextSnapshot(sessionId);
      expect(makerChatStore.getSnapshot(sessionId).agentStatus.contextTokens).toBe(0);
    } finally {
      makerChatStore.purgeSession(sessionId);
    }
  });

  it('updates the displayed context window without waiting for the next turn', () => {
    const sessionId = 'context-window-switch-test';
    makerChatStore.purgeSession(sessionId);

    makerChatStore.setContextWindow(sessionId, 1_048_576);

    expect(makerChatStore.getSnapshot(sessionId).agentStatus.contextWindow).toBe(1_048_576);
    makerChatStore.purgeSession(sessionId);
  });
});
