import { beforeEach, describe, expect, it, vi } from 'vitest';

const awbUploadBytes = vi.hoisted(() => vi.fn());
const awbUploadSourceWithContext = vi.hoisted(() => vi.fn());
const awbUploadSourceFromBufferFile = vi.hoisted(() => vi.fn());
const captureBoundAwbFsContext = vi.hoisted(() => vi.fn());
const awbExtractArchive = vi.hoisted(() => vi.fn());
const awbCreateFolder = vi.hoisted(() => vi.fn());
const awbListDir = vi.hoisted(() => vi.fn());
const getAwbClientOrThrow = vi.hoisted(() => vi.fn());
const resolveCindy = vi.hoisted(() => vi.fn());
const resolveXdt = vi.hoisted(() => vi.fn());
const getAwbUploadMaxBytes = vi.hoisted(() => vi.fn(async () => 100 * 1024 * 1024));
const readFile = vi.hoisted(() => vi.fn());
const stat = vi.hoisted(() => vi.fn());
// E2c: folder archives are packed on disk and streamed; the test mocks the
// packer so the folder path can be exercised without touching the real zip
// pipeline, and asserts the archive file itself is never read back into memory.
const packLocalFolderToZip = vi.hoisted(() => vi.fn());
const cleanupPackedFolderArchive = vi.hoisted(() => vi.fn());

