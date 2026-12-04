/**
 * FsStreamHub — watch refcounting and event routing, with the remote file
 * service faked (no SSH). Covers the parts the helper daemon relies on:
 * one remote watcher per path shared across connections, and fan-out of
 * events to the connections that asked for them.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { HostEntry } from '../src/hoststore.js';

/** Per-host fake client, recording requests and letting tests emit events. */
interface FakeClient {
  isDead: boolean;
  requests: Array<{ method: string; params: unknown }>;
  listeners: Set<(evt: { event: string; data: unknown }) => void>;
  request(method: string, params: unknown): Promise<unknown>;
  onEvent(cb: (evt: { event: string; data: unknown }) => void): () => void;
  emit(event: string, data: unknown): void;
}

const clients = new Map<string, FakeClient>();

vi.mock('../src/fileservice/lifecycle.js', () => ({
  getFileServiceClient: async (_pool: unknown, host: HostEntry) => {
    let client = clients.get(host.id);
    if (!client) {
      const requests: FakeClient['requests'] = [];
      const listeners: FakeClient['listeners'] = new Set();
      client = {
        isDead: false,
        requests,
        listeners,
        request: async (method, params) => {
          requests.push({ method, params });
          if (method === 'searchStart') return { searchId: 's1' };
          return { ok: true };
        },
        onEvent: (cb) => {
          listeners.add(cb);
          return () => listeners.delete(cb);
        },
        emit: (event, data) => {
          for (const cb of listeners) cb({ event, data });
        },
      };
      clients.set(host.id, client);
    }
    return client;
  },
}));

import { FsStreamHub } from '../src/daemon/fsstream.js';

const HOST: HostEntry = { id: 'web-1', host: '10.0.0.1', port: 22, user: 'deploy', auth: 'key' };
const HOST2: HostEntry = { id: 'web-2', host: '10.0.0.2', port: 22, user: 'deploy', auth: 'key' };
const pool = {} as never;
const logger = { info: () => {}, warn: () => {} };

afterEach(() => {
  clients.clear();
});

describe('FsStreamHub watch refcounting', () => {
  it('arms the remote watcher once and refcounts across connections', async () => {
    const hub = new FsStreamHub(logger);
    await hub.watchStart(1, pool, HOST, '/srv/app', () => {});
    await hub.watchStart(2, pool, HOST, '/srv/app', () => {});

    const starts = clients.get('web-1')!.requests.filter((r) => r.method === 'watchStart');
    expect(starts).toHaveLength(1);

    // One subscriber leaving must not stop the shared watcher.
    hub.watchStop(1, HOST, '/srv/app');
    const stopsBefore = clients.get('web-1')!.requests.filter((r) => r.method === 'watchStop');
    expect(stopsBefore).toHaveLength(0);

    // The last one leaving does.
    hub.watchStop(2, HOST, '/srv/app');
    const stopsAfter = clients.get('web-1')!.requests.filter((r) => r.method === 'watchStop');
    expect(stopsAfter).toHaveLength(1);
  });

  it('routes fileTree events only to the sink that subscribed', async () => {
    const hub = new FsStreamHub(logger);
    const seenA: unknown[] = [];
    const seenB: unknown[] = [];
    await hub.watchStart(1, pool, HOST, '/srv/app', (_h, event, data) => {
      if (event === 'fileTree') seenA.push(data);
    });
    await hub.watchStart(2, pool, HOST, '/srv/app', (_h, event, data) => {
      if (event === 'fileTree') seenB.push(data);
    });

    clients.get('web-1')!.emit('fileTree', { path: '/srv/app', type: 'add', relPath: 'a.ts' });

    expect(seenA).toHaveLength(1);
    expect(seenB).toHaveLength(1);
  });

  it('keys watches per host so two hosts stay independent', async () => {
    const hub = new FsStreamHub(logger);
    await hub.watchStart(1, pool, HOST, '/srv/app', () => {});
    await hub.watchStart(2, pool, HOST2, '/srv/app', () => {});

    expect(clients.get('web-1')!.requests.filter((r) => r.method === 'watchStart')).toHaveLength(1);
    expect(clients.get('web-2')!.requests.filter((r) => r.method === 'watchStart')).toHaveLength(1);
  });

  it('releasing a connection drops its holds and stops the watcher', async () => {
    const hub = new FsStreamHub(logger);
    await hub.watchStart(7, pool, HOST, '/srv/app', () => {});
    hub.releaseConnection(7);
    expect(clients.get('web-1')!.requests.filter((r) => r.method === 'watchStop')).toHaveLength(1);
  });

  it('releasing one of two holders keeps the watcher armed', async () => {
    // The leak this guards: a dropped connection must not stop a watch that
    // another still-subscribed connection is relying on.
    const hub = new FsStreamHub(logger);
    await hub.watchStart(1, pool, HOST, '/srv/app', () => {});
    await hub.watchStart(2, pool, HOST, '/srv/app', () => {});
    hub.releaseConnection(1);
    expect(clients.get('web-1')!.requests.filter((r) => r.method === 'watchStop')).toHaveLength(0);
    hub.releaseConnection(2);
    expect(clients.get('web-1')!.requests.filter((r) => r.method === 'watchStop')).toHaveLength(1);
  });
});

describe('FsStreamHub searches', () => {
  it('returns the remote searchId from searchStart', async () => {
    const hub = new FsStreamHub(logger);
    const id = await hub.searchStart(1, pool, HOST, { path: '/srv', query: 'x' }, () => {});
    expect(id).toBe('s1');
    const call = clients.get('web-1')!.requests.find((r) => r.method === 'searchStart');
    expect(call?.params).toMatchObject({ path: '/srv', query: 'x' });
  });

  it('forwards search events to the subscribed sink', async () => {
    const hub = new FsStreamHub(logger);
    const seen: unknown[] = [];
    await hub.searchStart(1, pool, HOST, { path: '/srv', query: 'x' }, (_h, event, data) => {
      if (event === 'search') seen.push(data);
    });
    clients.get('web-1')!.emit('search', { searchId: 's1', type: 'match', relPath: 'a.ts' });
    expect(seen).toHaveLength(1);
  });

  it('cancels in-flight searches when their connection dies', async () => {
    // The leak this guards: an unowned search keeps its rg running on the
    // customer's machine after the window that asked for it is gone.
    const hub = new FsStreamHub(logger);
    const id = await hub.searchStart(1, pool, HOST, { path: '/srv', query: 'x' }, () => {});
    expect(id).toBe('s1');

    hub.releaseConnection(1);

    const cancels = clients.get('web-1')!.requests.filter((r) => r.method === 'searchCancel');
    expect(cancels).toHaveLength(1);
    expect(cancels[0].params).toMatchObject({ searchId: 's1' });
  });

  it('does not cancel a search owned by a different connection', async () => {
    const hub = new FsStreamHub(logger);
    await hub.searchStart(2, pool, HOST, { path: '/srv', query: 'x' }, () => {});
    hub.releaseConnection(1); // connection 1 never owned this search
    const cancels = clients.get('web-1')!.requests.filter((r) => r.method === 'searchCancel');
    expect(cancels).toHaveLength(0);
  });
});
