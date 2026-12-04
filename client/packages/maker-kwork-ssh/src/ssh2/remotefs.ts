/**
 * remotefs — remote file operations, shaped to keep round trips down.
 *
 * Every operation here costs at least one network round trip, so the shape of
 * the API matters more than usual. Two rules drive the design:
 *
 *   1. Listing one directory is ONE `readdir`. SFTP already returns each
 *      entry's attributes, so there is no per-entry `stat` — that would turn
 *      one round trip into one-per-file, which is exactly what makes a naive
 *      remote file tree unusable.
 *   2. Walking a subtree is ONE `exec` of `find`, not a recursive `readdir`.
 *      Recursing over SFTP costs a round trip per directory; `find` walks the
 *      whole tree on the remote side and streams back a single answer.
 *
 * Mirrors the AWB workspace fs surface (fs_list / fs_tree / fs_read /
 * fs_write / fs_stat) so the desktop can reuse its existing shape.
 */

import type { SFTPWrapper, Stats } from 'ssh2';

import type { FsRpcMethods } from '../fileservice/protocol.js';
import { getFileServiceClient, markRpcDead } from '../fileservice/lifecycle.js';
import { shellQuote } from '../target.js';
import { trimPartialUtf8Tail } from '../utf8.js';
import type { HostEntry } from '../hoststore.js';
import { SshDiagError, sftpErrorDiag } from './connect.js';
import { getRemoteCaps, statSizeMtimeCmd, type RemoteCaps } from './remote-caps.js';
import type { SshPool } from './pool.js';

/** Same ignore set as the AWB workspace scanner, so both trees look alike. */
export const TREE_IGNORE_DIRS = [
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

export const TREE_MAX_ITEMS = 20000;
/** `ssh_glob` result ceiling — a tool result, so far below the file-finder tree. */
export const GLOB_MAX_ITEMS = 2000;
export const TREE_MAX_DEPTH = 12;
/**
 * Conservative ceiling for one `fs_tree` walk. `find` over a large tree can
 * outrun the small default that suits a directory listing, so without a budget
 * a direct (MCP) caller that never sends the node's `timeout_ms` could hang
 * forever. The node's per-op budget always wins when present.
 */
export const TREE_TIMEOUT_MS = 300_000;
/** Same role as TREE_TIMEOUT_MS, for a full-tree `rg` / `grep` search. */
export const GREP_TIMEOUT_MS = 300_000;
/** Refuse to read a file larger than this into a tool result. */
export const READ_MAX_BYTES = 2 * 1024 * 1024;
/** Per-chunk cap for binary reads; base64 inflates ~1.37×, still one NDJSON line. */
export const CHUNK_MAX_BYTES = 1024 * 1024;

export type RemoteFsTransport = 'rpc' | 'shell' | 'sftp';
export type RemoteEntryType = 'file' | 'dir' | 'link';

/**
 * Budget for the operations that ride SFTP. The node attaches one to every
 * helper op it dispatches; a direct (MCP) caller has none, and the pool's own
 * floor then applies. `signal` is the requesting connection's abort, so a
 * dropped desktop tab stops the transfer instead of leaving it running.
 */
export interface SftpBudget {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface RemoteEntry {
  name: string;
  type: RemoteEntryType;
  size: number;
  mtime: number;
  symlinkTarget?: string;
}

export interface RemoteTreeItem {
  name: string;
  type: 'file' | 'dir';
  relPath: string;
}

/** POSIX mode bits — ssh2 exposes the raw mode, not helper predicates. */
const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;
const S_IFREG = 0o100000;

function typeFromMode(mode: number | undefined): RemoteEntryType {
  const fmt = (mode ?? 0) & S_IFMT;
  if (fmt === S_IFDIR) return 'dir';
  if (fmt === S_IFLNK) return 'link';
  return 'file';
}

/**
 * Type to report for a resolved symlink target, mirroring the server's
 * `fs_list`: a directory or regular file is relabelled, anything else (FIFO,
 * socket, device) keeps `link` so the special-file checks still refuse it.
 */
function resolvedTypeFromMode(mode: number | undefined): RemoteEntryType {
  const fmt = (mode ?? 0) & S_IFMT;
  if (fmt === S_IFDIR) return 'dir';
  if (fmt === S_IFREG) return 'file';
  return 'link';
}

const S_IFIFO = 0o010000;
const S_IFCHR = 0o020000;
const S_IFBLK = 0o060000;
const S_IFSOCK = 0o140000;

/**
 * FIFOs, sockets and device nodes, on the lstat mode.
 *
 * Mirrors the server's `_reject_special_file`: renaming or unlinking one is at
 * best meaningless and at worst blocks forever (a FIFO) or reaches outside the
 * project (a device node). A symlink is NOT special — unlinking it removes the
 * link itself, never what it points at.
 */
function isSpecialFileMode(mode: number | undefined): boolean {
  const fmt = (mode ?? 0) & S_IFMT;
  return fmt === S_IFIFO || fmt === S_IFCHR || fmt === S_IFBLK || fmt === S_IFSOCK;
}

function sftpCall<T>(fn: (cb: (err: Error | null | undefined, value: T) => void) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    fn((err, value) => (err ? reject(sftpErrorDiag(err)) : resolve(value)));
  });
}

/** Reject paths that are not absolute — a relative remote path is ambiguous. */
export function requireAbsolute(path: string): string {
  const trimmed = String(path ?? '').trim();
  if (!trimmed.startsWith('/')) {
    throw new SshDiagError('INTERNAL', `remote path must be absolute: ${trimmed || '(empty)'}`);
  }
  return trimmed;
}

/**
 * Expand ``~`` to the remote ``$HOME`` so a directory browser can start there.
 * ``~user`` is left alone — that is a different home.
 */
export function needsRemoteHome(path: string): boolean {
  const trimmed = String(path ?? '').trim();
  return trimmed === '~' || trimmed === '~/' || trimmed.startsWith('~/');
}

export function joinRemoteHome(home: string, path: string): string {
  const raw = String(path ?? '').trim();
  const root = requireAbsolute(home).replace(/\/+$/, '') || '/';
  if (raw === '' || raw === '~' || raw === '~/') return root;
  if (raw.startsWith('~/')) {
    const rest = raw.slice(2).replace(/^\/+/, '');
    return rest ? `${root}/${rest}` : root;
  }
  return requireAbsolute(raw);
}

async function resolveRemotePath(pool: SshPool, host: HostEntry, path: string): Promise<string> {
  if (!needsRemoteHome(path)) return requireAbsolute(path);
  const run = await pool.runInternal(host, 'printf %s "$HOME"');
  const home = String(run.stdout ?? '').trim();
  if (!home.startsWith('/') || home.includes('\n') || home.includes('\0')) {
    throw new SshDiagError('INTERNAL', 'could not resolve remote home');
  }
  return joinRemoteHome(home, path);
}

