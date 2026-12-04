/**
 * Remote file-service install: probe the host, optionally drop a Node binary
 * into ~/.kwork-fs/node-<ver>/, and upload file-service.mjs into a
 * per-bundle-version directory. Skips the upload when a bundle already sits
 * there and reports the version this client expects (probed via
 * `--version`, not just file presence — a truncated upload or a build whose
 * schema drifted without a directory-name bump both look "present" but
 * are not usable); re-uploads over it atomically otherwise. Never starts
 * the daemon.
 */

import { readFile } from 'node:fs/promises';

import type { HostEntry } from '../hoststore.js';
import { shellQuote } from '../target.js';
import { FILE_SERVICE_SCHEMA_VERSION } from './protocol.js';

export const MIN_NODE_MAJOR = 20;

const MIN_DISK_FREE_KB = 64 * 1024;
const PROBE_TIMEOUT_MS = 15_000;
const UPLOAD_TIMEOUT_MS = 60_000;

export type InstallErrorCode =
  | 'ARCH_UNSUPPORTED'
  | 'HOME_NOT_WRITABLE'
  | 'NOEXEC'
  | 'DISK_FULL'
  | 'NODE_INSTALL_FAILED'
  | 'BUNDLE_START_FAILED';

export class FileServiceInstallError extends Error {
  readonly code: InstallErrorCode;
  constructor(code: InstallErrorCode, message: string) {
    super(message);
    this.name = 'FileServiceInstallError';
    this.code = code;
  }
}

export interface ProbeResult {
  home: string;
  nodeBin: string | null;
  nodeVersion: string | null;
  arch: string;
  libc: 'gnu' | 'musl' | 'unknown';
  fsRoot: string;
  bundlePath: string;
  bundlePresent: boolean;
  /**
   * What the installed bundle itself reports via `--version`, when a node
   * binary was available to run it. `null` when no bundle is present, the
   * probe couldn't run it (e.g. no usable node yet), or its output wasn't
   * parseable JSON — any of which must be treated the same as "not usable".
   */
  fsVersion: { schemaVersion: number; bundleVersion: string } | null;
  homeWritable: boolean;
  noexec: boolean;
  diskFreeKb: number | null;
}

export interface InstalledInfo {
  home: string;
  nodeBin: string;
  bundlePath: string;
  bundleVersion: string;
  pidfilePath: string;
  uploaded: boolean;
}

export interface FileServiceExecPool {
  exec(
    host: HostEntry,
    command: string,
    opts?: { input?: string | Buffer; timeoutMs?: number },
  ): Promise<{ stdout: string; stderr: string; exitCode: number | null }>;
}

export function layoutFor(
  home: string,
  bundleVersion: string,
  nodeVersion?: string,
): {
  fsRoot: string;
  versionDir: string;
  bundlePath: string;
  pidfilePath: string;
  nodeDir: string;
} {
  const fsRoot = posixJoin(stripTrailingSlash(home), '.kwork-fs');
  const versionDir = posixJoin(fsRoot, bundleVersion);
  return {
    fsRoot,
    versionDir,
    bundlePath: posixJoin(versionDir, 'file-service.mjs'),
    pidfilePath: posixJoin(versionDir, 'file-service.pid'),
    nodeDir: posixJoin(fsRoot, `node-${nodeVersion ?? ''}`),
  };
}

/**
 * Writes stdin to a same-directory temp file, then `mv -f`s it over the
 * destination. `mv` within one directory is a rename, atomic on POSIX, so a
 * reader never observes a partially-written bundle — either the old file or
 * the complete new one, never a truncated one from a connection that died
 * mid-upload.
 */
function buildUploadScriptWithMode(remotePath: string, mode: '644' | '755'): string {
  return [
    `DEST=${shellQuote(remotePath)}`,
    `TMP="$DEST.upload.$$"`,
    `mkdir -p "$(dirname "$DEST")" && cat > "$TMP" && chmod ${mode} "$TMP" && mv -f "$TMP" "$DEST" || { rm -f "$TMP"; exit 1; }`,
  ].join('\n');
}

