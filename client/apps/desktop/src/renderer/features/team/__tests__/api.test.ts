import { describe, expect, it, vi } from 'vitest';

import { decodeTeamError, qs, teamApi } from '../api';

describe('team api helpers', () => {
  it('decodes server errors encoded by main', () => {
    const err = decodeTeamError(
      new Error(`Error invoking remote method 'team:request': Error: {"team":true,"message":"nope","code":"team_admin_required","status":403}`),
    );
    expect([err.message, err.code, err.status]).toEqual(['nope', 'team_admin_required', 403]);
  });

  it('builds query strings skipping empties', () => {
    expect(qs({ a: 1, b: '', c: null, d: 'x y' })).toBe('?a=1&d=x%20y');
  });

  it('cancels the same IPC read and reports AbortError to its caller', async () => {
    let fail!: (error: Error) => void;
    const request = vi.fn((_method: string, _path: string, _body: unknown, _readId?: string) =>
      new Promise((_resolve, reject) => { fail = reject; }));
    const cancelRequest = vi.fn(async () =>
      fail(new Error('{"team":true,"message":"request canceled","code":"request_canceled","status":499}')));
    vi.stubGlobal('window', { electronAPI: { team: { request, cancelRequest } } });
    try {
      const controller = new AbortController();
      const pending = teamApi.get('/team/v1/inbox/unread-summary', controller.signal);
      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(request).toHaveBeenCalledWith('GET', '/team/v1/inbox/unread-summary', undefined, expect.any(String));
      expect(cancelRequest).toHaveBeenCalledWith(request.mock.calls[0]?.[3]);
      await expect(teamApi.get('/team/v1/inbox/unread-summary', controller.signal)).rejects.toHaveProperty('name', 'AbortError');
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
