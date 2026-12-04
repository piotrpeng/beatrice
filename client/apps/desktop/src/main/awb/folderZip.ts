/**
 * Pack a local directory into a zip archive on disk for AWB folder upload.
 *
 * Streaming pipeline (E1): each file is appended to `archiver` as a read
 * stream — one entry in flight at a time — while the output WriteStream
 * counts packed bytes. No whole-file read and no whole-archive buffer ever
 * live on the main-process heap. The archive lands in a per-run temp
 * directory (pid + uuid names, so concurrent packs never collide), gets its
 * central directory validated (entry count + total uncompressed size
 * cross-checked against the walk), and only then is handed to the caller for
 * upload. The temp file is cleaned on every exit path (success / failure /
 * oversize abort) via cleanupPackedFolderArchive.
 *
 * Zip entry paths are relative to the directory root (no top-level basename),
 * so the server can nest them under destPrefix = destDir/<folderName>.
 *
 * Walk uses fs.stat (not only Dirent.isFile/isDirectory) so Windows reparse
 * points / OneDrive placeholders / junctions still get classified correctly.
 */

import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import archiver from 'archiver';
import ignoreLib, { type Ignore } from 'ignore';
import type { Dirent } from 'node:fs';

import { getAwbUploadMaxBytes } from './fsBridge.js';
import { createLogger } from '../logger.js';

const log = createLogger('awb-folder-zip');

/**
 * Fixed read chunk for validating the finished archive. Validation only reads
 * the zip's EOCD/central-directory region (46 bytes + name per entry), so
 * validation memory is bounded by this constant regardless of archive size.
 */
const ARCHIVE_VALIDATION_CHUNK_BYTES = 1024 * 1024;

/** EOCD signature "PK\x05\x06". */
const EOCD_SIG = 0x06054b50;
/** Zip64 EOCD locator signature "PK\x06\x07". */
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50;
/** Zip64 EOCD record signature "PK\x06\x06". */
const ZIP64_EOCD_SIG = 0x06064b50;
/** Central directory file header signature "PK\x01\x02". */
const CDH_SIG = 0x02014b50;
/** Central directory header fixed part size (through the extra/comment length fields). */
const CDH_FIXED = 46;

/**
 * 导入项目时任何层级都跳过的目录：依赖和缓存，绝不会是源码。
 *
 * `.git` 不在这里：导入的项目保留 git 历史，Server 上的工作区才是真 git 仓库，
 * 分支 / worktree 隔离（worktree_detect / create）才能用。代价是包更大。
 */
export const FOLDER_ZIP_PROJECT_SKIP_DIR_NAMES = new Set([
  'node_modules',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
]);

/**
 * 导入项目时「看名字像产物」的目录。同名目录也可能装着源码（electron-builder 的
 * `build/` 资源、Go 布局的 `build/`），所以根目录有 `.git` 时按 `.gitignore`
 * 判：被忽略才跳；不是 git 项目时按名字跳。
 */
export const FOLDER_ZIP_PROJECT_ARTIFACT_DIR_NAMES = new Set([
  'build',
  'dist',
  'out',
  'target',
  'venv',
  '.venv',
  'coverage',
  '.cache',
  '.next',
  '.turbo',
  '.vite',
]);

/**
 * Conservative defaults for file-browser "upload folder" / attachment staging.
 * `.git` is intentionally kept (same rationale as project import: the uploaded
 * tree stays a real git repo on the Server so branch/worktree isolation works);
 * `node_modules` is dropped to keep uploads reasonable.
 */
export const FOLDER_ZIP_UPLOAD_SKIP_DIR_NAMES = new Set(['node_modules']);

/**
 * 团队共享文件夹（和从本机导入技能）的跳过目录：在导入项目那份之上再跳 `.git`。
 * 共享文件夹是给所有人看的网盘，不是 git 仓库，`.git` 传上去只是一堆对象文件。
 */
export const FOLDER_ZIP_SHARED_SKIP_DIR_NAMES = new Set([...FOLDER_ZIP_PROJECT_SKIP_DIR_NAMES, '.git']);

export const FOLDER_ZIP_SKIP_FILE_NAMES = new Set(['.DS_Store', 'Thumbs.db']);

