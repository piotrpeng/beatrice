/**
 * AwbCodexTransport — codex app-server NDJSON transport over the AWB Server's
 * `/codex-app-server` WebSocket bridge (契约 §4, `A` 落地 `app.py` 端点)。
 *
 * 对标 codex-remote-transport.ts 的 SshDaemonTransport,但只复刻通用部分:
 *   - state 三态机 (connecting/open/closed)
 *   - pendingWrites 队列 (connecting 时排队, open 后 drain)
 *   - fireClose/fireLine/fireStderr fan-out
 *   - Transport 接口 5 个方法的胶水、幂等 close 语义
 *
 * 丢掉的 SSH 特有部分: codexCmd bash wrapper、installRoot、discoverSocketPath、
 * startDaemon、execStream、shellQuote, 以及手搓 ws Receiver/Sender + HTTP Upgrade
 * 报文——那 120 行黑魔法只因为 SSH exec 给的是裸字节流、没有现成 WS client 可用。
 * AWB 走标准 WebSocket, 直接用 `ws` 包的 WebSocket 客户端类, 握手/帧编解码全部
 * 交给库处理。
 *
 * 鉴权: 与 awb/ccBridge.ts 的 `/cc-mgr` 桥同一套 —— `Authorization: Bearer
 * <nodeAccessToken>`, 票据过期时刷新一次 node token 重连 (`refreshAwbSession`)。
 * 节点对**所有** WS 端点都是先 `accept()` 再 `auth_required` + `close(4401)`
 * (`awb_node/app.py` 的 `_ws_auth`), 所以握手永远是 101, 鉴权失败只会在 open
 * **之后**才到 —— 判定必须等这脚 kick, 详见 connect() 里的 settle 窗口。
 *
 * 协议本身 (thread/start / item/updated / ...) 由 maker-core 的 codex client 在
 * transport 之上说话, 这层基本只搬 NDJSON 字节。**唯一的例外是工作目录**:
 * thread/start / thread/resume 的 `cwd` 与 `runtimeWorkspaceRoots` 带的是桌面口径的
 * `awb://<工作区>` / `ssh://host/dir`, 而 codex 只认绝对路径 —— 原样发过去它回
 * `-32600 Invalid request: AbsolutePathBuf deserialized without a base path`,
 * 桌面一条消息都发不出去 (实测: LAZY_CREATE_FAILED / thread/start failed)。
 *
 * 为什么翻在这一层: `getRemoteCodexTransport(remoteHostId)` 拿不到 per-session 上下文,
 * 但**帧本身**带着 cwd, 而且这里正是「桌面口径 → Server 口径」的协议边界, 与 Server
 * 侧桥的越界校验 (`session/workdir_guard.py` 的 check_workdir_frame,两座桥共用)
 * 一一对应。换成改
 * `opts.workingDir` 会波及附件目录、MCP 代理门禁等一大票按 `awb://` 判的地方。
 */

import { readAwbSessionCredentials } from '../awb/store.js';
import { refreshAwbSession } from '../awb/controlPlane.js';
import { isAwbBackedWorkdir } from '../../shared/awbProfile.js';
import { resolveAwbWorkspacePath } from './awb-cc.js';
import { ensureAwbServerSession } from '../awb/chatTransport.js';

import type {
  CodexAppServerCloseHandler as CloseHandler,
  CodexAppServerLineHandler as LineHandler,
  CodexAppServerStderrHandler as StderrHandler,
  CodexAppServerTransport as Transport,
  CodexAppServerCloseInfo as TransportCloseInfo,
} from '@cindy/maker-core';

/** Minimal Logger surface we need (matches maker-core's interface shape). */
interface Logger {
  debug(msg: string, ctx?: Record<string, unknown>): void;
  info(msg: string, ctx?: Record<string, unknown>): void;
  warn(msg: string, ctx?: Record<string, unknown>): void;
  error(msg: string, ctx?: Record<string, unknown>): void;
  child(scope: string): Logger;
}

/** ws-compatible socket surface — narrowed to what this transport touches. */
interface WsLike {
  send(data: string, cb?: (err?: Error) => void): void;
  terminate(): void;
  on(event: 'open', cb: () => void): void;
  on(event: 'message', cb: (data: unknown) => void): void;
  on(event: 'error', cb: (err: Error) => void): void;
  on(event: 'close', cb: (code: number, reason: Buffer) => void): void;
  on(event: 'unexpected-response', cb: (req: unknown, res: { statusCode: number }) => void): void;
}