vi.mock('../../logger.js', () => ({
  createLogger: () => ({
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

vi.mock('../fsBridge.js', () => ({
  awbUploadBytes,
  awbUploadSourceWithContext,
  awbUploadSourceFromBufferFile,
  captureBoundAwbFsContext,
  awbExtractArchive,
  awbCreateFolder,
  awbListDir,
  isAwbNotFoundError: (e: unknown) => (e as { code?: string } | null)?.code === 'NOT_FOUND',
  awbEnsureWorkspaceNamed: vi.fn(async () => {}),
  AWB_UPLOAD_MAX_BYTES: 100 * 1024 * 1024,
  getAwbUploadMaxBytes,
  getAwbClientOrThrow,
  parseAwbWorkdir: (w: string) => w.replace(/^awb:\/\//, '').split('/')[0] || 'default',
  awbWorkdirScope: (w: string) => {
    const rest = w.replace(/^awb:\/\//, '').replace(/\/+$/, '');
    const parts = rest.split('/').filter(Boolean);
    return { workspace: parts[0] || 'default', rel: parts.slice(1).join('/') };
  },
}));

vi.mock('../folderZip.js', () => ({
  packLocalFolderToZip,
  isFolderZipTooLargeError: (err: unknown) =>
    err instanceof Error &&
    (err as { code?: unknown }).code === 'FS_TOO_LARGE' &&
    Array.isArray((err as { oversized?: unknown }).oversized),
  cleanupPackedFolderArchive,
  awbTempArchiveRelPath: (label = 'folder') => `.awb-upload-tmp/${label}-test.zip`,
  FOLDER_ZIP_UPLOAD_SKIP_DIR_NAMES: new Set(['node_modules']),
}));

vi.mock('../../cindy-media/blobStore.js', () => ({
  resolveSafe: resolveCindy,
}));

vi.mock('../../imageCacheStore.js', () => ({
  resolveSafe: resolveXdt,
}));

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  return {
    ...actual,
    promises: {
      ...actual.promises,
      readFile,
      stat,
    },
  };
});

import {
  isControllerLocalAttachmentRef,
  isWorkspaceRelativeAttachmentPath,
  stageAwbLocalAttachments,
} from '../stageAttachments.js';

const fileStat = (size: number) => ({ isFile: () => true, isDirectory: () => false, size });

/** Single-file attachments stream off disk: [relPath, source, name] of each upload. */
const streamedUploads = () =>
  awbUploadSourceWithContext.mock.calls.map((c: unknown[]) => ({
    relPath: c[2] as string,
    source: c[3] as { size: number; localPath: string },
    name: c[4] as string,
  }));

/**
 * 默认按 Claude 口径调用:桌面端把图读出来内联,图片保留本机路径。
 * Codex 的口径(Server 自己读路径)在下面单独传 options 覆盖。
 */
const stageAsClaude = (
  workdir: string,
  message: Parameters<typeof stageAwbLocalAttachments>[1],
) => stageAwbLocalAttachments(workdir, message, { canInlineImagesOnController: true });

const stageAsCodex = (
  workdir: string,
  message: Parameters<typeof stageAwbLocalAttachments>[1],
) => stageAwbLocalAttachments(workdir, message, { canInlineImagesOnController: false });

describe('isWorkspaceRelativeAttachmentPath', () => {
  it('accepts uploads/ relative paths', () => {
    expect(isWorkspaceRelativeAttachmentPath('uploads/a.png')).toBe(true);
    expect(isWorkspaceRelativeAttachmentPath('docs/note.md')).toBe(true);
  });

  it('rejects absolute / scheme paths', () => {
    expect(isWorkspaceRelativeAttachmentPath('C:/Users/x/a.png')).toBe(false);
    expect(isWorkspaceRelativeAttachmentPath('/data/operators/bob/a.png')).toBe(false);
    expect(isWorkspaceRelativeAttachmentPath('cindy-media://blobs/x.png')).toBe(false);
    expect(isWorkspaceRelativeAttachmentPath('../escape.png')).toBe(false);
  });
});

describe('isControllerLocalAttachmentRef', () => {
  it('detects managed media and desktop abs paths', () => {
    expect(isControllerLocalAttachmentRef('cindy-media://blobs/abc.png')).toBe(true);
    expect(isControllerLocalAttachmentRef('xdt-image://sess/a.png')).toBe(true);
    expect(
      isControllerLocalAttachmentRef(
        'C:\\Users\\marcus\\AppData\\Roaming\\KworkGlobal\\cindy-media\\blobs\\f7\\x.png',
      ),
    ).toBe(true);
    expect(isControllerLocalAttachmentRef('/tmp/cindy-attachments/s/a.png')).toBe(true);
    expect(isControllerLocalAttachmentRef('/Users/marcus/Desktop/a.png')).toBe(true);
    expect(
      isControllerLocalAttachmentRef(
        '/home/novicy/.config/Kwork/cindy-media/blobs/e6/e63267c9.png',
      ),
    ).toBe(true);
  });

  it('does not flag workspace-relative or remote absolute paths', () => {
    expect(isControllerLocalAttachmentRef('uploads/a.png')).toBe(false);
    expect(
      isControllerLocalAttachmentRef('/data/operators/alice/workspaces/default/uploads/a.png'),
    ).toBe(false);
    expect(isControllerLocalAttachmentRef('/home/awb_alice/docs/x.md')).toBe(false);
  });
});

describe('stageAwbLocalAttachments', () => {
  beforeEach(() => {
    awbUploadBytes.mockReset();
    awbUploadSourceWithContext.mockReset();
    awbUploadSourceFromBufferFile.mockReset();
    captureBoundAwbFsContext.mockReset();
    awbExtractArchive.mockReset();
    awbCreateFolder.mockReset();
    awbListDir.mockReset();
    awbListDir.mockResolvedValue([]);
    getAwbClientOrThrow.mockReset();
    resolveCindy.mockReset();
    resolveXdt.mockReset();
    readFile.mockReset();
    stat.mockReset();
    packLocalFolderToZip.mockReset();
    cleanupPackedFolderArchive.mockReset();
    cleanupPackedFolderArchive.mockResolvedValue(undefined);
    getAwbUploadMaxBytes.mockReset();
    getAwbUploadMaxBytes.mockResolvedValue(100 * 1024 * 1024);

    getAwbClientOrThrow.mockReturnValue({
      rpc: vi.fn().mockResolvedValue({ path: '/data/operators/bob/workspaces/kwork' }),
    });
    awbUploadBytes.mockImplementation(async (_wd: string, relPath: string, data: Uint8Array) => ({
      relPath,
      size: data.byteLength,
    }));
    captureBoundAwbFsContext.mockReturnValue({
      client: { fsUploadStream: vi.fn() },
      generation: 1,
    });
    awbUploadSourceFromBufferFile.mockImplementation((localPath: string, size: number) => ({
      size,
      openStream: () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true }) }) }),
      localPath,
    }));
    awbUploadSourceWithContext.mockImplementation(async (_ctx, _wd, relPath) => ({
      relPath,
      size: 0,
    }));
    awbExtractArchive.mockResolvedValue({ archive: '', extracted: 0, entries: [] });
    awbCreateFolder.mockResolvedValue(undefined);
  });

  it('uploads cindy-media path and rewrites to remote abs path', async () => {
    resolveCindy.mockReturnValue({
      absPath: 'C:\\Users\\marcus\\AppData\\Roaming\\KworkGlobal\\cindy-media\\blobs\\f7\\x.png',
      mimeType: 'image/png',
      hash: 'f'.repeat(64),
    });
    stat.mockResolvedValue(fileStat(7));

    const result = await stageAsClaude('awb://kwork', {
      type: 'user',
      content: [
        { type: 'text', text: '这张图片是什么内容' },
        {
          type: 'image',
          path: 'cindy-media://blobs/ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff.png',
          mimeType: 'image/png',
          originalName: 'shot.png',
        },
      ],
    });

    expect(awbUploadBytes).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
    expect(awbUploadSourceWithContext).toHaveBeenCalledTimes(1);
    expect(awbUploadSourceWithContext.mock.calls[0]![1]).toBe('awb://kwork');
    const [{ relPath, source, name }] = streamedUploads();
    expect(relPath).toBe('uploads/shot.png');
    expect(source).toMatchObject({
      localPath: 'C:\\Users\\marcus\\AppData\\Roaming\\KworkGlobal\\cindy-media\\blobs\\f7\\x.png',
      size: 7,
    });
    expect(name).toBe('shot.png');

    if (typeof result === 'string' || typeof result.content === 'string') {
      throw new Error('expected block message');
    }
    const image = (result.content as Array<{ type: string; path?: string }>).find(
      (b) => b.type === 'image',
    );
    expect(image?.path).toBe(
      `/data/operators/bob/workspaces/kwork/${relPath}`,
    );
  });

  it('keeps the worktree sub-path when rewriting attachment and @ paths', async () => {
    resolveCindy.mockReturnValue({
      absPath: 'C:\\Users\\marcus\\AppData\\Roaming\\KworkGlobal\\cindy-media\\blobs\\f7\\x.png',
      mimeType: 'image/png',
      hash: 'f'.repeat(64),
    });
    stat.mockResolvedValue(fileStat(7));

    const workdir = 'awb://kwork/.kwork-worktrees/fix-login';
    const result = await stageAsClaude(workdir, {
      type: 'user',
      content: [
        {
          type: 'image',
          path: 'cindy-media://blobs/ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff.png',
          mimeType: 'image/png',
          originalName: 'shot.png',
        },
        { type: 'mention', kind: 'file', path: 'src/app.ts', name: 'app.ts' },
      ],
    });

    // 上传仍以 worktree 会话为 workdir：awbRpcPath 在 fsBridge 内部补前缀。
    expect(awbUploadSourceWithContext.mock.calls[0]![1]).toBe(workdir);
    expect(streamedUploads()[0]!.relPath).toBe('uploads/shot.png');

    if (typeof result === 'string' || typeof result.content === 'string') {
      throw new Error('expected block message');
    }
    const blocks = result.content as Array<{ type: string; path?: string }>;
    const root = '/data/operators/bob/workspaces/kwork/.kwork-worktrees/fix-login';
    expect(blocks.find((b) => b.type === 'image')?.path).toBe(`${root}/uploads/shot.png`);
    expect(blocks.find((b) => b.type === 'mention')?.path).toBe(`${root}/src/app.ts`);
  });

  it('materializes base64 paste into workspace', async () => {
    const result = await stageAsClaude('awb://default', {
      type: 'user',
      content: [
        {
          type: 'image',
          base64: Buffer.from('clip').toString('base64'),
          mimeType: 'image/png',
          originalName: 'clipboard-1.png',
        },
      ],
    });

    expect(awbUploadBytes).toHaveBeenCalledTimes(1);
    if (typeof result === 'string' || typeof result.content === 'string') {
      throw new Error('expected block message');
    }
    const image = (result.content as Array<{ type: string; path?: string; base64?: string }>).find(
      (b) => b.type === 'image',
    );
    expect(image?.base64).toBeUndefined();
    expect(image?.path).toMatch(
      /^\/data\/operators\/bob\/workspaces\/kwork\/uploads\//,
    );
  });

  it('re-uploads cindy-media burned image even when originalPath is an uploads relative path', async () => {
    resolveCindy.mockReturnValue({
      absPath: 'C:\\Users\\marcus\\AppData\\Roaming\\KworkGlobal\\cindy-media\\blobs\\f7\\x.png',
      mimeType: 'image/png',
      hash: 'f'.repeat(64),
    });
    stat.mockResolvedValue(fileStat(6));

    const result = await stageAsClaude('awb://kwork', {
      type: 'user',
      content: [
        {
          type: 'image',
          path: 'cindy-media://blobs/ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff.png',
          mimeType: 'image/png',
          originalName: 'annotated-1.png',
          originalPath: 'uploads/shot.png',
        },
      ],
    });

    const [{ relPath, source }] = streamedUploads();
    expect(relPath).toBe('uploads/annotated-1.png');
    expect(source.size).toBe(6);
    if (typeof result === 'string' || typeof result.content === 'string') {
      throw new Error('expected block message');
    }
    const image = (result.content as Array<{ type: string; path?: string; originalPath?: string }>).find(
      (b) => b.type === 'image',
    );
    expect(image?.originalPath).toBeUndefined();
    expect(image?.path).toBe(`/data/operators/bob/workspaces/kwork/${relPath}`);
  });

  // AWB 对标上游的本地会话:图片要由桌面端内联进消息,模型这一轮就能看见画面。
  // 所以上传照做(工作区留一份),但 path 保持本机可读路径,不改写成远端路径。
  it('keeps a readable desktop image path so the send pipeline can inline it', async () => {
    stat.mockResolvedValue(fileStat(7));
    const localPath = 'C:\\Users\\marcus\\AppData\\Roaming\\Kwork\\cindy-media\\blobs\\f7\\x.png';

    const result = await stageAsClaude('awb://kwork', {
      type: 'user',
      content: [{ type: 'image', path: localPath, mimeType: 'image/png', originalName: 'shot.png' }],
    });

    expect(awbUploadSourceWithContext).toHaveBeenCalledTimes(1);
    if (typeof result === 'string' || typeof result.content === 'string') {
      throw new Error('expected block message');
    }
    const image = (result.content as Array<{ type: string; path?: string }>)[0];
    expect(image?.path).toBe(localPath);
  });

  // Codex 没有桌面端内联通道:协议里只有「本地路径让 Server 自己读」。留桌面路径
  // 就是让 Server 去读一个 Windows 路径 —— 读不到、模型看不见图,且不报错。
  it('rewrites a readable desktop image path to the workspace path for Codex', async () => {
    stat.mockResolvedValue(fileStat(7));
    const localPath = 'C:\\Users\\marcus\\AppData\\Roaming\\Kwork\\cindy-media\\blobs\\f7\\x.png';

    const result = await stageAsCodex('awb://kwork', {
      type: 'user',
      content: [
        {
          type: 'image',
          path: localPath,
          mimeType: 'image/png',
          originalName: 'shot.png',
          pathOrigin: 'desktop-host',
        },
      ],
    });

    expect(awbUploadSourceWithContext).toHaveBeenCalledTimes(1);
    if (typeof result === 'string' || typeof result.content === 'string') {
      throw new Error('expected block message');
    }
    const image = (result.content as Array<{ type: string; path?: string; pathOrigin?: string }>)[0];
    expect(image?.path).toBe('/data/operators/bob/workspaces/kwork/uploads/shot.png');
    // pathOrigin 声明「这个 path 在桌面本机」;改写成 Server 路径后必须撤掉,
    // 否则下游仍按本机路径解读它。
    expect(image?.pathOrigin).toBeUndefined();
  });

  // Linux 桌面的 userData 在 /home/<用户>/.config 下,不能被「/home/ = Server 路径」放行。
  it('stages a Linux desktop cindy-media path for Codex instead of passing it through', async () => {
    stat.mockResolvedValue(fileStat(7));
    const localPath = '/home/novicy/.config/Kwork/cindy-media/blobs/e6/e63267c9.png';

    const result = await stageAsCodex('awb://kwork', {
      type: 'user',
      content: [
        { type: 'image', path: localPath, mimeType: 'image/png', originalName: 'shot.png', pathOrigin: 'desktop-host' },
      ],
    });

    expect(awbUploadSourceWithContext).toHaveBeenCalledTimes(1);
    if (typeof result === 'string' || typeof result.content === 'string') {
      throw new Error('expected block message');
    }
    const image = (result.content as Array<{ type: string; path?: string }>)[0];
    expect(image?.path).toBe('/data/operators/bob/workspaces/kwork/uploads/shot.png');
  });

  it('promotes already-relative uploads path to remote abs without re-upload', async () => {
    const result = await stageAsClaude('awb://kwork', {
      type: 'user',
      content: [{ type: 'file', path: 'uploads/note.md', mimeType: 'text/plain' }],
    });

    expect(awbUploadBytes).not.toHaveBeenCalled();
    if (typeof result === 'string' || typeof result.content === 'string') {
      throw new Error('expected block message');
    }
    const file = (result.content as Array<{ type: string; path?: string }>)[0];
    expect(file?.path).toBe(
      '/data/operators/bob/workspaces/kwork/uploads/note.md',
    );
  });

  it('keeps non-ASCII filenames intact', async () => {
    resolveCindy.mockReturnValue({
      absPath: '/tmp/x.png',
      mimeType: 'image/png',
      hash: 'a'.repeat(64),
    });
    stat.mockResolvedValue(fileStat(7));

    await stageAsClaude('awb://kwork', {
      type: 'user',
      content: [
        {
          type: 'image',
          path: 'cindy-media://blobs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png',
          mimeType: 'image/png',
          originalName: '截图 2026.png',
        },
      ],
    });

    expect(streamedUploads()[0]!.relPath).toBe('uploads/截图 2026.png');
  });

  it('numbers around names already taken in uploads/ and within the same message', async () => {
    awbListDir.mockResolvedValue([{ name: 'shot.png', type: 'file', size: 1, mtimeMs: 0 }]);
    resolveCindy.mockReturnValue({
      absPath: '/tmp/x.png',
      mimeType: 'image/png',
      hash: 'a'.repeat(64),
    });
    stat.mockResolvedValue(fileStat(7));

    const block = {
      type: 'image' as const,
      path: 'cindy-media://blobs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png',
      mimeType: 'image/png',
      originalName: 'shot.png',
    };
    await stageAsClaude('awb://kwork', {
      type: 'user',
      content: [block, { ...block }],
    });

    // uploads/shot.png 已存在 → 两个附件各自让号,谁都不覆盖谁。
    expect(streamedUploads().map((u) => u.relPath)).toEqual([
      'uploads/shot (2).png',
      'uploads/shot (3).png',
    ]);
    // 目录只列一次。
    expect(awbListDir).toHaveBeenCalledTimes(1);
  });

  it('does not list uploads/ when the message has nothing to stage', async () => {
    await stageAsClaude('awb://kwork', {
      type: 'user',
      content: [{ type: 'text', text: '没有附件' }],
    });

    expect(awbListDir).not.toHaveBeenCalled();
  });

  it('throws when upload fails', async () => {
    resolveCindy.mockReturnValue({
      absPath: '/tmp/x.png',
      mimeType: 'image/png',
      hash: 'a'.repeat(64),
    });
    stat.mockResolvedValue(fileStat(1));
    awbUploadSourceWithContext.mockRejectedValue(new Error('network down'));

    await expect(
      stageAsClaude('awb://default', {
        type: 'user',
        content: [
          {
            type: 'image',
            path: 'cindy-media://blobs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png',
          },
        ],
      }),
    ).rejects.toThrow(/附件上传到远程工作区失败/);
  });

  it('rejects an oversized file from its stat, before reading or uploading it', async () => {
    getAwbUploadMaxBytes.mockResolvedValue(10);
    resolveCindy.mockReturnValue({
      absPath: '/tmp/big.bin',
      mimeType: 'application/octet-stream',
      hash: 'a'.repeat(64),
    });
    stat.mockResolvedValue(fileStat(11));

    await expect(
      stageAsClaude('awb://default', {
        type: 'user',
        content: [
          {
            type: 'file',
            path: 'cindy-media://blobs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.bin',
          },
        ],
      }),
    ).rejects.toThrow(/附件过大/);
    expect(readFile).not.toHaveBeenCalled();
    expect(awbUploadSourceWithContext).not.toHaveBeenCalled();
  });
});