/**
 * `.git` 内部可丢弃项(仅对 `.git` 一级子目录/文件生效):上传时跳过。
 * 必须保留 HEAD/config/refs/objects/packed-refs/index，否则服务端工作区不是可用 checkout。
 * reflog(logs)只影响误删恢复, hooks 不该随项目上传, 各种 *_HEAD 是本地临时状态。
 */
export const GIT_INTERNAL_SKIP_DIR_NAMES = new Set(['logs', 'hooks', 'worktrees']);
export const GIT_INTERNAL_SKIP_FILE_NAMES = new Set([
  'COMMIT_EDITMSG',
  'ORIG_HEAD',
  'MERGE_HEAD',
  'FETCH_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'BISECT_LOG',
  'description',
]);

/** A local file that exceeds the upload cap. */
export type OversizeEntry = { localPath: string; size: number };

/**
 * Thrown when packing hits a file (or produces an archive) over the upload cap.
 * Oversize input aborts the whole pack: a partially-packed tree would land on
 * the Server looking complete while silently missing files.
 */
export type FolderZipTooLargeError = Error & {
  code: 'FS_TOO_LARGE';
  /** Files over the per-file cap; empty when the packed archive itself is too big. */
  oversized: OversizeEntry[];
  limit: number;
  /** Packed archive size; set when the zip itself (not a single file) exceeded the cap. */
  packedBytes?: number;
};

export function createOversizeError(
  oversized: OversizeEntry[],
  limit: number,
): FolderZipTooLargeError {
  const names = oversized.map((o) => `${o.localPath} (${o.size} bytes)`).join(', ');
  return Object.assign(new Error(`file too large (max ${limit} bytes): ${names}`), {
    code: 'FS_TOO_LARGE' as const,
    oversized,
    limit,
  });
}

function createPackedTooLargeError(packedBytes: number, limit: number): FolderZipTooLargeError {
  return Object.assign(
    new Error(
      `packed folder too large (${packedBytes} > ${limit} bytes); ` +
        `exclude node_modules/build or upload fewer files`,
    ),
    {
      code: 'FS_TOO_LARGE' as const,
      oversized: [] as OversizeEntry[],
      limit,
      packedBytes,
    },
  );
}

export function isFolderZipTooLargeError(err: unknown): err is FolderZipTooLargeError {
  return (
    err instanceof Error &&
    (err as { code?: unknown }).code === 'FS_TOO_LARGE' &&
    Array.isArray((err as { oversized?: unknown }).oversized)
  );
}

/** True when relBase is inside the `.git` directory (including `.git` itself). */
function isInsideGitDir(relBase: string): boolean {
  return relBase === '.git' || relBase.startsWith('.git/');
}

export type FolderZipEntry = {
  localPath: string;
  /** Path inside the zip (posix, relative to folder root). */
  zipPath: string;
  size: number;
};

export type FolderZipResult = {
  /**
   * Absolute path of the packed archive on disk; '' when nothing needed packing
   * (empty folder / everything skipped → callers just mkdir on the Server).
   * Callers must clean a non-empty path up with cleanupPackedFolderArchive on
   * every exit path.
   */
  archivePath: string;
  /** Size of the packed archive in bytes (same as the file on disk). */
  packedBytes: number;
  /** Files included in the zip (empty dirs are also materialised as zip dirs). */
  files: FolderZipEntry[];
  emptyDirs: string[];
  totalUncompressedBytes: number;
  /**
   * True once the finished archive's central directory has been validated
   * against the walk (entry count + uncompressed sizes). Callers must only
   * upload a validated archive — that is what keeps a failed pack from
   * landing a partial tree on the Server.
   */
  archiveValidated: boolean;
  /** Entries seen but skipped by name filters (for diagnostics / UI). */
  skipped: Array<{ localPath: string; reason: string }>;
  /** 按目录规则整个跳过的目录（相对根的 posix 路径），给完成提示用；不含 `.git` 内部项。 */
  skippedDirs: string[];
  errors: Array<{ localPath: string; message: string }>;
};

