import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Session } from '@/lib/ccAgent.types';

const workspaceDelete = vi.fn();
const list = vi.fn();
const patchMeta = vi.fn();
const patchLocal = vi.fn();
const closeSessionQuery = vi.fn();
const purgeSession = vi.fn();
const softDeleteByWorkspace = vi.fn();

vi.mock('@/lib/sessionService', () => ({
  list: (...args: unknown[]) => list(...args),
  patchMeta: (...args: unknown[]) => patchMeta(...args),
  softDeleteByWorkspace: (...args: unknown[]) => softDeleteByWorkspace(...args),
}));
const getByFilter = vi.fn();

vi.mock('@/lib/sessionsStore', () => ({
  sessionsStore: {
    patchLocal: (...args: unknown[]) => patchLocal(...args),
    getByFilter: (...args: unknown[]) => getByFilter(...args),
  },
}));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    closeSessionQuery: (...args: unknown[]) => closeSessionQuery(...args),
    purgeSession: (...args: unknown[]) => purgeSession(...args),
  },
}));
vi.mock('@/lib/composerDraftStore', () => ({ discardDraft: vi.fn() }));
vi.mock('@/lib/sessionLayoutPrefs', () => ({ cleanupSessionLayoutPrefs: vi.fn() }));

function session(id: string, patch: Partial<Session> = {}): Session {
  return {
    id,
    status: 'active',
    workingDir: 'awb://demo',
    remoteHostId: 'awb',
    ...patch,
  } as Session;
}

beforeEach(() => {
  vi.clearAllMocks();
  patchMeta.mockResolvedValue(undefined);
  softDeleteByWorkspace.mockResolvedValue({ deletedSessionIds: [] });
  getByFilter.mockReturnValue(null);
  (globalThis as unknown as { window: unknown }).window = {
    electronAPI: {
      awb: { workspaceDelete },
      localDb: { sessions: { softDeleteByWorkspace } },
    },
  };
});

describe('awbWorkspaceNameFromWorkingDir', () => {
  it('reads the workspace name and ignores sub paths', async () => {
    const { awbWorkspaceNameFromWorkingDir } = await import('../awbProjectDelete');
    expect(awbWorkspaceNameFromWorkingDir('awb://demo')).toBe('demo');
    expect(awbWorkspaceNameFromWorkingDir('awb://demo/sub/dir')).toBe('demo');
    expect(awbWorkspaceNameFromWorkingDir('/home/alice/demo')).toBe('');
    expect(awbWorkspaceNameFromWorkingDir(null)).toBe('');
  });
});

describe('isAwbWorkspaceDeletable', () => {
  it('protects the default workspace and empty names', async () => {
    const { isAwbWorkspaceDeletable } = await import('../awbProjectDelete');
    expect(isAwbWorkspaceDeletable('demo')).toBe(true);
    expect(isAwbWorkspaceDeletable('default')).toBe(false);
    expect(isAwbWorkspaceDeletable('')).toBe(false);
  });
});

describe('selectAwbWorkspaceSessions', () => {
  it('takes only live AWB sessions of that workspace', async () => {
    const { selectAwbWorkspaceSessions } = await import('../awbProjectDelete');
    const rows = [
      session('a'),
      session('b', { workingDir: 'awb://demo/sub' }),
      session('c', { workingDir: 'awb://other' }),
      session('d', { status: 'deleted' }),
      session('e', { remoteHostId: null, workingDir: '/local/demo' }),
    ];
    expect(selectAwbWorkspaceSessions(rows, 'demo').map((s) => s.id)).toEqual(['a', 'b']);
  });
});

