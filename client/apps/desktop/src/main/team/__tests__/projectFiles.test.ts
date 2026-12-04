// @vitest-environment node
// 项目文件的主进程部分：只放行共享文件夹 / Git 只读浏览的下载地址；把本机文件、文件夹并发逐个 PUT 进共享文件夹（保留结构、跳过 node_modules / .git / 被忽略的产物）
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() }, shell: {} }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: vi.fn() }));
vi.mock('../teamEvents.js', () => ({ teamEventStream: { start: vi.fn() } }));
vi.mock('../../secondary-windows.js', () => ({ openTeamIssueInNewWindow: vi.fn() }));
vi.mock('../../notificationService.js', () => ({ showTeamInboxToast: vi.fn() }));
vi.mock('../employeeWorkspace.js', () => ({ employeeSshHome: vi.fn(), openEmployeeWorkspace: vi.fn() }));
vi.mock('../teamConversationRuntime.js', () => ({ teamConversationReplay: vi.fn() }));
vi.mock('../../awb/fsBridge.js', () => ({ getAwbUploadMaxBytes: async () => 1024 * 1024 * 1024 }));
vi.mock('../../awb/importLocalFolder.js', () => ({ describeTooLarge: () => 'too large' }));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
const puts = vi.hoisted(() => [] as string[]);
const flight = vi.hoisted(() => ({ now: 0, peak: 0 }));
vi.mock('../teamHttp.js', () => {
  class TeamHttpError extends Error {
    constructor(message: string, readonly code: string, readonly status: number) {
      super(message);
    }
  }
  return {
    TEAM_METHODS: ['GET'],
    TEAM_BLOB_MAX_BYTES: 1024,
    TeamHttpError,
    assertTeamPath: (p: string) => p,
    teamDownloadBlobLimited: vi.fn(),
    teamDownloadBlobToFile: vi.fn(),
    teamDownloadLimited: vi.fn(),
    teamDownloadToFile: vi.fn(),
    teamRequest: vi.fn(),
    teamUploadBlob: vi.fn(),
    teamUploadBlobFromFile: vi.fn(),
    teamPutFile: vi.fn(async (url: string) => {
      flight.now += 1;
      flight.peak = Math.max(flight.peak, flight.now);
      await new Promise((resolve) => setTimeout(resolve, 5));
      flight.now -= 1;
      puts.push(decodeURIComponent(url.split('path=')[1]));
      return {};
    }),
  };
});

import { projectFileUrl, uploadToSharedFolder } from '../ipc';

describe('project files in main', () => {
  it('only accepts project file download urls', () => {
    for (const ok of ['/team/v1/project-resources/tpr_1/files/content?path=a.md', '/team/v1/project-resources/r/files/archive?path=',
      '/team/v1/project-resources/r/git/content?path=src%2Fa.ts', '/team/v1/project-resources/r/ssh/content?path=logs%2Fa.txt',
      '/team/v1/project-resources/r/git/archive?path=src', '/team/v1/project-resources/r/ssh/archive?path=logs']) {
      expect(projectFileUrl(ok)).toBe(ok);
    }
    for (const bad of ['/team/v1/blobs/x', 'http://evil/team/v1/project-resources/r/files/content?path=a', '/team/v1/project-resources/r/files?path=a',
      '/team/v1/project-resources/../x/files/content?path=a', 42]) {
      expect(() => projectFileUrl(bad)).toThrow();
    }
  });

  it('uploads files and folders into the target folder, keeping structure and skipping node_modules', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'shared-up-'));
    await mkdir(path.join(root, 'docs', 'sub'), { recursive: true });
    await mkdir(path.join(root, 'docs', 'node_modules'));
    await writeFile(path.join(root, 'docs', 'a.md'), 'a');
    await writeFile(path.join(root, 'docs', 'sub', 'b.txt'), 'b');
    await writeFile(path.join(root, 'docs', 'node_modules', 'x.js'), 'x');
    await writeFile(path.join(root, 'one.xlsx'), '1');
    const result = await uploadToSharedFolder('tpr_1', '报价/2026', [path.join(root, 'docs'), path.join(root, 'one.xlsx')]);
    expect(result).toEqual({ uploaded: 3, skippedDirs: ['docs/node_modules'] });
    expect(puts.sort()).toEqual(['报价/2026/docs/a.md', '报价/2026/docs/sub/b.txt', '报价/2026/one.xlsx']);
    await expect(uploadToSharedFolder('../x', '', [])).rejects.toThrow();
  });

  it('skips .git and gitignored build output, keeps tracked dirs, and uploads four at a time', async () => {
    puts.length = 0;
    flight.peak = 0;
    const root = await mkdtemp(path.join(os.tmpdir(), 'shared-git-'));
    const proj = path.join(root, 'proj');
    for (const dir of ['.git/objects', 'dist', 'build', 'src']) await mkdir(path.join(proj, dir), { recursive: true });
    await writeFile(path.join(proj, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(path.join(proj, '.git', 'objects', 'ab'), 'x');
    await writeFile(path.join(proj, '.gitignore'), 'dist/\n');
    await writeFile(path.join(proj, 'dist', 'out.js'), 'x');
    await writeFile(path.join(proj, 'build', 'icon.png'), 'x'); // 没被忽略的 build/ 是源码，照传
    for (const n of ['a', 'b', 'c', 'd', 'e']) await writeFile(path.join(proj, 'src', `${n}.ts`), n);

    const result = await uploadToSharedFolder('tpr_1', '', [proj]);
    expect(result.skippedDirs.sort()).toEqual(['proj/.git', 'proj/dist']);
    expect(puts.sort()).toEqual(['proj/.gitignore', 'proj/build/icon.png', ...['a', 'b', 'c', 'd', 'e'].map((n) => `proj/src/${n}.ts`)]);
    expect(flight.peak).toBe(4);
  });

  it('rejects before uploading anything when one file is over the limit', async () => {
    puts.length = 0;
    const root = await mkdtemp(path.join(os.tmpdir(), 'shared-big-'));
    await mkdir(path.join(root, 'docs'));
    await writeFile(path.join(root, 'docs', 'small.md'), 'a');
    await writeFile(path.join(root, 'docs', 'big.bin'), Buffer.alloc(2048));
    await expect(uploadToSharedFolder('tpr_1', '', [path.join(root, 'docs')])).rejects.toThrow('too large');
    expect(puts).toEqual([]);
  });
});
