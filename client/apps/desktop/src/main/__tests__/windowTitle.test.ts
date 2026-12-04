import { describe, expect, it, vi } from 'vitest';

import { lockWindowTitle } from '../windowTitle.js';

describe('lockWindowTitle', () => {
  it('sets Kwork and blocks later page-title-updated overwrites', () => {
    const listeners = new Map<string, Array<(event: { preventDefault: () => void }) => void>>();
    const win = {
      title: 'Cindy',
      destroyed: false,
      setTitle(title: string) {
        this.title = title;
      },
      getTitle() {
        return this.title;
      },
      isDestroyed() {
        return this.destroyed;
      },
      on(event: string, handler: (payload: { preventDefault: () => void }) => void) {
        const list = listeners.get(event) ?? [];
        list.push(handler);
        listeners.set(event, list);
      },
    };

    lockWindowTitle(win as never);

    expect(win.getTitle()).toBe('Kwork');

    const preventDefault = vi.fn();
    for (const handler of listeners.get('page-title-updated') ?? []) {
      handler({ preventDefault });
    }

    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(win.getTitle()).toBe('Kwork');
  });
});