export type PackLocalFolderOptions = {
  /** Soft cap on each individual file (default AWB upload max). */
  maxFileBytes?: number;
  /** Soft cap on resulting zip size (default AWB upload max). */
  maxZipBytes?: number;
  /**
   * Directory basenames to skip.
   * Default: project-import set. File-browser should pass FOLDER_ZIP_UPLOAD_SKIP_DIR_NAMES.
   */
  skipDirNames?: Set<string>;
  /** 产物目录名：根目录是 git 项目时被 `.gitignore` 忽略才跳，否则按名字跳。默认空。 */
  artifactDirNames?: Set<string>;
  skipFileNames?: Set<string>;
};

export type WalkOutputs = {
  files: FolderZipEntry[];
  emptyDirs: string[];
  skipped: Array<{ localPath: string; reason: string }>;
  skippedDirs: string[];
  errors: Array<{ localPath: string; message: string }>;
};

type WalkRules = {
  maxFileBytes: number;
  skipDirNames: Set<string>;
  artifactDirNames: Set<string>;
  skipFileNames: Set<string>;
  /** 根目录有 `.git` 时为 true：产物目录改按 `.gitignore` 判。 */
  gitMode: boolean;
};

/** 一份 `.gitignore`（或 `.git/info/exclude`）及其所在目录（相对根，根为 ''）。 */
type GitIgnoreLayer = { base: string; ig: Ignore };

/** 从根到最深逐层判，后面的层（更深的 `.gitignore`）覆盖前面的结论，和 git 一致。 */
function isGitIgnoredDir(rel: string, layers: GitIgnoreLayer[]): boolean {
  let ignored = false;
  for (const { base, ig } of layers) {
    const r = ig.test(`${base ? rel.slice(base.length + 1) : rel}/`);
    if (r.ignored) ignored = true;
    else if (r.unignored) ignored = false;
  }
  return ignored;
}

async function readIgnoreLayer(file: string, base: string): Promise<GitIgnoreLayer | null> {
  const raw = await fs.readFile(file, 'utf8').catch(() => null);
  return raw === null ? null : { base, ig: ignoreLib().add(raw) };
}