describe('deleteAwbProject', () => {
  it('passes confirmName and soft-deletes bound sessions via the bulk transaction', async () => {
    workspaceDelete.mockResolvedValue({ deleted: true, name: 'demo' });
    softDeleteByWorkspace.mockResolvedValue({ deletedSessionIds: ['a'] });

    const { deleteAwbProject } = await import('../awbProjectDelete');
    const result = await deleteAwbProject('demo');

    expect(workspaceDelete).toHaveBeenCalledWith({ name: 'demo', confirmName: 'demo' });
    // 批量事务按 host + awb:// 前缀删,一次请求,无 1000 条上限。
    expect(softDeleteByWorkspace).toHaveBeenCalledTimes(1);
    expect(softDeleteByWorkspace).toHaveBeenCalledWith({
      remoteHostId: 'awb',
      workingDirPrefix: 'awb://demo',
    });
    // DB 行不再逐个 patch —— 软删在 Main 事务里完成。
    expect(patchMeta).not.toHaveBeenCalled();
    // Main 返回的 id 仍要做内存侧清理。
    expect(patchLocal).toHaveBeenCalledWith('a', { status: 'deleted' });
    expect(purgeSession).toHaveBeenCalledWith('a');
    expect(result.removedSessionIds).toEqual(['a']);
  });

  it('refuses the protected default workspace without calling the server', async () => {
    const { deleteAwbProject } = await import('../awbProjectDelete');
    await expect(deleteAwbProject('default')).rejects.toThrow();
    expect(workspaceDelete).not.toHaveBeenCalled();
  });

  it('keeps local sessions when the server delete fails', async () => {
    workspaceDelete.mockRejectedValue(new Error('forbidden'));

    const { deleteAwbProject } = await import('../awbProjectDelete');
    await expect(deleteAwbProject('demo')).rejects.toThrow('forbidden');
    expect(softDeleteByWorkspace).not.toHaveBeenCalled();
    expect(patchLocal).not.toHaveBeenCalled();
  });

  it('throws when the bulk soft-delete IPC is unavailable', async () => {
    (globalThis as unknown as { window: unknown }).window = {
      electronAPI: { awb: { workspaceDelete } },
    };

    const { deleteAwbProject } = await import('../awbProjectDelete');
    await expect(deleteAwbProject('demo')).rejects.toThrow('bulk soft-delete unavailable');
    expect(workspaceDelete).not.toHaveBeenCalled();
  });

  it('soft-deletes pinned store rows missing from the bulk id set via the memory buckets', async () => {
    workspaceDelete.mockResolvedValue({ deleted: true, name: 'demo' });
    softDeleteByWorkspace.mockResolvedValue({ deletedSessionIds: ['listed'] });
    getByFilter.mockImplementation((filter: string) =>
      filter === 'active' ? [session('pinned-only', { pinnedAt: '2026-01-01T00:00:00.000Z' })] : null,
    );

    const { deleteAwbProject } = await import('../awbProjectDelete');
    const result = await deleteAwbProject('demo');

    expect(patchLocal).toHaveBeenCalledWith('listed', { status: 'deleted' });
    expect(patchLocal).toHaveBeenCalledWith('pinned-only', { status: 'deleted' });
    expect(result.removedSessionIds).toEqual(['listed', 'pinned-only']);
  });

  it('surfaces bulk soft-delete failures instead of silently skipping rows', async () => {
    workspaceDelete.mockResolvedValue({ deleted: true, name: 'demo' });
    softDeleteByWorkspace.mockRejectedValue(new Error('db busy'));

    const { deleteAwbProject } = await import('../awbProjectDelete');
    await expect(deleteAwbProject('demo')).rejects.toThrow('db busy');
    expect(patchLocal).not.toHaveBeenCalled();
  });
});

describe('deleteAwbProject bulk soft-delete (E11d)', () => {
  it('soft-deletes every bound session even when the workspace holds more than 1000', async () => {
    // 旧实现只取 list(1000)，第 1001 条会话漏删 —— 1200 条必须全部出现在
    // Main 返回的确切 id 集合里，且只发一次批量请求。
    const total = 1200;
    const ids = Array.from({ length: total }, (_, i) => `s${i}`);
    workspaceDelete.mockResolvedValue({ deleted: true, name: 'big' });
    softDeleteByWorkspace.mockResolvedValue({ deletedSessionIds: ids });

    const { deleteAwbProject } = await import('../awbProjectDelete');
    const result = await deleteAwbProject('big');

    expect(result.removedSessionIds).toHaveLength(total);
    expect(softDeleteByWorkspace).toHaveBeenCalledTimes(1);
    expect(softDeleteByWorkspace).toHaveBeenCalledWith({
      remoteHostId: 'awb',
      workingDirPrefix: 'awb://big',
    });
    expect(patchMeta).not.toHaveBeenCalled();
  });

  it('does not touch other workspaces or SSH projects', async () => {
    // 内存桶里的行只按 (awb host, 工作区名) 过滤;Main 侧 WHERE 同口径。
    getByFilter.mockImplementation((filter: string) =>
      filter === 'all'
        ? [
            session('awb-hit', { workingDir: 'awb://target/deep' }),
            session('awb-other', { workingDir: 'awb://other' }),
            session('ssh-proj', { workingDir: 'ssh://host/dir', remoteHostId: 'host-1' }),
            session('local-proj', { workingDir: 'D:\\code', remoteHostId: null }),
          ]
        : null,
    );
    workspaceDelete.mockResolvedValue({ deleted: true, name: 'target' });
    softDeleteByWorkspace.mockResolvedValue({ deletedSessionIds: ['awb-hit'] });

    const { deleteAwbProject } = await import('../awbProjectDelete');
    const result = await deleteAwbProject('target');

    expect(softDeleteByWorkspace).toHaveBeenCalledWith({
      remoteHostId: 'awb',
      workingDirPrefix: 'awb://target',
    });
    expect(result.removedSessionIds).toEqual(['awb-hit']);
    expect(patchLocal).not.toHaveBeenCalledWith('awb-other', expect.anything());
    expect(patchLocal).not.toHaveBeenCalledWith('ssh-proj', expect.anything());
    expect(patchLocal).not.toHaveBeenCalledWith('local-proj', expect.anything());
  });
});
