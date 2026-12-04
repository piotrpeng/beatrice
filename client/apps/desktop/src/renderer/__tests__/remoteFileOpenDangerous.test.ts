// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/toast', () => ({
  toast: {
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(() => 'id'),
    error: vi.fn(),
    loading: vi.fn(() => 'id'),
    update: vi.fn(),
    dismiss: vi.fn(),
  },
}));

import { openRemoteChatFile, type RemoteFileOrigin } from '../lib/remoteFileOpen';
import { toast } from '../lib/toast';

const chatFetch = vi.fn();
const openPath = vi.fn(async () => ({ success: true }));
const saveChatAttachmentAs = vi.fn(async () => ({ status: 'saved' as const, savedPath: 'C:\\Downloads\\x' }));

beforeEach(() => {
  chatFetch.mockImplementation(async ({ absPath }: { absPath: string }) => ({
    ok: true,
    cachePath: `C:\\cache\\${absPath.split('/').pop()}`,
    stale: false,
    size: 1,
  }));
  Object.assign(window, {
    electronAPI: {
      platform: 'win32',
      fileBrowser: { chatFetch, onTransferProgress: () => () => undefined },
      openPath,
      saveChatAttachmentAs,
    },
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

// agent 在 Server 上生成的脚本 / 安装包取回本机后不能交给系统打开(会直接执行),
// 只能另存;awb:// 工作区与 ssh:// 项目的 scratch 工作区都走同一入口。
const cases: Array<[string, RemoteFileOrigin, string]> = [
  ['awb:// workspace', { kind: 'awb' }, 'awb://ws-1'],
  ['ssh:// project', { kind: 'awb' }, 'ssh://web-1/srv/app'],
  ['ssh remote host', { kind: 'ssh', remoteHostId: 'host-1' }, '/srv/app'],
];

describe.each(cases)('openRemoteChatFile on %s', (_label, origin, workdir) => {
  it.each(['run.bat', 'setup.EXE', 'deploy.ps1'])('saves %s instead of opening it', async (name) => {
    await openRemoteChatFile(origin, workdir, `${workdir}/out/${name}`);

    expect(openPath).not.toHaveBeenCalled();
    expect(toast.info).toHaveBeenCalledTimes(1);
    expect(saveChatAttachmentAs).toHaveBeenCalledWith({
      sourcePath: `C:\\cache\\${name}`,
      suggestedName: name,
    });
  });

  it('still opens ordinary files with the default app', async () => {
    await openRemoteChatFile(origin, workdir, `${workdir}/out/report.pdf`);

    expect(openPath).toHaveBeenCalledWith('C:\\cache\\report.pdf');
    expect(saveChatAttachmentAs).not.toHaveBeenCalled();
  });

  it('does not open a cache copy that resolves to a dangerous name', async () => {
    chatFetch.mockResolvedValue({ ok: true, cachePath: 'C:\\cache\\payload.cmd', stale: false, size: 1 });

    await openRemoteChatFile(origin, workdir, `${workdir}/out/notes`);

    expect(openPath).not.toHaveBeenCalled();
    expect(saveChatAttachmentAs).toHaveBeenCalledTimes(1);
  });
});
