// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TeamEvent } from '../../events';
import { conversationCommand } from '../conversationCommands';

const io = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), off: vi.fn(),
  signal: (_event: TeamEvent) => {},
}));
vi.mock('../../api', () => ({ teamApi: { get: io.get, post: io.post } }));
vi.mock('../../events', () => ({
  subscribeTeamEvents: (handler: typeof io.signal) => { io.signal = handler; return io.off; },
}));

const pending = { command_id: 'cmd-1', status: 'pending', generation: 'g1', revision: 1 };
const completed = { ...pending, status: 'completed', revision: 2, result: { target_chat_id: 'fork' } };

describe('conversation commands', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    io.post.mockReset();
    io.get.mockReset();
    io.off.mockClear();
  });
  afterEach(() => { vi.useRealTimers(); });

  it('does not poll a pending command and resolves the matching terminal event', async () => {
    io.post.mockResolvedValue(pending);
    io.get.mockResolvedValue(pending);
    const action = conversationCommand('chat-1', { type: 'fork' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(io.get).toHaveBeenCalledTimes(1);
    io.signal({ type: 'chat:command_result', payload: { ...completed, chat_id: 'other' } });
    expect(io.off).not.toHaveBeenCalled();
    io.signal({ type: 'chat:command_result', payload: { ...completed, chat_id: 'chat-1' } });
    await expect(action).resolves.toMatchObject(completed);
    expect(io.off).toHaveBeenCalledOnce();
  });

  it('reads the durable result when completion happened during a disconnect', async () => {
    io.post.mockResolvedValue(pending);
    io.get.mockResolvedValueOnce(pending).mockResolvedValueOnce(completed);
    const action = conversationCommand('chat-1', { type: 'fork' });
    await vi.advanceTimersByTimeAsync(0);
    io.signal({ type: 'reset' });
    await expect(action).resolves.toEqual(completed);
    expect(io.get).toHaveBeenCalledTimes(2);
  });

  it('keeps a completion that arrives before the POST response', async () => {
    const posting = Promise.withResolvers<typeof pending>();
    io.post.mockReturnValue(posting.promise);
    io.get.mockResolvedValue(pending);
    const action = conversationCommand('chat-1', { type: 'fork' });
    io.signal({ type: 'chat:command_result', payload: { ...completed, chat_id: 'chat-1' } });
    posting.resolve(pending);
    await expect(action).resolves.toMatchObject(completed);
    expect(io.off).toHaveBeenCalledOnce();
  });
});
