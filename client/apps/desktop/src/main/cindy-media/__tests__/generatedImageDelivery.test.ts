// Modified by the Kwork project.
import { describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '@cindy/maker-core';
import { createGeneratedImageDelivery, stableImageIds } from '../generatedImageDelivery.js';

const SESSION = 'session-1';
const IMAGE_EVENT: AgentEvent = {
  type: 'image',
  source: 'codex',
  agentMeta: { model: 'gpt-image-2' },
  data: {
    kind: 'generation',
    blockId: 'image-1',
    status: 'completed',
    revisedPrompt: 'a cat',
    url: 'data:image/png;base64,abc',
  },
};

function makeDeps() {
  let clearedAt: number | null = null;
  let status = 'active';
  let mediaCommitted = false;
  const messages: Array<{ clientId: string; role: string; content: unknown }> = [];
  const published: Array<{ persistId: string; resolvedContent?: string }> = [];
  const createMessage = vi.fn(async (_sessionId, body) => {
    messages.push({ clientId: body.clientId, role: body.role, content: body.content });
    return { ...body, id: body.clientId };
  });
  const deps = {
    materialize: vi.fn(async () => ({
      url: `cindy-media://blobs/${'a'.repeat(64)}.png`,
      filename: `${'a'.repeat(64)}.png`,
    })),
    readSession: vi.fn(async () => ({ status, clearedAt })),
    createMessage,
    commitMedia: vi.fn(async () => {
      mediaCommitted = true;
    }),
    broadcastMessageRow: vi.fn(),
    publish: vi.fn((_sessionId, _event, persistId, resolvedContent) => {
      expect(mediaCommitted).toBe(true);
      published.push({ persistId, resolvedContent });
    }),
  };
  return {
    deps,
    messages,
    published,
    setClearedAt: (value: number | null) => { clearedAt = value; },
    setStatus: (value: string) => { status = value; },
  };
}

describe('generated image delivery', () => {
  it('commits media before publishing the message-stream events', async () => {
    const state = makeDeps();
    const delivery = createGeneratedImageDelivery(state.deps);

    await delivery.deliver(SESSION, IMAGE_EVENT);

    const ids = stableImageIds('image-1');
    expect(state.messages.map((message) => message.clientId)).toEqual([
      ids.useClientId,
      ids.resultClientId,
    ]);
    expect(state.deps.commitMedia).toHaveBeenCalledTimes(1);
    expect(state.published).toHaveLength(3);
    expect(state.published[1].resolvedContent).toContain('cindy-media://blobs/');
  });

  it('uses stable ids and does not duplicate a repeated completion', async () => {
    const state = makeDeps();
    const delivery = createGeneratedImageDelivery(state.deps);

    await delivery.deliver(SESSION, IMAGE_EVENT);
    await delivery.deliver(SESSION, IMAGE_EVENT);

    expect(state.deps.materialize).toHaveBeenCalledTimes(1);
    expect(state.deps.createMessage).toHaveBeenCalledTimes(2);
    expect(state.published).toHaveLength(3);
  });

  it('drops a result when the session is cleared during materialization', async () => {
    const state = makeDeps();
    state.deps.materialize.mockImplementationOnce(async () => {
      state.setClearedAt(123);
      return {
        url: `cindy-media://blobs/${'b'.repeat(64)}.png`,
        filename: `${'b'.repeat(64)}.png`,
      };
    });
    const delivery = createGeneratedImageDelivery(state.deps);

    await delivery.deliver(SESSION, IMAGE_EVENT);

    expect(state.deps.createMessage).not.toHaveBeenCalled();
    expect(state.deps.publish).not.toHaveBeenCalled();
  });

  it('ignores non-Codex and image-view events', async () => {
    const state = makeDeps();
    const delivery = createGeneratedImageDelivery(state.deps);

    await delivery.deliver(SESSION, { ...IMAGE_EVENT, source: 'claude-code' });
    await delivery.deliver(SESSION, { ...IMAGE_EVENT, data: { kind: 'view', blockId: 'view-1' } });

    expect(state.deps.materialize).not.toHaveBeenCalled();
  });
});
