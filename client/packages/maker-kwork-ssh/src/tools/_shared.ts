/**
 * ssh/_shared.ts — kwork_ssh 工具家族的共享 helper。
 *
 * 对齐 cindy_ssh 的语义与错误码，但纯自包含：只依赖本包的 hoststore /
 * connectivity，不依赖桌面 ConnectionPool。
 */

export type SshErrorCode =
  | 'HOST_NOT_FOUND'
  | 'AMBIGUOUS_HOST'
  | 'HOST_NOT_ALLOWED'
  | 'SSH_AUTH_FAILED'
  | 'SSH_KEY_FILE_NOT_FOUND'
  | 'SSH_SECRET_NOT_FOUND'
  | 'SSH_CONNECT_FAILED'
  | 'HOST_KEY_UNVERIFIED'
  | 'EXEC_TIMEOUT'
  | 'SSH_HANDSHAKE_TIMEOUT'
  | 'INTERNAL';

/** Tool payload helpers (mirror cindy_ssh / xdt-helper shape). */
export interface ToolResult {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
  [k: string]: unknown;
}

export function okPayload(data: Record<string, unknown>): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify({ ok: true, ...data }) }] };
}

export function errorPayload(errorCode: SshErrorCode, hint: string, extra?: Record<string, unknown>): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify({ ok: false, errorCode, data: { hint, ...(extra ?? {}) } }) }],
    isError: true,
  };
}

export function mapSshError(err: unknown): ToolResult {
  const code = (err as { code?: SshErrorCode })?.code;
  const message = err instanceof Error ? err.message : String(err);
  switch (code) {
    case 'SSH_AUTH_FAILED':
      return errorPayload('SSH_AUTH_FAILED', `认证失败（确定性错误，不要重试，请检查该主机的密钥或密码）：${message}`);
    case 'SSH_KEY_FILE_NOT_FOUND':
    case 'SSH_SECRET_NOT_FOUND':
      return errorPayload('SSH_SECRET_NOT_FOUND', `该主机的密钥/密码文件缺失：${message}`);
    case 'HOST_KEY_UNVERIFIED':
      return errorPayload('HOST_KEY_UNVERIFIED', `主机密钥校验失败，拒绝连接（可能被篡改）：${message}`);
    case 'EXEC_TIMEOUT':
      return errorPayload('EXEC_TIMEOUT', `命令超时：${message}`);
    case 'SSH_HANDSHAKE_TIMEOUT':
      return errorPayload(
        'SSH_HANDSHAKE_TIMEOUT',
        `远端登录 shell 未能在规定时间内就绪（握手超时，你的命令还没开始跑，不是命令本身超时）：${message}`,
      );
    case 'INTERNAL':
      // 远端正常应答的业务错误（文件不存在、权限不足等），连接本身是好的。
      return errorPayload('INTERNAL', `远端操作失败：${message}`);
    case 'SSH_CONNECT_FAILED':
    default:
      return errorPayload('SSH_CONNECT_FAILED', `连接/执行失败：${message}`);
  }
}

/** 从 cindy_ssh 的 HostInfo 形态收窄的显示视图。 */
export interface HostBriefView {
  id: string;
  hostname: string;
  port: number;
  user: string;
  auth: 'key' | 'password';
}

export function hostBrief(h: { id: string; host: string; port: number; user: string; auth?: string }): HostBriefView {
  return {
    id: h.id,
    hostname: h.host,
    port: h.port,
    user: h.user,
    auth: h.auth === 'password' ? 'password' : 'key',
  };
}

export const OUTPUT_CAP_CHARS = 32_000;

/** stdout / stderr 各自 cap，超限保头留尾。 */
export function truncateOutput(text: string): { text: string; truncated: boolean } {
  if (text.length <= OUTPUT_CAP_CHARS) return { text, truncated: false };
  const tail = 8_000;
  const head = OUTPUT_CAP_CHARS - tail;
  return {
    text: text.slice(0, head) + `\n...[truncated ${text.length - head - tail} chars]...\n` + text.slice(text.length - tail),
    truncated: true,
  };
}

/**
 * Per-session context handed to every tool: the operator HOME plus the
 * session's bound SSH target. `target()` re-reads on each call so retargeting
 * from the UI takes effect immediately, without restarting the session.
 */
export interface ToolContext {
  home: string;
  sessionId: string | null;
  teamRun?: boolean;
  localWorkspace?: string;
  target(): import('../target.js').SshSessionTarget | null;
  /** Hosts this session can reach: its own inventory plus what its target file hands it. Re-read per call. */
  hosts(): import('../hoststore.js').HostEntry[];
  /**
   * Connection pool for this MCP process.
   *
   * Deliberately its own pool rather than a client of the Server's helper
   * daemon: Claude must be able to reach a host whether or not the UI ever
   * opened a file tree, and the daemon idle-exits. Both processes run as the
   * same operator, so the ownership hazard that made a shared writer matter
   * does not exist here.
   */
  pool: import('../ssh2/pool.js').SshPool;
}