/** RPC errors that mean the daemon is gone — fall back. Business errors rethrow. */
const RPC_DISCONNECT_CODES = new Set(['CHANNEL_CLOSED', 'CHANNEL_ERROR', 'TIMEOUT', 'SCHEMA_MISMATCH']);

function rpcErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function isRpcDisconnect(err: unknown, client?: { isDead?: boolean } | null): boolean {
  if (client?.isDead) return true;
  const code = rpcErrorCode(err);
  return !!code && RPC_DISCONNECT_CODES.has(code);
}

async function tryRpcRequest<M extends keyof FsRpcMethods, T>(
  pool: SshPool,
  host: HostEntry,
  method: M,
  params: FsRpcMethods[M]['params'],
  map: (raw: FsRpcMethods[M]['result']) => T,
): Promise<T | null> {
  let client: Awaited<ReturnType<typeof getFileServiceClient>>;
  try {
    client = await getFileServiceClient(pool, host);
  } catch {
    return null;
  }
  if (!client) return null;
  try {
    const raw = await client.request(method, params);
    if (client.isDead) {
      markRpcDead(host.id);
      return null;
    }
    return map(raw);
  } catch (err) {
    if (isRpcDisconnect(err, client)) {
      markRpcDead(host.id);
      return null;
    }
    const message = err instanceof Error ? err.message : String(err);
    throw err instanceof SshDiagError ? err : new SshDiagError('INTERNAL', message);
  }
}

async function listDirViaSftp(
  pool: SshPool,
  host: HostEntry,
  dir: string,
  budget: SftpBudget = {},
): Promise<{ path: string; entries: RemoteEntry[] }> {
  const entries = await pool.withSftp(host, async (sftp: SFTPWrapper) => {
    const raw = await sftpCall<Array<{ filename: string; attrs: Stats }>>((cb) =>
      sftp.readdir(dir, cb as never),
    );
    return Promise.all(
      raw.map(async (item) => {
        const type = typeFromMode(item.attrs?.mode);
        const fullPath = `${dir.replace(/\/+$/, '')}/${item.filename}`;
        const followed = type === 'link' ? await followLinkType(sftp, fullPath) : type;
        const symlinkTarget = type === 'link' && followed === 'dir'
          ? await sftpCall<string>((cb) => sftp.realpath(fullPath, cb as never)).catch(() => undefined)
          : undefined;
        return {
          name: item.filename,
          // A symlink browses as whatever it points at. The desktop panel only
          // has file/directory and collapses `link` to a file, so a linked
          // directory right-clicked for download was planned as one file and
          // the remote read failed. Only symlinks pay the extra follow-up
          // stat, so the no-per-entry-stat rule still holds for the common case.
          type: followed,
          ...(symlinkTarget !== undefined ? { symlinkTarget } : {}),
          size: Number(item.attrs?.size ?? 0),
          mtime: Math.floor(Number(item.attrs?.mtime ?? 0)),
        };
      }),
    );
  }, undefined, budget);
  entries.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  return { path: dir, entries };
}

/** Follow a symlink target; anything but a dir/regular file keeps `link`. */
async function followLinkType(sftp: SFTPWrapper, target: string): Promise<RemoteEntryType> {
  try {
    const st = await sftpCall<Stats>((cb) => sftp.stat(target, cb as never));
    return resolvedTypeFromMode(st.mode);
  } catch {
    return 'link';
  }
}

/** One `readdir`; entry attributes come along for free, so no per-entry stat. */
export async function listDir(
  pool: SshPool,
  host: HostEntry,
  path: string,
  budget: SftpBudget = {},
): Promise<{ path: string; entries: RemoteEntry[]; transport: RemoteFsTransport }> {
  const dir = await resolveRemotePath(pool, host, path);
  const rpc = await tryRpcRequest(pool, host, 'listDir', { path: dir }, (raw) => {
    const entries = [...(raw.entries ?? [])].sort((a, b) =>
      a.name.toLowerCase().localeCompare(b.name.toLowerCase()),
    );
    return {
      path: raw.path || dir,
      entries,
      transport: 'rpc' as const,
    };
  });
  if (rpc) return rpc;
  const result = await listDirViaSftp(pool, host, dir, budget);
  return { ...result, transport: 'sftp' };
}

/** Marks the boundary between the directory and file sections of the walk. */
const TREE_SENTINEL = '---kwork-ssh-files---';

/**
 * Build a single `find` command that lists directories then files.
 *
 * Two `find` passes rather than one with `-printf`: `-printf` is GNU-only and
 * busybox hosts are common, while `-type` and `-prune` are portable. Both
 * passes still travel in one command, so this stays one round trip.
 */
