// Modified by the Kwork project.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { replaceFileSync } from '../replaceFile';

// 过滤驱动拒绝同目录 rename(EXDEV) 时应退回复制落位，数据不丢、tmp 清掉；其它错误照常上抛。
describe('replaceFileSync', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replace-file-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('copies the temp file over the target when rename reports EXDEV', () => {
    const target = path.join(dir, 'app-session.json');
    const tmp = `${target}.tmp`;
    fs.writeFileSync(target, 'old');
    fs.writeFileSync(tmp, 'new');
    vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('cross-device link not permitted'), { code: 'EXDEV' });
    });

    replaceFileSync(tmp, target);

    expect(fs.readFileSync(target, 'utf8')).toBe('new');
    expect(fs.existsSync(tmp)).toBe(false);
  });

  it('rethrows rename errors that are not EXDEV', () => {
    const target = path.join(dir, 'x.json');
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, 'new');
    vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    });

    expect(() => replaceFileSync(tmp, target)).toThrow('denied');
    expect(fs.existsSync(target)).toBe(false);
  });
});
