import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import JSZip from 'jszip';

import {
  awbTempArchiveRelPath,
  cleanupPackedFolderArchive,
  FOLDER_ZIP_PROJECT_ARTIFACT_DIR_NAMES,
  FOLDER_ZIP_PROJECT_SKIP_DIR_NAMES,
  FOLDER_ZIP_UPLOAD_SKIP_DIR_NAMES,
  packLocalFolderToZip,
  validateZipCentralDirectory,
  type PackLocalFolderOptions,
} from '../folderZip.js';

const temps: string[] = [];

type HasMaxFilesOption = 'maxFiles' extends keyof PackLocalFolderOptions ? true : false;
const packOptionsHaveNoMaxFiles: HasMaxFilesOption = false;

afterEach(async () => {
  await Promise.all(
    temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)),
  );
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'awb-folder-zip-'));
  temps.push(dir);
  return dir;
}

/** Read the packed archive (small fixtures only — tests, not production). */
async function loadZip(archivePath: string): Promise<JSZip> {
  return JSZip.loadAsync(await readFile(archivePath));
}

const PROJECT_RULES: PackLocalFolderOptions = {
  skipDirNames: FOLDER_ZIP_PROJECT_SKIP_DIR_NAMES,
  artifactDirNames: FOLDER_ZIP_PROJECT_ARTIFACT_DIR_NAMES,
};

