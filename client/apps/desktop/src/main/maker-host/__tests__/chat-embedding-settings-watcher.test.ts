// Modified by the Kwork project.
import { describe, expect, it, vi } from 'vitest';

import { createChatEmbeddingSettingsWatcher } from '../chat-embedding-settings-watcher.js';

describe('chat embedding settings watcher', () => {
  it('rebinds across owners and forwards external file changes', () => {
    const listeners = new Map<string, () => void>();
    const subscribe = vi.fn((file: string, listener: () => void) => {
      listeners.set(file, listener);
      return () => { listeners.delete(file); };
    });
    const onChange = vi.fn();
    const watcher = createChatEmbeddingSettingsWatcher(onChange, subscribe);

    watcher.rebind('owner-a/chat-embedding-settings.json');
    listeners.get('owner-a/chat-embedding-settings.json')?.();
    expect(onChange).toHaveBeenCalledTimes(1);

    watcher.rebind('owner-b/chat-embedding-settings.json');
    expect(listeners.has('owner-a/chat-embedding-settings.json')).toBe(false);
    listeners.get('owner-b/chat-embedding-settings.json')?.();
    expect(onChange).toHaveBeenCalledTimes(2);

    watcher.rebind('owner-b/chat-embedding-settings.json');
    expect(subscribe).toHaveBeenCalledTimes(2);
    watcher.dispose();
    expect(listeners.size).toBe(0);
  });
});
