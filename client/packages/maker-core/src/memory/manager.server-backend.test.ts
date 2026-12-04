/**
 * AWB / ssh:// 项目的记忆存在 Server: manager 把这些分区的索引与重置转给
 * serverBackend, 本机不为它们开库。
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import DatabaseCtor from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MakerMemoryManager, type ServerMemoryBackend } from './manager.js';
import type { Logger } from '../interfaces/logger.js';

const noopLogger: Logger = {
  trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {},
  child: () => noopLogger,
};

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'memory-server-backend-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function makeManager(backend: ServerMemoryBackend) {
  return new MakerMemoryManager({
    basePath: root,
    sqliteFactory: (p) => new DatabaseCtor(p),
    agents: {},
    logger: noopLogger,
    initialEnabled: true,
    serverBackend: backend,
  });
}

describe('MakerMemoryManager with a server backend', () => {
  it('routes AWB / ssh:// indexes to the server and keeps local folders local', async () => {
    const backend = { getIndex: vi.fn(async (_scopeKey: string) => 'SERVER-INDEX'), resetAll: vi.fn(async () => ({ removedCount: 0 })) };
    const manager = makeManager(backend);

    await expect(manager.getIndex('ssh:awb:awb://ws')).resolves.toBe('SERVER-INDEX');
    await expect(manager.getIndex('ssh:box:ssh://box/srv')).resolves.toBe('SERVER-INDEX');
    expect(backend.getIndex.mock.calls.map(([k]) => k)).toEqual(['ssh:awb:awb://ws', 'ssh:box:ssh://box/srv']);

    const local = await manager.getIndex(path.join(root, 'proj'));
    expect(local).toContain('no memories saved yet');
    expect(backend.getIndex).toHaveBeenCalledTimes(2);
    manager.dispose();
  });

  it('never opens a local store for a server scope', async () => {
    const manager = makeManager({ getIndex: vi.fn(), resetAll: vi.fn() });
    await expect(manager.getStore('ssh:awb:awb://ws')).rejects.toThrow('Kwork Server');
    manager.dispose();
  });

  it('reset clears the server copy too, even with no local memory dir', async () => {
    const backend = { getIndex: vi.fn(), resetAll: vi.fn(async () => ({ removedCount: 4 })) };
    const manager = makeManager(backend);
    await expect(manager.resetAll()).resolves.toEqual({ removedCount: 4 });
    expect(backend.resetAll).toHaveBeenCalledTimes(1);
    manager.dispose();
  });
});
