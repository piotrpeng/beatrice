/**
 * AWB interactive terminal client — WebSocket /term bridge.
 *
 * Implements a node-pty-compatible surface (write/resize/kill/onData/onExit)
 * so PtyManager can treat AWB shells like local PTYs.
 *
 * Protocol (server/execution-node/awb_node/session/term.py):
 *   - binary/text → raw PTY I/O
 *   - JSON text `{"type":"resize",...}` control frames
 *   - server may send `{"type":"ready","pid":N}` / `{"type":"exit",...}`
 */

import { StringDecoder } from 'node:string_decoder';

import type { IPty, IDisposable } from 'node-pty';

import { createLogger } from '../logger.js';
import { isAwbCcMgrUnauthorizedPayload } from './ccBridge.js';
import { currentNodeConnection } from './nodeConnection.js';

const log = createLogger('awb/term-bridge');

const OPEN_TIMEOUT_MS = 20_000;

export class AwbTermError extends Error {
  readonly code: string;
  constructor(message: string, code = 'awb_term_error') {
    super(message);
    this.name = 'AwbTermError';
    this.code = code;
  }
}

type DataListener = (data: string) => void;
type ExitListener = (e: { exitCode: number; signal?: number; reason?: string }) => void;
class Disposable implements IDisposable {
  private disposed = false;
  constructor(private readonly fn: () => void) {}
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    try {
      this.fn();
    } catch {
      /* ignore */
    }
  }
}

export interface OpenAwbTermOptions {
  /** AWB workspace name. Ignored when `sshHost` is set. */
  workspace: string;
  cols: number;
  rows: number;
  /**
   * Configured SSH host id. When set, the terminal lands on that machine via
   * the Server's `/ssh-term` bridge instead of the operator's workspace shell.
   * Both endpoints speak the same wire shape, so only the URL differs.
   */
  sshHost?: string;
  /** Remote directory to start in (SSH terminals only). */
  cwd?: string;
}

/** Minimal IPty used by PtyManager (write/resize/kill/onData/onExit/pid). */
export type AwbTermPty = Pick<
  IPty,
  | 'pid'
  | 'cols'
  | 'rows'
  | 'process'
  | 'handleFlowControl'
  | 'write'
  | 'resize'
  | 'kill'
  | 'onData'
  | 'onExit'
> & {
  /** Close the underlying WebSocket without sending kill signals twice. */
  disposeRemote(): void;
};

