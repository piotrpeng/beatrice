/**
 * sshUploadFile — 本机文件分片推到 SSH 项目的远端目录。
 *
 * 三件事必须对,错了都不会报错、只会静默传出个坏文件:
 *   1. 只有最后一片带 `last`,远端据此才 rename 到位;
 *   2. offset 连续,拼回来要和原文件逐字节相同(二进制,不是 utf8);
 *   3. 路径按 `ssh://host/root` 展开成远端绝对路径,不能落到本机盘上。
 */
import { promises as fsPromises } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.fn(async (_method: string, _params: Record<string, unknown>) => ({}));

vi.mock('../fsBridge.js', () => ({
  getAwbClientOrThrow: () => ({ rpc }),
  scanResourcesWithCache: vi.fn(),
}));

const { sshCreateFolder, sshUploadFile } = await import('../sshFsBridge.js');

type ChunkCall = { host: string; path: string; data_b64: string; offset: number; last: boolean };

let dir: string;

beforeEach(async () => {
  rpc.mockClear();
  dir = await fsPromises.mkdtemp(path.join(tmpdir(), 'ssh-upload-'));
});

afterEach(async () => {
  await fsPromises.rm(dir, { recursive: true, force: true });
});

function chunks(): ChunkCall[] {
  return rpc.mock.calls
    .filter((call) => call[0] === 'ssh_fs_write_chunk')
    .map((call) => call[1] as ChunkCall);
}

describe('sshUploadFile', () => {
  it('sends one final chunk for a small binary file and rebuilds it byte for byte', async () => {
    const local = path.join(dir, 'a.bin');
    // 0x00 与 0xFF 都在里面:utf8 往返会毁掉的字节。
    const bytes = Buffer.from([0, 1, 2, 255, 254, 0]);
    await fsPromises.writeFile(local, bytes);

    const res = await sshUploadFile('ssh://web-1/srv/app', 'sub/a.bin', local);

    expect(res).toEqual({ relPath: 'sub/a.bin', size: bytes.length });
    const sent = chunks();
    expect(sent).toHaveLength(1);
    expect(sent[0].host).toBe('web-1');
    expect(sent[0].path).toBe('/srv/app/sub/a.bin');
    expect(sent[0].offset).toBe(0);
    expect(sent[0].last).toBe(true);
    expect(Buffer.from(sent[0].data_b64, 'base64')).toEqual(bytes);
  });

  it('splits a file larger than one chunk, marking only the last one', async () => {
    const local = path.join(dir, 'big.bin');
    // 1MiB 分片 + 一点尾巴 → 两片,第一片满、不带 last。
    const bytes = Buffer.alloc(1024 * 1024 + 17, 0xab);
    await fsPromises.writeFile(local, bytes);

    const res = await sshUploadFile('ssh://web-1/srv/app', 'big.bin', local);

    const sent = chunks();
    expect(sent.map((c) => [c.offset, c.last])).toEqual([
      [0, false],
      [1024 * 1024, true],
    ]);
    // Buffer.compare 而不是 toEqual:1MiB 的深比较在 vitest 里慢到能把测试拖超时。
    const joined = Buffer.concat(sent.map((c) => Buffer.from(c.data_b64, 'base64')));
    expect(Buffer.compare(joined, bytes)).toBe(0);
    expect(res.size).toBe(bytes.length);
  });

  it('still sends a final empty chunk for an exact multiple of the chunk size', async () => {
    const local = path.join(dir, 'exact.bin');
    await fsPromises.writeFile(local, Buffer.alloc(1024 * 1024, 7));

    await sshUploadFile('ssh://web-1/srv/app', 'exact.bin', local);

    // 少了这一片,远端的临时文件永远不会 rename 成正式文件。
    const sent = chunks();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ offset: 1024 * 1024, last: true, data_b64: '' });
  });

  it('reports progress in the same byte counts it sends', async () => {
    const local = path.join(dir, 'p.bin');
    await fsPromises.writeFile(local, Buffer.alloc(1024 * 1024 + 5, 3));

    const seen: number[] = [];
    await sshUploadFile('ssh://web-1/srv/app', 'p.bin', local, (n) => seen.push(n));

    expect(seen).toEqual([1024 * 1024, 5]);
  });

  it('roots a workdir at / without doubling the slash', async () => {
    const local = path.join(dir, 'r.bin');
    await fsPromises.writeFile(local, Buffer.from('hi'));

    await sshUploadFile('ssh://web-1/', 'etc/x.conf', local);

    expect(chunks()[0].path).toBe('/etc/x.conf');
  });

  it('refuses an awb:// workdir instead of guessing a remote path', async () => {
    const local = path.join(dir, 'x.bin');
    await fsPromises.writeFile(local, Buffer.from('hi'));

    await expect(sshUploadFile('awb://ws', 'x.bin', local)).rejects.toThrow(/not an ssh workdir/);
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe('sshCreateFolder', () => {
  it('mkdirs the absolute remote path', async () => {
    await sshCreateFolder('ssh://web-1/srv/app', 'empty/dir');
    expect(rpc).toHaveBeenCalledWith('ssh_fs_mkdir', {
      host: 'web-1',
      path: '/srv/app/empty/dir',
    });
  });

  it('refuses an awb:// workdir', async () => {
    await expect(sshCreateFolder('awb://ws', 'empty')).rejects.toThrow(/not an ssh workdir/);
    expect(rpc).not.toHaveBeenCalled();
  });
});
