import { describe, expect, it } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

import { registerDownloadTool, registerUploadTool } from '../src/index.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { readHosts } from '../src/hoststore.js';
import { readSessionTarget } from '../src/target.js';
import type { ToolContext } from '../src/tools/_shared.js';
import { SshPool } from '../src/ssh2/pool.js';
import { sftpPutAtomic } from '../src/ssh2/connect.js';

type Cb = (err?: Error | null) => void;

/** In-memory SFTP stand-in: path → mode. */
function fakeSftp(opts: { existing?: Record<string, number>; posixRename?: boolean; failPut?: boolean }) {
  const files = new Map<string, number>(Object.entries(opts.existing ?? {}));
  const calls: string[] = [];
  const sftp = {
    stat(p: string, cb: (err: Error | undefined, st?: unknown) => void) {
      const mode = files.get(p);
      if (mode === undefined) return cb(Object.assign(new Error('No such file'), { code: 2 }));
      cb(undefined, { mode, size: 3, isDirectory: () => false });
    },
    fastPut(_l: string, r: string, cb: Cb) {
      if (opts.failPut) return cb(new Error('connection lost'));
      calls.push('put');
      files.set(r, 0o100644);
      cb();
    },
    chmod(p: string, m: number, cb: Cb) {
      calls.push(`chmod ${m.toString(8)}`);
      files.set(p, m);
      cb();
    },
    ext_openssh_rename(a: string, b: string, cb: Cb) {
      if (!opts.posixRename) throw new Error('Server does not support this extended request');
      calls.push('posix-rename');
      files.set(b, files.get(a)!);
      files.delete(a);
      cb();
    },
    rename(a: string, b: string, cb: Cb) {
      if (files.has(b)) return cb(new Error('Failure'));
      calls.push('rename');
      files.set(b, files.get(a)!);
      files.delete(a);
      cb();
    },
    unlink(p: string, cb: Cb) {
      calls.push(`unlink ${path.posix.basename(p).endsWith('.tmp') ? 'tmp' : p}`);
      files.delete(p);
      cb();
    },
  };
  return { sftp: sftp as unknown as import('ssh2').SFTPWrapper, files, calls };
}

function makeHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'be-tr-'));
  fs.mkdirSync(path.join(home, '.ssh', 'keys'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.ssh', 'hosts.json'),
    JSON.stringify([{ id: 'web-1', host: '10.0.0.1', port: 22, user: 'deploy', auth: 'key' }]),
  );
  return home;
}

/** Tool context whose pool hands every withSftp call the given fake. */
function ctxWith(home: string, sftp?: import('ssh2').SFTPWrapper): ToolContext {
  const pool = sftp
    ? ({ withSftp: (_e: unknown, fn: (s: typeof sftp) => unknown) => fn(sftp) } as unknown as SshPool)
    : new SshPool({ home });
  return { home, sessionId: null, target: () => readSessionTarget(home, null), hosts: () => readHosts(home), pool };
}

const text = (res: { content: unknown[] }) => (res.content[0] as { text: string }).text;

describe('kwork_ssh transfer tools', () => {
  it('registers ssh_download and ssh_upload', () => {
    const registry = new ToolRegistry();
    const ctx = ctxWith(makeHome());
    registerDownloadTool(registry, ctx);
    registerUploadTool(registry, ctx);
    const names = registry.list().map((t) => t.name);
    expect(names).toContain('ssh_download');
    expect(names).toContain('ssh_upload');
  });

  it('ssh_download refuses an existing target outside the workspace unless overwrite', async () => {
    const registry = new ToolRegistry();
    const home = makeHome();
    registerDownloadTool(registry, ctxWith(home));
    const target = path.join(home, 'kept.txt');
    fs.writeFileSync(target, 'keep me');
    const res = await registry.call('ssh_download', { host: 'web-1', remotePath: '/etc/hosts', serverPath: target });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain('overwrite: true');
    expect(fs.readFileSync(target, 'utf8')).toBe('keep me');
  });

  it('ssh_upload refuses an existing remote file unless overwrite', async () => {
    const home = makeHome();
    const src = path.join(home, 'a.txt');
    fs.writeFileSync(src, 'new');
    const fake = fakeSftp({ existing: { '/srv/a.txt': 0o100755 }, posixRename: true });
    const registry = new ToolRegistry();
    registerUploadTool(registry, ctxWith(home, fake.sftp));

    const refused = await registry.call('ssh_upload', { host: 'web-1', serverPath: src, remotePath: '/srv/a.txt' });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain('overwrite: true');
    expect(fake.calls).toEqual([]);

    const ok = await registry.call('ssh_upload', {
      host: 'web-1',
      serverPath: src,
      remotePath: '/srv/a.txt',
      overwrite: true,
    });
    expect(ok.isError).toBeFalsy();
    expect(fake.calls).toEqual(['put', 'chmod 755', 'posix-rename']);
    expect([...fake.files.keys()]).toEqual(['/srv/a.txt']);
  });

  describe('sftpPutAtomic', () => {
    it('falls back to unlink + rename when posix-rename is unavailable', async () => {
      const fake = fakeSftp({ existing: { '/srv/a.txt': 0o100600 } });
      await sftpPutAtomic(fake.sftp, '/local/a', '/srv/a.txt', 0o100600);
      expect(fake.calls).toEqual(['put', 'chmod 600', 'unlink /srv/a.txt', 'rename']);
      expect(fake.files.get('/srv/a.txt')).toBe(0o600);
    });

    it('new file: no chmod, no unlink', async () => {
      const fake = fakeSftp({});
      await sftpPutAtomic(fake.sftp, '/local/a', '/srv/new.txt', null);
      expect(fake.calls).toEqual(['put', 'rename']);
      expect([...fake.files.keys()]).toEqual(['/srv/new.txt']);
    });

    it('a failed transfer leaves the target untouched and removes the temp file', async () => {
      const fake = fakeSftp({ existing: { '/srv/a.txt': 0o100644 }, failPut: true });
      await expect(sftpPutAtomic(fake.sftp, '/local/a', '/srv/a.txt', 0o100644)).rejects.toThrow('connection lost');
      expect(fake.calls).toEqual(['unlink tmp']);
      expect([...fake.files.keys()]).toEqual(['/srv/a.txt']);
    });
  });
});

it.skipIf(process.platform !== 'linux')('pins the local transfer directory and refuses redirects outside the workspace', async () => {
  const { openWorkspaceParent } = await import('../src/tools/local_workspace.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-workspace-'));
  try {
    const workspace = path.join(root, 'workspace');
    const other = path.join(root, 'other');
    fs.mkdirSync(workspace);
    fs.mkdirSync(other);
    fs.symlinkSync(other, path.join(workspace, 'escape'));
    expect(() => openWorkspaceParent(workspace, path.join(other, 'file'), false)).toThrow();
    expect(() => openWorkspaceParent(workspace, path.join(workspace, 'escape', 'file'), false)).toThrow();

    const dir = path.join(workspace, 'subdir');
    fs.mkdirSync(dir);
    const parent = openWorkspaceParent(workspace, path.join(dir, 'file'), false);
    try {
      const moved = path.join(workspace, 'moved');
      fs.renameSync(dir, moved);
      fs.symlinkSync(other, dir);
      fs.writeFileSync(parent.file, 'workspace');
      expect(fs.readFileSync(path.join(moved, 'file'), 'utf8')).toBe('workspace');
      expect(fs.existsSync(path.join(other, 'file'))).toBe(false);
    } finally {
      parent.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
