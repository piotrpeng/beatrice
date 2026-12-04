/**
 * Remote file tools. The risky parts are not the happy paths — they are
 * refusing an ambiguous edit and resolving relative paths, both of which
 * silently corrupt a live machine's config when they go wrong.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { HostEntry } from '../src/hoststore.js';
import type { ToolContext } from '../src/tools/_shared.js';

const HOSTS: HostEntry[] = [
  { id: 'web-1', host: '10.0.0.1', port: 22, user: 'deploy', auth: 'key' },
  { id: 'db-2', host: '10.0.0.2', port: 22, user: 'root', auth: 'key' },
];

/** Remote files, keyed by absolute path — the fake machine's disk. */
let remoteFiles: Record<string, string> = {};
/** mtime per path; bumped on write so staleness checks have something to see. */
let remoteMtimes: Record<string, number> = {};
let clock = 1_000;
let reads: string[] = [];
let writes: Array<{ path: string; content: string }> = [];

/** Write straight to the fake disk, as somebody else on the box would. */
function remoteChange(p: string, content: string): void {
  remoteFiles[p] = content;
  remoteMtimes[p] = (clock += 1);
}

vi.mock('../src/ssh2/remotefs.js', async () => {
  const actual = await vi.importActual<typeof import('../src/ssh2/remotefs.js')>(
    '../src/ssh2/remotefs.js',
  );
  return {
    ...actual,
    readFile: async (_pool: unknown, _host: HostEntry, p: string) => {
      reads.push(p);
      if (!(p in remoteFiles)) throw new Error(`no such file: ${p}`);
      const content = remoteFiles[p];
      return {
        path: p,
        content,
        size: content.length,
        mtime: remoteMtimes[p] ?? 0,
        truncated: false,
      };
    },
    // Mirrors remotefs.writeFile(pool, host, path, content, opts?): no opts
    // (or checkConflict falsy) always writes — that's daemon/server.ts's
    // fs_write, an unconditional overwrite. checkConflict true compares
    // expectedMtime/expectedSize against the file's current state: both
    // missing means this session never read it (exists-unseen), given-but-
    // wrong means the remote moved since the read (changed); either way the
    // write is refused. No conflict — or nothing there yet — writes and
    // returns the fresh mtime/size in the same call, which is what lets
    // tools/files.ts skip the separate post-write stat it used to need.
    writeFile: async (
      _pool: unknown,
      _host: HostEntry,
      p: string,
      content: string,
      opts?: { checkConflict?: boolean; expectedMtime?: number; expectedSize?: number },
    ) => {
      const exists = p in remoteFiles;
      if (exists && opts?.checkConflict) {
        const current = { mtime: remoteMtimes[p] ?? 0, size: remoteFiles[p].length };
        const bothGiven = opts.expectedMtime !== undefined && opts.expectedSize !== undefined;
        const matches =
          bothGiven && opts.expectedMtime === current.mtime && opts.expectedSize === current.size;
        if (!matches) {
          return {
            conflict: true as const,
            reason: bothGiven ? ('changed' as const) : ('exists-unseen' as const),
            current,
          };
        }
      }
      writes.push({ path: p, content });
      remoteChange(p, content);
      return {
        conflict: false as const,
        path: p,
        bytes: content.length,
        mtime: remoteMtimes[p],
        size: content.length,
      };
    },
    listDir: async (_pool: unknown, _host: HostEntry, p: string) => ({ path: p, entries: [] }),
  };
});

function makeCtx(target: { host: string; cwd?: string } | null): ToolContext {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'be-ft-'));
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(home, '.ssh', 'hosts.json'), JSON.stringify(HOSTS));
  return {
    home,
    sessionId: 's1',
    target: () => target,
    hosts: () => HOSTS,
    pool: {} as ToolContext['pool'],
  };
}

async function registryFor(target: { host: string; cwd?: string } | null) {
  const { ToolRegistry } = await import('../src/tools/registry.js');
  const { registerFileTools } = await import('../src/tools/files.js');
  const registry = new ToolRegistry();
  registerFileTools(registry, makeCtx(target));
  return registry;
}

