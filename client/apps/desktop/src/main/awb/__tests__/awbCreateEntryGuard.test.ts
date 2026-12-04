/**
 * 新建文件 / 文件夹前的存在性检查（AWB）。
 *
 * Server `fs_write` 是 O_TRUNC（写空串新建 = 把同名文件截成 0 字节），`fs_mkdir`
 * 撞名静默成功；本地用 'wx'、SSH 有 sshAssertEntryFree，AWB 必须对齐。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.hoisted(() => vi.fn());

vi.mock('../controlPlane.js', () => ({
  createAwbNodeClient: () => ({ rpc }),
}));

vi.mock('../store.js', () => ({
  readAwbSessionCredentials: () => ({ user: 'u' }),
  captureAwbCredentialsContext: () => ({ generation: 1 }),
  isAwbCredentialsContextCurrent: () => true,
}));

import { awbAssertEntryFree } from '../fsBridge.js';

describe('awbAssertEntryFree', () => {
  beforeEach(() => {
    rpc.mockReset();
  });

  it('passes when the parent listing has no entry with that name', async () => {
    rpc.mockResolvedValue({
      entries: [{ name: 'other.ts', type: 'file', size: 1, mtime: 0 }],
    });
    await expect(awbAssertEntryFree('awb://ws', 'src/new.ts')).resolves.toBeUndefined();
    expect(rpc).toHaveBeenCalledWith('fs_list', { workspace: 'ws', path: 'src' });
  });

  it('rejects a taken name instead of letting fs_write truncate it', async () => {
    rpc.mockResolvedValue({
      entries: [{ name: 'app.ts', type: 'file', size: 10, mtime: 0 }],
    });
    await expect(awbAssertEntryFree('awb://ws', 'src/app.ts')).rejects.toThrow(
      '"app.ts" already exists',
    );
  });

  it('checks inside the worktree sub-path for worktree sessions', async () => {
    rpc.mockResolvedValue({ entries: [] });
    await awbAssertEntryFree('awb://ws/.kwork-worktrees/fix', 'src/new.ts');
    expect(rpc).toHaveBeenCalledWith('fs_list', {
      workspace: 'ws',
      path: '.kwork-worktrees/fix/src',
    });
  });
});
