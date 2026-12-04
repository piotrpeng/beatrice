/**
 * fileservice lifecycle: pidfile orphan cleanup, no pkill, no feature gate.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { encodeNdjsonFrame } from '../src/fileservice/codec.js';
import {
  buildOrphanCleanupScript,
  buildUninstallScript,
  getFileServiceClient,
  ownedPidfilePath,
  resetFileserviceState,
} from '../src/fileservice/lifecycle.js';
import { FILE_SERVICE_BUNDLE_VERSION, FILE_SERVICE_SCHEMA_VERSION } from '../src/fileservice/protocol.js';
import type { HostEntry } from '../src/hoststore.js';
import type { SshPool } from '../src/ssh2/pool.js';

const HOST: HostEntry = { id: 'web-1', host: '10.0.0.1', port: 22, user: 'deploy', auth: 'key' };

afterEach(() => {
  resetFileserviceState();
});

describe('buildOrphanCleanupScript', () => {
  const script = buildOrphanCleanupScript({
    pidfilePath: '/home/deploy/.kwork-fs/0.1.0/file-service.pid',
    identityNeedle: 'file-service.mjs',
  });

  it('confirms the pid is still alive before killing', () => {
    expect(script).toContain('kill -0');
  });

  it('identifies the process via ps or /proc cmdline', () => {
    expect(script.includes('/proc/') || script.includes('ps -p')).toBe(true);
  });

  it('requires the file-service.mjs identity needle', () => {
    expect(script).toContain('file-service.mjs');
  });

  it('never uses a process-name sweep', () => {
    expect(script).not.toMatch(/p[\u006B]ill/);
  });

  it('uses break, not exit, so it can be inlined', () => {
    expect(script).toContain('break');
    expect(script).not.toMatch(/\bexit\b/);
  });
});

describe('buildUninstallScript', () => {
  const script = buildUninstallScript();

  it('cleans every version pid then removes the install tree', () => {
    expect(script).toContain('rm -rf');
    expect(script).toContain('.kwork-fs');
    // 各进程的 file-service.<token>.pid 和旧版无 token 的 file-service.pid 都要清。
    expect(script).toContain('file-service*.pid');
    expect(script).toContain('kill -0');
  });

  it('never uses a process-name sweep', () => {
    expect(script).not.toMatch(/p[\u006B]ill/);
  });
});

describe('ownedPidfilePath', () => {
  it('gives each process its own pidfile so they never reap each other', async () => {
    const base = '$HOME/.kwork-fs/v1/file-service.pid';
    const mine = ownedPidfilePath(base);
    expect(mine).toMatch(/^\$HOME\/\.kwork-fs\/v1\/file-service\.[0-9a-f]{12}\.pid$/);
    expect(ownedPidfilePath(base)).toBe(mine);

    // 另一个进程（helper daemon 与会话 MCP 各自加载一份模块）拿到的是另一个 pidfile。
    vi.resetModules();
    const other = await import('../src/fileservice/lifecycle.js');
    expect(other.ownedPidfilePath(base)).not.toBe(mine);
    expect(buildOrphanCleanupScript({ pidfilePath: mine, identityNeedle: 'x' })).not.toContain(
      other.ownedPidfilePath(base),
    );
  });
});

describe('getFileServiceClient', () => {
  it('attempts install with no feature gate (probes the host)', async () => {
    let exec = 0;
    let execStream = 0;
    const pool = {
      exec: async () => {
        exec += 1;
        return { stdout: '', stderr: '', exitCode: 0, truncated: false };
      },
      execStream: async () => {
        execStream += 1;
        throw new Error('should not start a stream');
      },
    } as unknown as SshPool;

    const client = await getFileServiceClient(pool, HOST, { bundleBytes: Buffer.from('noop') });

    // Probe runs and fails (empty probe output → home not writable), so no client;
    // the point is that nothing short-circuits before touching the host.
    expect(client).toBeNull();
    expect(exec).toBeGreaterThan(0);
    expect(execStream).toBe(0);
  });

  it('re-installs and reconnects once on a schema mismatch at handshake, then gives up (no loop)', async () => {
    // A probe that reports the bundle already present and version-matching
    // (so `ensureInstalled` on its own has no reason to re-upload) — the
    // mismatch this test drives comes from the handshake itself, the
    // residual race `connectFresh`'s retry exists for.
    const probeStdout = (): string => {
      const home = '/home/deploy';
      const fsRoot = `${home}/.kwork-fs`;
      const bundlePath = `${fsRoot}/${FILE_SERVICE_BUNDLE_VERSION}/file-service.mjs`;
      return (
        [
          `HOME ${home}`,
          `NODE_BIN /usr/bin/node`,
          `NODE_VERSION 22.14.0`,
          `ARCH x86_64`,
          `LIBC gnu`,
          `FS_ROOT ${fsRoot}`,
          `FS_BIN ${bundlePath}`,
          `FS_PRESENT 1`,
          `FS_VERSION_JSON ${JSON.stringify({
            schemaVersion: FILE_SERVICE_SCHEMA_VERSION,
            bundleVersion: FILE_SERVICE_BUNDLE_VERSION,
          })}`,
          `HOME_WRITABLE 1`,
          `NOEXEC 0`,
          `DISK_FREE 10000000`,
        ].join('\n') + '\n'
      );
    };

    /** A daemon exec channel that answers its own handshake with a fixed schemaVersion. */
    function makeDaemonStream(schemaVersion: number) {
      const stdout = new Set<(chunk: string) => void>();
      const close = new Set<(info: { code: number | null; signal: string | null }) => void>();
      const stream = {
        write(data: string | Buffer) {
          const line = (typeof data === 'string' ? data : data.toString('utf8')).trim();
          const req = JSON.parse(line) as { id: number; method: string };
          if (req.method === 'handshake') {
            queueMicrotask(() => {
              const frame = encodeNdjsonFrame({
                id: req.id,
                ok: true,
                result: {
                  schemaVersion,
                  bundleVersion: FILE_SERVICE_BUNDLE_VERSION,
                  pid: 1234,
                  platform: 'linux',
                  rgAvailable: false,
                },
              });
              for (const cb of stdout) cb(frame);
            });
          }
        },
        onStdout(cb: (chunk: string) => void) {
          stdout.add(cb);
          return () => stdout.delete(cb);
        },
        onStderr() {
          return () => {};
        },
        onClose(cb: (info: { code: number | null; signal: string | null }) => void) {
          close.add(cb);
          return () => close.delete(cb);
        },
        onError() {
          return () => {};
        },
        // Real transports fire `close` asynchronously after the process
        // actually exits; kill() itself doesn't need to for this test.
        kill() {},
      };
      return stream as unknown as Awaited<ReturnType<SshPool['execStream']>>;
    }

    let execCalls = 0;
    let bundleUploads = 0;
    let execStreamCalls = 0;
    const pool = {
      exec: async (_host: HostEntry, command: string, opts?: { input?: string | Buffer }) => {
        execCalls += 1;
        if (Buffer.isBuffer(opts?.input)) {
          if (command.includes('file-service.mjs')) bundleUploads += 1;
          return { stdout: '', stderr: '', exitCode: 0, truncated: false };
        }
        if (command === 'bash -l -s') {
          return { stdout: probeStdout(), stderr: '', exitCode: 0, truncated: false };
        }
        // Orphan-cleanup script — a no-op success is all it needs here.
        return { stdout: '', stderr: '', exitCode: 0, truncated: false };
      },
      execStream: async () => {
        execStreamCalls += 1;
        // First daemon reports the wrong schema; the forced-reinstall retry's
        // daemon reports the right one.
        return execStreamCalls === 1
          ? makeDaemonStream(FILE_SERVICE_SCHEMA_VERSION + 1)
          : makeDaemonStream(FILE_SERVICE_SCHEMA_VERSION);
      },
    } as unknown as SshPool;

    const client = await getFileServiceClient(pool, HOST, { bundleBytes: Buffer.from('noop') });

    expect(client).not.toBeNull();
    expect(client?.isDead).toBe(false);
    // Exactly one retry: two daemon spawns, one forced bundle re-upload —
    // not an unbounded loop even though the probe kept saying "fine".
    expect(execStreamCalls).toBe(2);
    expect(bundleUploads).toBe(1);
  });
});
