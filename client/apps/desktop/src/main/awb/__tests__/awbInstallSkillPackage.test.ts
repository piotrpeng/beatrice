/**
 * 技能包安装：zip 走本地临时文件 → 工作区 uploads/ 流式上传 → RPC 只带 archive_path，
 * 不再把整包 base64 塞进 RPC；安装完删掉 staging 文件。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.hoisted(() => vi.fn());
const fsUploadStream = vi.hoisted(() => vi.fn());

vi.mock('../controlPlane.js', () => ({
  createAwbNodeClient: () => ({ rpc, fsUploadStream }),
  refreshAwbSession: vi.fn(async () => ({})),
}));
vi.mock('../store.js', () => ({
  captureAwbCredentialsContext: () => ({ generation: 1 }),
  isAwbCredentialsContextCurrent: () => true,
  readAwbSessionCredentials: () => ({ token: 't' }),
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../ipc.js', () => ({ broadcastAwbWorkspaceChanged: vi.fn() }));

import { AWB_PACKAGE_MAX_BYTES, awbInstallSkillPackage } from '../fsBridge.js';

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'awb-pkg-install-'));
  tempDirs.push(dir);
  return dir;
}

let uploadedBytes: Buffer;

beforeEach(() => {
  rpc.mockReset();
  fsUploadStream.mockReset();
  uploadedBytes = Buffer.alloc(0);
  rpc.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === 'workspace_list') return { workspaces: [{ name: 'default' }] };
    if (method === 'workspace_get') return { path: '/data/operators/alice/workspaces/default' };
    if (method === 'skill_install_package') {
      return { name: String(params.name ?? 'demo'), installed: true, path: '/home/.agents/skills/demo' };
    }
    if (method === 'fs_delete') return { deleted: true };
    throw new Error(`unexpected rpc: ${method}`);
  });
  fsUploadStream.mockImplementation(async (
    _workspace: string,
    relPath: string,
    source: { size: number; openStream: () => AsyncIterable<Uint8Array> },
  ) => {
    const chunks: Buffer[] = [];
    for await (const chunk of source.openStream()) chunks.push(Buffer.from(chunk));
    uploadedBytes = Buffer.concat(chunks);
    return { path: relPath, size: source.size, written: true };
  });
});

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('awbInstallSkillPackage', () => {
  it('streams a local zip into workspace uploads/ and passes only archive_path to the RPC', async () => {
    const dir = tempDir();
    const zipPath = path.join(dir, 'package.zip');
    fs.writeFileSync(zipPath, Buffer.from('zip-bytes'));

    const result = await awbInstallSkillPackage({
      zipPath,
      name: 'demo',
      overwrite: true,
    });

    expect(result).toEqual({ name: 'demo', installed: true, path: '/home/.agents/skills/demo' });
    expect(fsUploadStream).toHaveBeenCalledTimes(1);
    const uploadArgs = fsUploadStream.mock.calls[0]!;
    expect(uploadArgs[0]).toBe('default');
    expect(uploadArgs[1]).toMatch(/^uploads\/\.skill-package-.*\.zip$/);
    expect(uploadedBytes).toEqual(Buffer.from('zip-bytes'));

    const install = rpc.mock.calls.find((call) => call[0] === 'skill_install_package');
    expect(install?.[1]).toMatchObject({
      archive_path: expect.stringMatching(
        /^\/data\/operators\/alice\/workspaces\/default\/uploads\/\.skill-package-.*\.zip$/,
      ),
      name: 'demo',
      overwrite: true,
    });
    expect(install?.[1]).not.toHaveProperty('archive_base64');

    const cleanup = rpc.mock.calls.find((call) => call[0] === 'fs_delete');
    expect(cleanup?.[1]).toMatchObject({
      workspace: 'default',
      path: expect.stringMatching(/^uploads\/\.skill-package-.*\.zip$/),
    });
  });

  it('stages zipBytes callers through a temp file instead of base64', async () => {
    const result = await awbInstallSkillPackage({
      zipBytes: Buffer.from('bytes-input'),
      overwrite: false,
    });

    expect(result.installed).toBe(true);
    expect(uploadedBytes).toEqual(Buffer.from('bytes-input'));
    const install = rpc.mock.calls.find((call) => call[0] === 'skill_install_package');
    expect(install?.[1]).not.toHaveProperty('archive_base64');
    expect(install?.[1]?.archive_path).toEqual(expect.any(String));
  });

  it('rejects packages over the 200 MiB client cap before any upload', async () => {
    const oversized = { byteLength: AWB_PACKAGE_MAX_BYTES + 1 } as unknown as Uint8Array;
    await expect(awbInstallSkillPackage({ zipBytes: oversized })).rejects.toMatchObject({
      code: 'package_too_large',
    });
    expect(fsUploadStream).not.toHaveBeenCalled();
  });
});
