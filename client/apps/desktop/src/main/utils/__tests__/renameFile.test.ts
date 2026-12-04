import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const { renameMock, copyFileMock } = vi.hoisted(() => ({
  renameMock: vi.fn(),
  copyFileMock: vi.fn(),
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  renameMock.mockImplementation(actual.rename);
  copyFileMock.mockImplementation(actual.copyFile);
  return { ...actual, rename: renameMock, copyFile: copyFileMock };
});

import { renameFile } from '../renameFile';

const exdev = () => Object.assign(new Error('cross-device link not permitted'), { code: 'EXDEV' });

describe('renameFile', () => {
  let root = '';
  afterEach(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  function setup() {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-rename-file-'));
    const src = path.join(root, '外研版.docx.20676.abc.part');
    const dst = path.join(root, '外研版.docx');
    fs.writeFileSync(src, 'payload');
    return { src, dst };
  }

  it('正常改名不走复制', async () => {
    const { src, dst } = setup();

    await renameFile(src, dst);

    expect(fs.readFileSync(dst, 'utf8')).toBe('payload');
    expect(fs.existsSync(src)).toBe(false);
    expect(copyFileMock).not.toHaveBeenCalled();
  });

  it('加密驱动拒绝改名(EXDEV)时复制落位并删掉 .part', async () => {
    const { src, dst } = setup();
    renameMock.mockRejectedValueOnce(exdev());

    await renameFile(src, dst);

    expect(fs.readFileSync(dst, 'utf8')).toBe('payload');
    expect(fs.existsSync(src)).toBe(false);
  });

  it('复制也失败时不留半截正式文件，错误照抛', async () => {
    const { src, dst } = setup();
    renameMock.mockRejectedValueOnce(exdev());
    copyFileMock.mockImplementationOnce(async () => {
      fs.writeFileSync(dst, 'pay');
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    });

    await expect(renameFile(src, dst)).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(fs.existsSync(dst)).toBe(false);
  });

  it('其它改名错误不兜底，直接上抛', async () => {
    const { src, dst } = setup();
    renameMock.mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }));

    await expect(renameFile(src, dst)).rejects.toMatchObject({ code: 'EBUSY' });
    expect(fs.existsSync(dst)).toBe(false);
  });
});