/**
 * E1 + E2c: 文件夹附件必须把打包产物**流式**送进 transport。
 * 旧写法在 upload 前 `fs.readFile(packedArchivePath)` 把整个 zip 读回内存,
 * 大目录内存峰值随大小线性增长。这些用例断言:
 *   - 归档从不经 fs.readFile 读回内存;
 *   - 归档不走 awbUploadBytes(整包 buffer),改走 awbUploadSourceWithContext;
 *   - source.size 与 packer 报出的落盘字节数一致(Content-Length 的来源);
 *   - 上限校验用同一个值,超限在打开流之前就抛;
 *   - finally 清理照旧。
 */
describe('stageAwbLocalAttachments — folder streaming upload (E2c)', () => {
  const LOCAL_DIR = 'C:\\Users\\marcus\\Desktop\\proj';
  const ARCHIVE_PATH = 'C:\\Users\\marcus\\AppData\\Local\\Temp\\awb-folder-zip-1\\folder.zip';

  const folderMessage = () => ({
    type: 'user' as const,
    content: [{ type: 'mention' as const, kind: 'dir', path: LOCAL_DIR, name: 'proj' }],
  });

  beforeEach(() => {
    awbUploadBytes.mockReset();
    awbUploadSourceWithContext.mockReset();
    awbUploadSourceFromBufferFile.mockReset();
    captureBoundAwbFsContext.mockReset();
    awbExtractArchive.mockReset();
    awbCreateFolder.mockReset();
    awbListDir.mockReset();
    awbListDir.mockResolvedValue([]);
    getAwbClientOrThrow.mockReset();
    readFile.mockReset();
    stat.mockReset();
    packLocalFolderToZip.mockReset();
    cleanupPackedFolderArchive.mockReset();
    cleanupPackedFolderArchive.mockResolvedValue(undefined);
    getAwbUploadMaxBytes.mockReset();
    getAwbUploadMaxBytes.mockResolvedValue(100 * 1024 * 1024);

    getAwbClientOrThrow.mockReturnValue({
      rpc: vi.fn().mockResolvedValue({ path: '/data/operators/bob/workspaces/kwork' }),
    });
    // 本地路径是目录 → 走 pack → upload → extract 分支。
    stat.mockResolvedValue({ isDirectory: () => true });
    captureBoundAwbFsContext.mockReturnValue({
      client: { fsUploadStream: vi.fn() },
      generation: 1,
    });
    awbUploadSourceFromBufferFile.mockImplementation((localPath: string, size: number) => ({
      size,
      openStream: () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true }) }) }),
      localPath,
    }));
    awbUploadSourceWithContext.mockImplementation(async (_ctx, _wd, relPath) => ({
      relPath,
      size: 0,
    }));
    awbExtractArchive.mockResolvedValue({ archive: '', extracted: 0, entries: [] });
    awbCreateFolder.mockResolvedValue(undefined);
  });

  it('streams the packed archive and never reads it back into memory', async () => {
    packLocalFolderToZip.mockResolvedValue({
      archivePath: ARCHIVE_PATH,
      packedBytes: 4096,
      files: [{ localPath: `${LOCAL_DIR}\\a.txt`, zipPath: 'a.txt', size: 10 }],
      emptyDirs: [],
      totalUncompressedBytes: 10,
      archiveValidated: true,
      skipped: [],
      errors: [],
    });

    const result = await stageAsClaude('awb://kwork', folderMessage());

    // 归档字节流式送出,source.size 必须是落盘真实字节数。
    expect(awbUploadSourceWithContext).toHaveBeenCalledTimes(1);
    const [context, workdir, archiveRel, source, name] = awbUploadSourceWithContext.mock.calls[0]!;
    expect(context).toEqual({ client: expect.anything(), generation: 1 });
    expect(workdir).toBe('awb://kwork');
    expect(archiveRel).toBe('.awb-upload-tmp/proj-test.zip');
    expect(source.size).toBe(4096);
    expect(name).toBe('proj-test.zip');
    expect(awbUploadSourceFromBufferFile).toHaveBeenCalledWith(ARCHIVE_PATH, 4096);

    // 归档不再整包读回内存,也不走 buffer 上传。
    const readArchiveCalls = readFile.mock.calls.filter((c) => c[0] === ARCHIVE_PATH);
    expect(readArchiveCalls).toEqual([]);
    expect(awbUploadBytes).not.toHaveBeenCalled();

    // extract 流程不变。
    expect(awbExtractArchive).toHaveBeenCalledWith(
      'awb://kwork',
      '.awb-upload-tmp/proj-test.zip',
      { destPrefix: 'uploads/proj', deleteArchive: true },
    );
    if (typeof result === 'string' || typeof result.content === 'string') {
      throw new Error('expected block message');
    }
    const mention = (result.content as Array<{ type: string; path?: string }>)[0];
    expect(mention?.path).toBe('/data/operators/bob/workspaces/kwork/uploads/proj');
  });

  it('rejects a packed archive over the upload cap before opening the stream', async () => {
    getAwbUploadMaxBytes.mockResolvedValue(1024);
    packLocalFolderToZip.mockResolvedValue({
      archivePath: ARCHIVE_PATH,
      packedBytes: 2048,
      files: [{ localPath: `${LOCAL_DIR}\\a.bin`, zipPath: 'a.bin', size: 2048 }],
      emptyDirs: [],
      totalUncompressedBytes: 2048,
      archiveValidated: true,
      skipped: [],
      errors: [],
    });

    await expect(stageAsClaude('awb://kwork', folderMessage())).rejects.toMatchObject({
      code: 'AWB_ATTACHMENT_TOO_LARGE',
      message: expect.stringContaining('文件夹整体'),
    });

    // 超限在打开流之前就抛:既不把归档读回内存,也不开流上传。
    expect(awbUploadSourceFromBufferFile).not.toHaveBeenCalled();
    expect(awbUploadSourceWithContext).not.toHaveBeenCalled();
    expect(awbUploadBytes).not.toHaveBeenCalled();
    expect(readFile.mock.calls.filter((c) => c[0] === ARCHIVE_PATH)).toEqual([]);
    // 失败路径照旧清理临时归档(finally)。
    expect(cleanupPackedFolderArchive).toHaveBeenCalledWith(ARCHIVE_PATH);
  });

  it('cleans the temp archive when the streaming upload fails', async () => {
    packLocalFolderToZip.mockResolvedValue({
      archivePath: ARCHIVE_PATH,
      packedBytes: 512,
      files: [{ localPath: `${LOCAL_DIR}\\a.txt`, zipPath: 'a.txt', size: 10 }],
      emptyDirs: [],
      totalUncompressedBytes: 10,
      archiveValidated: true,
      skipped: [],
      errors: [],
    });
    awbUploadSourceWithContext.mockRejectedValue(new Error('stream broke'));

    // 上传失败的真实原因要报给用户,不能退成按单文件读再报 not a file。
    await expect(stageAsClaude('awb://kwork', folderMessage())).rejects.toMatchObject({
      code: 'AWB_ATTACHMENT_STAGE_FAILED',
      message: expect.stringContaining('stream broke'),
    });

    // 归档确实走了流式上传(source.size = 落盘字节数),且失败后临时归档被清掉。
    expect(awbUploadSourceWithContext).toHaveBeenCalledTimes(1);
    expect(awbUploadSourceWithContext.mock.calls[0]![3].size).toBe(512);
    expect(readFile.mock.calls.filter((c) => c[0] === ARCHIVE_PATH)).toEqual([]);
    expect(cleanupPackedFolderArchive).toHaveBeenCalledWith(ARCHIVE_PATH);
  });

  it('reports an oversized file inside the folder instead of falling back to file staging', async () => {
    packLocalFolderToZip.mockRejectedValue(
      Object.assign(new Error('file too large'), {
        code: 'FS_TOO_LARGE',
        oversized: [{ localPath: `${LOCAL_DIR}/big.bin`, size: 600 * 1024 * 1024 }],
        limit: 500 * 1024 * 1024,
      }),
    );

    const err = await stageAsClaude('awb://kwork', folderMessage()).catch((e: Error) => e);

    expect(err).toMatchObject({ code: 'AWB_ATTACHMENT_TOO_LARGE' });
    expect((err as Error).message).toContain('big.bin');
    expect((err as Error).message).not.toContain('not a file');
    expect(readFile).not.toHaveBeenCalled();
  });
});
