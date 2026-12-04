import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listeners: new Map<string, Set<(...args: unknown[]) => void>>(),
  expose: vi.fn(), invoke: vi.fn(),
}));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: mocks.expose },
  webUtils: { getPathForFile: vi.fn() },
  ipcRenderer: {
    sendSync: vi.fn((channel: string) => channel === 'app-locale:get-preferred-system-locale-sync' ? 'en' : {}),
    invoke: mocks.invoke, send: vi.fn(),
    on: (channel: string, listener: (...args: unknown[]) => void) => {
      const listeners = mocks.listeners.get(channel) ?? new Set();
      listeners.add(listener); mocks.listeners.set(channel, listeners);
    },
    removeListener: (channel: string, listener: (...args: unknown[]) => void) => mocks.listeners.get(channel)?.delete(listener),
  },
}));

describe('production preload Team deep link filter', () => {
  it('passes typed Team destinations, strips privileged extras and rejects malformed identity before renderer callbacks', async () => {
    await import('../preload');
    const api = mocks.expose.mock.calls.find(([name]) => name === 'electronAPI')?.[1];
    const callback = vi.fn();
    const unsubscribe = api.onDeepLinkNavigate(callback);
    const privilegedEvent = { sender: { send: vi.fn() } };
    const emit = (payload: unknown) => {
      for (const listener of mocks.listeners.get('deep-link:navigate') ?? []) listener(privilegedEvent, payload);
    };
    const target = { type: 'team-chat', spaceId: 'space', chatId: 'chat', messageClientId: 'team:chat:g1:run:text:1:0' };
    emit({ ...target, route: '/cc-agent/session', token: 'do-not-forward' });
    expect(callback).toHaveBeenCalledExactlyOnceWith(target);
    expect(callback.mock.calls[0]).not.toContain(privilegedEvent);
    callback.mockClear();
    emit({ type: 'team-chat', spaceId: 'space', chatId: 'chat' });
    expect(callback).toHaveBeenCalledExactlyOnceWith({ type: 'team-chat', spaceId: 'space', chatId: 'chat' });
    callback.mockClear();
    for (const invalid of [null, { ...target, spaceId: '../space' }, { ...target, chatId: '/chat' },
      { ...target, spaceId: 's'.repeat(129) }, { ...target, chatId: 'c'.repeat(129) },
      { ...target, messageClientId: '' }, { ...target, messageClientId: 'm'.repeat(1025) },
      { ...target, messageClientId: '../message' }, { ...target, messageClientId: 'm\n' },
      { ...target, spaceId: 'space\n' }, { ...target, chatId: 'chat\r' }, { ...target, messageClientId: 4 },
      { ...target, spaceId: undefined }, { ...target, chatId: undefined }]) emit(invalid);
    expect(callback).not.toHaveBeenCalled();
    emit({ type: 'team-issue', spaceId: 'tsp', issueId: 'tiss_1', route: '/cc-agent' });
    expect(callback).toHaveBeenCalledExactlyOnceWith({ type: 'team-issue', spaceId: 'tsp', issueId: 'tiss_1' });
    callback.mockClear();
    for (const invalid of [{ type: 'team-issue', spaceId: '../tsp', issueId: 'i' }, { type: 'team-issue', spaceId: 'tsp' },
      { type: 'team-issue', spaceId: 'tsp', issueId: 'i\n' }]) emit(invalid);
    expect(callback).not.toHaveBeenCalled();
    emit({ type: 'team-join', code: '0123456789abcdef01234567', route: '/cc-agent' });
    expect(callback).toHaveBeenCalledExactlyOnceWith({ type: 'team-join', code: '0123456789abcdef01234567' });
    callback.mockClear();
    for (const invalid of [{ type: 'team-join', code: '../x' }, { type: 'team-join' }, { type: 'team-join', code: 'A'.repeat(24) }]) emit(invalid);
    expect(callback).not.toHaveBeenCalled();
    unsubscribe();
    emit(target);
    expect(callback).not.toHaveBeenCalled();
  });
});
