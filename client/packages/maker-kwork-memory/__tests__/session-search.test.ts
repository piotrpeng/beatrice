import { describe, expect, it, vi } from 'vitest';

import { createDesktopSessionSearch } from '../src/session-search.js';

const coords = { sockPath: '/run/x.sock', sessionId: 's1' };
const hit = { sessionId: 's0', messageId: 'm1', role: 'user', snippet: 'x', ts: 1, score: -1 };

describe('session_search 回连桌面', () => {
  it('转给桌面同名 kwork_memory 的 session_search,原样拿回命中', async () => {
    const forward = vi.fn(async (_params: unknown) => ({
      ok: true as const,
      payload: { content: [{ type: 'text', text: JSON.stringify({ ok: true, data: { hits: [hit], count: 1 } }) }] },
    }));
    const search = createDesktopSessionSearch(coords, forward);

    await expect(search('bug', { limit: 3 })).resolves.toEqual([hit]);
    expect(forward).toHaveBeenCalledWith({
      name: 'session_search',
      arguments: { query: 'bug', limit: 3 },
    });
  });

  it('桌面没连着时报清楚原因', async () => {
    const search = createDesktopSessionSearch(coords, async () => ({
      ok: false as const,
      errorCode: 'HOST_NOT_READY' as const,
      message: 'no desktop',
    }));
    await expect(search('bug', {})).rejects.toThrow('桌面端没连着本会话');
  });

  it('桌面侧报错时带回它的说法', async () => {
    const search = createDesktopSessionSearch(coords, async () => ({
      ok: true as const,
      payload: { content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'MAKER_MEMORY_NOT_READY', message: 'memory disabled' }) }], isError: true },
    }));
    await expect(search('bug', {})).rejects.toThrow('memory disabled');
  });
});
