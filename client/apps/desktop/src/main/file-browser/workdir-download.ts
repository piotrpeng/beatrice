import { createReadStream, createWriteStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import archiver from 'archiver';
import { renameFile } from '../utils/renameFile.js';

export const DEFAULT_DOWNLOAD_MAX_FILES = 5_000;
export const HARD_DOWNLOAD_MAX_FILES = 20_000;

export interface DownloadEntry {
  name: string;
  relPath: string;
  type: 'file' | 'directory';
  size: number;
}

export interface DownloadPlan {
  files: Array<{ relPath: string; outputRel: string; size: number }>;
  emptyDirs: string[];
  totalBytes: number;
}

export interface DownloadProgress {
  phase: 'preparing' | 'downloading' | 'packing';
  totalFiles: number;
  totalBytes: number;
  completedFiles: number;
  completedBytes: number;
  currentPath: string | null;
}

export interface DownloadDeps {
  stat(relPath: string): Promise<{ type: 'file' | 'directory'; size: number }>;
  listDir(relPath: string): Promise<DownloadEntry[]>;
  writeFile(relPath: string, partPath: string, onBytes: (bytes: number) => void): Promise<void>;
}

function normalizeRel(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

function safeZipSegment(value: string): string {
  const normalized = normalizeRel(value);
  if (!normalized || normalized.includes('/') || normalized === '.' || normalized === '..') {
    throw new Error('invalid zip root name');
  }
  return normalized;
}

function safeOutputRel(value: string): string {
  const normalized = normalizeRel(value);
  const segments = normalized.split('/');
  if (!normalized || segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new Error('invalid download output path');
  }
  return normalized;
}

export async function planWorkdirDownload(
  relPath: string,
  deps: Pick<DownloadDeps, 'stat' | 'listDir'>,
  maxFiles = DEFAULT_DOWNLOAD_MAX_FILES,
): Promise<DownloadPlan> {
  const root = normalizeRel(relPath);
  const cap = Math.max(
    1,
    Math.min(Number(maxFiles) || DEFAULT_DOWNLOAD_MAX_FILES, HARD_DOWNLOAD_MAX_FILES),
  );
  const rootStat = await deps.stat(root);
  if (rootStat.type === 'file') {
    return {
      files: [{ relPath: root, outputRel: path.posix.basename(root), size: rootStat.size }],
      emptyDirs: [],
      totalBytes: rootStat.size,
    };
  }

  const files: DownloadPlan['files'] = [];
  const emptyDirs: string[] = [];
  const queue: Array<{ source: string; output: string }> = [{ source: root, output: '' }];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const entries = await deps.listDir(current.source);
    if (entries.length === 0 && current.output) emptyDirs.push(current.output);
    for (const entry of entries) {
      const outputRel = current.output ? `${current.output}/${entry.name}` : entry.name;
      if (entry.type === 'directory') {
        queue.push({ source: entry.relPath, output: outputRel });
      } else {
        if (files.length >= cap) {
          throw Object.assign(new Error(`directory exceeds ${cap} file limit`), {
            code: 'TOO_MANY_FILES',
          });
        }
        files.push({ relPath: entry.relPath, outputRel, size: entry.size });
      }
    }
  }
  return {
    files,
    emptyDirs,
    totalBytes: files.reduce((sum, file) => sum + file.size, 0),
  };
}

export async function atomicWrite(
  destination: string,
  writer: (partPath: string) => Promise<void>,
): Promise<void> {
  await fs.mkdir(path.dirname(destination), { recursive: true });
  const partPath = `${destination}.${process.pid}.${Math.random().toString(36).slice(2)}.part`;
  try {
    await writer(partPath);
    await renameFile(partPath, destination);
  } catch (error) {
    await fs.rm(partPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function copyContainedLocalFile(
  workdir: string,
  relPath: string,
  partPath: string,
  onBytes: (bytes: number) => void,
): Promise<void> {
  const root = await fs.realpath(workdir);
  const candidate = path.resolve(root, ...normalizeRel(relPath).split('/'));
  const relative = path.relative(root, candidate);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('path outside workdir');
  }
  const real = await fs.realpath(candidate);
  const realRelative = path.relative(root, real);
  if (realRelative.startsWith('..') || path.isAbsolute(realRelative)) {
    throw new Error('symlink outside workdir');
  }
  const read = createReadStream(real);
  read.on('data', (chunk: Buffer) => onBytes(chunk.byteLength));
  await pipeline(read, createWriteStream(partPath, { flags: 'wx' }));
}

export async function executeWorkdirDownload(
  plan: DownloadPlan,
  destinationRoot: string,
  isDirectory: boolean,
  deps: Pick<DownloadDeps, 'writeFile'>,
  onProgress: (progress: DownloadProgress) => void,
): Promise<void> {
  let completedFiles = 0;
  let completedBytes = 0;
  for (const emptyDir of plan.emptyDirs) {
    await fs.mkdir(path.join(destinationRoot, ...safeOutputRel(emptyDir).split('/')), {
      recursive: true,
    });
  }
  for (const file of plan.files) {
    onProgress({
      phase: 'downloading',
      totalFiles: plan.files.length,
      totalBytes: plan.totalBytes,
      completedFiles,
      completedBytes,
      currentPath: file.relPath,
    });
    const destination = isDirectory
      ? path.join(destinationRoot, ...safeOutputRel(file.outputRel).split('/'))
      : destinationRoot;
    let currentBytes = 0;
    await atomicWrite(destination, (partPath) =>
      deps.writeFile(file.relPath, partPath, (delta) => {
        currentBytes += delta;
        onProgress({
          phase: 'downloading',
          totalFiles: plan.files.length,
          totalBytes: plan.totalBytes,
          completedFiles,
          completedBytes: completedBytes + Math.min(currentBytes, file.size),
          currentPath: file.relPath,
        });
      }),
    );
    completedFiles += 1;
    completedBytes += file.size;
  }
  onProgress({
    phase: 'downloading',
    totalFiles: plan.files.length,
    totalBytes: plan.totalBytes,
    completedFiles,
    completedBytes,
    currentPath: null,
  });
}

export async function writeWorkdirZip(
  plan: DownloadPlan,
  stagedRoot: string,
  destination: string,
  archiveRootName: string,
  onProgress: (progress: DownloadProgress) => void,
  signal?: AbortSignal,
): Promise<void> {
  const rootName = safeZipSegment(archiveRootName);
  onProgress({
    phase: 'packing',
    totalFiles: plan.files.length,
    totalBytes: plan.totalBytes,
    completedFiles: 0,
    completedBytes: 0,
    currentPath: archiveRootName,
  });
  await atomicWrite(destination, async (partPath) => {
    signal?.throwIfAborted();
    const zip = archiver('zip', { zlib: { level: 6 } });
    zip.on('warning', (error) => zip.destroy(error));
    const output = pipeline(zip, createWriteStream(partPath, { flags: 'wx' }), { signal });
    try {
      zip.append('', { name: `${rootName}/` });
      for (const emptyDir of plan.emptyDirs) {
        zip.append('', { name: `${rootName}/${safeOutputRel(emptyDir)}/` });
      }
      for (const file of plan.files) {
        const outputRel = safeOutputRel(file.outputRel);
        const stagedPath = path.join(stagedRoot, ...outputRel.split('/'));
        zip.file(stagedPath, { name: `${rootName}/${outputRel}` });
      }
      await Promise.all([output, zip.finalize()]);
    } catch (error) {
      zip.abort();
      zip.destroy();
      await output.catch(() => undefined);
      throw error;
    }
  });
  onProgress({
    phase: 'packing',
    totalFiles: plan.files.length,
    totalBytes: plan.totalBytes,
    completedFiles: plan.files.length,
    completedBytes: plan.totalBytes,
    currentPath: null,
  });
}
