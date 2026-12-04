/**
 * search — streaming content search for the file-service daemon.
 *
 * Reuses `@cindy/file-browser-core`'s `RipgrepSearcher`, the same engine that
 * backs the desktop's local search: one implementation, not a second copy of
 * the rg NDJSON parsing. It spawns `rg --json`, emits `match` frames as hits
 * arrive and a terminal `end`/`error`, and strips the absolute root into a
 * root-relative POSIX `relPath` — exactly the shape the wire protocol
 * declares, so the daemon relays its events with no reshaping.
 *
 * ripgrep is mandatory here (there is no grep fallback for streaming): when
 * the remote has no `rg`, `searchStart` answers `RG_UNAVAILABLE` instead of
 * starting a search that can only fail.
 */

import { RipgrepSearcher } from '@cindy/file-browser-core';

import type { RemoteSearchEvent } from './protocol.js';

export interface SearchLogger {
  debug(msg: string, meta?: Record<string, unknown>): void;
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
}

export interface SearchStartOptions {
  /** Absolute directory to search (also rg's cwd). */
  root: string;
  query: string;
  caseSensitive?: boolean;
  maxMatches?: number;
}

/**
 * Owns the single `RipgrepSearcher` for one daemon process. Cancellation is by
 * `searchId`; `cancelAll` runs on stdin EOF so a search never outlives the
 * channel that requested it.
 */
export class StreamingSearchManager {
  private readonly searcher: RipgrepSearcher;
  private readonly rgAvailable: boolean;

  constructor(opts: { rgAvailable: boolean; logger: SearchLogger; emit: (event: RemoteSearchEvent) => void }) {
    this.rgAvailable = opts.rgAvailable;
    // rgPath is only consulted at spawn time, and searchStart refuses before
    // that when rg is unavailable, so a bare name is safe here.
    this.searcher = new RipgrepSearcher({ rgPath: 'rg', logger: opts.logger });
    this.searcher.on('event', (evt: RemoteSearchEvent) => opts.emit(evt));
  }

  /** Returns the searchId, or throws so the RPC answers RG_UNAVAILABLE. */
  start(opts: SearchStartOptions): string {
    if (!this.rgAvailable) {
      const err = new Error('ripgrep (rg) is not available on this host');
      (err as Error & { fsRpcCode?: string }).fsRpcCode = 'RG_UNAVAILABLE';
      throw err;
    }
    const maxMatches = Math.max(1, Math.min(opts.maxMatches ?? 500, 5000));
    return this.searcher.start({
      workdir: opts.root,
      query: opts.query,
      caseSensitive: opts.caseSensitive ?? false,
      maxMatches,
    });
  }

  cancel(searchId: string): void {
    this.searcher.cancel(searchId);
  }

  cancelAll(): void {
    this.searcher.cancelAll();
  }
}