function payload(res: { content: Array<{ text: string }> }): Record<string, unknown> {
  return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

beforeEach(() => {
  remoteFiles = {};
  remoteMtimes = {};
  reads = [];
  writes = [];
});

describe('ssh_edit', () => {
  it('replaces a unique occurrence', async () => {
    remoteChange('/srv/app/nginx.conf', 'listen 80;\nroot /var/www;\n');
    const registry = await registryFor({ host: 'web-1', cwd: '/srv/app' });

    const res = await registry.call('ssh_edit', {
      path: '/srv/app/nginx.conf',
      oldString: 'listen 80;',
      newString: 'listen 8080;',
    });

    expect(payload(res)).toMatchObject({ ok: true, replaced: 1 });
    expect(remoteFiles['/srv/app/nginx.conf']).toBe('listen 8080;\nroot /var/www;\n');
  });

  it('refuses an ambiguous edit instead of changing the first match', async () => {
    remoteChange('/srv/app/nginx.conf', 'listen 80;\nlisten 80;\n');
    const registry = await registryFor({ host: 'web-1', cwd: '/srv/app' });

    const res = await registry.call('ssh_edit', {
      path: '/srv/app/nginx.conf',
      oldString: 'listen 80;',
      newString: 'listen 8080;',
    });

    expect(res.content[0].text).toContain('出现 2 次');
    expect(writes).toHaveLength(0);
    expect(remoteFiles['/srv/app/nginx.conf']).toBe('listen 80;\nlisten 80;\n');
  });

  it('reports a missing oldString rather than writing anything', async () => {
    remoteChange('/srv/app/nginx.conf', 'listen 80;\n');
    const registry = await registryFor({ host: 'web-1', cwd: '/srv/app' });

    const res = await registry.call('ssh_edit', {
      path: '/srv/app/nginx.conf',
      oldString: 'listen 443;',
      newString: 'x',
    });

    expect(res.content[0].text).toContain('不存在');
    expect(writes).toHaveLength(0);
  });

  it('changes every occurrence when replaceAll is asked for', async () => {
    remoteChange('/srv/app/nginx.conf', 'listen 80;\nlisten 80;\n');
    const registry = await registryFor({ host: 'web-1', cwd: '/srv/app' });

    const res = await registry.call('ssh_edit', {
      path: '/srv/app/nginx.conf',
      oldString: 'listen 80;',
      newString: 'listen 8080;',
      replaceAll: true,
    });

    expect(payload(res)).toMatchObject({ ok: true, replaced: 2 });
    expect(remoteFiles['/srv/app/nginx.conf']).toBe('listen 8080;\nlisten 8080;\n');
  });

  it('applies a batch of edits in one read-modify-write', async () => {
    remoteChange('/srv/app/nginx.conf', 'listen 80;\nroot /var/www;\nserver_name old;\n');
    const registry = await registryFor({ host: 'web-1', cwd: '/srv/app' });

    const res = await registry.call('ssh_edit', {
      path: '/srv/app/nginx.conf',
      edits: [
        { oldString: 'listen 80;', newString: 'listen 8080;' },
        { oldString: 'server_name old;', newString: 'server_name new;' },
      ],
    });

    expect(payload(res)).toMatchObject({ ok: true, replaced: 2, edits: 2 });
    expect(remoteFiles['/srv/app/nginx.conf']).toBe(
      'listen 8080;\nroot /var/www;\nserver_name new;\n',
    );
    // The point of batching: one round trip each way, not one per edit.
    expect(reads).toHaveLength(1);
    expect(writes).toHaveLength(1);
  });

  it('abandons the whole batch when one edit fails, leaving the file untouched', async () => {
    const original = 'listen 80;\nroot /var/www;\n';
    remoteChange('/srv/app/nginx.conf', original);
    const registry = await registryFor({ host: 'web-1', cwd: '/srv/app' });

    const res = await registry.call('ssh_edit', {
      path: '/srv/app/nginx.conf',
      edits: [
        { oldString: 'listen 80;', newString: 'listen 8080;' },
        { oldString: 'nowhere in the file', newString: 'x' },
      ],
    });

    expect(res.content[0].text).toContain('edits[1]');
    expect(writes).toHaveLength(0);
    expect(remoteFiles['/srv/app/nginx.conf']).toBe(original);
  });
});

/**
 * Whole-file overwrite is the one operation here that can destroy work nobody
 * asked about — including work done by a person or a service on the far side.
 */
describe('ssh_write overwrite guard', () => {
  it('creates a file that does not exist yet without ceremony', async () => {
    const registry = await registryFor({ host: 'web-1', cwd: '/srv/app' });

    const res = await registry.call('ssh_write', { path: '/srv/app/new.conf', content: 'a' });

    expect(payload(res)).toMatchObject({ ok: true });
    expect(remoteFiles['/srv/app/new.conf']).toBe('a');
  });

  it('refuses to overwrite a file this session never read', async () => {
    remoteChange('/srv/app/nginx.conf', 'important config\n');
    const registry = await registryFor({ host: 'web-1', cwd: '/srv/app' });

    const res = await registry.call('ssh_write', { path: '/srv/app/nginx.conf', content: 'x' });

    expect(res.content[0].text).toContain('没有读过');
    expect(writes).toHaveLength(0);
    expect(remoteFiles['/srv/app/nginx.conf']).toBe('important config\n');
  });

  it('allows the overwrite once the file has been read', async () => {
    remoteChange('/srv/app/nginx.conf', 'old\n');
    const registry = await registryFor({ host: 'web-1', cwd: '/srv/app' });

    await registry.call('ssh_read', { path: '/srv/app/nginx.conf' });
    const res = await registry.call('ssh_write', { path: '/srv/app/nginx.conf', content: 'new\n' });

    expect(payload(res)).toMatchObject({ ok: true });
    expect(remoteFiles['/srv/app/nginx.conf']).toBe('new\n');
  });

  it('refuses when the remote changed between the read and the write', async () => {
    remoteChange('/srv/app/nginx.conf', 'old\n');
    const registry = await registryFor({ host: 'web-1', cwd: '/srv/app' });
    await registry.call('ssh_read', { path: '/srv/app/nginx.conf' });

    // Somebody else edits the file on the box.
    remoteChange('/srv/app/nginx.conf', 'theirs\n');

    const res = await registry.call('ssh_write', { path: '/srv/app/nginx.conf', content: 'mine\n' });

    expect(res.content[0].text).toContain('被改动');
    expect(writes).toHaveLength(0);
    expect(remoteFiles['/srv/app/nginx.conf']).toBe('theirs\n');
  });

  it('does not make ssh_edit ask for a read it already did itself', async () => {
    remoteChange('/srv/app/nginx.conf', 'listen 80;\n');
    const registry = await registryFor({ host: 'web-1', cwd: '/srv/app' });

    const edited = await registry.call('ssh_edit', {
      path: '/srv/app/nginx.conf',
      oldString: 'listen 80;',
      newString: 'listen 8080;',
    });
    expect(payload(edited)).toMatchObject({ ok: true });

    // And the edit leaves the file writable, since it is now the seen version.
    const written = await registry.call('ssh_write', {
      path: '/srv/app/nginx.conf',
      content: 'rewritten\n',
    });
    expect(payload(written)).toMatchObject({ ok: true });
  });
});

describe('path resolution', () => {
  it('resolves a relative path against the session working directory', async () => {
    remoteChange('/srv/app/conf/nginx.conf', 'a');
    const registry = await registryFor({ host: 'web-1', cwd: '/srv/app' });

    await registry.call('ssh_read', { path: 'conf/nginx.conf' });

    expect(reads).toEqual(['/srv/app/conf/nginx.conf']);
  });

  it('leaves an absolute path alone', async () => {
    remoteChange('/etc/hosts', 'a');
    const registry = await registryFor({ host: 'web-1', cwd: '/srv/app' });

    await registry.call('ssh_read', { path: '/etc/hosts' });

    expect(reads).toEqual(['/etc/hosts']);
  });

  it('will not guess a base directory for an unbound session', async () => {
    const registry = await registryFor(null);

    const res = await registry.call('ssh_read', { host: 'web-1', path: 'conf/nginx.conf' });

    expect(res.content[0].text).toContain('需要工作目录');
    expect(reads).toHaveLength(0);
  });

  it('does not carry the session directory onto a different machine', async () => {
    const registry = await registryFor({ host: 'web-1', cwd: '/srv/app' });

    const res = await registry.call('ssh_read', { host: 'db-2', path: 'conf/nginx.conf' });

    expect(res.content[0].text).toContain('需要工作目录');
    expect(reads).toHaveLength(0);
  });
});

describe('tool surface', () => {
  it('registers the six remote file tools', async () => {
    const registry = await registryFor({ host: 'web-1' });
    const names = registry.list().map((t) => t.name);
    for (const name of ['ssh_list', 'ssh_glob', 'ssh_read', 'ssh_write', 'ssh_edit', 'ssh_grep']) {
      expect(names).toContain(name);
    }
  });
});
