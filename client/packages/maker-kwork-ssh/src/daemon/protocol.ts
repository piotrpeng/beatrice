/**
 * protocol — the wire format between the Server and the per-operator SSH
 * helper daemon.
 *
 * NDJSON over a unix socket: one JSON object per line, each carrying an `id`
 * the caller picks. Replies are matched by `id` and may come back out of
 * order — the daemon runs requests concurrently so a slow directory listing
 * never blocks a keystroke.
 */

/** Operations the daemon answers. Kept explicit so unknown ops fail loudly. */
export type DaemonOp =
  /** Liveness probe; returns the daemon's version and pool size. */
  | 'ping'
  /** One-shot credential + reachability check for a (possibly unsaved) host. */
  | 'probe'
  /** Run one command on a pooled connection. */
  | 'exec'
  /** One directory, one round trip (file tree lazy expand). */
  | 'fs_list'
  /** A whole subtree in one round trip (`@` palette / search). */
  | 'fs_tree'
  | 'fs_stat'
  | 'fs_read'
  /** One byte range of a file, base64 — binary-safe transport for downloads. */
  | 'fs_read_chunk'
  | 'fs_write'
  /** One byte range of an upload, base64 — binary-safe, size-unbounded. */
  | 'fs_write_chunk'
  /** `mkdir -p` on the remote (upload of an empty folder). */
  | 'fs_mkdir'
  /** Rename or move one entry; refuses to overwrite an existing target. */
  | 'fs_rename'
  /** Delete a file, a symlink, or a whole directory tree. */
  | 'fs_delete'
  /** Content search, using the remote's ripgrep when present. */
  | 'fs_grep'
  /**
   * Start (or reuse) a recursive watch on a remote directory. Live changes
   * arrive as `fs_event` pushes on the requesting connection.
   */
  | 'fs_watch_start'
  | 'fs_watch_stop'
  /** Start a streaming search; matches arrive as `fs_event` pushes. */
  | 'fs_search_start'
  | 'fs_search_cancel'
  /** Open an interactive shell; output arrives as unsolicited pushes. */
  | 'shell_open'
  /** Forward keystrokes to an open shell. */
  | 'shell_data'
  /** Tell the remote pty the window changed size. */
  | 'shell_resize'
  | 'shell_close'
  /** Drop a host's pooled connection (after its credentials changed). */
  | 'release';

export interface DaemonRequest {
  id: number | string;
  op: DaemonOp;
  /**
   * Optional per-op time budget in milliseconds, supplied by the node side's
   * per-op budget table for every op that can outlive a keystroke — `exec`,
   * `fs_tree`, `fs_grep`, and all the `fs_*` ops that ride SFTP. When absent
   * the bundle applies its own conservative default; the bundle never picks
   * the number itself.
   */
  timeout_ms?: number;
  args?: Record<string, unknown>;
}

export type DaemonResponse =
  | { id: number | string; ok: true; data: unknown }
  | { id: number | string; ok: false; code: string; message: string }
  /**
   * Unsolicited push — terminal output and exit. Has no `id` because nothing
   * asked for it; the caller routes by `termId`. Base64 keeps arbitrary bytes
   * (and any newline inside them) from breaking NDJSON framing.
   */
  | { push: 'shell_data'; termId: string; dataB64: string }
  | { push: 'shell_exit'; termId: string; code: number | null }
  /**
   * Unsolicited filesystem event from a `fs_watch_start` / `fs_search_start`
   * subscription. `host` identifies which host's daemon produced it, so one
   * connection multiplexing several hosts can route by (host, event kind).
   * `data` is the remote daemon's event payload verbatim.
   */
  | { push: 'fs_event'; host: string; event: string; data: unknown };

/** True when a message is a push rather than a reply to a request. */
export function isPush(
  res: DaemonResponse,
): res is Extract<DaemonResponse, { push: string }> {
  return typeof (res as { push?: unknown }).push === 'string';
}

/** Encode one response as a single NDJSON line. */
export function encodeResponse(res: DaemonResponse): string {
  return `${JSON.stringify(res)}\n`;
}

/**
 * Split a growing buffer into complete NDJSON lines, returning the parsed
 * values plus whatever trailing partial line is left over.
 */
export function takeLines(buffer: string): { lines: string[]; rest: string } {
  const parts = buffer.split('\n');
  const rest = parts.pop() ?? '';
  return { lines: parts.filter((l) => l.trim().length > 0), rest };
}
