import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  atomicWrite, executeWorkdirDownload, planWorkdirDownload, writeWorkdirZip, type DownloadProgress,
} from '../file-browser/workdir-download.js';
import { captureAwbAccount } from '../awb/controlPlane.js';
import { teamRequest, TeamHttpError } from './teamHttp.js';

type RemoteStat = { type: 'file' | 'directory'; size: number; mtime: number };
type Chunk = RemoteStat & { data_b64: string; eof: boolean };
type Tree = { entries: Array<{ name: string; path: string; kind: 'dir' | 'file'; size_bytes: number }> };
const CHUNK_BYTES = 1024 * 1024;

function validArchiveName(name: string): boolean {
  return Boolean(name) && !/[\x00-\x1f/\\:<>|?*"]/u.test(name) && !/[. ]$/.test(name) &&
    !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name);
}

export function projectSshDownloadTarget(url: string): { base: string; relative: string; directory: boolean } | null {
  const match = /^(\/team\/v1\/project-resources\/[A-Za-z0-9_-]+\/ssh)\/(archive|content)\?/.exec(url);
  if (!match) return null;
  const relative = new URLSearchParams(url.slice(match[0].length)).get('path');
  if (!relative || relative.split('/').some((part) => !part || part === '.' || part === '..' || part.includes('\0'))) {
    throw new TeamHttpError('invalid SSH project path', 'invalid_params', 400);
  }
  return { base: match[1], relative, directory: match[2] === 'archive' };
}

export async function saveProjectSsh(
  target: NonNullable<ReturnType<typeof projectSshDownloadTarget>>,
  destination: string,
  onProgress: (progress: DownloadProgress) => void,
  signal?: AbortSignal,
): Promise<void> {
  const { base, relative, directory } = target;
  const assertAccount = captureAwbAccount();
  const read = <T>(endpoint: string, rel: string, query = '') => {
    assertAccount();
    return teamRequest<T>(
      'GET', `${base}/${endpoint}?path=${encodeURIComponent(rel).replace(/\./g, '%2E')}${query}`, undefined, signal,
    );
  };
  const stat = (rel: string) => read<RemoteStat>('stat', rel);
  const listDir = async (rel: string) => {
    const tree = await read<Tree>('tree', rel);
    return tree.entries.map((entry) => {
      if (!validArchiveName(entry.name) || entry.path !== `${rel}/${entry.name}`) {
        throw new TeamHttpError('invalid archive filename', 'team_project_archive_name_invalid', 400);
      }
      return { name: entry.name, relPath: entry.path, type: entry.kind === 'dir' ? 'directory' as const : 'file' as const, size: entry.size_bytes };
    });
  };
  const changed = () => new TeamHttpError('file changed during download', 'team_project_file_changed', 409);
  const writeFile = async (rel: string, partPath: string, onBytes: (bytes: number) => void, snapshot?: RemoteStat) => {
    const info = snapshot ?? await stat(rel);
    if (info.type !== 'file' || !Number.isSafeInteger(info.size) || info.size < 0) throw changed();
    const handle = await fs.open(partPath, 'wx');
    try {
      let offset = 0;
      for (;;) {
        const chunk = await read<Chunk>('chunk', rel, `&offset=${offset}`);
        const data = Buffer.from(chunk.data_b64, 'base64');
        offset += data.length;
        if (chunk.size !== info.size || chunk.mtime !== info.mtime || offset > info.size ||
            data.length > CHUNK_BYTES || chunk.eof !== (offset === info.size) || (!data.length && !chunk.eof)) {
          throw changed();
        }
        signal?.throwIfAborted();
        await handle.writeFile(data);
        onBytes(data.length);
        if (chunk.eof) break;
      }
      signal?.throwIfAborted();
      assertAccount();
    } finally {
      await handle.close();
    }
  };

  const root = await stat(relative);
  if (root.type !== (directory ? 'directory' : 'file')) throw changed();
  if (!directory) {
    let written = 0;
    await atomicWrite(destination, (partPath) => writeFile(relative, partPath, (delta) => {
      written += delta;
      onProgress({
        phase: 'downloading', totalFiles: 1, totalBytes: root.size, completedFiles: Number(written === root.size),
        completedBytes: written, currentPath: relative,
      });
    }, root));
    return;
  }
  if (relative.includes('\\') || !validArchiveName(path.posix.basename(relative))) {
    throw new TeamHttpError('invalid archive path', 'team_project_archive_name_invalid', 400);
  }
  let plan;
  try {
    plan = await planWorkdirDownload(relative, { stat: async () => root, listDir });
  } catch (error) {
    if ((error as { code?: string })?.code === 'TOO_MANY_FILES') {
      throw new TeamHttpError('directory exceeds the file count limit', 'team_project_archive_too_large', 413);
    }
    throw error;
  }
  signal?.throwIfAborted();
  const staging = await fs.mkdtemp(path.join(os.tmpdir(), 'kwork-team-download-'));
  try {
    await executeWorkdirDownload(plan, staging, true, { writeFile }, onProgress);
    signal?.throwIfAborted();
    assertAccount();
    await writeWorkdirZip(plan, staging, destination, path.posix.basename(relative), onProgress, signal);
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}
