/**
 * SSH 项目的结构操作:新建 / 改名 / 删除,以及新建前那道存在性检查。
 *
 * 这里守的是「静默毁文件」那一类错误,全都不报错、只出坏结果:
 *   1. 新建撞名时 `ssh_fs_write` 会把同名文件截成空(`ssh_fs_mkdir` 是
 *      `mkdir -p`,撞名静默成功)——所以建之前必须先确认目标空着;
 *   2. 改名 / 删除的路径要按 `ssh://host/root` 展开成远端绝对路径,并且
 *      改名要把两端都发过去,只发一半会改到别的地方。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.fn(async (_method: string, _params: Record<string, unknown>) => ({}));

vi.mock('../fsBridge.js', () => ({
  getAwbClientOrThrow: () => ({ rpc }),
  scanResourcesWithCache: vi.fn(),
}));

const { sshAssertEntryFree, sshCreateFolder, sshDeleteEntry, sshRenameEntry, sshWriteFile } =
  await import('../sshFsBridge.js');

type Call = [string, Record<string, unknown>];

function callsOf(method: string): Call[] {
  return (rpc.mock.calls as Call[]).filter((call) => call[0] === method);
}

beforeEach(() => {
  rpc.mockReset();
  rpc.mockImplementation(async () => ({}));
});

describe('sshAssertEntryFree', () => {
  it('lets a free name through without touching anything', async () => {
    // 父目录列出来只有别的条目 —— 目标名没被占。
    rpc.mockImplementationOnce(async () => ({
      entries: [{ name: 'other.txt', type: 'file', size: 1, mtime: 0 }],
    }));

    await expect(sshAssertEntryFree('ssh://web-1/srv/app', 'new.txt')).resolves.toBeUndefined();

    expect(callsOf('ssh_fs_list')[0][1]).toEqual({ host: 'web-1', path: '/srv/app' });
    expect(callsOf('ssh_fs_write')).toHaveLength(0);
    expect(callsOf('ssh_fs_mkdir')).toHaveLength(0);
  });

  it('refuses a name that already exists', async () => {
    rpc.mockImplementationOnce(async () => ({
      entries: [{ name: 'taken.txt', type: 'file', size: 1, mtime: 0 }],
    }));

    await expect(sshAssertEntryFree('ssh://web-1/srv/app', 'taken.txt')).rejects.toThrow(
      /already exists/,
    );
  });

  it('checks the parent directory of a nested path', async () => {
    rpc.mockImplementationOnce(async () => ({ entries: [] }));

    await sshAssertEntryFree('ssh://web-1/srv/app', 'sub/dir/new.txt');

    expect(callsOf('ssh_fs_list')[0][1]).toEqual({ host: 'web-1', path: '/srv/app/sub/dir' });
  });

  it('requires a name at all', async () => {
    await expect(sshAssertEntryFree('ssh://web-1/srv/app', '   ')).rejects.toThrow(
      /name is required/,
    );
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe('sshRenameEntry', () => {
  it('sends both ends as absolute remote paths', async () => {
    rpc.mockImplementationOnce(async () => ({ path: 'b.txt', type: 'file', size: 5, mtime: 9 }));

    const res = await sshRenameEntry('ssh://web-1/srv/app', 'sub/a.txt', 'sub/b.txt');

    expect(callsOf('ssh_fs_rename')[0][1]).toEqual({
      host: 'web-1',
      path: '/srv/app/sub/a.txt',
      to: '/srv/app/sub/b.txt',
    });
    expect(res.relPath).toBe('sub/b.txt');
    expect(res.type).toBe('file');
  });

  it('reports a directory as a directory, with no size', async () => {
    rpc.mockImplementationOnce(async () => ({ type: 'dir', size: 4096, mtime: 9 }));

    const res = await sshRenameEntry('ssh://web-1/srv/app', 'old', 'new');

    expect(res.type).toBe('directory');
    expect(res.size).toBe(0);
  });
});

describe('sshDeleteEntry', () => {
  it('sends the expanded path and nothing else', async () => {
    await sshDeleteEntry('ssh://web-1/srv/app', 'sub/gone.txt');

    expect(callsOf('ssh_fs_delete')[0][1]).toEqual({
      host: 'web-1',
      path: '/srv/app/sub/gone.txt',
    });
  });
});

describe('create flows use the guard', () => {
  it('creates a folder only after the name checks out', async () => {
    rpc.mockImplementationOnce(async () => ({ entries: [] }));

    await sshAssertEntryFree('ssh://web-1/srv/app', 'newdir');
    await sshCreateFolder('ssh://web-1/srv/app', 'newdir');

    expect(callsOf('ssh_fs_mkdir')[0][1]).toEqual({ host: 'web-1', path: '/srv/app/newdir' });
  });

  it('creates a file as an empty write, never a truncating write', async () => {
    rpc.mockImplementationOnce(async () => ({ entries: [] }));

    await sshAssertEntryFree('ssh://web-1/srv/app', 'new.txt');
    await sshWriteFile('ssh://web-1/srv/app', 'new.txt', '');

    expect(callsOf('ssh_fs_write')[0][1]).toEqual({
      host: 'web-1',
      path: '/srv/app/new.txt',
      content: '',
    });
  });
});