async function walkForZip(
  dirAbs: string,
  relBase: string,
  out: WalkOutputs,
  rules: WalkRules,
  parentLayers: GitIgnoreLayer[],
): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(dirAbs, { withFileTypes: true });
  } catch (err) {
    out.errors.push({
      localPath: dirAbs,
      message: err instanceof Error ? err.message : String(err),
    });
    return;
  }

  if (entries.length === 0) {
    if (relBase) out.emptyDirs.push(relBase);
    return;
  }

  let layers = parentLayers;
  if (rules.gitMode && !isInsideGitDir(relBase) && entries.some((e) => e.name === '.gitignore')) {
    const layer = await readIgnoreLayer(path.join(dirAbs, '.gitignore'), relBase);
    if (layer) layers = [...parentLayers, layer];
  }

  let keptChild = false;
  for (const ent of entries) {
    const childAbs = path.join(dirAbs, ent.name);
    const childRel = relBase ? `${relBase}/${ent.name}` : ent.name;

    // Prefer Dirent fast-path, but fall back to stat — Windows cloud placeholders /
    // reparse points often report isFile()===false && isDirectory()===false.
    let isDir = ent.isDirectory();
    let isFile = ent.isFile();
    if (!isDir && !isFile) {
      try {
        const st = await fs.stat(childAbs);
        isDir = st.isDirectory();
        isFile = st.isFile();
      } catch (err) {
        out.errors.push({
          localPath: childAbs,
          message: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
    }

    if (isDir) {
      const skipDir =
        rules.skipDirNames.has(ent.name) ||
        (rules.artifactDirNames.has(ent.name) &&
          (!rules.gitMode || isGitIgnoredDir(childRel, layers)));
      if (skipDir) {
        out.skipped.push({ localPath: childAbs, reason: `skipped directory: ${ent.name}` });
        out.skippedDirs.push(childRel);
        continue;
      }
      // `.git` 内部可丢弃项(仅一级): reflog/hooks/worktrees 等。
      if (isInsideGitDir(relBase) && GIT_INTERNAL_SKIP_DIR_NAMES.has(ent.name)) {
        out.skipped.push({ localPath: childAbs, reason: `skipped .git entry: ${ent.name}` });
        continue;
      }
      const beforeFiles = out.files.length;
      const beforeEmpty = out.emptyDirs.length;
      await walkForZip(childAbs, childRel, out, rules, layers);
      if (out.files.length > beforeFiles || out.emptyDirs.length > beforeEmpty) {
        keptChild = true;
      }
      continue;
    }

    if (!isFile) {
      out.skipped.push({ localPath: childAbs, reason: 'not a regular file' });
      continue;
    }
    if (rules.skipFileNames.has(ent.name)) {
      out.skipped.push({ localPath: childAbs, reason: `skipped file: ${ent.name}` });
      continue;
    }
    // `.git` 内部可丢弃文件(仅一级): 各种 *_HEAD 临时文件。index 必须保留。
    if (isInsideGitDir(relBase) && GIT_INTERNAL_SKIP_FILE_NAMES.has(ent.name)) {
      out.skipped.push({ localPath: childAbs, reason: `skipped .git entry: ${ent.name}` });
      continue;
    }

    // Only the stat is guarded — the oversize throw below must propagate, not
    // get swallowed into `errors` (that was the silent-drop bug).
    let st;
    try {
      st = await fs.stat(childAbs);
    } catch (err) {
      out.errors.push({
        localPath: childAbs,
        message: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (!st.isFile()) {
      out.skipped.push({ localPath: childAbs, reason: 'stat is not a regular file' });
      continue;
    }
    if (st.size > rules.maxFileBytes) {
      throw createOversizeError([{ localPath: childAbs, size: st.size }], rules.maxFileBytes);
    }
    out.files.push({ localPath: childAbs, zipPath: childRel, size: st.size });
    keptChild = true;
  }

  // Directory only had skippable / unreadable children → preserve as empty on server
  // only when it is not the walk root (relBase empty = folder root itself).
  if (!keptChild && relBase) {
    out.emptyDirs.push(relBase);
  }
}

/** Parsed EOCD values the validator needs (uint32 fields; zip64-resolved). */
type ZipEocd = {
  entryCount: number;
  cdSize: number;
  cdOffset: number;
  /** File offset just past the EOCD/zip64 trailer (upper bound for the CD region). */
  cdEndBound: number;
};

/**
 * Locate the EOCD by scanning the archive tail backwards for its signature
 * (EOCD is 22 bytes + up to 64KiB comment). Returns null when absent.
 */
async function findEocd(
  fh: fsSync.promises.FileHandle,
  fileSize: number,
): Promise<{ abs: number; buf: Buffer; off: number } | null> {
  if (fileSize < 22) return null;
  const tailStart = Math.max(0, fileSize - (22 + 65535));
  const tail = Buffer.alloc(fileSize - tailStart);
  await fh.read(tail, 0, tail.length, tailStart);
  for (let i = tail.length - 22; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) === EOCD_SIG) {
      return { abs: tailStart + i, buf: tail, off: i };
    }
  }
  return null;
}

/**
 * Read EOCD values, resolving the zip64 EOCD record when the classic fields
 * are saturated (0xFFFF counts / 0xFFFFFFFF offsets). Only reads the tail
 * region; never the compressed data.
 */
async function readEocd(
  fh: fsSync.promises.FileHandle,
  fileSize: number,
): Promise<ZipEocd | null> {
  const eocd = await findEocd(fh, fileSize);
  if (!eocd) return null;
  const { abs, buf, off } = eocd;

  const count16 = buf.readUInt16LE(off + 10);
  let cdSize = buf.readUInt32LE(off + 12);
  let cdOffset = buf.readUInt32LE(off + 16);
  let cdEndBound = abs;

  const zip64Needed =
    count16 === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff;
  if (zip64Needed) {
    // Zip64 EOCD locator sits 20 bytes before the EOCD.
    const locOff = off - 20;
    if (locOff < 0 || buf.readUInt32LE(locOff) !== ZIP64_EOCD_LOCATOR_SIG) return null;
    const zip64EocdAbs = Number(buf.readBigUInt64LE(locOff + 8));
    if (zip64EocdAbs < 0 || zip64EocdAbs + 56 > fileSize) return null;
    const rec = Buffer.alloc(56);
    await fh.read(rec, 0, 56, zip64EocdAbs);
    if (rec.readUInt32LE(0) !== ZIP64_EOCD_SIG) return null;
    const count64 = Number(rec.readBigUInt64LE(32));
    const cdSize64 = Number(rec.readBigUInt64LE(40));
    const cdOffset64 = Number(rec.readBigUInt64LE(48));
    if (count64 > Number.MAX_SAFE_INTEGER || cdSize64 > Number.MAX_SAFE_INTEGER) return null;
    cdSize = cdSize64;
    cdOffset = cdOffset64;
    // Entry count: prefer the real value; classic EOCD field may be truncated.
    if (count16 === 0xffff) {
      return { entryCount: count64, cdSize, cdOffset, cdEndBound };
    }
    cdEndBound = Math.min(cdEndBound, zip64EocdAbs);
  }

  return { entryCount: count16, cdSize, cdOffset, cdEndBound };
}

/**
 * Validate the finished archive's central directory against the walk: stream
 * the CD region in fixed chunks, count entries, sum uncompressed sizes.
 * Returns false on any structural problem (missing EOCD, bad signature,
 * truncated CD, count/size mismatch) — callers treat that as a failed pack
 * and never upload.
 *
 * Exported for the negative-path test: a CD whose entry count still matches but
 * whose summed uncompressed size does not must be rejected.
 */
export async function validateZipCentralDirectory(
  archivePath: string,
  expectedTotalEntries: number,
  expectedTotalUncompressedBytes: number,
): Promise<boolean> {
  let fh: fsSync.promises.FileHandle | null = null;
  try {
    fh = await fsSync.promises.open(archivePath, 'r');
  } catch {
    return false;
  }
  try {
    const fileSize = (await fh.stat()).size;
    const eocd = await readEocd(fh, fileSize);
    if (!eocd) return false;
    const { entryCount, cdSize, cdOffset, cdEndBound } = eocd;
    if (entryCount !== expectedTotalEntries) return false;
    const cdEnd = cdOffset + cdSize;
    if (cdOffset < 0 || cdEnd > cdEndBound || cdEnd > fileSize) return false;

    // Stream the CD in fixed chunks; keep unparsed tail bytes as carry so
    // headers split across chunk boundaries still parse.
    let carry = Buffer.alloc(0);
    let readPos = cdOffset;
    let entries = 0;
    let totalUncompressed = 0;
    for (;;) {
      const want = Math.min(ARCHIVE_VALIDATION_CHUNK_BYTES, cdEnd - readPos);
      if (want > 0) {
        const tmp = Buffer.alloc(want);
        await fh.read(tmp, 0, want, readPos);
        readPos += want;
        carry = carry.length === 0 ? tmp : Buffer.concat([carry, tmp]);
      }
      let off = 0;
      for (;;) {
        if (carry.length - off < CDH_FIXED) break;
        if (carry.readUInt32LE(off) !== CDH_SIG) return false;
        const compressedSize = carry.readUInt32LE(off + 20);
        const uncompressedSize = carry.readUInt32LE(off + 24);
        const nameLen = carry.readUInt16LE(off + 28);
        const extraLen = carry.readUInt16LE(off + 30);
        const commentLen = carry.readUInt16LE(off + 32);
        const headerSize = CDH_FIXED + nameLen + extraLen + commentLen;
        if (carry.length - off < headerSize) break;
        // zip64 extras per-entry (0xFFFFFFFF sizes) are never produced by our
        // packer (per-file cap ≪ 4GiB) — fail closed instead of misparsing.
        if (uncompressedSize === 0xffffffff || compressedSize === 0xffffffff) return false;
        entries += 1;
        totalUncompressed += uncompressedSize;
        off += headerSize;
      }
      carry = carry.subarray(off);
      if (carry.length > ARCHIVE_VALIDATION_CHUNK_BYTES) return false;
      if (want === 0) {
        // No more CD bytes to load: everything must have parsed, and the
        // summed uncompressed size must match the walk (a truncated/partial
        // CD region can keep the entry count right but lose bytes).
        return (
          carry.length === 0 &&
          entries === expectedTotalEntries &&
          totalUncompressed === expectedTotalUncompressedBytes
        );
      }
    }
  } catch {
    return false;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

/** Per-run temp directory name: pid + uuid so concurrent packs never collide. */
function createArchiveTempDir(): string {
  return path.join(os.tmpdir(), `awb-folder-zip-${process.pid}-${randomUUID()}`);
}

function createArchiveTempFileName(): string {
  return `folder-${Date.now().toString(36)}-${randomUUID()}.zip`;
}

/**
 * Delete a packed temp archive (and its per-run temp directory). Best-effort
 * and idempotent: callers put this in `finally` on every exit path and never
 * need to check existence first. Missing file is success. Empty/absent path
 * (empty pack) is a no-op.
 */
export async function cleanupPackedFolderArchive(
  archivePath: string | null | undefined,
): Promise<void> {
  if (!archivePath) return;
  await fs.rm(path.dirname(archivePath), { recursive: true, force: true }).catch(
    () => undefined,
  );
}

/**
 * Walk + DEFLATE-pack a local folder into a temp archive on disk. Entries are
 * relative to the folder root. Every file streams into archiver one at a
 * time; the finished archive is validated (central directory cross-checked
 * against the walk) before being returned — `archiveValidated: true` means
 * the zip on disk is complete and matches the walk.
 */
/**
 * 按打包规则列出本机文件夹里要传的文件（不打包）：跳过的目录、`.gitignore` 判产物、`.git` 内部可丢弃项
 * 都和 zip 一致。单个文件超过 `maxFileBytes` 时抛 FolderZipTooLargeError。
 */
export async function listLocalFolderFiles(
  localDir: string,
  options: { maxFileBytes: number; skipDirNames: Set<string>; artifactDirNames: Set<string>; skipFileNames?: Set<string> },
): Promise<WalkOutputs> {
  const rules: WalkRules = {
    maxFileBytes: options.maxFileBytes,
    skipDirNames: options.skipDirNames,
    artifactDirNames: options.artifactDirNames,
    skipFileNames: options.skipFileNames ?? FOLDER_ZIP_SKIP_FILE_NAMES,
    // `.git` 可以是目录，也可以是 worktree / submodule 里指向别处的文件。
    gitMode: await fs.stat(path.join(localDir, '.git')).then(() => true, () => false),
  };
  const rootLayers: GitIgnoreLayer[] = [];
  if (rules.gitMode) {
    const exclude = await readIgnoreLayer(path.join(localDir, '.git', 'info', 'exclude'), '');
    if (exclude) rootLayers.push(exclude);
  }
  const out: WalkOutputs = { files: [], emptyDirs: [], skipped: [], skippedDirs: [], errors: [] };
  await walkForZip(localDir, '', out, rules, rootLayers);
  return out;
}

export async function packLocalFolderToZip(
  localDir: string,
  options: PackLocalFolderOptions = {},
): Promise<FolderZipResult> {
  // 上限默认跟随 Server 平台配置(upload.max_bytes), Web 管理端可改;
  // 传了显式值则优先。
  const serverMax = await getAwbUploadMaxBytes();
  const maxFileBytes = Number(options.maxFileBytes) || serverMax;
  const maxZipBytes = Number(options.maxZipBytes) || serverMax;
  const out = await listLocalFolderFiles(localDir, {
    maxFileBytes,
    skipDirNames: options.skipDirNames ?? FOLDER_ZIP_PROJECT_SKIP_DIR_NAMES,
    artifactDirNames: options.artifactDirNames ?? new Set(),
    skipFileNames: options.skipFileNames,
  });

  const totalUncompressedBytes = out.files.reduce((sum, f) => sum + f.size, 0);

  // Empty pack (folder empty or everything skipped): no archive at all.
  // Callers turn this into an empty mkdir on the Server — same contract as
  // the old implementation, minus a pointless zero-content zip.
  if (out.files.length === 0 && out.emptyDirs.length === 0) {
    log.info('packed local folder (empty)', {
      localDir,
      files: 0,
      emptyDirs: 0,
      skipped: out.skipped.length,
      errors: out.errors.length,
    });
    return {
      archivePath: '',
      packedBytes: 0,
      files: out.files,
      emptyDirs: out.emptyDirs,
      totalUncompressedBytes: 0,
      archiveValidated: true,
      skipped: out.skipped,
      skippedDirs: out.skippedDirs,
      errors: out.errors,
    };
  }

  const tempDir = createArchiveTempDir();
  const archivePath = path.join(tempDir, createArchiveTempFileName());

  try {
    await fs.mkdir(tempDir, { recursive: true });
    const output = fsSync.createWriteStream(archivePath, { flags: 'w' });
    const zip = archiver('zip', { zlib: { level: 6 } });

    let failure: Error | null = null;
    const failurePromise = new Promise<never>((_, reject) => {
      const fail = (err: Error): void => {
        failure = failure ?? err;
        reject(err);
      };
      zip.on('error', fail);
      // archiver reports vanished/unreadable files as warnings and skips the
      // entry — a file we stat'd but cannot read means the pack would be
      // silently incomplete. Fail the pack instead.
      zip.on('warning', fail);
      output.on('error', fail);
    });
    // Keep a handler attached so a late failure (e.g. after we already threw
    // for oversize) cannot surface as an unhandled rejection.
    failurePromise.catch(() => undefined);

    const outputClosed = new Promise<void>((resolve) => {
      output.on('close', () => resolve());
    });

    zip.pipe(output);

    for (const dir of out.emptyDirs) {
      // Explicit empty directory marker so server recreates the structure.
      zip.append('', { name: `${dir}/` });
    }

    for (const item of out.files) {
      const source = fsSync.createReadStream(item.localPath);
      zip.append(source, { name: item.zipPath });
      // One entry in flight: wait until archiver finished this entry so at
      // most one file stream is buffered at a time (fixed memory bound).
      // NOTE: never call source.close() here — closing the read stream while
      // archiver still has it queued wedges the entry queue (repro'd: the
      // second append never fires its 'entry' event). Archiver destroys the
      // stream itself when the entry completes.
      const entryDone = new Promise<void>((resolve) => {
        zip.once('entry', () => resolve());
      });
      await Promise.race([entryDone, failurePromise]);
      if (failure) throw failure;
      // Early packed-bytes tripwire. bytesWritten only counts what was
      // already flushed (≤ final size), so this can never reject a pack
      // that would actually fit; the final check below is authoritative.
      if (output.bytesWritten > maxZipBytes) {
        zip.abort();
        output.destroy();
        throw createPackedTooLargeError(output.bytesWritten, maxZipBytes);
      }
    }

    await zip.finalize();
    await Promise.race([outputClosed, failurePromise]);
    if (failure) throw failure;

    const packedBytes = output.bytesWritten;
    if (packedBytes > maxZipBytes) {
      throw createPackedTooLargeError(packedBytes, maxZipBytes);
    }

    const archiveValidated = await validateZipCentralDirectory(
      archivePath,
      out.files.length + out.emptyDirs.length,
      totalUncompressedBytes,
    );
    if (!archiveValidated) {
      throw Object.assign(new Error(`packed archive failed validation: ${archivePath}`), {
        code: 'FS_ARCHIVE_INVALID' as const,
        archivePath,
      });
    }

    log.info('packed local folder', {
      localDir,
      files: out.files.length,
      emptyDirs: out.emptyDirs.length,
      skipped: out.skipped.length,
      errors: out.errors.length,
      zipBytes: packedBytes,
      totalUncompressedBytes,
    });

    return {
      archivePath,
      packedBytes,
      files: out.files,
      emptyDirs: out.emptyDirs,
      totalUncompressedBytes,
      archiveValidated,
      skipped: out.skipped,
      skippedDirs: out.skippedDirs,
      errors: out.errors,
    };
  } catch (err) {
    // Every failure path (walk oversize throw, mid-pack oversize abort,
    // validation failure, stream error) removes the temp archive + dir.
    await cleanupPackedFolderArchive(archivePath);
    throw err;
  }
}

/** Temp archive path under workspace (hidden, auto-deleted after extract). */
export function awbTempArchiveRelPath(label = 'folder'): string {
  const safe = label.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]+/g, '-').slice(0, 40) || 'folder';
  const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return `.awb-upload-tmp/${safe}-${stamp}.zip`;
}
