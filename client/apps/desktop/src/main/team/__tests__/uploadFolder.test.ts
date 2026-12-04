import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const { upload, uploadStream } = vi.hoisted(() => ({ upload: vi.fn(), uploadStream: vi.fn() }));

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
vi.mock('../teamHttp.js', () => {
  class TeamHttpError extends Error {
    constructor(
      message: string,
      readonly code: string,
      readonly status: number,
    ) {
      super(message);
    }
  }
  return {
    TEAM_METHODS: ['GET'],
    TeamHttpError,
    assertTeamPath: (p: string) => p,
    teamDownloadBlobLimited: vi.fn(),
    teamDownloadBlobToFile: vi.fn(),
    teamDownloadLimited: vi.fn(),
    teamDownloadToFile: vi.fn(),
    teamPutFile: vi.fn(),
    teamRequest: vi.fn(),
    teamUploadBlob: upload,
    teamUploadBlobFromFile: uploadStream,
  };
});

import { uploadFolderAsBlob } from '../ipc';

const dirs: string[] = [];
async function tmpDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'team-upload-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  upload.mockReset();
  uploadStream.mockReset();
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

describe('uploadFolderAsBlob', () => {
  it('zips the folder without node_modules or .git and streams it as <name>.zip', async () => {
    const root = path.join(await tmpDir(), 'chip-proj');
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.mkdir(path.join(root, 'node_modules', 'dep'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'top.v'), 'module top; endmodule\n');
    await fs.writeFile(path.join(root, 'node_modules', 'dep', 'index.js'), 'x');
    await fs.mkdir(path.join(root, '.git'), { recursive: true });
    await fs.writeFile(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    uploadStream.mockResolvedValue({ id: 'tblob_1' });
    let packedBytes: Buffer | null = null;
    uploadStream.mockImplementation(async (_spaceId: string, archivePath: string) => {
      packedBytes = await fs.readFile(archivePath);
      return { id: 'tblob_1' };
    });

    const result = await uploadFolderAsBlob('tsp', root);
    expect(result.blob).toEqual({ id: 'tblob_1' });
    expect(result.skippedDirs.sort()).toEqual(['.git', 'node_modules']);
    const [spaceId, , file] = uploadStream.mock.calls[0] as [
      string,
      string,
      { filename: string; contentType: string },
    ];
    expect(spaceId).toBe('tsp');
    expect(file.filename).toBe('chip-proj.zip');
    expect(file.contentType).toBe('application/zip');
    expect(packedBytes).not.toBeNull();
    const data = packedBytes as unknown as Buffer;
    expect(data.subarray(0, 2).toString()).toBe('PK');
    expect(data.includes(Buffer.from('src/top.v'))).toBe(true);
    expect(data.includes(Buffer.from('node_modules'))).toBe(false);
    expect(data.includes(Buffer.from('.git/HEAD'))).toBe(false);
  });

  it('uploads a valid empty zip for an empty folder and rejects a missing one', async () => {
    const root = await tmpDir();
    upload.mockResolvedValue({ id: 'tblob_2' });
    await uploadFolderAsBlob('tsp', root);
    const file = upload.mock.calls[0][1] as { data: Buffer };
    expect(file.data.length).toBe(22);
    expect(file.data.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x05, 0x06]));

    await expect(uploadFolderAsBlob('tsp', path.join(root, 'nope'))).rejects.toThrow('folder not found');
    await expect(uploadFolderAsBlob('', root)).rejects.toThrow('spaceId required');
  });
});
