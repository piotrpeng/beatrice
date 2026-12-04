/**
 * protocol — NDJSON JSON-RPC for the remote file-service daemon.
 *
 * Transport is an SSH exec channel: the client writes one request per line to
 * stdin, the daemon writes responses/events to stdout, stderr is logs only.
 * The daemon dies with the channel (stdin EOF). No workdir/relPath layer —
 * every path is absolute on the remote filesystem; watch/search events carry
 * the absolute watched root plus a root-relative POSIX `relPath`.
 *
 * Schema versions must match exactly. A mismatch means the caller should
 * re-push the bundle and reconnect; there is no negotiation.
 */

/** Protocol compatibility. Bump when any request/response shape changes. */
export const FILE_SERVICE_SCHEMA_VERSION = 3;

/** Human-readable bundle version; also the remote directory name (fs-safe). */
export const FILE_SERVICE_BUNDLE_VERSION = '0.2.3';

export type FsRpcErrorCode =
  | 'BINARY_FILE'
  | 'SCHEMA_MISMATCH'
  | 'BAD_REQUEST'
  | 'RG_UNAVAILABLE'
  | 'UNKNOWN_METHOD'
  | 'OPERATION_FAILED';

export const FS_RPC_ERROR_CODES: readonly FsRpcErrorCode[] = [
  'BINARY_FILE',
  'SCHEMA_MISMATCH',
  'BAD_REQUEST',
  'RG_UNAVAILABLE',
  'UNKNOWN_METHOD',
  'OPERATION_FAILED',
];

export interface FsRpcRequest {
  id: number;
  method: string;
  params?: unknown;
}

export type FsRpcResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: { code: FsRpcErrorCode; message: string } };

export interface FsRpcEvent {
  event: string;
  data: unknown;
}

export function isFsRpcResponse(v: unknown): v is FsRpcResponse {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { id?: unknown }).id === 'number' &&
    typeof (v as { ok?: unknown }).ok === 'boolean'
  );
}

export function isFsRpcEvent(v: unknown): v is FsRpcEvent {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { event?: unknown }).event === 'string'
  );
}

export function isFsRpcRequest(v: unknown): v is FsRpcRequest {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { id?: unknown }).id === 'number' &&
    typeof (v as { method?: unknown }).method === 'string'
  );
}

export type RemoteEntryType = 'file' | 'dir' | 'link';

/** One filesystem change under a watched absolute root. */
export interface RemoteFileTreeEvent {
  /** Absolute directory that `watchStart` registered. */
  path: string;
  type: 'add' | 'change' | 'unlink' | 'git-status';
  /** Root-relative POSIX path of the changed entry. */
  relPath: string;
  gitStatusWatched?: boolean;
}

/** Byte offset of a hit inside `lineText` (UTF-8, straight from ripgrep). */
export interface RemoteSubmatchSpan {
  start: number;
  end: number;
}

export interface RemoteSearchMatch {
  searchId: string;
  /** Root-relative POSIX path; the daemon strips the absolute root. */
  relPath: string;
  lineNumber: number;
  lineText: string;
  submatches: RemoteSubmatchSpan[];
}

export interface RemoteSearchEnd {
  searchId: string;
  truncated: boolean;
  totalMatches: number;
  totalFiles: number;
}

export interface RemoteSearchError {
  searchId: string;
  message: string;
}

/**
 * Streaming search event. Mirrors `@cindy/file-browser-core`'s `SearchEvent`
 * so the desktop can forward frames without reshaping (the daemon relays the
 * searcher's events verbatim).
 */
export type RemoteSearchEvent =
  | ({ type: 'match' } & RemoteSearchMatch)
  | ({ type: 'end' } & RemoteSearchEnd)
  | ({ type: 'error' } & RemoteSearchError);

export interface FsRpcMethods {
  handshake: {
    params: { clientSchemaVersion: number };
    result: {
      schemaVersion: number;
      bundleVersion: string;
      pid: number;
      platform: string;
      rgAvailable: boolean;
    };
  };
  listDir: {
    params: { path: string };
    result: {
      path: string;
      entries: Array<{ name: string; type: RemoteEntryType; size: number; mtime: number }>;
    };
  };
  readFile: {
    params: { path: string; maxBytes?: number; offset?: number; limit?: number };
    result: {
      path: string;
      content: string;
      size: number;
      mtime: number;
      truncated: boolean;
      startLine?: number;
      totalLines?: number;
    };
  };
  stat: {
    params: { path: string };
    result: { path: string; type: RemoteEntryType; size: number; mtime: number };
  };
  writeFile: {
    params: {
      path: string;
      content: string;
      checkConflict?: boolean;
      expectedMtime?: number;
      expectedSize?: number;
    };
    result:
      | { conflict: false; path: string; bytes: number; mtime: number; size: number }
      | { conflict: true; reason: 'exists-unseen' | 'changed'; current: { mtime: number; size: number } };
  };
  grep: {
    params: {
      path: string;
      pattern: string;
      maxMatches?: number;
      outputMode?: 'content' | 'files_with_matches' | 'count';
      before?: number;
      after?: number;
      caseInsensitive?: boolean;
      fixedStrings?: boolean;
      glob?: string;
      maxDepth?: number;
    };
    result: {
      matches: string[];
      truncated: boolean;
      tool: 'rg' | 'grep';
      outputMode: 'content' | 'files_with_matches' | 'count';
    };
  };
  /**
   * Start (or reuse) a recursive watcher on an absolute directory. Idempotent
   * per `path`; changes stream back as `fileTree` events until `watchStop`.
   */
  watchStart: {
    params: { path: string; hideMetaFiles?: boolean };
    result: { ok: true };
  };
  watchStop: {
    params: { path: string };
    result: { ok: true };
  };
  /**
   * Streaming content search under an absolute directory. Matches arrive as
   * `search` events tagged with the returned `searchId`.
   */
  searchStart: {
    params: { path: string; query: string; caseSensitive?: boolean; maxMatches?: number };
    result: { searchId: string };
  };
  searchCancel: {
    params: { searchId: string };
    result: { ok: true };
  };
}

/** Event payloads the daemon emits. `event` is the key, `data` the value. */
export interface FsRpcEvents {
  fileTree: RemoteFileTreeEvent;
  search: RemoteSearchEvent;
}

export type FsRpcMethodName = keyof FsRpcMethods;
