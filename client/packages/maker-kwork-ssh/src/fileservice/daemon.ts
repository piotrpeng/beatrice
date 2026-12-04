/**
 * daemon — remote file-service process.
 *
 * Production: `node file-service.mjs` reads NDJSON from stdin and writes
 * responses to stdout (stderr is logs). Tests call `runFileService(input, output)`
 * with in-memory streams. Paths are absolute on the remote disk; there is no
 * workdir/relPath layer.
 *
 * Each request runs independently and replies by id (order is not guaranteed).
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';

import { NdjsonLineDecoder, encodeNdjsonFrame } from './codec.js';
import {
  FILE_SERVICE_BUNDLE_VERSION,
  FILE_SERVICE_SCHEMA_VERSION,
  isFsRpcRequest,
  type FsRpcErrorCode,
  type FsRpcMethods,
  type FsRpcRequest,
  type RemoteEntryType,
  type RemoteFileTreeEvent,
  type RemoteSearchEvent,
} from './protocol.js';
import { StreamingSearchManager } from './search.js';
import { AbsolutePathWatchManager } from './watch.js';
import { trimPartialUtf8Tail } from '../utf8.js';

/** Refuse to pull more than this into a readFile result. Matches remotefs.ts. */
export const READ_MAX_BYTES = 2 * 1024 * 1024;

const TREE_IGNORE_DIRS = [
  '.git',
  'node_modules',
  '.venv',
  'venv',
  'target',
  'build',
  'dist',
  'out',
  '.next',
  '.turbo',
  '.vite',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  '.cache',
  'coverage',
] as const;

const CONTEXT_MAX = 20;
const GREP_MAX_OUTPUT_BYTES = 1024 * 1024;
const WRITE_TMP_SUFFIX = '.kwork-tmp';

type Params<M extends keyof FsRpcMethods> = FsRpcMethods[M]['params'];
type Result<M extends keyof FsRpcMethods> = FsRpcMethods[M]['result'];
type GrepOutputMode = FsRpcMethods['grep']['result']['outputMode'];

class FsError extends Error {
  readonly fsRpcCode: FsRpcErrorCode;
  constructor(code: FsRpcErrorCode, message: string) {
    super(message);
    this.name = 'FsError';
    this.fsRpcCode = code;
  }
}

function bad(message: string): never {
  throw new FsError('BAD_REQUEST', message);
}

function failed(message: string): never {
  throw new FsError('OPERATION_FAILED', message);
}

function requireString(v: unknown, name: string): string {
  if (typeof v !== 'string' || v.length === 0) bad(`param "${name}" must be a non-empty string`);
  return v;
}

/** Absolute on this process's platform (POSIX remote, Windows in unit tests). */
function requireAbsolute(v: unknown): string {
  const p = requireString(v, 'path');
  if (!path.isAbsolute(p)) bad(`remote path must be absolute: ${p}`);
  return p;
}

function typeFromStats(st: fs.Stats): RemoteEntryType {
  if (st.isSymbolicLink()) return 'link';
  if (st.isDirectory()) return 'dir';
  return 'file';
}

/**
 * Entry type after resolving a symlink to its target.
 *
 * The desktop tree has only file/directory, and collapses `link` to a file —
 * so a linked directory right-clicked for download was planned as a single
 * file and the remote read failed. A directory or regular file is relabelled;
 * a broken link or a special-file target (FIFO, socket, device) keeps `link`
 * so the existing checks still refuse it.
 */
async function resolvedType(full: string, st: fs.Stats): Promise<RemoteEntryType> {
  if (!st.isSymbolicLink()) return typeFromStats(st);
  try {
    const target = await fsPromises.stat(full);
    if (target.isDirectory()) return 'dir';
    if (target.isFile()) return 'file';
    return 'link';
  } catch {
    return 'link';
  }
}

function mtimeSec(st: fs.Stats): number {
  return Math.floor(st.mtimeMs / 1000);
}

function hasCommand(cmd: string): boolean {
  try {
    const r = spawnSync(cmd, ['--version'], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 3000,
    });
    return r.error == null;
  } catch {
    return false;
  }
}