export function buildProbeScript(bundleVersion: string): string {
  return `#!/usr/bin/env bash
set -u
BUNDLE_VERSION=${shellQuote(bundleVersion)}
MIN_MAJOR=${MIN_NODE_MAJOR}
HOME_DIR="\${HOME:-}"
printf 'HOME %s\\n' "\$HOME_DIR"

FS_ROOT="\$HOME_DIR/.kwork-fs"
FS_BIN="\$FS_ROOT/\$BUNDLE_VERSION/file-service.mjs"
printf 'FS_ROOT %s\\n' "\$FS_ROOT"
printf 'FS_BIN %s\\n' "\$FS_BIN"
if [ -f "\$FS_BIN" ]; then
  FS_PRESENT=1
else
  FS_PRESENT=0
fi
printf 'FS_PRESENT %s\\n' "\$FS_PRESENT"

ARCH="\$(uname -m 2>/dev/null || true)"
printf 'ARCH %s\\n' "\$ARCH"

LIBC=unknown
if command -v ldd >/dev/null 2>&1; then
  LDD_OUT="\$(ldd --version 2>&1 || true)"
  case "\$LDD_OUT" in
    *musl*|*MUSL*) LIBC=musl ;;
    *) LIBC=gnu ;;
  esac
fi
printf 'LIBC %s\\n' "\$LIBC"

node_version_of() {
  "\$1" -p 'process.versions.node' 2>/dev/null || true
}

node_usable() {
  local bin="\$1"
  local ver major
  [ -n "\$bin" ] && [ -x "\$bin" ] || return 1
  ver="\$(node_version_of "\$bin")"
  [ -n "\$ver" ] || return 1
  major="\${ver%%.*}"
  major="\${major#v}"
  [ "\$major" -ge "\$MIN_MAJOR" ] 2>/dev/null
}

NODE_BIN=""
NODE_VERSION=""
PATH_NODE="\$(command -v node 2>/dev/null || true)"
if node_usable "\$PATH_NODE"; then
  NODE_BIN="\$PATH_NODE"
  NODE_VERSION="\$(node_version_of "\$PATH_NODE")"
else
  for cand in "\$FS_ROOT"/node-*/bin/node; do
    if node_usable "\$cand"; then
      NODE_BIN="\$cand"
      NODE_VERSION="\$(node_version_of "\$cand")"
      break
    fi
  done
fi

if [ -n "\$NODE_BIN" ]; then
  printf 'NODE_BIN %s\\n' "\$NODE_BIN"
  printf 'NODE_VERSION %s\\n' "\$NODE_VERSION"
else
  printf 'NODE_MISSING\\n'
fi

FS_VERSION_JSON=""
if [ "\$FS_PRESENT" = "1" ] && [ -n "\$NODE_BIN" ]; then
  FS_VERSION_JSON="\$("\$NODE_BIN" "\$FS_BIN" --version </dev/null 2>/dev/null || true)"
fi
printf 'FS_VERSION_JSON %s\\n' "\$FS_VERSION_JSON"

HOME_WRITABLE=0
WTEST="\$HOME_DIR/.kwork-fs-wtest-\$\$"
if [ -n "\$HOME_DIR" ] && ( : > "\$WTEST" ) 2>/dev/null; then
  HOME_WRITABLE=1
  rm -f "\$WTEST"
fi
printf 'HOME_WRITABLE %s\\n' "\$HOME_WRITABLE"

NOEXEC=1
NTEST="\$HOME_DIR/.kwork-fs-ntest-\$\$"
if printf '#!/bin/sh\\nexit 0\\n' > "\$NTEST" 2>/dev/null; then
  chmod +x "\$NTEST" 2>/dev/null || true
  if "\$NTEST" >/dev/null 2>&1; then
    NOEXEC=0
  fi
  rm -f "\$NTEST"
fi
printf 'NOEXEC %s\\n' "\$NOEXEC"

DISK_FREE=""
if [ -n "\$HOME_DIR" ]; then
  DISK_FREE="\$(df -Pk "\$HOME_DIR" 2>/dev/null | awk 'NR==2 { print \$4 }' || true)"
fi
printf 'DISK_FREE %s\\n' "\$DISK_FREE"
exit 0
`;
}