export async function openAwbTermPty(
  opts: OpenAwbTermOptions,
  refreshed = false,
): Promise<AwbTermPty> {
  // 员工工位作用域里（ADR-0028）是员工归属节点和那张工位票
  const node = currentNodeConnection();
  let endpoint;
  try {
    endpoint = node.endpoint();
  } catch {
    throw new AwbTermError('AWB session not configured', 'not_configured');
  }
  const sshHost = opts.sshHost?.trim() || '';
  const workspace = opts.workspace.trim();
  if (!sshHost && !workspace) {
    throw new AwbTermError('workspace required for AWB terminal', 'bad_params');
  }

  const cols = Math.max(1, opts.cols || 80);
  const rows = Math.max(1, opts.rows || 24);
  const base = endpoint.baseUrl.replace(/^http/, 'ws').replace(/\/+$/, '');
  const qs = new URLSearchParams(
    sshHost
      ? { host: sshHost, cwd: opts.cwd ?? '', cols: String(cols), rows: String(rows) }
      : { workspace, cols: String(cols), rows: String(rows) },
  );
  const wsUrl = `${base}/${sshHost ? 'ssh-term' : 'term'}?${qs.toString()}`;

  const { WebSocket } = await import('ws');
  const ws = new WebSocket(wsUrl, {
    headers: { Authorization: `Bearer ${endpoint.accessToken}` },
  });

  let pid = 0;
  let currentCols = cols;
  let currentRows = rows;
  let closed = false;
  const dataListeners = new Set<DataListener>();
  const exitListeners = new Set<ExitListener>();
  // 节点按 PTY 读到多少发多少，不对齐字符边界：中文跨帧时要留着半个字等下一帧拼上。
  const decoder = new StringDecoder('utf8');

  const emitData = (chunk: string) => {
    for (const fn of dataListeners) {
      try {
        fn(chunk);
      } catch {
        /* ignore listener errors */
      }
    }
  };

  const emitExit = (exitCode: number, signal?: number, reason?: string) => {
    if (closed) return;
    closed = true;
    for (const fn of exitListeners) {
      try {
        fn({ exitCode, signal, ...(reason ? { reason } : {}) });
      } catch {
        /* ignore */
      }
    }
  };

  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new AwbTermError(`AWB term open timeout (${OPEN_TIMEOUT_MS}ms)`, 'bridge_timeout'));
    }, OPEN_TIMEOUT_MS);

    const fail = (err: Error) => {
      clearTimeout(timer);
      reject(err);
    };

    ws.on('open', () => {
      // Wait for ready JSON or first data; either means the session is up.
      // Server sends ready immediately after accept.
    });

    ws.on('message', (data, isBinary) => {
      if (closed) return;
      if (!isBinary) {
        const text = typeof data === 'string' ? data : data.toString('utf8');
        const trimmed = text.trim();
        if (trimmed.startsWith('{')) {
          try {
            const obj = JSON.parse(trimmed) as {
              type?: string;
              pid?: number;
              code?: number | string | null;
              signal?: string | null;
              reason?: string | null;
              error?: string;
            };
            if (obj && typeof obj.error === 'string') {
              // 节点对过期票据是先 accept、再发 auth_required 并 close(4401)，
              // 归成 node_unauthorized 才会走下面的换票重连。
              const errCode = isAwbCcMgrUnauthorizedPayload(trimmed)
                ? 'node_unauthorized'
                : typeof obj.code === 'string' && obj.code
                  ? obj.code
                  : 'term_error';
              fail(new AwbTermError(obj.error, errCode));
              try {
                ws.terminate();
              } catch {
                /* ignore */
              }
              return;
            }
            if (obj && typeof obj.type === 'string') {
              if (obj.type === 'ready') {
                if (typeof obj.pid === 'number') pid = obj.pid;
                clearTimeout(timer);
                resolve();
                return;
              }
              if (obj.type === 'exit') {
                clearTimeout(timer);
                // If we never resolved ready, still resolve so caller can attach then exit.
                resolve();
                emitExit(
                  typeof obj.code === 'number' ? obj.code : 0,
                  undefined,
                  typeof obj.reason === 'string' && obj.reason ? obj.reason : undefined,
                );
                try {
                  ws.close();
                } catch {
                  /* ignore */
                }
                return;
              }
            }
          } catch {
            // fall through as raw text
          }
        }
        // Treat as PTY text output (and mark ready if not yet).
        clearTimeout(timer);
        resolve();
        emitData(text);
        return;
      }
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      clearTimeout(timer);
      resolve();
      const text = decoder.write(buf);
      if (text) emitData(text);
    });

    ws.on('unexpected-response', (_request, response) => {
      fail(
        new AwbTermError(
          `AWB term bridge rejected (${response.statusCode})`,
          response.statusCode === 401 ? 'node_unauthorized' : 'bridge_rejected',
        ),
      );
    });

    ws.on('error', (err) => {
      fail(new AwbTermError(`AWB term bridge error: ${err.message}`, 'bridge_error'));
    });

    ws.on('close', (code) => {
      clearTimeout(timer);
      fail(
        code === 4401
          ? new AwbTermError('AWB term ticket expired', 'node_unauthorized')
          : new AwbTermError('AWB term bridge disconnected', 'bridge_disconnected'),
      );
      emitExit(1);
    });
  });

  try {
    await ready;
  } catch (err) {
    try {
      ws.terminate();
    } catch {
      /* ignore */
    }
    if (err instanceof AwbTermError && err.code === 'node_unauthorized' && !refreshed) {
      await node.refresh();
      return openAwbTermPty(opts, true);
    }
    throw err;
  }

  log.info('awb term ready', {
    safe: { workspace, sshHost, pid, cols: currentCols, rows: currentRows },
  });

  const ptyLike: AwbTermPty = {
    get pid() {
      return pid;
    },
    get cols() {
      return currentCols;
    },
    get rows() {
      return currentRows;
    },
    get process() {
      return sshHost ? `ssh:${sshHost}` : 'awb-bash';
    },
    handleFlowControl: false,
    write(data: string) {
      if (closed || ws.readyState !== ws.OPEN) return;
      try {
        ws.send(data);
      } catch (err) {
        log.warn('awb term write failed', { sensitive: { error: err } });
      }
    },
    resize(c: number, r: number) {
      if (closed || ws.readyState !== ws.OPEN) return;
      if (!Number.isFinite(c) || !Number.isFinite(r) || c < 1 || r < 1) return;
      currentCols = c;
      currentRows = r;
      try {
        ws.send(JSON.stringify({ type: 'resize', cols: c, rows: r }));
      } catch (err) {
        log.warn('awb term resize failed', { sensitive: { error: err } });
      }
    },
    kill(_signal?: string) {
      if (closed) return;
      try {
        ws.close();
      } catch {
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
      }
      // emitExit sets closed=true; ws 'close' becomes a no-op after that.
      emitExit(0);
    },
    onData(listener: DataListener): IDisposable {
      dataListeners.add(listener);
      return new Disposable(() => dataListeners.delete(listener));
    },
    onExit(listener: ExitListener): IDisposable {
      exitListeners.add(listener);
      return new Disposable(() => exitListeners.delete(listener));
    },
    disposeRemote() {
      if (closed) return;
      closed = true;
      try {
        ws.close();
      } catch {
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
      }
    },
  };

  return ptyLike;
}