export interface FileServiceLogger {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

export interface FileServiceDaemonOptions {
  logger?: FileServiceLogger;
  /** Test injection; production probes PATH once. */
  rgAvailable?: boolean;
}

function stderrLogger(scope: string): FileServiceLogger {
  const line = (level: string, args: unknown[]): void => {
    const text = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
    process.stderr.write(`[${new Date().toISOString()}] ${level} ${scope} ${text}\n`);
  };
  return {
    debug: (...a) => line('DEBUG', a),
    info: (...a) => line('INFO', a),
    warn: (...a) => line('WARN', a),
    error: (...a) => line('ERROR', a),
  };
}

function installPidfile(): () => void {
  const pidfile = process.env.KWORK_FS_PIDFILE;
  if (!pidfile) return () => {};
  try {
    fs.writeFileSync(pidfile, `${process.pid}\n`);
  } catch {
    // best-effort
  }
  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    try {
      fs.unlinkSync(pidfile);
    } catch {
      // best-effort
    }
  };
  process.on('exit', cleanup);
  return cleanup;
}

async function listDir(params: Params<'listDir'>): Promise<Result<'listDir'>> {
  const dir = requireAbsolute(params?.path);
  let names: string[];
  try {
    names = await fsPromises.readdir(dir);
  } catch (err) {
    failed(err instanceof Error ? err.message : `listDir failed: ${dir}`);
  }
  const entries = await Promise.all(
    names.map(async (name) => {
      const full = path.join(dir, name);
      try {
        const st = await fsPromises.lstat(full);
        const type = await resolvedType(full, st);
        const symlinkTarget = st.isSymbolicLink() && type === 'dir'
          ? await fsPromises.realpath(full).catch(() => undefined)
          : undefined;
        return { name, type, size: Number(st.size ?? 0), mtime: mtimeSec(st),
          ...(symlinkTarget !== undefined ? { symlinkTarget } : {}) };
      } catch {
        return { name, type: 'file' as const, size: 0, mtime: 0 };
      }
    }),
  );
  entries.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  return { path: dir, entries };
}

async function statPath(params: Params<'stat'>): Promise<Result<'stat'>> {
  const target = requireAbsolute(params?.path);
  try {
    const st = await fsPromises.lstat(target);
    return {
      path: target,
      type: await resolvedType(target, st),
      size: Number(st.size ?? 0),
      mtime: mtimeSec(st),
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') failed(`remote file not found: ${target}`);
    failed(err instanceof Error ? err.message : `stat failed: ${target}`);
  }
}

async function readFile(params: Params<'readFile'>): Promise<Result<'readFile'>> {
  const target = requireAbsolute(params?.path);
  const maxBytes = Math.min(Math.max(1, params?.maxBytes ?? READ_MAX_BYTES), READ_MAX_BYTES);
  const sliced = params?.offset !== undefined || params?.limit !== undefined;

  let st: fs.Stats;
  try {
    st = await fsPromises.stat(target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') failed(`remote file not found: ${target}`);
    failed(err instanceof Error ? err.message : `stat failed: ${target}`);
  }
  if (st.isDirectory()) failed(`path is a directory: ${target}`);

  const cap = Math.max(1, Math.floor(maxBytes));
  let buf: Buffer;
  try {
    const fh = await fsPromises.open(target, 'r');
    try {
      const scratch = Buffer.alloc(cap);
      const { bytesRead } = await fh.read(scratch, 0, cap, 0);
      buf = scratch.subarray(0, bytesRead);
    } finally {
      await fh.close();
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EISDIR') failed(`path is a directory: ${target}`);
    if (code === 'ENOENT') failed(`remote file not found: ${target}`);
    failed(err instanceof Error ? err.message : `read failed: ${target}`);
  }

  if (buf.includes(0)) throw new FsError('BINARY_FILE', `BINARY_FILE: ${target}`);

  // The read is capped by a byte count, so its last character can be cut in
  // half; trimming that fragment keeps a truncated read from ending in
  // mojibake. Same helper the shell transport uses, so both agree byte for byte.
  const capped = Number(st.size ?? 0) > cap;
  if (capped) buf = trimPartialUtf8Tail(buf);

  const whole = {
    path: target,
    content: buf.toString('utf8'),
    size: Number(st.size ?? 0),
    mtime: mtimeSec(st),
    truncated: capped,
  };
  if (!sliced) return whole;

  const lines = whole.content.split('\n');
  const totalLines = lines.length > 0 && lines[lines.length - 1] === '' ? lines.length - 1 : lines.length;
  const startLine = Math.max(1, Math.floor(Number(params?.offset) || 1));
  const limit = params?.limit === undefined ? totalLines : Math.max(0, Math.floor(Number(params.limit)));
  const slice = lines.slice(startLine - 1, startLine - 1 + limit);
  return {
    ...whole,
    content: slice.join('\n'),
    startLine,
    totalLines,
    truncated: whole.truncated || startLine - 1 + limit < totalLines,
  };
}

async function currentSizeMtime(
  target: string,
): Promise<{ exists: boolean; size: number; mtime: number }> {
  try {
    const st = await fsPromises.stat(target);
    return { exists: true, size: Number(st.size ?? 0), mtime: mtimeSec(st) };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false, size: 0, mtime: 0 };
    throw err;
  }
}

async function writeAtomic(target: string, content: string): Promise<void> {
  const tmp = `${target}${WRITE_TMP_SUFFIX}`;
  try {
    await fsPromises.writeFile(tmp, content, { encoding: 'utf8' });
    try {
      await fsPromises.rename(tmp, target);
    } catch (err) {
      // POSIX rename replaces; Windows throws EPERM/EEXIST if the dest exists.
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EPERM' || code === 'EEXIST') {
        await fsPromises.unlink(target);
        await fsPromises.rename(tmp, target);
      } else {
        throw err;
      }
    }
  } catch (err) {
    try {
      await fsPromises.unlink(tmp);
    } catch {
      // tmp may not have been created
    }
    throw err;
  }
}

async function writeFile(params: Params<'writeFile'>): Promise<Result<'writeFile'>> {
  const target = requireAbsolute(params?.path);
  if (typeof params?.content !== 'string') bad('content must be a string');
  const content = params.content;
  if (content.includes('\0')) {
    failed('writeFile does not support content containing NUL bytes (binary content)');
  }
  const byteLength = Buffer.byteLength(content, 'utf8');

  if (params?.checkConflict) {
    const cur = await currentSizeMtime(target);
    if (cur.exists) {
      const hasExpected = params.expectedMtime !== undefined && params.expectedSize !== undefined;
      if (!hasExpected) {
        return { conflict: true, reason: 'exists-unseen', current: { mtime: cur.mtime, size: cur.size } };
      }
      if (params.expectedMtime !== cur.mtime || params.expectedSize !== cur.size) {
        return { conflict: true, reason: 'changed', current: { mtime: cur.mtime, size: cur.size } };
      }
    }
  }

  const attempt = async (): Promise<void> => {
    await writeAtomic(target, content);
  };

  try {
    await attempt();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      await fsPromises.mkdir(path.dirname(target), { recursive: true });
      try {
        await attempt();
      } catch (retryErr) {
        failed(retryErr instanceof Error ? retryErr.message : `remote write failed: ${target}`);
      }
    } else {
      failed(err instanceof Error ? err.message : `remote write failed: ${target}`);
    }
  }

  const after = await currentSizeMtime(target);
  if (!after.exists) failed(`wrote ${target} but could not stat the result`);
  return { conflict: false, path: target, bytes: byteLength, mtime: after.mtime, size: after.size };
}

