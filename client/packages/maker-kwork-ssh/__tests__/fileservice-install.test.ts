import { describe, expect, it } from 'vitest';

import type { HostEntry } from '../src/hoststore.js';
import { FILE_SERVICE_SCHEMA_VERSION } from '../src/fileservice/protocol.js';
import {
  FileServiceInstallError,
  MIN_NODE_MAJOR,
  buildProbeScript,
  ensureInstalled,
  layoutFor,
  parseProbeOutput,
  probeFileService,
} from '../src/fileservice/install.js';

const HOST: HostEntry = { id: 'web-1', host: '10.0.0.1', port: 22, user: 'deploy', auth: 'key' };
const BUNDLE_VERSION = '0.1.0';
const BUNDLE_BYTES = Buffer.from('file-service-bundle');

const MATCHING_FS_VERSION = { schemaVersion: FILE_SERVICE_SCHEMA_VERSION, bundleVersion: BUNDLE_VERSION };

interface ProbeState {
  home?: string;
  nodeBin?: string | null;
  nodeVersion?: string | null;
  arch?: string;
  libc?: string;
  fsRoot?: string;
  bundlePath?: string;
  bundlePresent?: boolean;
  /**
   * What `--version` reports for the installed bundle. `undefined` with
   * `bundlePresent: true` defaults to a version matching what this client
   * expects — set it explicitly (or `null`) to simulate a stale/corrupt
   * bundle that's present but not usable.
   */
  fsVersion?: { schemaVersion: number; bundleVersion: string } | null;
  homeWritable?: boolean;
  noexec?: boolean;
  diskFreeKb?: number | null;
}

function formatProbe(p: ProbeState): string {
  const home = p.home ?? '/home/x';
  const fsRoot = p.fsRoot ?? `${home}/.kwork-fs`;
  const bundlePath = p.bundlePath ?? `${fsRoot}/${BUNDLE_VERSION}/file-service.mjs`;
  const lines: string[] = [`HOME ${home}`];
  if (p.nodeBin) {
    lines.push(`NODE_BIN ${p.nodeBin}`);
    lines.push(`NODE_VERSION ${p.nodeVersion ?? '22.14.0'}`);
  } else {
    lines.push('NODE_MISSING');
  }
  lines.push(`ARCH ${p.arch ?? 'x86_64'}`);
  lines.push(`LIBC ${p.libc ?? 'gnu'}`);
  lines.push(`FS_ROOT ${fsRoot}`);
  lines.push(`FS_BIN ${bundlePath}`);
  lines.push(`FS_PRESENT ${p.bundlePresent ? '1' : '0'}`);
  // Mirrors buildProbeScript: only probed when a bundle exists and a node
  // binary was found to run it with.
  const fsVersion =
    p.bundlePresent && p.nodeBin ? (p.fsVersion === undefined ? MATCHING_FS_VERSION : p.fsVersion) : null;
  lines.push(`FS_VERSION_JSON ${fsVersion ? JSON.stringify(fsVersion) : ''}`);
  lines.push(`HOME_WRITABLE ${p.homeWritable === false ? '0' : '1'}`);
  lines.push(`NOEXEC ${p.noexec ? '1' : '0'}`);
  if (p.diskFreeKb === null) lines.push('DISK_FREE');
  else lines.push(`DISK_FREE ${p.diskFreeKb ?? 10_000_000}`);
  return lines.join('\n') + '\n';
}

interface ExecCall {
  command: string;
  input?: string | Buffer;
  timeoutMs?: number;
}

