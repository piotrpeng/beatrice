import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { projectSshDownloadTarget, saveProjectSsh } from '../projectSshDownload';
import { teamRequest } from '../teamHttp';

vi.mock('../../awb/controlPlane', () => ({ captureAwbAccount: () => () => undefined }));

vi.mock('../teamHttp', async (original) => ({
  ...(await original<typeof import('../teamHttp')>()),
  teamRequest: vi.fn(),
}));

const base = '/team/v1/project-resources/r/ssh';
const request = vi.mocked(teamRequest);
const block = 1024 * 1024;
const size = 21 * block + 3;
const info = { type: 'file', size, mtime: 1 };
let folder: string;

beforeEach(async () => {
  request.mockReset();
  folder = await fs.mkdtemp(path.join(os.tmpdir(), 'kwork-test-download-'));
});
afterEach(async () => { await fs.rm(folder, { force: true, recursive: true }); });

function serve(msg?: (offset: number) => void) {
  request.mockImplementation(async (_method, route) => {
    const url = new URL(route, 'http://localhost');
    const rel = url.searchParams.get('path');
    const offset = Number(url.searchParams.get('offset'));
    if (url.pathname.endsWith('/tree')) {
      return { entries: [{ name: 'data.bin', path: 'reports/data.bin', kind: 'file', size_bytes: size }] } as never;
    }
    if (url.pathname.endsWith('/stat')) return (rel === 'reports' ? { type: 'directory', size: 0, mtime: 1 } : info) as never;
    msg?.(offset);
    const length = Math.min(block, size - offset);
    return { ...info, data_b64: Buffer.alloc(length, 0x42).toString('base64'), eof: offset + length === size } as never;
  });
}

describe('Team SSH downloads', () => {
  it('writes files and ZIP contents larger than 20 MiB', async () => {
    serve();
    const progress = vi.fn();
    const output = path.join(folder, 'file.bin');
    await saveProjectSsh(projectSshDownloadTarget(`${base}/content?path=data.bin`)!, output, progress);
    expect((await fs.stat(output)).size).toBe(size);
    const zipPath = path.join(folder, 'reports.zip');
    await saveProjectSsh(projectSshDownloadTarget(`${base}/archive?path=reports`)!, zipPath, progress);
    const zip = await JSZip.loadAsync(await fs.readFile(zipPath));
    const bytes = await zip.file('reports/data.bin')!.async('nodebuffer');
    expect(bytes.equals(Buffer.alloc(size, 0x42))).toBe(true);
    expect(progress).toHaveBeenCalledWith(expect.objectContaining({ phase: 'packing' }));
  });

  it('cancels a partial transfer without replacing the destination or leaving temporary files', async () => {
    const controller = new AbortController();
    serve((offset) => { if (offset === block) controller.abort(); });
    const output = path.join(folder, 'file.bin');
    await fs.writeFile(output, 'original');
    await expect(saveProjectSsh(projectSshDownloadTarget(`${base}/content?path=data.bin`)!, output, vi.fn(), controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(await fs.readFile(output, 'utf8')).toBe('original');
    expect(await fs.readdir(folder)).toEqual(['file.bin']);
  });
});