export function buildTreeCommand(
  dir: string,
  maxDepth: number,
  cap: number,
  glob?: string,
): string {
  const prune = TREE_IGNORE_DIRS.map((name) => `-name ${shellQuote(name)}`).join(' -o ');
  // Skip dot entries too, matching the AWB scanner, but keep the engine project
  // dirs a user would actually want to browse into: `.claude` (Claude Code),
  // `.codex` (Codex), and `.agents` (`.agents/skills` is a skill directory
  // shared by the Codex and Pi engines at the project level — see
  // maker-core/src/agents/codex/customization-scanner.ts and
  // maker-core/src/agents/pi/customization-scanner.ts).
  const skip = `\\( \\( ${prune} -o \\( -name '.*' ! -name '.claude' ! -name '.codex' ! -name '.agents' ! -name '.' \\) \\) -prune \\) -o`;
  const depth = `-maxdepth ${Math.max(1, Math.floor(maxDepth))}`;
  const limit = `head -n ${Math.max(1, Math.floor(cap))}`;
  // Translate a Glob-tool pattern into what find understands. `-path` matches
  // with fnmatch, where `*` already crosses `/`, so `**/` (Glob's "any number
  // of directories, including none") is simply dropped — leaving it in would
  // force at least one directory level and silently miss `src/a.ts` for
  // `src/**/*.ts`. A pattern with no `/` left is a plain name match, which
  // find applies at every depth on its own.
  const pattern = glob?.trim().replace(/\*\*\//g, '');
  const nameTest = !pattern
    ? ''
    : pattern.includes('/')
      ? `-path ${shellQuote(pattern.startsWith('./') ? pattern : `./${pattern}`)} `
      : `-name ${shellQuote(pattern)} `;
  return (
    `cd ${shellQuote(dir)} 2>/dev/null || exit 66; ` +
    // Directories are listed unfiltered: a glob selects files, and dropping
    // their parent directories would make the result unreadable.
    `{ find . ${depth} ${skip} -type d -print | ${limit}; ` +
    `echo ${shellQuote(TREE_SENTINEL)}; ` +
    `find . ${depth} ${skip} -type f ${nameTest}-print | ${limit}; }`
  );
}

/** Normalize `find`'s `./a/b` output to the `a/b` relPath the desktop uses. */
function toRelPath(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed === '.') return null;
  return trimmed.replace(/^\.\//, '');
}

/**
 * Walk a subtree in one round trip. Used for the `@` palette and search, the
 * same way AWB uses `fs_tree`.
 */
export async function tree(
  pool: SshPool,
  host: HostEntry,
  path: string,
  opts: { cap?: number; maxDepth?: number; glob?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<{ path: string; items: RemoteTreeItem[]; truncated: boolean }> {
  const dir = requireAbsolute(path);
  const cap = Math.min(Math.max(1, opts.cap ?? TREE_MAX_ITEMS), TREE_MAX_ITEMS);
  const maxDepth = Math.min(Math.max(1, opts.maxDepth ?? TREE_MAX_DEPTH), TREE_MAX_DEPTH);

  const run = await pool.runInternal(host, buildTreeCommand(dir, maxDepth, cap, opts.glob), {
    maxOutputBytes: 4 * 1024 * 1024,
    timeoutMs: opts.timeoutMs ?? TREE_TIMEOUT_MS,
    signal: opts.signal,
  });
  if (run.exitCode === 66) {
    throw new SshDiagError('INTERNAL', `remote directory not found: ${dir}`);
  }

  const [dirsRaw = '', filesRaw = ''] = run.stdout.split(`${TREE_SENTINEL}\n`);
  const items: RemoteTreeItem[] = [];
  const push = (raw: string, type: 'dir' | 'file') => {
    for (const line of raw.split('\n')) {
      const relPath = toRelPath(line);
      if (!relPath || items.length >= cap) continue;
      const name = relPath.slice(relPath.lastIndexOf('/') + 1);
      items.push({ name, type, relPath });
    }
  };
  push(dirsRaw, 'dir');
  push(filesRaw, 'file');
  items.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return { path: dir, items, truncated: items.length >= cap || run.truncated };
}

/** Default and ceiling for how many files `glob` returns. */
export const GLOB_DEFAULT_CAP = 500;
/** Files the no-ripgrep fallback lists before filtering; beyond this the result is marked truncated. */
const GLOB_SCAN_MAX = 20_000;

/**
 * Glob → RegExp with the same rules as `host_glob` and the local Glob tool:
 * `*` stays inside one directory, `**` crosses any number of them (none
 * included), `?` is one character, matching is case-insensitive, and a
 * pattern without `/` matches the file name at any depth.
 */
export function globToRegExp(pattern: string): RegExp {
  const nameOnly = !pattern.includes('/');
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        i += 1;
        if (pattern[i + 1] === '/') i += 1;
        out += '(?:.*/)?';
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(nameOnly ? `(?:^|/)${out}$` : `^${out}$`, 'i');
}

/**
 * List files under `dir` for `glob`: ripgrep when the host has it (so
 * `.gitignore` applies, like `host_glob`), otherwise `find`. Dot directories
 * and the heavy build/cache dirs are skipped; dot files are kept. Both
 * branches are filtered again with `globToRegExp`, so they return the same set.
 */
export function buildGlobCommand(dir: string, maxDepth: number, pattern: string, cap: number): string {
  const depth = Math.max(1, Math.floor(maxDepth));
  const rgIgnore = ['!.*/', ...TREE_IGNORE_DIRS.map((d) => `!${d}`)]
    .map((g) => `--iglob ${shellQuote(g)}`)
    .join(' ');
  const prune = TREE_IGNORE_DIRS.map((name) => `-name ${shellQuote(name)}`).join(' -o ');
  return (
    `cd ${shellQuote(dir)} 2>/dev/null || exit 66; ` +
    `if command -v rg >/dev/null 2>&1; then ` +
    `rg --files --no-messages --no-require-git --hidden --max-depth ${depth} ` +
    // include first: a later rg glob wins, so the excludes must come after it.
    `--iglob ${shellQuote(pattern)} ${rgIgnore} . | head -n ${cap + 1}; ` +
    `else find . -maxdepth ${depth} \\( -type d \\( ${prune} -o -name '.?*' \\) -prune \\) ` +
    `-o -type f -print | head -n ${GLOB_SCAN_MAX}; fi`
  );
}

export async function glob(
  pool: SshPool,
  host: HostEntry,
  path: string,
  pattern: string,
  opts: { cap?: number; maxDepth?: number } = {},
): Promise<{ root: string; files: string[]; truncated: boolean }> {
  const root = requireAbsolute(path);
  const cap = Math.min(Math.max(1, opts.cap ?? GLOB_DEFAULT_CAP), GLOB_MAX_ITEMS);
  const maxDepth = Math.min(Math.max(1, opts.maxDepth ?? TREE_MAX_DEPTH), TREE_MAX_DEPTH);
  const run = await pool.runInternal(host, buildGlobCommand(root, maxDepth, pattern, cap), {
    maxOutputBytes: 4 * 1024 * 1024,
    timeoutMs: TREE_TIMEOUT_MS,
  });
  if (run.exitCode === 66) {
    throw new SshDiagError('INTERNAL', `remote directory not found: ${root}`);
  }
  const lines = run.stdout.split('\n').map(toRelPath).filter((l): l is string => l !== null);
  const re = globToRegExp(pattern);
  const all = lines.filter((l) => re.test(l)).sort();
  return {
    root,
    files: all.slice(0, cap),
    truncated: all.length > cap || lines.length >= GLOB_SCAN_MAX || run.truncated,
  };
}

async function statViaSftp(
  pool: SshPool,
  host: HostEntry,
  target: string,
  budget: SftpBudget = {},
): Promise<{ path: string; type: RemoteEntryType; size: number; mtime: number }> {
  return pool.withSftp(host, async (sftp) => {
    const st = await sftpCall<Stats>((cb) => sftp.lstat(target, cb as never));
    return {
      path: target,
      // A linked directory must stat as a directory: the download planner picks
      // single-file vs ZIP from this type, and "link" reads back as a file.
      type:
        typeFromMode(st.mode) === 'link'
          ? await followLinkType(sftp, target)
          : typeFromMode(st.mode),
      size: Number(st.size ?? 0),
      mtime: Math.floor(Number(st.mtime ?? 0)),
    };
  }, undefined, budget);
}

export async function stat(
  pool: SshPool,
  host: HostEntry,
  path: string,
  budget: SftpBudget = {},
): Promise<{ path: string; type: RemoteEntryType; size: number; mtime: number; transport: RemoteFsTransport }> {
  const target = await resolveRemotePath(pool, host, path);
  const rpc = await tryRpcRequest(pool, host, 'stat', { path: target }, (raw) => ({
    path: raw.path || target,
    type: raw.type,
    size: Number(raw.size ?? 0),
    mtime: Math.floor(Number(raw.mtime ?? 0)),
    transport: 'rpc' as const,
  }));
  if (rpc) return rpc;
  const result = await statViaSftp(pool, host, target, budget);
  return { ...result, transport: 'sftp' };
}

/**
 * Stdout budget for one read command: the base64 of `cap` raw bytes plus the
 * `OK <size> <mtime>` header line. The read script strips base64's 76-column
 * line wraps, so the payload is exactly 4*ceil(cap/3). A full 2MB read
 * needs ~2.7MB of stdout — far past command-shell.ts's 512KB default, which is
 * why this is passed explicitly. A read that somehow still overruns the budget
 * is refused rather than half-decoded (`run.truncated` below).
 */
function readStdoutBudget(cap: number): number {
  return 4 * Math.ceil(cap / 3) + 1024;
}

/**
 * Read a text file. Binary content is refused rather than mangled.
 *
 * One `pool.run()` round trip on the shared shell, not four SFTP calls (stat,
 * open, read, close). The remote script stats the file, then base64-encodes
 * the slice before printing it: base64 is pure ASCII, so no byte of the
 * payload can be mistaken for shell syntax or for the command's own framing
 * markers. The ceiling is the same 2MB the tool advertises — `cap` and the
 * shell's stdout budget are derived from one another, so the transport never
 * cuts a read short of what the caller asked for.
 *
 * `offset` / `limit` slice by line, like the local Read tool: a 4000-line file
 * that only needs one function around line 3000 should not cross the wire
 * whole, and "read the next hundred lines" should not mean guessing byte
 * offsets. The byte cap still applies first — it is what keeps a runaway file
 * from being pulled in before there is anything to slice.
 */
type ReadFileResult = {
  path: string;
  content: string;
  size: number;
  mtime: number;
  truncated: boolean;
  /** 1-based line the returned content starts at, when sliced. */
  startLine?: number;
  totalLines?: number;
  transport: RemoteFsTransport;
};

function mapReadFileResult(target: string, raw: FsRpcMethods['readFile']['result']): ReadFileResult {
  const result: ReadFileResult = {
    path: raw.path || target,
    content: raw.content,
    size: Number(raw.size ?? 0),
    mtime: Math.floor(Number(raw.mtime ?? 0)),
    truncated: Boolean(raw.truncated),
    transport: 'rpc',
  };
  if (raw.startLine !== undefined) result.startLine = Number(raw.startLine);
  if (raw.totalLines !== undefined) result.totalLines = Number(raw.totalLines);
  return result;
}

async function readFileViaShell(
  pool: SshPool,
  host: HostEntry,
  path: string,
  opts: { maxBytes?: number; offset?: number; limit?: number } = {},
): Promise<Omit<ReadFileResult, 'transport'>> {
  const target = requireAbsolute(path);
  const maxBytes = Math.min(Math.max(1, opts.maxBytes ?? READ_MAX_BYTES), READ_MAX_BYTES);
  const sliced = opts.offset !== undefined || opts.limit !== undefined;

  // The whole read rides one command; its stdout budget is sized from this
  // cap, so the tool-level `maxBytes` is the only ceiling in play.
  const cap = Math.max(1, Math.floor(maxBytes));
  const caps = await getRemoteCaps(pool, host);
  const statCmd = statSizeMtimeCmd(caps, '"$f"');
  // DIR / MISSING / NOSTAT branch via plain if/elif rather than `cmd || {
  // …; exit 1; }`: this script runs inside command-shell.ts's own `{ … }`
  // group on the shared long-lived shell, not a subshell, so a bare `exit`
  // at this level would kill that persistent shell instead of just failing
  // this command. `st=$(...)` is a real subshell (command substitution), so
  // a failure — or an `exit` inside statCmd's own fallback — is safely
  // contained there.
  const script = `f=${shellQuote(target)}
if [ -d "$f" ]; then
  printf 'DIR\\n'
elif [ ! -e "$f" ]; then
  printf 'MISSING\\n'
elif st=$(${statCmd}) && [ -n "$st" ]; then
  printf 'OK %s\\n' "$st"
  head -c ${cap} -- "$f" | base64 | tr -d '\\n'
else
  printf 'NOSTAT\\n'
fi`;
  const run = await pool.runInternal(host, script, {
    maxOutputBytes: readStdoutBudget(cap),
  });
  if (run.truncated) {
    // The stdout budget fired despite being sized off `cap` — the base64
    // payload may be mid-stream-cut. Decoding a partial base64 blob would
    // silently corrupt the tail instead of raising, so refuse outright.
    throw new SshDiagError(
      'INTERNAL',
      `remote read output for ${target} was cut off by the shell transport cap; try a smaller maxBytes`,
    );
  }

  const nl = run.stdout.indexOf('\n');
  const header = nl === -1 ? run.stdout : run.stdout.slice(0, nl);
  const b64Blob = nl === -1 ? '' : run.stdout.slice(nl + 1);

  if (header === 'DIR') {
    throw new SshDiagError('INTERNAL', `path is a directory: ${target}`);
  }
  if (header === 'MISSING') {
    throw new SshDiagError('INTERNAL', `remote file not found: ${target}`);
  }
  if (header === 'NOSTAT') {
    throw new SshDiagError(
      'INTERNAL',
      `could not stat ${target} on ${host.id} (no working stat dialect)`,
    );
  }
  const okMatch = /^OK (\d+) (-?\d+)$/.exec(header);
  if (!okMatch) {
    throw new SshDiagError(
      'INTERNAL',
      `unexpected remote read response for ${target}: ${JSON.stringify(header)}`,
    );
  }
  const size = Number(okMatch[1]);
  const mtime = Math.floor(Number(okMatch[2]));
  let buf: Buffer = Buffer.from(b64Blob.replace(/\s+/g, ''), 'base64');
  if (buf.includes(0)) {
    throw new SshDiagError('INTERNAL', `BINARY_FILE: ${target}`);
  }
  // The read was cut by a byte count, so its last character can be half
  // present — drop that fragment rather than decode it into a trailing U+FFFD.
  // A whole-file read is decoded exactly as it arrived.
  const capped = size > cap;
  if (capped) buf = trimPartialUtf8Tail(buf);
  const whole = {
    path: target,
    content: buf.toString('utf8'),
    size,
    mtime,
    truncated: capped,
  };

  if (!sliced) return whole;

  const lines = whole.content.split('\n');
  // A trailing newline yields a final empty element that is not a real line.
  const totalLines = lines.length > 0 && lines[lines.length - 1] === '' ? lines.length - 1 : lines.length;
  const startLine = Math.max(1, Math.floor(Number(opts.offset) || 1));
  const limit = opts.limit === undefined ? totalLines : Math.max(0, Math.floor(Number(opts.limit)));
  const slice = lines.slice(startLine - 1, startLine - 1 + limit);
  return {
    ...whole,
    content: slice.join('\n'),
    startLine,
    totalLines,
    truncated: whole.truncated || startLine - 1 + limit < totalLines,
  };
}

export async function resolveEditorTarget(pool: SshPool, host: HostEntry, path: string): Promise<string> {
  const target = requireAbsolute(path);
  return pool.withSftp(host, (sftp) => sftpCall<string>((cb) => sftp.realpath(target, cb)));
}

export async function readFile(
  pool: SshPool,
  host: HostEntry,
  path: string,
  opts: { maxBytes?: number; offset?: number; limit?: number } = {},
): Promise<ReadFileResult> {
  const target = requireAbsolute(path);
  const rpc = await tryRpcRequest(
    pool,
    host,
    'readFile',
    {
      path: target,
      ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
      ...(opts.offset !== undefined ? { offset: opts.offset } : {}),
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    },
    (raw) => mapReadFileResult(target, raw),
  );
  if (rpc) return rpc;
  const result = await readFileViaShell(pool, host, target, opts);
  return { ...result, transport: 'shell' };
}

/**
 * Read `[offset, offset+length)` as raw bytes.
 *
 * Binary-safe on purpose: unlike `readFile` this never decodes utf8 and never
 * refuses NUL bytes, so it is the transport a file download rides on. SFTP is
 * free to return a short read, so fill the buffer in a loop — one short read
 * silently truncating a chunk would corrupt the file being downloaded.
 */
export async function readFileChunk(
  pool: SshPool,
  host: HostEntry,
  path: string,
  offset: number,
  length: number,
  budget: SftpBudget = {},
): Promise<{ path: string; data: Buffer; eof: boolean; size: number; mtime: number; transport: 'sftp' }> {
  const target = await resolveRemotePath(pool, host, path);
  const start = Math.max(0, Math.floor(Number(offset) || 0));
  const want = Math.min(Math.max(0, Math.floor(Number(length) || 0)), CHUNK_MAX_BYTES);
  return pool.withSftp(host, async (sftp) => {
    const st = await sftpCall<Stats>((cb) => sftp.stat(target, cb as never));
    if (typeFromMode(st.mode) === 'dir') {
      throw new SshDiagError('INTERNAL', `path is a directory: ${target}`);
    }
    const size = Number(st.size ?? 0);
    const mtime = Math.floor(Number(st.mtime ?? 0));
    const take = Math.max(0, Math.min(want, size - start));
    const data = await readSftpRange(sftp, target, start, take);
    return {
      path: target,
      data,
      eof: start + data.length >= size,
      size,
      mtime,
      transport: 'sftp' as const,
    };
  }, undefined, budget);
}

async function readSftpRange(sftp: SFTPWrapper, target: string, start: number, take: number): Promise<Buffer> {
  const buf = Buffer.alloc(take);
  if (take === 0) return buf;
  const handle = await sftpCall<Buffer>((cb) => sftp.open(target, 'r', cb as never));
  let filled = 0;
  try {
    while (filled < take) {
      const read = await sftpCall<number>((cb) =>
        sftp.read(handle, buf, filled, take - filled, start + filled, cb as never),
      );
      if (!read) break;
      filled += read;
    }
  } finally {
    await sftpCall<void>((cb) => sftp.close(handle, cb as never)).catch(() => {});
  }
  return filled === take ? buf : buf.subarray(0, filled);
}

/**
 * Browse a project machine over a private SFTP connection. Resolve
 * both paths on the remote host so directory symlinks cannot leave the root.
 */
export function projectFiles(
  pool: SshPool,
  host: HostEntry,
  secret: string,
  rootPath: string,
  relative: string,
  action: 'list' | 'read' | 'stat' | 'chunk',
  maxBytes: number,
  offset?: number,
) {
  return pool.withSftp(host, async (sftp) => {
    const root = await sftpCall<string>((cb) => sftp.realpath(rootPath || '.', cb));
    const target = relative
      ? await sftpCall<string>((cb) => sftp.realpath(`${root.replace(/\/$/, '')}/${relative}`, cb))
      : root;
    if (target !== root && !target.startsWith(`${root.replace(/\/$/, '')}/`)) {
      return { error: 'outside_root' };
    }
    if (action === 'list') {
      const entries = await sftpCall<Array<{ filename: string; attrs: Stats }>>((cb) => sftp.readdir(target, cb));
      return {
        path: target,
        entries: entries.flatMap(({ filename, attrs }) => {
          const kind = resolvedTypeFromMode(attrs.mode);
          if (kind === 'link' || !filename || filename === '.' || filename === '..' || filename.includes('/')) return [];
          return [{ name: filename, kind, size_bytes: attrs.size, mtime: attrs.mtime }];
        }),
      };
    }

    const attrs = await sftpCall<Stats>((cb) => sftp.stat(target, cb));
    const kind = resolvedTypeFromMode(attrs.mode);
    if (kind === 'link') return { error: 'not_file' };
    const info = { type: kind === 'dir' ? 'directory' : 'file', size: attrs.size, mtime: attrs.mtime };
    if (action === 'stat') return info;
    if (kind !== 'file') return { error: 'not_file' };
    if (action === 'chunk') {
      if (offset === undefined || !Number.isSafeInteger(offset) || offset < 0) return { error: 'invalid_offset' };
      const take = Math.min(CHUNK_MAX_BYTES, Math.max(0, attrs.size - offset));
      const data = await readSftpRange(sftp, target, offset, take);
      if (data.length !== take) return { error: 'file_changed' };
      return { ...info, data_b64: data.toString('base64'), eof: offset + data.length >= attrs.size };
    }
    if (attrs.size > maxBytes) return { error: 'too_large' };
    const data = await readSftpRange(sftp, target, 0, attrs.size);
    if (data.length !== attrs.size) return { error: 'file_changed' };
    return { data_b64: data.toString('base64') };
  }, secret, { timeoutMs: 30_000 });
}

/** What `ssh_write`'s overwrite guard turns into a refusal message for. */
export interface WriteConflict {
  reason: 'exists-unseen' | 'changed';
  current: { mtime: number; size: number };
}

export type WriteFileResult =
  | { conflict: false; path: string; bytes: number; mtime: number; size: number; transport: RemoteFsTransport }
  | ({ conflict: true; transport: RemoteFsTransport } & WriteConflict);

/**
 * Build the one-command write script: an optional server-side conflict check
 * folded into the same command as the write itself.
 *
 * `head -c <exact byte length>` instead of `cat` matters for byte-exact
 * content: command-shell.ts's heredoc strips a trailing `\n` from `input`
 * before pushing it, but `lines.join('\n')` always adds one back before the
 * terminator line — so content that does NOT already end in `\n` gets one
 * silently appended by the heredoc mechanism. Truncating to the byte length
 * computed client-side is the only way to round-trip that case exactly, and
 * it works uniformly for empty content too (`head -c 0` reads/emits zero
 * bytes no matter what is on stdin), so there is no need to special-case it.
 *
 * No branch here ever calls a bare `exit`: this script runs inside
 * command-shell.ts's own `{ … }` group on the shared long-lived shell, not a
 * subshell, so `exit` at this level would kill that persistent shell instead
 * of just failing this one command (the same constraint `readFile`'s script
 * has to respect). Every outcome instead sets `$outcome` and falls through to
 * one `printf` at the end — `$(...)` command substitutions are real
 * subshells, so a failure or `exit` inside `statCmd`'s own fallback stays
 * safely contained there.
 */
function buildWriteScript(
  target: string,
  byteLength: number,
  caps: RemoteCaps,
  opts: { checkConflict?: boolean; expectedMtime?: number; expectedSize?: number },
): string {
  const statCmd = statSizeMtimeCmd(caps, '"$f"');
  const hasExpected = opts.expectedMtime !== undefined && opts.expectedSize !== undefined;
  const lines: string[] = [
    `f=${shellQuote(target)}`,
    `tmp=${shellQuote(`${target}.kwork-tmp`)}`,
    `outcome=''`,
  ];

  if (opts.checkConflict) {
    lines.push('if [ -e "$f" ]; then');
    lines.push(`  if st=$(${statCmd}) && [ -n "$st" ]; then`);
    lines.push('    cur_size=${st%% *}');
    lines.push('    cur_mtime=${st##* }');
    if (hasExpected) {
      lines.push(
        `    if [ "$cur_size" != "${Math.floor(Number(opts.expectedSize))}" ] || ` +
          `[ "$cur_mtime" != "${Math.floor(Number(opts.expectedMtime))}" ]; then`,
      );
      lines.push(`      outcome="CHANGED $cur_size $cur_mtime"`);
      lines.push('    fi');
    } else {
      lines.push(`    outcome="EXISTS_UNSEEN $cur_size $cur_mtime"`);
    }
    lines.push('  else');
    lines.push(`    outcome='NOSTAT'`);
    lines.push('  fi');
    lines.push('fi');
  }

  lines.push('if [ -z "$outcome" ]; then');
  lines.push(`  if head -c ${byteLength} > "$tmp" && mv "$tmp" "$f"; then`);
  lines.push(`    if st2=$(${statCmd}) && [ -n "$st2" ]; then`);
  lines.push(`      outcome="OK $st2"`);
  lines.push('    else');
  lines.push(`      outcome='WROTE_NOSTAT'`);
  lines.push('    fi');
  lines.push('  else');
  lines.push(`    outcome='WRITEFAIL'`);
  lines.push('  fi');
  lines.push('fi');
  lines.push(`printf '%s\\n' "$outcome"`);
  return lines.join('\n');
}

type WriteFileBody =
  | { conflict: false; path: string; bytes: number; mtime: number; size: number }
  | ({ conflict: true } & WriteConflict);

function mapWriteFileResult(
  target: string,
  byteLength: number,
  raw: FsRpcMethods['writeFile']['result'],
): WriteFileResult {
  if (raw.conflict) {
    return {
      conflict: true,
      reason: raw.reason,
      current: { size: Number(raw.current.size ?? 0), mtime: Math.floor(Number(raw.current.mtime ?? 0)) },
      transport: 'rpc',
    };
  }
  return {
    conflict: false,
    path: raw.path || target,
    bytes: Number(raw.bytes ?? byteLength),
    mtime: Math.floor(Number(raw.mtime ?? 0)),
    size: Number(raw.size ?? byteLength),
    transport: 'rpc',
  };
}

/** Parsed result, or the sentinel telling the caller to `mkdirp` and retry once. */
function parseWriteResponse(stdout: string, target: string, byteLength: number): WriteFileBody | 'RETRY' {
  const line = stdout.trim();
  const ok = /^OK (\d+) (-?\d+)$/.exec(line);
  if (ok) {
    return { conflict: false, path: target, bytes: byteLength, size: Number(ok[1]), mtime: Math.floor(Number(ok[2])) };
  }
  const changed = /^CHANGED (\d+) (-?\d+)$/.exec(line);
  if (changed) {
    return {
      conflict: true,
      reason: 'changed',
      current: { size: Number(changed[1]), mtime: Math.floor(Number(changed[2])) },
    };
  }
  const unseen = /^EXISTS_UNSEEN (\d+) (-?\d+)$/.exec(line);
  if (unseen) {
    return {
      conflict: true,
      reason: 'exists-unseen',
      current: { size: Number(unseen[1]), mtime: Math.floor(Number(unseen[2])) },
    };
  }
  if (line === 'WRITEFAIL') return 'RETRY';
  // Loud on purpose, no silent fallback to mtime 0: overwrite-protection
  // depends on the mtime this hands back being real.
  if (line === 'NOSTAT') {
    throw new SshDiagError('INTERNAL', `could not stat existing file before write: ${target}`);
  }
  if (line === 'WROTE_NOSTAT') {
    throw new SshDiagError('INTERNAL', `wrote ${target} but could not stat the result`);
  }
  throw new SshDiagError('INTERNAL', `unexpected response from remote write: ${JSON.stringify(line)}`);
}

/**
 * Write a file in one round trip: content lands in a sibling temp file that
 * is then renamed over the target. `mv` on the same filesystem is a POSIX
 * `rename()` — atomic, and unlike the old unlink-then-rename SFTP dance it
 * never leaves a gap where the target briefly does not exist at all.
 *
 * `opts.checkConflict` folds `ssh_write`'s overwrite-protection into the SAME
 * command instead of a separate `stat` round trip first. Left unset (the
 * daemon's desktop-editor call shape), the existence check is not even
 * generated and the file is always written unconditionally — the editor has
 * its own conflict UI and does not want this policy applied. Set to `true`:
 * a target that does not exist is always fine to write; one that exists with
 * no `expectedMtime`/`expectedSize` refuses as `exists-unseen`; a mismatch on
 * either refuses as `changed`; a match proceeds. `tools/files.ts`'s
 * `overwriteConflictMessage` is exactly this policy's refusal text, just
 * resolved server-side.
 *
 * A missing parent directory comes back as a `WRITEFAIL` response; `mkdirp`
 * is the accepted extra round trip in that case, then the whole script is
 * retried once — matching `writeFileChunk` below.
 */
async function writeFileViaShell(
  pool: SshPool,
  host: HostEntry,
  path: string,
  content: string,
  opts: { checkConflict?: boolean; expectedMtime?: number; expectedSize?: number } = {},
): Promise<WriteFileResult> {
  const target = requireAbsolute(path);
  const byteLength = Buffer.byteLength(content, 'utf8');
  const caps = await getRemoteCaps(pool, host);

  const attempt = (): Promise<WriteFileBody | 'RETRY'> =>
    pool
      .runInternal(host, buildWriteScript(target, byteLength, caps, opts), { input: content })
      .then((run) => parseWriteResponse(run.stdout, target, byteLength));

  let result = await attempt();
  if (result === 'RETRY') {
    await mkdirp(pool, host, parentDir(target));
    result = await attempt();
    if (result === 'RETRY') {
      throw new SshDiagError('INTERNAL', `remote write failed: ${target}`);
    }
  }
  return { ...result, transport: 'shell' };
}

export async function writeFile(
  pool: SshPool,
  host: HostEntry,
  path: string,
  content: string,
  opts: { checkConflict?: boolean; expectedMtime?: number; expectedSize?: number } = {},
): Promise<WriteFileResult> {
  // Shell heredocs are not NUL-safe — reject rather than silently corrupt.
  // Refuse locally for both RPC and shell so a binary payload never hits the wire.
  if (content.includes('\0')) {
    throw new SshDiagError(
      'INTERNAL',
      'ssh_write does not support content containing NUL bytes (binary content) — use ssh_upload instead.',
    );
  }
  const target = requireAbsolute(path);
  const rpc = await tryRpcRequest(
    pool,
    host,
    'writeFile',
    {
      path: target,
      content,
      ...(opts.checkConflict !== undefined ? { checkConflict: opts.checkConflict } : {}),
      ...(opts.expectedMtime !== undefined ? { expectedMtime: opts.expectedMtime } : {}),
      ...(opts.expectedSize !== undefined ? { expectedSize: opts.expectedSize } : {}),
    },
    (raw) => mapWriteFileResult(target, Buffer.byteLength(content, 'utf8'), raw),
  );
  if (rpc) return rpc;
  return writeFileViaShell(pool, host, target, content, opts);
}

/** Staging suffix for uploads; a dropped link leaves this, never a half target. */
const UPLOAD_TMP_SUFFIX = '.kwork-upload';

/** Parent directory of an absolute POSIX path (`/a/b/c.txt` → `/a/b`). */
function parentDir(abs: string): string {
  const cut = abs.lastIndexOf('/');
  return cut > 0 ? abs.slice(0, cut) : '/';
}

/** `mkdir -p` in one round trip — recursing over SFTP costs one per level. */
export async function mkdirp(
  pool: SshPool,
  host: HostEntry,
  path: string,
): Promise<{ path: string }> {
  const dir = requireAbsolute(path);
  const run = await pool.runInternal(host, `mkdir -p -- ${shellQuote(dir)}`);
  if (run.exitCode !== 0) {
    throw new SshDiagError(
      'INTERNAL',
      `remote mkdir failed: ${run.stderr.trim() || `exit ${run.exitCode}`}`,
    );
  }
  return { path: dir };
}

/**
 * Rename or move one entry, refusing to overwrite.
 *
 * The no-overwrite rule is enforced here rather than left to the server:
 * SSH_FXP_RENAME may or may not clobber an existing target depending on the
 * implementation, and the AWB workspace API this mirrors refuses outright
 * (`fs_target_exists`). Deciding it with one `lstat` makes the behaviour the
 * same everywhere, at the cost of that round trip — a rename that silently ate
 * a file would be the expensive mistake.
 */
export async function renameEntry(
  pool: SshPool,
  host: HostEntry,
  from: string,
  to: string,
  budget: SftpBudget = {},
): Promise<{ path: string; type: RemoteEntryType; size: number; mtime: number }> {
  const source = requireAbsolute(from);
  const target = requireAbsolute(to);
  return pool.withSftp(host, async (sftp) => {
    const existing = await sftpCall<Stats>((cb) => sftp.lstat(target, cb as never)).then(
      () => true,
      () => false,
    );
    if (existing) {
      throw new SshDiagError('INTERNAL', `target already exists: ${target}`);
    }
    const st = await sftpCall<Stats>((cb) => sftp.lstat(source, cb as never)).catch(() => null);
    if (!st) {
      throw new SshDiagError('INTERNAL', `remote file not found: ${source}`);
    }
    if (isSpecialFileMode(st.mode)) {
      throw new SshDiagError('INTERNAL', `special files are not allowed (rename): ${source}`);
    }
    await sftpCall<void>((cb) => sftp.rename(source, target, cb as never));
    return {
      path: target,
      type: typeFromMode(st.mode),
      size: typeFromMode(st.mode) === 'dir' ? 0 : Number(st.size ?? 0),
      mtime: Math.floor(Number(st.mtime ?? 0)),
    };
  }, undefined, budget);
}

/**
 * Delete one entry: a file, a symlink (the link, not its target), or a whole
 * directory tree.
 *
 * A directory goes through one `rm -rf` on the internal shell rather than an
 * SFTP walk: a big tree would otherwise cost a round trip per entry.
 */
export async function deleteEntry(
  pool: SshPool,
  host: HostEntry,
  path: string,
  budget: SftpBudget = {},
): Promise<{ path: string; type: RemoteEntryType }> {
  const target = requireAbsolute(path);
  if (target === '/') {
    throw new SshDiagError('INTERNAL', 'refusing to delete the remote root');
  }
  return pool.withSftp(host, async (sftp) => {
    const st = await sftpCall<Stats>((cb) => sftp.lstat(target, cb as never)).catch(() => null);
    if (!st) {
      throw new SshDiagError('INTERNAL', `remote file not found: ${target}`);
    }
    const type = typeFromMode(st.mode);
    if (isSpecialFileMode(st.mode)) {
      throw new SshDiagError('INTERNAL', `special files are not allowed (delete): ${target}`);
    }
    if (type !== 'dir') {
      // A symlink lands here too, and unlink removes the link, not its target.
      await sftpCall<void>((cb) => sftp.unlink(target, cb as never));
      return { path: target, type };
    }
    const run = await pool.runInternal(host, `rm -rf -- ${shellQuote(target)}`, {
      timeoutMs: budget.timeoutMs,
      signal: budget.signal,
    });
    if (run.exitCode !== 0) {
      throw new SshDiagError(
        'INTERNAL',
        `failed to delete ${target}: ${run.stderr.trim() || `exit ${run.exitCode}`}`,
      );
    }
    return { path: target, type };
  }, undefined, budget);
}

/**
 * Write one byte range of an upload into a staging file, renaming it over the
 * target on the last chunk. Binary-safe (bytes, not utf8) and size-unbounded,
 * which is what `writeFile` above is not — that one is the text editor's save.
 *
 * Stateless on purpose: each call opens the staging file itself, so a dropped
 * connection mid-upload leaves a `.kwork-upload` sibling and nothing else,
 * and the retry starts from offset 0 with a fresh `w` open.
 *
 * ponytail: opens/closes the staging handle per chunk (3 extra round trips per
 * chunk). Cache the handle keyed by staging path if upload speed matters.
 */
export async function writeFileChunk(
  pool: SshPool,
  host: HostEntry,
  path: string,
  data: Buffer,
  offset: number,
  last: boolean,
  budget: SftpBudget = {},
): Promise<{ path: string; bytes: number; done: boolean }> {
  const target = requireAbsolute(path);
  const tmp = `${target}${UPLOAD_TMP_SUFFIX}`;
  if (offset === 0) await mkdirp(pool, host, parentDir(target));
  return pool.withSftp(host, async (sftp) => {
    const handle = await sftpCall<Buffer>((cb) =>
      sftp.open(tmp, offset === 0 ? 'w' : 'r+', cb as never),
    );
    try {
      if (data.length > 0) {
        await sftpCall<number>((cb) =>
          sftp.write(handle, data, 0, data.length, offset, cb as never),
        );
      }
    } finally {
      await sftpCall<void>((cb) => sftp.close(handle, cb as never)).catch(() => {});
    }
    if (!last) return { path: target, bytes: data.length, done: false };
    // SFTP rename fails when the target exists on many servers; remove first.
    await sftpCall<void>((cb) => sftp.unlink(target, cb as never)).catch(() => {});
    await sftpCall<void>((cb) => sftp.rename(tmp, target, cb as never));
    return { path: target, bytes: data.length, done: true };
  }, undefined, budget);
}

/** What the caller wants back, mirroring the local Grep tool's output_mode. */
export type GrepOutputMode = 'content' | 'files_with_matches' | 'count';

export interface GrepOptions {
  maxMatches?: number;
  outputMode?: GrepOutputMode;
  /** Lines of context around each match; `content` mode only. */
  before?: number;
  after?: number;
  caseInsensitive?: boolean;
  /** Treat the pattern as a literal string rather than a regex. */
  fixedStrings?: boolean;
  /** Only search paths matching this shell glob, e.g. `*.ts`. */
  glob?: string;
  /** How many directory levels to descend; 1 = only files directly in the root. */
  maxDepth?: number;
  /**
   * Per-op budget from the requester. `grepViaShell` falls back to
   * `GREP_TIMEOUT_MS` when absent; the RPC path carries its own remote budget.
   */
  timeoutMs?: number;
  /** Cancellation from the requester (its daemon socket closed). */
  signal?: AbortSignal;
}

const CONTEXT_MAX = 20;

/**
 * Search file contents, preferring the remote's ripgrep when it has one.
 *
 * The shape follows the local Grep tool deliberately: without context lines and
 * the files-only / count modes, finding one thing costs a search plus a read
 * plus often a second search — three round trips where one would do.
 */
type GrepResult = {
  matches: string[];
  truncated: boolean;
  tool: 'rg' | 'grep';
  outputMode: GrepOutputMode;
  transport: RemoteFsTransport;
};

function mapGrepResult(raw: FsRpcMethods['grep']['result'], fallbackMode: GrepOutputMode): GrepResult {
  return {
    matches: raw.matches ?? [],
    truncated: Boolean(raw.truncated),
    tool: raw.tool === 'rg' ? 'rg' : 'grep',
    outputMode: raw.outputMode ?? fallbackMode,
    transport: 'rpc',
  };
}

async function grepViaShell(
  pool: SshPool,
  host: HostEntry,
  dir: string,
  pattern: string,
  opts: GrepOptions = {},
): Promise<Omit<GrepResult, 'transport'>> {
  const root = requireAbsolute(dir);
  const max = Math.max(1, Math.min(opts.maxMatches ?? 200, 2000));
  const mode: GrepOutputMode = opts.outputMode ?? 'content';
  const quoted = shellQuote(pattern);
  const excludes = TREE_IGNORE_DIRS.map((d) => `--exclude-dir=${shellQuote(d)}`).join(' ');

  const clampContext = (n: number | undefined): number =>
    Math.max(0, Math.min(Math.floor(Number(n) || 0), CONTEXT_MAX));
  const before = mode === 'content' ? clampContext(opts.before) : 0;
  const after = mode === 'content' ? clampContext(opts.after) : 0;

  // Flags both tools spell the same way.
  const shared = [
    opts.caseInsensitive ? '-i' : '',
    opts.fixedStrings ? '-F' : '',
    before ? `-B ${before}` : '',
    after ? `-A ${after}` : '',
  ]
    .filter(Boolean)
    .join(' ');
  const modeFlag = mode === 'files_with_matches' ? '-l' : mode === 'count' ? '-c' : '';

  // Same heavy-dir skip as grep's --exclude-dir; rg's .gitignore handling
  // only applies inside a git repo. The caller's glob comes later and wins.
  const rgExcludes = TREE_IGNORE_DIRS.map((d) => `--glob ${shellQuote(`!${d}/`)}`).join(' ');
  const rgGlob = opts.glob ? `--glob ${shellQuote(opts.glob)}` : '';
  // grep has no --glob; `--include` is the same idea and is widely supported.
  const grepGlob = opts.glob ? `--include=${shellQuote(opts.glob)}` : '';

  // `grep -c` prints a line for every file it looked at, zero matches included;
  // rg omits those. Drop them so the two tools return the same thing.
  const dropZeroCounts = mode === 'count' ? " | grep -v ':0$'" : '';

  const depth = opts.maxDepth === undefined ? undefined : Math.max(1, Math.floor(opts.maxDepth));
  const rgDepth = depth === undefined ? '' : `--max-depth ${depth}`;
  // grep has no depth limit: let find pick the files, then grep them.
  const prune = TREE_IGNORE_DIRS.map((d) => `-name ${shellQuote(d)}`).join(' -o ');
  const grepRun =
    depth === undefined
      ? `grep -rnI ${excludes} ${shared} ${modeFlag} ${grepGlob} -e ${quoted} .`
      : `find . -maxdepth ${depth} \\( -type d \\( ${prune} \\) -prune \\) -o -type f -print0 | ` +
        `xargs -0 -r grep -nIH ${shared} ${modeFlag} ${grepGlob} -e ${quoted}`;

  const command =
    `cd ${shellQuote(root)} 2>/dev/null || exit 66; ` +
    `if command -v rg >/dev/null 2>&1; then ` +
    `echo RG; rg --no-heading --line-number --color never ${shared} ${modeFlag} ${rgDepth} ${rgExcludes} ${rgGlob} ` +
    `-e ${quoted} . | head -n ${max}; ` +
    `else echo GREP; ${grepRun}${dropZeroCounts} | head -n ${max}; fi`;

  const run = await pool.runInternal(host, command, {
    maxOutputBytes: 1024 * 1024,
    timeoutMs: opts.timeoutMs ?? GREP_TIMEOUT_MS,
    signal: opts.signal,
  });
  if (run.exitCode === 66) {
    throw new SshDiagError('INTERNAL', `remote directory not found: ${root}`);
  }
  const lines = run.stdout.split('\n');
  const tool = lines[0]?.trim() === 'RG' ? 'rg' : 'grep';
  const matches = lines.slice(1).filter((l) => l.trim().length > 0);
  return { matches, truncated: matches.length >= max || run.truncated, tool, outputMode: mode };
}

export async function grep(
  pool: SshPool,
  host: HostEntry,
  dir: string,
  pattern: string,
  opts: GrepOptions = {},
): Promise<GrepResult> {
  const root = requireAbsolute(dir);
  const mode: GrepOutputMode = opts.outputMode ?? 'content';
  const rpc = await tryRpcRequest(
    pool,
    host,
    'grep',
    {
      path: root,
      pattern,
      maxMatches: opts.maxMatches,
      outputMode: opts.outputMode,
      before: opts.before,
      after: opts.after,
      caseInsensitive: opts.caseInsensitive,
      fixedStrings: opts.fixedStrings,
      glob: opts.glob,
      maxDepth: opts.maxDepth,
    },
    (raw) => mapGrepResult(raw, mode),
  );
  if (rpc) return rpc;
  const result = await grepViaShell(pool, host, root, pattern, opts);
  return { ...result, transport: 'shell' };
}