export function parseProbeOutput(stdout: string): ProbeResult {
  const lines = stdout.split(/\r?\n/);
  const get = (prefix: string): string | null => {
    for (const line of lines) {
      if (line.startsWith(prefix + ' ')) return line.slice(prefix.length + 1).trim();
      if (line === prefix) return '';
    }
    return null;
  };

  const home = get('HOME') ?? '';
  const fsRoot = get('FS_ROOT') ?? (home ? posixJoin(home, '.kwork-fs') : '');
  const bundlePath = get('FS_BIN') ?? (fsRoot ? posixJoin(fsRoot, 'file-service.mjs') : '');
  const nodeMissing = lines.some((line) => line === 'NODE_MISSING');
  const nodeBinRaw = get('NODE_BIN');
  const nodeBin = nodeMissing || !nodeBinRaw ? null : nodeBinRaw;
  const nodeVersionRaw = get('NODE_VERSION');
  const nodeVersion = nodeBin ? (nodeVersionRaw || null) : null;

  const libcRaw = get('LIBC');
  const libc: ProbeResult['libc'] =
    libcRaw === 'musl' || libcRaw === 'gnu' || libcRaw === 'unknown' ? libcRaw : 'unknown';

  const diskRaw = get('DISK_FREE');
  let diskFreeKb: number | null = null;
  if (diskRaw) {
    const n = Number.parseInt(diskRaw, 10);
    if (Number.isFinite(n)) diskFreeKb = n;
  }

  const fsVersionRaw = get('FS_VERSION_JSON');
  let fsVersion: ProbeResult['fsVersion'] = null;
  if (fsVersionRaw) {
    try {
      const parsed: unknown = JSON.parse(fsVersionRaw);
      if (
        parsed &&
        typeof parsed === 'object' &&
        typeof (parsed as { schemaVersion?: unknown }).schemaVersion === 'number' &&
        typeof (parsed as { bundleVersion?: unknown }).bundleVersion === 'string'
      ) {
        fsVersion = parsed as { schemaVersion: number; bundleVersion: string };
      }
    } catch {
      // Not parseable JSON (truncated bundle, node crashed, `--version` not
      // supported by an ancient build) — treated the same as "no version
      // info", which ensureInstalled reads as "not usable, re-upload".
    }
  }

  return {
    home,
    nodeBin,
    nodeVersion,
    arch: get('ARCH') ?? '',
    libc,
    fsRoot,
    bundlePath,
    bundlePresent: get('FS_PRESENT') === '1',
    fsVersion,
    homeWritable: get('HOME_WRITABLE') === '1',
    noexec: get('NOEXEC') === '1',
    diskFreeKb,
  };
}

export async function probeFileService(
  pool: FileServiceExecPool,
  host: HostEntry,
  bundleVersion: string,
): Promise<ProbeResult> {
  const result = await pool.exec(host, 'bash -l -s', {
    input: buildProbeScript(bundleVersion),
    timeoutMs: PROBE_TIMEOUT_MS,
  });
  return parseProbeOutput(result.stdout);
}

/** Does the probed bundle match what this client expects, well enough to skip re-upload? */
function bundleVersionOk(probe: ProbeResult, expectedBundleVersion: string): boolean {
  return (
    probe.fsVersion !== null &&
    probe.fsVersion.schemaVersion === FILE_SERVICE_SCHEMA_VERSION &&
    probe.fsVersion.bundleVersion === expectedBundleVersion
  );
}