export interface AwbCodexTransportOptions {
  logger: Logger;
  /** WS open + auth-kick settle budget, ms. Default 20s (同 ccBridge.ts 的桥就绪预算)。 */
  readyTimeoutMs?: number;
}

type State = 'connecting' | 'open' | 'closed';

const DEFAULT_READY_TIMEOUT_MS = 20_000;

/**
 * open 之后再等这么久, 看节点会不会把过期票据踢掉 (`auth_required` + close 4401)。
 * 与 ccBridge.ts 的 `BRIDGE_AUTH_SETTLE_MS` 同值同用途 —— 那边是 Claude 桥, 这边是
 * codex 桥, 面对的是节点上同一段 `_ws_auth`。
 */
const AUTH_KICK_SETTLE_MS = 100;

/**
 * 出站 params 里承载工作目录的字段。**按字段翻，不按方法白名单翻**:
 * thread/start、thread/resume、thread/fork、turn/start、skills/list 都带其中一部分,
 * 漏掉任何一个的表现都是同一条天书报错 —— 实测就踩过「只翻了 thread/start,
 * turn/start 照样 -32600」。协议以后加方法也不用回来改这里。
 */
const WORKDIR_STRING_FIELDS = ['cwd'] as const;
const WORKDIR_ARRAY_FIELDS = ['runtimeWorkspaceRoots', 'cwds'] as const;

/**
 * 只翻**桌面口径**的工作目录（`awb://<ws>[/rel]` 与 `ssh://host/dir`），其余原样透传。
 *
 * 两个前缀都要判：只判 `awb://` 会把 SSH 项目整类漏掉。反过来无条件翻也是错的 ——
 * `runtimeWorkspaceRoots` 里混着用户加的桌面绝对路径（本机参考目录），
 * `resolveAwbWorkspacePath` 会把 `/home/dev/ref` 的最后一段当工作区名解析成
 * `/data/operators/awb/workspaces/ref`，不报错，直接指到另一个目录。
 */
async function translateWorkdir(value: string): Promise<string> {
  return isAwbBackedWorkdir(value) ? resolveAwbWorkspacePath(value) : value;
}

/**
 * `params.config` 里工作目录是作为 **object key** 出现的：codex 的
 * `permissions.<profile>.filesystem` 用 `{ [工作目录]: { '.': 'write', … } }` 描述可写
 * 范围（maker-core 的 `readonlyReferencesConfig`）。key 留在桌面口径，codex 匹配不上
 * 任何真实路径，整个 profile 的可写范围落空。
 *
 * 只翻本身就是工作目录的 key，所以 `mcp_servers.kwork_ssh.command` 这类扁平配置键
 * 原样保留。
 */
async function translateWorkdirKeys(value: unknown): Promise<unknown> {
  if (Array.isArray(value)) return Promise.all(value.map(translateWorkdirKeys));
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const translatedKey = isAwbBackedWorkdir(key) ? await resolveAwbWorkspacePath(key) : key;
    out[translatedKey] = await translateWorkdirKeys(child);
  }
  return out;
}

/**
 * 把一行出站 NDJSON 里的工作目录字段从桌面口径翻成 Server 上的真实绝对路径。
 * 没有 params、解析不出 JSON、或一个路径字段都没有，就原样返回。
 */