function makePool(initial: ProbeState) {
  const state: ProbeState = { ...initial };
  const calls: ExecCall[] = [];
  return {
    calls,
    async exec(
      _host: HostEntry,
      command: string,
      opts?: { input?: string | Buffer; timeoutMs?: number },
    ) {
      calls.push({ command, input: opts?.input, timeoutMs: opts?.timeoutMs });
      if (Buffer.isBuffer(opts?.input)) {
        if (command.includes('file-service.mjs')) {
          state.bundlePresent = true;
          state.fsVersion = MATCHING_FS_VERSION;
        } else {
          const home = state.home ?? '/home/x';
          state.nodeBin = `${home}/.kwork-fs/node-${process.versions.node}/bin/node`;
          state.nodeVersion = process.versions.node;
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      return { stdout: formatProbe(state), stderr: '', exitCode: 0 };
    },
  };
}

describe('buildProbeScript', () => {
  it('uses ~/.kwork-fs, probes the installed bundle version, and never mentions pkill or .xdt-server', () => {
    const probe = buildProbeScript(BUNDLE_VERSION);
    expect(probe).toContain('.kwork-fs');
    expect(probe).toContain(String(MIN_NODE_MAJOR));
    expect(probe).toContain('uname -m');
    expect(probe).toContain('--version');
    expect(probe).not.toContain('.xdt-server');
    expect(probe).not.toContain('pkill');
  });
});

describe('layoutFor', () => {
  it('builds versioned paths under ~/.kwork-fs', () => {
    expect(layoutFor('/home/x', '0.1.0', '22.14.0')).toEqual({
      fsRoot: '/home/x/.kwork-fs',
      versionDir: '/home/x/.kwork-fs/0.1.0',
      bundlePath: '/home/x/.kwork-fs/0.1.0/file-service.mjs',
      pidfilePath: '/home/x/.kwork-fs/0.1.0/file-service.pid',
      nodeDir: '/home/x/.kwork-fs/node-22.14.0',
    });
  });
});

describe('parseProbeOutput', () => {
  it('NODE_MISSING', () => {
    const parsed = parseProbeOutput(
      formatProbe({ nodeBin: null, bundlePresent: false, homeWritable: true, noexec: false }),
    );
    expect(parsed.nodeBin).toBeNull();
    expect(parsed.nodeVersion).toBeNull();
    expect(parsed.home).toBe('/home/x');
    expect(parsed.arch).toBe('x86_64');
    expect(parsed.libc).toBe('gnu');
    expect(parsed.bundlePresent).toBe(false);
  });

  it('有 node', () => {
    const parsed = parseProbeOutput(
      formatProbe({
        nodeBin: '/usr/bin/node',
        nodeVersion: '22.14.0',
        bundlePresent: true,
      }),
    );
    expect(parsed.nodeBin).toBe('/usr/bin/node');
    expect(parsed.nodeVersion).toBe('22.14.0');
    expect(parsed.bundlePresent).toBe(true);
    expect(parsed.bundlePath).toBe('/home/x/.kwork-fs/0.1.0/file-service.mjs');
  });

  it('HOME_WRITABLE 0', () => {
    const parsed = parseProbeOutput(formatProbe({ homeWritable: false, nodeBin: '/usr/bin/node' }));
    expect(parsed.homeWritable).toBe(false);
  });

  it('NOEXEC 1', () => {
    const parsed = parseProbeOutput(formatProbe({ noexec: true, nodeBin: '/usr/bin/node' }));
    expect(parsed.noexec).toBe(true);
  });
});

describe('probeFileService', () => {
  it('runs bash -l -s with the probe script on stdin', async () => {
    const pool = makePool({ nodeBin: '/usr/bin/node', bundlePresent: true });
    const result = await probeFileService(pool, HOST, BUNDLE_VERSION);
    expect(pool.calls).toHaveLength(1);
    expect(pool.calls[0]?.command).toBe('bash -l -s');
    expect(typeof pool.calls[0]?.input).toBe('string');
    expect(String(pool.calls[0]?.input)).toContain('.kwork-fs');
    expect(result.fsRoot).toBe('/home/x/.kwork-fs');
  });
});

describe('ensureInstalled', () => {
  it('已有 bundle → uploaded=false，不写第二次', async () => {
    const pool = makePool({
      nodeBin: '/usr/bin/node',
      nodeVersion: '22.14.0',
      bundlePresent: true,
    });
    const info = await ensureInstalled(pool, HOST, {
      bundleVersion: BUNDLE_VERSION,
      bundleBytes: BUNDLE_BYTES,
    });
    expect(info.uploaded).toBe(false);
    expect(info.bundlePath).toBe('/home/x/.kwork-fs/0.1.0/file-service.mjs');
    expect(info.pidfilePath).toBe('/home/x/.kwork-fs/0.1.0/file-service.pid');
    expect(info.nodeBin).toBe('/usr/bin/node');
    expect(pool.calls.filter((c) => Buffer.isBuffer(c.input))).toHaveLength(0);
  });

  it('home 不可写 → HOME_NOT_WRITABLE', async () => {
    const pool = makePool({ homeWritable: false, nodeBin: '/usr/bin/node', bundlePresent: false });
    await expect(
      ensureInstalled(pool, HOST, { bundleVersion: BUNDLE_VERSION, bundleBytes: BUNDLE_BYTES }),
    ).rejects.toMatchObject({ code: 'HOME_NOT_WRITABLE' });
    expect(pool.calls.filter((c) => Buffer.isBuffer(c.input))).toHaveLength(0);
  });

  it('noexec → NOEXEC', async () => {
    const pool = makePool({ noexec: true, nodeBin: '/usr/bin/node', bundlePresent: false });
    const err = await ensureInstalled(pool, HOST, {
      bundleVersion: BUNDLE_VERSION,
      bundleBytes: BUNDLE_BYTES,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FileServiceInstallError);
    expect((err as FileServiceInstallError).code).toBe('NOEXEC');
  });

  it('无 node 且 arch 不支持 → ARCH_UNSUPPORTED', async () => {
    const pool = makePool({
      nodeBin: null,
      arch: 'ppc64le',
      bundlePresent: false,
    });
    await expect(
      ensureInstalled(pool, HOST, { bundleVersion: BUNDLE_VERSION, bundleBytes: BUNDLE_BYTES }),
    ).rejects.toMatchObject({ code: 'ARCH_UNSUPPORTED' });
  });

  it('无 node 且注入 supplyNode → 有一次 Buffer input 的 node 上传和一次 bundle 上传', async () => {
    const pool = makePool({
      nodeBin: null,
      arch: 'x86_64',
      libc: 'gnu',
      bundlePresent: false,
    });
    const nodeBytes = Buffer.from('fake-node-binary');
    const info = await ensureInstalled(pool, HOST, {
      bundleVersion: BUNDLE_VERSION,
      bundleBytes: BUNDLE_BYTES,
      supplyNode: async (arch, libc) => {
        expect(arch).toBe('x64');
        expect(libc).toBe('gnu');
        return nodeBytes;
      },
    });
    const bufferCalls = pool.calls.filter((c) => Buffer.isBuffer(c.input));
    expect(bufferCalls).toHaveLength(2);
    expect(bufferCalls[0]?.input).toBe(nodeBytes);
    expect(bufferCalls[0]?.command).toContain('cat >');
    expect(bufferCalls[0]?.command).toContain(`node-${process.versions.node}`);
    expect(bufferCalls[0]?.timeoutMs).toBe(60_000);
    // Uploads write to a same-directory temp file and `mv -f` it into place
    // rather than `cat`-ing straight into the final path — a connection
    // that dies mid-upload must leave the old file intact, not a truncated
    // one sitting where the daemon expects a complete bundle.
    expect(bufferCalls[0]?.command).toContain('.upload.$$');
    expect(bufferCalls[0]?.command).toContain('mv -f');
    expect(bufferCalls[1]?.input).toBe(BUNDLE_BYTES);
    expect(bufferCalls[1]?.command).toContain('file-service.mjs');
    expect(bufferCalls[1]?.command).toContain('mv -f');
    expect(info.uploaded).toBe(true);
    expect(info.nodeBin).toContain('/.kwork-fs/node-');
    expect(info.bundlePath).toBe('/home/x/.kwork-fs/0.1.0/file-service.mjs');
  });

  it('bundle 文件存在但 --version 报告的 schema 与本客户端不一致 → 视为不可用，重新上传', async () => {
    const pool = makePool({
      nodeBin: '/usr/bin/node',
      nodeVersion: '22.14.0',
      bundlePresent: true,
      // Directory name (bundleVersion) matches, but the daemon's own
      // reported schemaVersion has drifted — exactly the ca7beafa4-style
      // gap BF-005 was about: presence alone said "fine", it wasn't.
      fsVersion: { schemaVersion: FILE_SERVICE_SCHEMA_VERSION + 1, bundleVersion: BUNDLE_VERSION },
    });
    const info = await ensureInstalled(pool, HOST, {
      bundleVersion: BUNDLE_VERSION,
      bundleBytes: BUNDLE_BYTES,
    });
    const bufferCalls = pool.calls.filter((c) => Buffer.isBuffer(c.input));
    expect(bufferCalls).toHaveLength(1);
    expect(bufferCalls[0]?.command).toContain('file-service.mjs');
    expect(info.uploaded).toBe(true);
  });

  it('bundle 存在但从未成功探测过版本（--version 失败/输出不可解析） → 视为不可用，重新上传', async () => {
    const pool = makePool({
      nodeBin: '/usr/bin/node',
      nodeVersion: '22.14.0',
      bundlePresent: true,
      fsVersion: null,
    });
    const info = await ensureInstalled(pool, HOST, {
      bundleVersion: BUNDLE_VERSION,
      bundleBytes: BUNDLE_BYTES,
    });
    expect(info.uploaded).toBe(true);
  });

  it('force:true 即便版本匹配也重新上传', async () => {
    const pool = makePool({
      nodeBin: '/usr/bin/node',
      nodeVersion: '22.14.0',
      bundlePresent: true,
    });
    const info = await ensureInstalled(pool, HOST, {
      bundleVersion: BUNDLE_VERSION,
      bundleBytes: BUNDLE_BYTES,
      force: true,
    });
    expect(info.uploaded).toBe(true);
  });
});