export async function ensureInstalled(
  pool: FileServiceExecPool,
  host: HostEntry,
  opts: {
    bundleVersion: string;
    bundleBytes: Buffer;
    supplyNode?: (arch: string, libc: string) => Promise<Buffer>;
    /** Re-upload even if the probe reports a matching version. */
    force?: boolean;
  },
): Promise<InstalledInfo> {
  const probe = await probeFileService(pool, host, opts.bundleVersion);
  if (!probe.homeWritable) {
    throw new FileServiceInstallError(
      'HOME_NOT_WRITABLE',
      `remote home is not writable: ${probe.home || '(empty)'}`,
    );
  }
  if (probe.noexec) {
    throw new FileServiceInstallError('NOEXEC', `remote home does not allow exec: ${probe.home}`);
  }

  const needNode = !probe.nodeBin;
  const needBundle =
    opts.force || !probe.bundlePresent || !bundleVersionOk(probe, opts.bundleVersion);
  if (
    (needNode || needBundle) &&
    probe.diskFreeKb !== null &&
    probe.diskFreeKb < MIN_DISK_FREE_KB
  ) {
    throw new FileServiceInstallError(
      'DISK_FULL',
      `remote disk free ${probe.diskFreeKb}KB is below ${MIN_DISK_FREE_KB}KB`,
    );
  }

  if (needNode) {
    const arch = normalizeArch(probe.arch);
    if (!arch) {
      throw new FileServiceInstallError(
        'ARCH_UNSUPPORTED',
        `unsupported remote arch: ${probe.arch || '(empty)'}`,
      );
    }
    let bytes: Buffer;
    try {
      bytes = opts.supplyNode
        ? await opts.supplyNode(arch, probe.libc)
        : await defaultSupplyNode(arch, probe.libc);
    } catch (err) {
      if (err instanceof FileServiceInstallError) throw err;
      throw new FileServiceInstallError(
        'NODE_INSTALL_FAILED',
        `failed to obtain node for ${arch}/${probe.libc}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const nodeDir = layoutFor(probe.home, opts.bundleVersion, process.versions.node).nodeDir;
    const nodeBinPath = posixJoin(nodeDir, 'bin', 'node');
    try {
      await uploadBytes(pool, host, nodeBinPath, bytes, '755');
    } catch (err) {
      if (err instanceof FileServiceInstallError) throw err;
      throw new FileServiceInstallError(
        'NODE_INSTALL_FAILED',
        `node upload failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  let uploaded = false;
  if (needBundle) {
    const bundlePath = probe.bundlePath || layoutFor(probe.home, opts.bundleVersion).bundlePath;
    try {
      await uploadBytes(pool, host, bundlePath, opts.bundleBytes, '644');
      uploaded = true;
    } catch (err) {
      if (err instanceof FileServiceInstallError) {
        throw err.code === 'NODE_INSTALL_FAILED'
          ? new FileServiceInstallError('BUNDLE_START_FAILED', err.message)
          : err;
      }
      throw new FileServiceInstallError(
        'BUNDLE_START_FAILED',
        `bundle upload failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const finalProbe =
    needNode || needBundle ? await probeFileService(pool, host, opts.bundleVersion) : probe;
  if (!finalProbe.nodeBin) {
    throw new FileServiceInstallError('NODE_INSTALL_FAILED', 'node missing after install');
  }
  if (!finalProbe.bundlePresent) {
    throw new FileServiceInstallError('BUNDLE_START_FAILED', 'bundle missing after upload');
  }
  if (needBundle && !bundleVersionOk(finalProbe, opts.bundleVersion)) {
    throw new FileServiceInstallError(
      'BUNDLE_START_FAILED',
      `bundle version mismatch after upload: ${JSON.stringify(finalProbe.fsVersion)}`,
    );
  }

  const layout = layoutFor(finalProbe.home, opts.bundleVersion, finalProbe.nodeVersion ?? undefined);
  return {
    home: finalProbe.home,
    nodeBin: finalProbe.nodeBin,
    bundlePath: finalProbe.bundlePath || layout.bundlePath,
    bundleVersion: opts.bundleVersion,
    pidfilePath: layout.pidfilePath,
    uploaded,
  };
}

async function defaultSupplyNode(arch: string, libc: string): Promise<Buffer> {
  const localArch = normalizeArch(process.arch) ?? process.arch;
  if (process.platform !== 'linux' || localArch !== arch) {
    throw new FileServiceInstallError(
      'ARCH_UNSUPPORTED',
      `cannot supply node for arch=${arch} libc=${libc} from ${process.platform}/${process.arch}`,
    );
  }
  try {
    return await readFile(process.execPath);
  } catch (err) {
    throw new FileServiceInstallError(
      'NODE_INSTALL_FAILED',
      `failed to read local node binary: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function uploadBytes(
  pool: FileServiceExecPool,
  host: HostEntry,
  remotePath: string,
  bytes: Buffer,
  mode: '644' | '755',
): Promise<void> {
  const script = buildUploadScriptWithMode(remotePath, mode);
  const result = await pool.exec(host, `bash -c ${shellQuote(script)}`, {
    input: bytes,
    timeoutMs: UPLOAD_TIMEOUT_MS,
  });
  if (result.exitCode !== 0) {
    const code: InstallErrorCode = remotePath.endsWith('file-service.mjs')
      ? 'BUNDLE_START_FAILED'
      : 'NODE_INSTALL_FAILED';
    throw new FileServiceInstallError(
      code,
      `upload failed: remote bash exit=${result.exitCode}: ${(result.stderr ?? '').trim().slice(0, 200) || '(no stderr)'}`,
    );
  }
}

function normalizeArch(unameM: string): 'x64' | 'arm64' | null {
  const a = unameM.trim().toLowerCase();
  if (a === 'x86_64' || a === 'amd64' || a === 'x64') return 'x64';
  if (a === 'aarch64' || a === 'arm64') return 'arm64';
  return null;
}

function stripTrailingSlash(p: string): string {
  return p.replace(/\/+$/, '');
}

function posixJoin(...parts: string[]): string {
  if (parts.length === 0) return '';
  const head = stripTrailingSlash(parts[0] ?? '');
  const rest = parts.slice(1).map((p) => p.replace(/^\/+|\/+$/g, ''));
  return [head, ...rest].filter((p) => p.length > 0).join('/');
}