export async function translateWorkdirLine(line: string): Promise<string> {
  let frame: unknown;
  try {
    frame = JSON.parse(line);
  } catch {
    return line;
  }
  if (!frame || typeof frame !== 'object') return line;
  const f = frame as { method?: unknown; params?: unknown };
  // 只翻**出站请求**(带 method)。回给 codex 的 response(审批 decision 等)不带路径。
  if (typeof f.method !== 'string') return line;
  const params = f.params;
  if (!params || typeof params !== 'object' || Array.isArray(params)) return line;
  const p = params as Record<string, unknown>;

  let changed = false;
  const config = p.config as Record<string, unknown> | undefined;
  if (config && typeof config.kwork_client_session_id === 'string') {
    p.awbSessionId = await ensureAwbServerSession(
      config.kwork_client_session_id,
      typeof p.cwd === 'string' ? p.cwd : undefined,
      'codex',
    );
    delete config.kwork_client_session_id;
    changed = true;
  }
  for (const key of WORKDIR_STRING_FIELDS) {
    if (typeof p[key] === 'string') {
      p[key] = await translateWorkdir(p[key] as string);
      changed = true;
    }
  }
  for (const key of WORKDIR_ARRAY_FIELDS) {
    const arr = p[key];
    if (Array.isArray(arr)) {
      p[key] = await Promise.all(
        arr.map((r) => (typeof r === 'string' ? translateWorkdir(r) : r)),
      );
      changed = true;
    }
  }
  // skills/list 的 perCwdExtraUserRoots 是 { cwd, extraUserRoots } 数组,cwd 在里层。
  const perCwd = p.perCwdExtraUserRoots;
  if (Array.isArray(perCwd)) {
    p.perCwdExtraUserRoots = await Promise.all(
      perCwd.map(async (entry) => {
        if (!entry || typeof entry !== 'object') return entry;
        const e = entry as Record<string, unknown>;
        if (typeof e.cwd === 'string') e.cwd = await translateWorkdir(e.cwd);
        return e;
      }),
    );
    changed = true;
  }
  if (p.config && typeof p.config === 'object') {
    p.config = await translateWorkdirKeys(p.config);
    changed = true;
  }
  return changed ? JSON.stringify(frame) : line;
}

/**
 * 同步返回一个 Transport (state='connecting'); WS 连接 + 鉴权在后台跑,成功后
 * 翻 state='open' 并 drain pendingWrites,失败则 fireClose。
 */