describe('packLocalFolderToZip', () => {
  it('packs nested files with root-relative zip paths and skips node_modules', async () => {
    const root = await makeTempDir();
    await mkdir(path.join(root, 'src'), { recursive: true });
    await mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    await mkdir(path.join(root, 'empty-dir'), { recursive: true });
    await writeFile(path.join(root, 'README.md'), '# hi\n', 'utf8');
    await writeFile(path.join(root, 'src', 'main.ts'), 'export {}\n', 'utf8');
    await writeFile(path.join(root, 'node_modules', 'pkg', 'index.js'), 'module.exports={}\n', 'utf8');

    const packed = await packLocalFolderToZip(root, {
      skipDirNames: FOLDER_ZIP_UPLOAD_SKIP_DIR_NAMES,
    });
    temps.push(path.dirname(packed.archivePath));
    expect(packed.files.map((f) => f.zipPath).sort()).toEqual(['README.md', 'src/main.ts']);
    expect(packed.emptyDirs).toContain('empty-dir');
    expect(packed.skipped.some((s) => s.reason.includes('node_modules'))).toBe(true);
    expect(packed.packedBytes).toBeGreaterThan(0);

    const zip = await loadZip(packed.archivePath);
    const names = Object.keys(zip.files).filter((n) => !zip.files[n]?.dir).sort();
    expect(names).toEqual(['README.md', 'src/main.ts']);
    expect(await zip.file('src/main.ts')?.async('string')).toBe('export {}\n');
  });

  it('file-browser skip keeps dist/build; project skip drops them', async () => {
    const root = await makeTempDir();
    await mkdir(path.join(root, 'dist'), { recursive: true });
    await mkdir(path.join(root, 'src'), { recursive: true });
    await writeFile(path.join(root, 'dist', 'app.js'), 'console.log(1)\n', 'utf8');
    await writeFile(path.join(root, 'src', 'index.ts'), 'export {}\n', 'utf8');

    const uploadPacked = await packLocalFolderToZip(root, {
      skipDirNames: FOLDER_ZIP_UPLOAD_SKIP_DIR_NAMES,
    });
    temps.push(path.dirname(uploadPacked.archivePath));
    expect(uploadPacked.files.map((f) => f.zipPath).sort()).toEqual([
      'dist/app.js',
      'src/index.ts',
    ]);

    const projectPacked = await packLocalFolderToZip(root, PROJECT_RULES);
    temps.push(path.dirname(projectPacked.archivePath));
    expect(projectPacked.files.map((f) => f.zipPath).sort()).toEqual(['src/index.ts']);
    expect(projectPacked.skippedDirs).toEqual(['dist']);
  });

  it('non-git project: artifact names are skipped at any depth and listed in skippedDirs', async () => {
    const root = await makeTempDir();
    await mkdir(path.join(root, 'packages', 'a', 'build'), { recursive: true });
    await mkdir(path.join(root, 'packages', 'a', 'node_modules', 'x'), { recursive: true });
    await writeFile(path.join(root, 'packages', 'a', 'build', 'out.js'), '1', 'utf8');
    await writeFile(path.join(root, 'packages', 'a', 'node_modules', 'x', 'i.js'), '1', 'utf8');
    await writeFile(path.join(root, 'packages', 'a', 'index.ts'), 'export {}\n', 'utf8');

    const packed = await packLocalFolderToZip(root, PROJECT_RULES);
    temps.push(path.dirname(packed.archivePath));
    expect(packed.files.map((f) => f.zipPath)).toEqual(['packages/a/index.ts']);
    expect([...packed.skippedDirs].sort()).toEqual(['packages/a/build', 'packages/a/node_modules']);
  });

  it('git project: artifact dirs are uploaded unless .gitignore (any level, with negation) ignores them', async () => {
    const root = await makeTempDir();
    await mkdir(path.join(root, '.git', 'info'), { recursive: true });
    await writeFile(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    await writeFile(path.join(root, '.git', 'info', 'exclude'), 'coverage/\n', 'utf8');
    await writeFile(path.join(root, '.gitignore'), 'dist/\nout\n', 'utf8');
    for (const d of ['tools/build', 'dist', 'coverage', 'web/out', 'web/dist', 'web/node_modules/x']) {
      await mkdir(path.join(root, d), { recursive: true });
      await writeFile(path.join(root, d, 'f.txt'), d, 'utf8');
    }
    // 子目录的 .gitignore 用 `!dist/` 把根上忽略的 dist 放回来，和 git 一样以更深的为准。
    await writeFile(path.join(root, 'web', '.gitignore'), '!dist/\n', 'utf8');

    const packed = await packLocalFolderToZip(root, PROJECT_RULES);
    temps.push(path.dirname(packed.archivePath));
    const files = packed.files.map((f) => f.zipPath);
    expect(files).toContain('tools/build/f.txt');
    expect(files).toContain('web/dist/f.txt');
    expect(files).not.toContain('dist/f.txt');
    expect(files).not.toContain('coverage/f.txt');
    expect(files).not.toContain('web/out/f.txt');
    // node_modules 不看 .gitignore，任何层级都跳。
    expect(files).not.toContain('web/node_modules/x/f.txt');
    expect([...packed.skippedDirs].sort()).toEqual(['coverage', 'dist', 'web/node_modules', 'web/out']);
  });

  it('a .git file (worktree / submodule) also turns on .gitignore rules', async () => {
    const root = await makeTempDir();
    await writeFile(path.join(root, '.git'), 'gitdir: ../elsewhere/.git\n', 'utf8');
    await mkdir(path.join(root, 'build'), { recursive: true });
    await writeFile(path.join(root, 'build', 'icon.ico'), 'ico', 'utf8');

    const packed = await packLocalFolderToZip(root, PROJECT_RULES);
    temps.push(path.dirname(packed.archivePath));
    expect(packed.files.map((f) => f.zipPath).sort()).toEqual(['.git', 'build/icon.ico']);
    expect(packed.skippedDirs).toEqual([]);
  });

  it('project import keeps .git including index; file-browser upload same', async () => {
    const root = await makeTempDir();
    await mkdir(path.join(root, '.git', 'objects', 'pack'), { recursive: true });
    await mkdir(path.join(root, '.git', 'logs', 'refs', 'heads'), { recursive: true });
    await mkdir(path.join(root, '.git', 'hooks'), { recursive: true });
    await mkdir(path.join(root, 'src'), { recursive: true });
    await writeFile(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    await writeFile(
      path.join(root, '.git', 'objects', 'pack', 'pack-abc.pack'),
      'PACK',
      'utf8',
    );
    // 可丢弃项: reflog / hooks / 临时 HEAD 文件。index 必须随仓库上传。
    await writeFile(path.join(root, '.git', 'logs', 'refs', 'heads', 'main'), 'log', 'utf8');
    await writeFile(path.join(root, '.git', 'hooks', 'pre-commit.sample'), 'x', 'utf8');
    await writeFile(path.join(root, '.git', 'index'), 'idx', 'utf8');
    await writeFile(path.join(root, '.git', 'ORIG_HEAD'), 'abc', 'utf8');
    await writeFile(path.join(root, 'src', 'index.ts'), 'export {}\n', 'utf8');

    const expectedGitFiles = [
      '.git/HEAD',
      '.git/index',
      '.git/objects/pack/pack-abc.pack',
      'src/index.ts',
    ];

    // 项目上传: .git 保留 HEAD/objects/index, 跳过 reflog/hooks/临时 HEAD。
    const projectPacked = await packLocalFolderToZip(root, {
      skipDirNames: FOLDER_ZIP_PROJECT_SKIP_DIR_NAMES,
    });
    temps.push(path.dirname(projectPacked.archivePath));
    expect(projectPacked.files.map((f) => f.zipPath).sort()).toEqual(expectedGitFiles);
    expect(projectPacked.skipped.some((s) => s.reason.includes('.git entry'))).toBe(true);
    expect(projectPacked.skipped.some((s) => s.localPath.endsWith(`${path.sep}index`))).toBe(
      false,
    );

    // 文件浏览器单文件夹上传同样保留 .git/index(与项目导入同一语义)。
    const uploadPacked = await packLocalFolderToZip(root, {
      skipDirNames: FOLDER_ZIP_UPLOAD_SKIP_DIR_NAMES,
    });
    temps.push(path.dirname(uploadPacked.archivePath));
    expect(uploadPacked.files.map((f) => f.zipPath).sort()).toEqual(expectedGitFiles);
    expect(uploadPacked.skipped.some((s) => s.reason.includes('.git entry'))).toBe(true);
    expect(uploadPacked.skipped.some((s) => s.localPath.endsWith(`${path.sep}index`))).toBe(
      false,
    );
  });

  it('reports empty when folder only contains skipped trees (no silent content)', async () => {
    const root = await makeTempDir();
    await mkdir(path.join(root, 'node_modules', 'x'), { recursive: true });
    await writeFile(path.join(root, 'node_modules', 'x', 'a.js'), '1', 'utf8');

    const packed = await packLocalFolderToZip(root, {
      skipDirNames: FOLDER_ZIP_UPLOAD_SKIP_DIR_NAMES,
    });
    expect(packed.files).toEqual([]);
    expect(packed.emptyDirs).toEqual([]);
    expect(packed.skipped.length).toBeGreaterThan(0);
    // Empty pack writes no archive: nothing to clean up.
    expect(packed.archivePath).toBe('');
  });

  it('packs more than the former 5000-file default without truncation', async () => {
    const root = await makeTempDir();
    const fileCount = 5001;
    await Promise.all(
      Array.from({ length: fileCount }, (_, index) =>
        writeFile(path.join(root, `file-${index.toString().padStart(4, '0')}.txt`), ''),
      ),
    );

    expect(packOptionsHaveNoMaxFiles).toBe(false);
    const packed = await packLocalFolderToZip(root);
    temps.push(path.dirname(packed.archivePath));

    expect(packed.files).toHaveLength(fileCount);
    expect(packed.errors).toEqual([]);
    const zip = await loadZip(packed.archivePath);
    expect(Object.values(zip.files).filter((entry) => !entry.dir)).toHaveLength(fileCount);
    // 5001 个文件的真实读写打包:全量单测并发时 5s 默认超时不够。
  }, 30_000);

  it('rejects when packed zip would exceed maxZipBytes', async () => {
    const root = await makeTempDir();
    await writeFile(path.join(root, 'big.bin'), Buffer.alloc(64 * 1024, 7));
    // threads 池里别的用例与本用例同 pid,只看本次打包新建的临时目录。
    const zipDirs = async () =>
      (await readdir(os.tmpdir())).filter((d) => d.startsWith(`awb-folder-zip-${process.pid}-`));
    const before = new Set(await zipDirs());
    const err = await packLocalFolderToZip(root, { maxZipBytes: 32 }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'FS_TOO_LARGE', limit: 32, oversized: [] });
    expect((err as { packedBytes: number }).packedBytes).toBeGreaterThan(32);
    // 失败出口已清理: 本次打包的临时目录无残留。
    expect((await zipDirs()).filter((d) => !before.has(d))).toHaveLength(0);
  });

  // An oversize file must abort the pack, not get dropped: a tree that packs
  // "successfully" minus a few files lands on the Server looking complete.
  it('rejects the whole pack when a single file exceeds maxFileBytes', async () => {
    const root = await makeTempDir();
    await mkdir(path.join(root, 'src'), { recursive: true });
    await writeFile(path.join(root, 'src', 'small.ts'), 'export {}\n', 'utf8');
    await writeFile(path.join(root, 'big.bin'), Buffer.alloc(4096, 1));

    const err = await packLocalFolderToZip(root, {
      maxFileBytes: 1024,
      maxZipBytes: 10 * 1024 * 1024,
    }).catch((e: unknown) => e);

    expect(err).toMatchObject({ code: 'FS_TOO_LARGE', limit: 1024 });
    expect((err as { oversized: Array<{ localPath: string; size: number }> }).oversized).toEqual([
      { localPath: path.join(root, 'big.bin'), size: 4096 },
    ]);
  });

  it('keeps packing when every file is within maxFileBytes', async () => {
    const root = await makeTempDir();
    await writeFile(path.join(root, 'a.txt'), 'a'.repeat(100), 'utf8');
    await writeFile(path.join(root, 'b.txt'), 'b'.repeat(100), 'utf8');

    const packed = await packLocalFolderToZip(root, { maxFileBytes: 1024 });
    temps.push(path.dirname(packed.archivePath));
    expect(packed.files.map((f) => f.zipPath).sort()).toEqual(['a.txt', 'b.txt']);
    expect(packed.errors).toEqual([]);
    expect(packed.archiveValidated).toBe(true);
    await cleanupPackedFolderArchive(packed.archivePath);
  });
});

describe('awbTempArchiveRelPath', () => {
  it('keeps path under .awb-upload-tmp and ends with .zip', () => {
    const rel = awbTempArchiveRelPath('My Project');
    expect(rel.startsWith('.awb-upload-tmp/')).toBe(true);
    expect(rel.endsWith('.zip')).toBe(true);
    expect(rel.includes('..')).toBe(false);
  });
});

describe('validateZipCentralDirectory', () => {
  it('rejects a CD whose summed uncompressed size does not match the walk', async () => {
    const root = await makeTempDir();
    await writeFile(path.join(root, 'a.txt'), 'hello world\n', 'utf8');
    const packed = await packLocalFolderToZip(root, {
      skipDirNames: FOLDER_ZIP_UPLOAD_SKIP_DIR_NAMES,
    });
    temps.push(path.dirname(packed.archivePath));

    // 条目数对、未压缩尺寸对 → 通过。
    expect(
      await validateZipCentralDirectory(
        packed.archivePath,
        packed.files.length + packed.emptyDirs.length,
        packed.totalUncompressedBytes,
      ),
    ).toBe(true);

    // 条目数仍对，但声明的未压缩总量对不上（模拟 CD 区域被截断/丢字节）→ 必须拒。
    expect(
      await validateZipCentralDirectory(
        packed.archivePath,
        packed.files.length + packed.emptyDirs.length,
        packed.totalUncompressedBytes + 1,
      ),
    ).toBe(false);
  });
});