function clampContext(n: number | undefined): number {
  return Math.max(0, Math.min(Math.floor(Number(n) || 0), CONTEXT_MAX));
}

function spawnCollect(
  cmd: string,
  args: string[],
  cwd: string,
): Promise<{ stdout: string; status: number | null; error: Error | null; truncated: boolean }> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (result: {
      stdout: string;
      status: number | null;
      error: Error | null;
      truncated: boolean;
    }): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child;
    try {
      child = spawn(cmd, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      done({ stdout: '', status: null, error: err as Error, truncated: false });
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let truncated = false;
    child.stdout.on('data', (d: Buffer) => {
      if (truncated) return;
      total += d.length;
      if (total > GREP_MAX_OUTPUT_BYTES) {
        truncated = true;
        chunks.push(d.subarray(0, Math.max(0, GREP_MAX_OUTPUT_BYTES - (total - d.length))));
        child.kill();
        return;
      }
      chunks.push(d);
    });
    child.stderr.resume();
    child.on('error', (err) => {
      done({ stdout: '', status: null, error: err, truncated });
    });
    child.on('close', (status) => {
      done({ stdout: Buffer.concat(chunks).toString('utf8'), status, error: null, truncated });
    });
  });
}

async function grep(params: Params<'grep'>): Promise<Result<'grep'>> {
  const root = requireAbsolute(params?.path);
  const pattern = requireString(params?.pattern, 'pattern');
  try {
    const st = await fsPromises.stat(root);
    if (!st.isDirectory()) failed(`remote directory not found: ${root}`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') failed(`remote directory not found: ${root}`);
    failed(err instanceof Error ? err.message : `grep failed: ${root}`);
  }

  const max = Math.max(1, Math.min(params?.maxMatches ?? 200, 2000));
  const mode: GrepOutputMode = params?.outputMode ?? 'content';
  const before = mode === 'content' ? clampContext(params?.before) : 0;
  const after = mode === 'content' ? clampContext(params?.after) : 0;
  const shared: string[] = [];
  if (params?.caseInsensitive) shared.push('-i');
  if (params?.fixedStrings) shared.push('-F');
  if (before) shared.push('-B', String(before));
  if (after) shared.push('-A', String(after));
  const modeFlag = mode === 'files_with_matches' ? '-l' : mode === 'count' ? '-c' : '';

  const depth =
    typeof params?.maxDepth === 'number' ? Math.max(1, Math.floor(params.maxDepth)) : undefined;
  const rgArgs = [
    '--no-heading',
    '--line-number',
    '--color',
    'never',
    ...shared,
    ...(modeFlag ? [modeFlag] : []),
    ...(depth === undefined ? [] : ['--max-depth', String(depth)]),
    // rg only honors .gitignore inside a git repo, so a plain deploy dir would
    // otherwise be searched through node_modules/dist/venv like grep's
    // --exclude-dir below skips them. The caller's glob comes later and wins.
    ...TREE_IGNORE_DIRS.flatMap((d) => ['--glob', `!${d}/`]),
    ...(params?.glob ? ['--glob', params.glob] : []),
    '-e',
    pattern,
    '.',
  ];
  const grepFlags = [
    ...shared,
    ...(modeFlag ? [modeFlag] : []),
    ...(params?.glob ? [`--include=${params.glob}`] : []),
    '-e',
    pattern,
  ];
  // grep has no depth limit: let find pick the files, then grep them. The
  // flags travel as positional args, so nothing here is shell-parsed.
  const prune = TREE_IGNORE_DIRS.map((d) => `-name '${d}'`).join(' -o ');
  const grepCmd: [string, string[]] =
    depth === undefined
      ? ['grep', ['-rnI', ...TREE_IGNORE_DIRS.map((d) => `--exclude-dir=${d}`), ...grepFlags, '.']]
      : [
          'sh',
          [
            '-c',
            `d=$1; shift; find . -maxdepth "$d" \\( -type d \\( ${prune} \\) -prune \\) -o -type f -print0 | xargs -0 -r grep -nIH "$@"`,
            'sh',
            String(depth),
            ...grepFlags,
          ],
        ];

  const takeMatches = (stdout: string, dropZeroCounts: boolean): string[] => {
    let lines = stdout.split('\n').filter((l) => l.trim().length > 0);
    if (dropZeroCounts) lines = lines.filter((l) => !l.endsWith(':0'));
    return lines.slice(0, max);
  };

  const rgRun = await spawnCollect('rg', rgArgs, root);
  if (!rgRun.error) {
    const matches = takeMatches(rgRun.stdout, false);
    return {
      matches,
      truncated: matches.length >= max || rgRun.truncated,
      tool: 'rg',
      outputMode: mode,
    };
  }

  const grepRun = await spawnCollect(grepCmd[0], grepCmd[1], root);
  if (grepRun.error) {
    failed(`neither rg nor grep is available: ${grepRun.error.message}`);
  }
  const matches = takeMatches(grepRun.stdout, mode === 'count');
  return {
    matches,
    truncated: matches.length >= max || grepRun.truncated,
    tool: 'grep',
    outputMode: mode,
  };
}

async function handshake(
  params: Params<'handshake'>,
  rg: boolean,
): Promise<Result<'handshake'>> {
  if (typeof params?.clientSchemaVersion !== 'number') bad('clientSchemaVersion required');
  return {
    schemaVersion: FILE_SERVICE_SCHEMA_VERSION,
    bundleVersion: FILE_SERVICE_BUNDLE_VERSION,
    pid: process.pid,
    platform: process.platform,
    rgAvailable: rg,
  };
}

/**
 * Consume NDJSON requests on `input`, write response/event frames to `output`.
 * Resolves when input ends (EOF) and in-flight requests have flushed.
 */
export function runFileService(
  input: Readable,
  output: Writable,
  opts: FileServiceDaemonOptions = {},
): Promise<void> {
  const logger = opts.logger ?? stderrLogger('file-service');
  const rg = opts.rgAvailable ?? hasCommand('rg');
  const cleanupPid = installPidfile();

  const send = (frame: unknown): void => {
    output.write(encodeNdjsonFrame(frame));
  };

  // Streaming side-channels. Both emit unsolicited event frames on stdout;
  // their lifetime is bounded by this process (i.e. the exec channel).
  const watchManager = new AbsolutePathWatchManager(
    (event: RemoteFileTreeEvent) => send({ event: 'fileTree', data: event }),
    logger,
  );
  const searchManager = new StreamingSearchManager({
    rgAvailable: rg,
    logger,
    emit: (event: RemoteSearchEvent) => send({ event: 'search', data: event }),
  });

  const awaitDirectory = async (root: string): Promise<string> => {
    try {
      const st = await fsPromises.stat(root);
      if (!st.isDirectory()) failed(`remote directory not found: ${root}`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        failed(`remote directory not found: ${root}`);
      }
      throw err;
    }
    return root;
  };

  async function watchStart(params: Params<'watchStart'>): Promise<Result<'watchStart'>> {
    const root = await awaitDirectory(requireAbsolute(params?.path));
    await watchManager.start(root, { hideMetaFiles: params?.hideMetaFiles });
    return { ok: true };
  }

  function watchStop(params: Params<'watchStop'>): Result<'watchStop'> {
    watchManager.stop(requireAbsolute(params?.path));
    return { ok: true };
  }

  async function searchStart(params: Params<'searchStart'>): Promise<Result<'searchStart'>> {
    const root = await awaitDirectory(requireAbsolute(params?.path));
    const query = requireString(params?.query, 'query');
    const searchId = searchManager.start({
      root,
      query,
      caseSensitive: params?.caseSensitive,
      maxMatches: params?.maxMatches,
    });
    return { searchId };
  }

  function searchCancel(params: Params<'searchCancel'>): Result<'searchCancel'> {
    searchManager.cancel(requireString(params?.searchId, 'searchId'));
    return { ok: true };
  }

  const implemented: {
    [M in keyof FsRpcMethods]: (params: Params<M>) => Promise<Result<M>> | Result<M>;
  } = {
    handshake: (p) => handshake(p, rg),
    listDir,
    readFile,
    stat: statPath,
    writeFile,
    grep,
    watchStart,
    watchStop,
    searchStart,
    searchCancel,
  };

  const toRpcError = (err: unknown): { code: FsRpcErrorCode; message: string } => {
    const e = err as Error & { fsRpcCode?: FsRpcErrorCode };
    if (e?.fsRpcCode) return { code: e.fsRpcCode, message: e.message };
    return { code: 'OPERATION_FAILED', message: e?.message ? String(e.message) : String(err) };
  };

  const inflight = new Set<Promise<void>>();

  const dispatch = (req: FsRpcRequest): void => {
    const handler = implemented[req.method as keyof typeof implemented] as
      | ((params: unknown) => unknown)
      | undefined;
    if (!handler) {
      send({
        id: req.id,
        ok: false,
        error: { code: 'UNKNOWN_METHOD', message: `unknown method: ${req.method}` },
      });
      return;
    }
    const job = (async () => {
      try {
        const result = await handler(req.params);
        send({ id: req.id, ok: true, result });
      } catch (err) {
        send({ id: req.id, ok: false, error: toRpcError(err) });
      }
    })();
    inflight.add(job);
    void job.finally(() => inflight.delete(job));
  };

  const decoder = new NdjsonLineDecoder({
    onCorruptLine: (line, err) => logger.warn('corrupt request line', err.message, line.slice(0, 120)),
  });

  return new Promise<void>((resolve) => {
    const finish = (): void => {
      // Tear down watchers and rg children before draining, so nothing this
      // channel started outlives it (a lingering rg on the customer's machine
      // is exactly the leak the terminal bridge is careful to avoid).
      watchManager.stopAll();
      searchManager.cancelAll();
      void Promise.allSettled([...inflight]).then(() => {
        cleanupPid();
        resolve();
      });
    };
    input.on('data', (chunk: Buffer | string) => {
      for (const frame of decoder.push(chunk)) {
        if (isFsRpcRequest(frame)) dispatch(frame);
        else logger.warn('dropping non-request frame', JSON.stringify(frame).slice(0, 120));
      }
    });
    input.on('end', finish);
    input.on('error', (err) => {
      logger.error('input stream error', String(err));
      finish();
    });
  });
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(path.resolve(entry)).href;
  } catch {
    return false;
  }
}

function printVersion(): void {
  process.stdout.write(
    `${JSON.stringify({
      bundleVersion: FILE_SERVICE_BUNDLE_VERSION,
      schemaVersion: FILE_SERVICE_SCHEMA_VERSION,
    })}\n`,
  );
}

export function main(argv: string[] = process.argv): void {
  if (argv.includes('--version')) {
    printVersion();
    process.exit(0);
  }
  void runFileService(process.stdin, process.stdout).then(() => {
    process.exit(0);
  });
}

if (isDirectExecution()) {
  main();
}
