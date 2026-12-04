import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../awb/sessionBridge.js', () => ({
  requireAwbClient: () => {
    throw new Error('tests inject rpc');
  },
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { createServerMemoryBackend } from '../server-memory.js';

let ownerRoot: string;

async function seedPartition(dirName: string, scope: string, files: Record<string, string>) {
  const dir = path.join(ownerRoot, 'maker-memory', dirName);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'meta.json'), JSON.stringify({ absPath: scope }), 'utf8');
  await fs.writeFile(path.join(dir, 'MEMORY.md'), '# Memory Index\n', 'utf8');
  for (const [name, content] of Object.entries(files)) {
    await fs.writeFile(path.join(dir, name), content, 'utf8');
  }
}

function exists(p: string) {
  return fs.access(p).then(
    () => true,
    () => false,
  );
}

beforeEach(async () => {
  ownerRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'server-memory-'));
});

afterEach(async () => {
  await fs.rm(ownerRoot, { recursive: true, force: true });
});

describe('local memory migration', () => {
  it('uploads AWB and ssh:// partitions once, keeps local-folder partitions, moves uploads aside', async () => {
    await seedPartition('ssh-awb-1111', 'ssh:awb:awb://ws', { 'feedback_a.md': 'A' });
    await seedPartition('ssh-box-2222', 'ssh:box:ssh://box/srv', { 'project_b.md': 'B' });
    await seedPartition('E--work-proj', 'E:\\work\\proj', { 'user_c.md': 'C' });
    const rpc = vi.fn(async (params: Record<string, unknown>) =>
      params.op === 'index' ? { index: 'IDX' } : { reports: [] },
    );
    const backend = createServerMemoryBackend({ resolveOwnerRoot: () => ownerRoot, rpc });

    expect(await backend.getIndex('ssh:awb:awb://ws')).toBe('IDX');

    const imports = rpc.mock.calls.map(([p]) => p).filter((p) => p.op === 'import');
    // readdir 不保证顺序
    expect(imports).toHaveLength(2);
    expect(imports).toEqual(expect.arrayContaining([
      { op: 'import', partitions: [{ scope: 'ssh:awb:awb://ws', files: [{ filename: 'feedback_a.md', content: 'A' }] }] },
      { op: 'import', partitions: [{ scope: 'ssh:box:ssh://box/srv', files: [{ filename: 'project_b.md', content: 'B' }] }] },
    ]));
    // 传上去的挪去备份、不再读;本机目录的分区原地不动
    expect(await exists(path.join(ownerRoot, 'maker-memory', 'ssh-awb-1111'))).toBe(false);
    expect(await exists(path.join(ownerRoot, 'maker-memory-migrated', 'ssh-awb-1111', 'feedback_a.md'))).toBe(true);
    expect(await exists(path.join(ownerRoot, 'maker-memory', 'E--work-proj', 'user_c.md'))).toBe(true);

    // 第二次用不再上传
    rpc.mockClear();
    await backend.getIndex('ssh:awb:awb://ws');
    expect(rpc.mock.calls.map(([p]) => p.op)).toEqual(['index']);

    // 换一个进程(新的 backend 实例)也不再上传:标记文件记住了
    const fresh = createServerMemoryBackend({ resolveOwnerRoot: () => ownerRoot, rpc });
    rpc.mockClear();
    await fresh.getIndex('ssh:awb:awb://ws');
    expect(rpc.mock.calls.map(([p]) => p.op)).toEqual(['index']);
  });

  it('a failed upload leaves the local copy in place and retries next time', async () => {
    await seedPartition('ssh-awb-1111', 'ssh:awb:awb://ws', { 'feedback_a.md': 'A' });
    let fail = true;
    const rpc = vi.fn(async (params: Record<string, unknown>) => {
      if (params.op === 'import' && fail) throw new Error('node offline');
      return params.op === 'index' ? { index: 'IDX' } : {};
    });
    const backend = createServerMemoryBackend({ resolveOwnerRoot: () => ownerRoot, rpc });

    await expect(backend.getIndex('ssh:awb:awb://ws')).rejects.toThrow('node offline');
    expect(await exists(path.join(ownerRoot, 'maker-memory', 'ssh-awb-1111', 'feedback_a.md'))).toBe(true);
    expect(await exists(path.join(ownerRoot, '.maker-memory-server-v1.json'))).toBe(false);

    fail = false;
    expect(await backend.getIndex('ssh:awb:awb://ws')).toBe('IDX');
    expect(await exists(path.join(ownerRoot, 'maker-memory-migrated', 'ssh-awb-1111'))).toBe(true);
  });

  it('reset clears the server copy and the local backup', async () => {
    await seedPartition('ssh-awb-1111', 'ssh:awb:awb://ws', { 'feedback_a.md': 'A' });
    const rpc = vi.fn(async (params: Record<string, unknown>) =>
      params.op === 'reset' ? { removedCount: 3 } : {},
    );
    const backend = createServerMemoryBackend({ resolveOwnerRoot: () => ownerRoot, rpc });

    expect(await backend.resetAll()).toEqual({ removedCount: 3 });
    expect(rpc.mock.calls.map(([p]) => p.op)).toEqual(['import', 'reset']);
    expect(await exists(path.join(ownerRoot, 'maker-memory-migrated'))).toBe(false);
  });

  it('refuses to run without a signed-in owner', async () => {
    const rpc = vi.fn();
    const backend = createServerMemoryBackend({ resolveOwnerRoot: () => null, rpc });
    await expect(backend.getIndex('ssh:awb:awb://ws')).rejects.toThrow('owner scope unavailable');
    expect(rpc).not.toHaveBeenCalled();
  });
});