export function createAwbCodexTransport(opts: AwbCodexTransportOptions): Transport {
  const logger = opts.logger.child('awb-codex-transport');
  const readyTimeoutMs = opts.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;

  const lineHandlers = new Set<LineHandler>();
  const stderrHandlers = new Set<StderrHandler>();
  const closeHandlers = new Set<CloseHandler>();
  const pendingWrites: Array<{ line: string; resolve: () => void; reject: (e: Error) => void }> = [];

  let state: State = 'connecting';
  let ws: WsLike | null = null;
  /** 跨 await 读 state。直接读会被 TS 按同函数内的前一次判断收窄——而 state 是被
   *  别的闭包(fireClose / connect)改的,await 期间完全可能已经变了。 */
  const currentState = (): State => state;

  const fireClose = (reason: string): void => {
    if (state === 'closed') return;
    state = 'closed';
    const err = new Error(`AwbCodexTransport closed: ${reason}`);
    for (const w of pendingWrites.splice(0)) w.reject(err);
    try { ws?.terminate(); } catch { /* best-effort */ }
    ws = null;
    const info: TransportCloseInfo = { reason };
    for (const cb of closeHandlers) {
      try { cb(info); } catch { /* handler must not throw */ }
    }
  };

  const fireLine = (line: string): void => {
    for (const cb of lineHandlers) cb(line);
  };

  const fireStderr = (line: string): void => {
    for (const cb of stderrHandlers) cb(line);
  };

  const sendRaw = (line: string): Promise<void> => {
    if (!ws || state !== 'open') {
      return Promise.reject(new Error(`AwbCodexTransport.writeLine: state=${state}`));
    }
    const socket = ws;
    return new Promise<void>((resolve, reject) => {
      socket.send(line, (err?: Error) => (err ? reject(err) : resolve()));
    });
  };

  /** Connect (or reconnect once after a node-token refresh on 401/4401). */
  const connect = async (refreshed = false): Promise<void> => {
    const credentials = readAwbSessionCredentials();
    if (!credentials) {
      fireClose('AWB session not configured');
      return;
    }
    const { WebSocket } = await import('ws');
    const wsUrl = `${credentials.nodeUrl.replace(/^http/, 'ws').replace(/\/+$/, '')}/codex-app-server`;
    const socket = new WebSocket(wsUrl, {
      headers: { Authorization: `Bearer ${credentials.nodeAccessToken}` },
    }) as unknown as WsLike;

    const outcome = await new Promise<'ready' | 'unauthorized' | 'closed'>((resolve) => {
      let settled = false;
      let authKickTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = (r: 'ready' | 'unauthorized' | 'closed'): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(authKickTimer);
        resolve(r);
      };
      const timer = setTimeout(() => finish('closed'), readyTimeoutMs);
      // open 不等于就绪:节点先 accept 再踢过期票据,所以要留一个 settle 窗口。
      // 直接在 open 里判 ready 的后果是 4401 落到下面那个 open 后的 close 处理里,
      // 被当成「对端关了连接」就地断流 —— node token 过期后 codex 会话停在那儿
      // 不动,而同一时刻 Claude 侧刷完 token 自己接回来了。
      socket.on('open', () => {
        authKickTimer = setTimeout(() => finish('ready'), AUTH_KICK_SETTLE_MS);
        authKickTimer.unref?.();
      });
      socket.on('unexpected-response', (_req, res) => finish(res.statusCode === 401 ? 'unauthorized' : 'closed'));
      socket.on('error', () => finish('closed'));
      socket.on('close', (code) => finish(code === 4401 ? 'unauthorized' : 'closed'));
    });

    if (outcome === 'unauthorized') {
      try { socket.terminate(); } catch { /* best-effort */ }
      if (!refreshed) {
        logger.info('awb codex transport unauthorized; refreshing node token');
        await refreshAwbSession();
        await connect(true);
        return;
      }
      fireClose('unauthorized');
      return;
    }
    if (outcome === 'closed') {
      try { socket.terminate(); } catch { /* best-effort */ }
      fireClose('websocket did not open');
      return;
    }

    ws = socket;
    state = 'open';
    socket.on('message', (data: unknown) => {
      const text = Buffer.isBuffer(data)
        ? data.toString('utf8')
        : data instanceof ArrayBuffer
          ? Buffer.from(data).toString('utf8')
          : String(data);
      // codex app-server 发的是逐帧一条 NDJSON, 防御性按换行拆一下 (与
      // codex-remote-transport.ts 的处理口径一致)。
      for (const part of text.split('\n')) {
        if (part) fireLine(part);
      }
    });
    socket.on('error', (err: Error) => {
      // WS 本身没有独立 stderr 通道; 把连接级错误当诊断行 fan-out 出去,
      // 与 SshDaemonTransport 把 proxy stderr 暴露给上层的精神一致。
      logger.warn('awb codex transport ws error', { message: err.message });
      fireStderr(`ws error: ${err.message}`);
    });
    socket.on('close', (code, reason) => {
      if (state === 'closed') return;
      const reasonText = reason?.length ? reason.toString('utf8') : '';
      fireClose(`peer closed ws (code=${code}${reasonText ? `, reason=${reasonText}` : ''})`);
    });

    const drained = pendingWrites.splice(0);
    for (const w of drained) sendRaw(w.line).then(w.resolve, w.reject);
    logger.info('awb codex transport open');
  };

  connect().catch((err) => {
    logger.error('awb codex transport connect failed', { message: (err as Error).message });
    fireClose(`connect failed: ${(err as Error).message}`);
  });

  return {
    async writeLine(raw: string): Promise<void> {
      if (state === 'closed') {
        throw new Error('AwbCodexTransport.writeLine after close');
      }
      // 翻译放在排队之前:thread/start 恰恰是连上之后的第一帧,常在 connecting
      // 阶段就排进 pendingWrites,翻在 drain 那侧会漏掉它。
      const line = await translateWorkdirLine(raw);
      // await 期间可能已经断了 —— 重新判一次,不要往死掉的 socket 上写。
      if (currentState() === 'closed') {
        throw new Error('AwbCodexTransport.writeLine after close');
      }
      if (currentState() === 'connecting') {
        return new Promise<void>((resolve, reject) => {
          pendingWrites.push({ line, resolve, reject });
        });
      }
      return sendRaw(line);
    },

    onLine(handler: LineHandler): () => void {
      lineHandlers.add(handler);
      return () => { lineHandlers.delete(handler); };
    },

    onStderr(handler: StderrHandler): () => void {
      stderrHandlers.add(handler);
      return () => { stderrHandlers.delete(handler); };
    },

    onClose(handler: CloseHandler): () => void {
      closeHandlers.add(handler);
      return () => { closeHandlers.delete(handler); };
    },

    async close(reason = 'AwbCodexTransport.close()'): Promise<void> {
      if (state === 'closed') return;
      fireClose(reason);
    },
  };
}
