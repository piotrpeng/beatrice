/**
 * AWB session binding helpers (desktop sessionId ↔ Server session row).
 *
 * Product chat turns use original-path maker-core → remoteCcQueryFactory →
 * cc-mgr. This module only binds desktop sessionId ↔ Server session row.
 */

import {
  AWB_REMOTE_HOST_ID,
  awbAttachmentWorkdir,
  claudeResumeSessionId,
  isAwbBackedSession,
  isAwbRemoteHostId,
  parseAwbWorkdir,
} from '../../shared/awbProfile.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { createLogger } from '../logger.js';
import type { WorkflowProgress } from '../../shared/workflow-progress.js';
import type { TaskOutputTail } from '../../shared/task-output.js';
import { AwbHttpClient, AwbHttpError } from './httpClient.js';
import { createAwbNodeClient } from './controlPlane.js';
import { readAwbSessionCredentials } from './store.js';

const log = createLogger('awb/chat-transport');

/**
 * Durable desktop → AWB Server session binding.
 * Stored in local sessions.awb_session_id. sessions.sdkSessionId 里的 `awb:<serverSessionId>`
 * 标记是旧版只存那一列时的写法(迁移 0112 已搬到新列),读侧仍认它兜底;那一列还会被
 * 引擎会话号覆盖,不能当绑定的真源。
 */
const AWB_SDK_SESSION_PREFIX = 'awb:';

/** desktop sessionId → server session binding (process cache; DB is source of truth) */
const sessionMap = new Map<string, { awbSessionId: string; workspace: string }>();

function isAwbNotFound(error: unknown): boolean {
  const candidate = error as { code?: unknown; status?: unknown } | null;
  const code = typeof candidate?.code === 'string' ? candidate.code.toLowerCase() : '';
  return candidate?.status === 404 || code === 'not_found' || code === 'awb_workspace_not_found';
}

function encodeAwbSdkSessionId(awbSessionId: string): string {
  return `${AWB_SDK_SESSION_PREFIX}${awbSessionId}`;
}

export function decodeAwbSdkSessionId(sdkSessionId: string | null | undefined): string | null {
  if (typeof sdkSessionId !== 'string') return null;
  const s = sdkSessionId.trim();
  if (!s.startsWith(AWB_SDK_SESSION_PREFIX)) return null;
  const id = s.slice(AWB_SDK_SESSION_PREFIX.length).trim();
  return id || null;
}

async function readDesktopAwbBinding(desktopSessionId: string): Promise<{
  sdkSessionId: string | null;
  awbSessionId: string | null;
  workingDir: string | null;
  remoteHostId: string | null;
}> {
  try {
    const { getDbClient } = await import('../localDb/client/current.js');
    const { sessions } = await import('../localDb/schema.js');
    const { eq } = await import('drizzle-orm');
    const rows = await getDbClient()
      .drizzle.select({
        sdkSessionId: sessions.sdkSessionId,
        awbSessionId: sessions.awbSessionId,
        workingDir: sessions.workingDir,
        remoteHostId: sessions.remoteHostId,
      })
      .from(sessions)
      .where(eq(sessions.id, desktopSessionId))
      .limit(1);
    const row = rows[0];
    const sdkSessionId =
      typeof row?.sdkSessionId === 'string' && row.sdkSessionId.trim()
        ? row.sdkSessionId.trim()
        : null;
    const bound = typeof row?.awbSessionId === 'string' ? row.awbSessionId.trim() : '';
    return {
      sdkSessionId,
      awbSessionId: bound || decodeAwbSdkSessionId(sdkSessionId),
      workingDir: typeof row?.workingDir === 'string' ? row.workingDir : null,
      remoteHostId: typeof row?.remoteHostId === 'string' ? row.remoteHostId : null,
    };
  } catch (err) {
    log.warn('read desktop AWB binding failed', {
      desktopSessionId,
      err: err instanceof Error ? err.message : String(err),
    });
    return { sdkSessionId: null, awbSessionId: null, workingDir: null, remoteHostId: null };
  }
}

/**
 * Resolve the bound AWB Server session id (`sess_*`) for a desktop session,
 * for call sites that already hold the binding in hand (usage reporting).
 *
 * Precedence: process-memory `sessionMap` → live `awb:` marker → DB row.
 *
 * `sessionMap` 排第一:它是 `ensureAwbServerSession` 的 attach 结果,本轮 send
 * 前 `ensureRemoteReadyForSessionStart` 必然已经 attach 过,缓存必然是新的。
 * 排它在 DB 前面是因为 DB 那一列在 Codex 会话上不可靠 —— 这一列存的是
 * app-server threadId(冷启动 resume 全靠它,`DesktopSessionStorage.update`
 * 故意不为 codex 保留 `awb:` 前缀),thread 一回填 threadId 就会把刚 attach
 * 写进去的绑定盖掉,读 DB 常年落空,不是绑定真的丢了;内存缓存不受这次覆盖
 * 影响。纯读取,不发 RPC、不写库、不建新 Server 会话——查不到就是查不到,
 * 调用方对 null 自行决定是 warn 还是重试,不在这里制造副作用。
 *
 * DB 行是兜底(存量绑定 / 进程重启后的冷启动),`sessions.sdk_session_id =
 * awb:<sess_*>` 让现有安装升级后照常可用。三层都没有时返回 null —— resume
 * 样式的 id(`uuid` / `resume_*` / thread id)不当绑定,调用方决定缺失意味着什么。
 */
export async function readAwbSessionIdBinding(
  desktopSessionId: string,
  known?: { live?: string | null; db?: string | null },
): Promise<string | null> {
  const cached = sessionMap.get(desktopSessionId);
  if (cached) return cached.awbSessionId;
  const live = decodeAwbSdkSessionId(known?.live);
  if (live) return live;
  if (known && known.db !== undefined) return decodeAwbSdkSessionId(known.db);
  const binding = await readDesktopAwbBinding(desktopSessionId);
  return binding.awbSessionId;
}

/** Resolve a batch from the live bindings and one local database query. */
export async function readAwbSessionIdBindings(sessionIds: string[]): Promise<Map<string, string>> {
  const bindings = new Map<string, string>();
  const missing: string[] = [];
  for (const id of sessionIds) {
    const cached = sessionMap.get(id);
    if (cached) bindings.set(id, cached.awbSessionId);
    else missing.push(id);
  }
  if (missing.length) {
    const { getDbClient } = await import('../localDb/client/current.js');
    const { sessions } = await import('../localDb/schema.js');
    const { inArray } = await import('drizzle-orm');
    const rows = await getDbClient().drizzle.select({
      id: sessions.id, awbSessionId: sessions.awbSessionId, sdkSessionId: sessions.sdkSessionId,
    }).from(sessions).where(inArray(sessions.id, missing));
    for (const row of rows) {
      const boundId = row.awbSessionId?.trim() || decodeAwbSdkSessionId(row.sdkSessionId);
      if (boundId) bindings.set(row.id, boundId);
    }
  }
  return bindings;
}

async function persistDesktopAwbBinding(
  desktopSessionId: string,
  awbSessionId: string,
  assertOwnerCurrent: () => void,
): Promise<void> {
  const encoded = encodeAwbSdkSessionId(awbSessionId);
  try {
    const { getDbClient } = await import('../localDb/client/current.js');
    const { sessions } = await import('../localDb/schema.js');
    const { eq } = await import('drizzle-orm');
    const { broadcastSessionPatched } = await import('../localDb/ipc/sessions.js');
    // 只记绑定,不推 updatedAt:打开会话、回收后重连每次都会走到这里,
    // 推了侧栏「最近聊天时间」就会跳到「刚刚」。
    assertOwnerCurrent();
    const db = getDbClient();
    await db
      .drizzle.update(sessions)
      .set({ sdkSessionId: encoded, awbSessionId })
      .where(eq(sessions.id, desktopSessionId));
    assertOwnerCurrent();
    broadcastSessionPatched(desktopSessionId, { sdkSessionId: encoded });
  } catch (err) {
    log.warn('persist desktop AWB binding failed', {
      desktopSessionId,
      awbSessionId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

function client(): AwbHttpClient {
  const p = readAwbSessionCredentials();
  if (!p) throw new AwbHttpError('AWB session not configured', 'not_configured');
  return createAwbNodeClient();
}

export function awbLogicalWorkspaceKey(
  credentials: { nodeId: string; operator: string },
  workdir: string | null | undefined,
): string {
  const server = credentials.nodeId.trim().toLocaleLowerCase('en-US');
  const operator = credentials.operator.trim().toLocaleLowerCase('en-US');
  // ssh:// 项目要先换算成 Server 上的 scratch 工作区名, 否则不同主机上的同名目录
  // (`ssh://a/srv/app` 与 `ssh://b/srv/app`)会撞成同一个逻辑工作区。
  const normalized = awbAttachmentWorkdir(workdir, null) ?? workdir ?? 'default';
  return `${server}\0${operator}\0${parseAwbWorkdir(normalized)}`;
}

/**
 * Build a text prompt that appends workspace-relative attachment paths as `@path`.
 * Kept for unit tests and any future Server-side text-only entrypoints.
 */
export function buildAwbTurnMessageText(message: unknown): string {
  const extractUserText = (msg: unknown): string => {
    if (typeof msg === 'string') return msg;
    if (!msg || typeof msg !== 'object') return String(msg ?? '');
    const m = msg as Record<string, unknown>;
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) {
      return m.content
        .map((block) => {
          if (typeof block === 'string') return block;
          if (
            block &&
            typeof block === 'object' &&
            typeof (block as { text?: string }).text === 'string'
          ) {
            return (block as { text: string }).text;
          }
          return '';
        })
        .filter(Boolean)
        .join('\n');
    }
    if (typeof m.text === 'string') return m.text;
    try {
      return JSON.stringify(msg);
    } catch {
      return String(msg);
    }
  };

  const base = extractUserText(message).trim();
  if (!message || typeof message !== 'object') return base;
  const m = message as Record<string, unknown>;
  const refs: string[] = [];
  const seen = new Set<string>();

  const pushPath = (raw: unknown) => {
    if (typeof raw !== 'string') return;
    const p = raw.trim().replace(/\\/g, '/');
    if (!p) return;
    if (/^[a-zA-Z]:\//.test(p) || p.startsWith('/') || p.includes('://')) return;
    if (seen.has(p)) return;
    seen.add(p);
    refs.push(p);
  };

  if (Array.isArray(m.content)) {
    for (const block of m.content) {
      if (!block || typeof block !== 'object') continue;
      const b = block as { type?: string; path?: string };
      if (b.type === 'file' || b.type === 'image' || b.type === 'mention') {
        pushPath(b.path);
      }
    }
  }
  if (Array.isArray(m.files)) {
    for (const f of m.files) {
      if (f && typeof f === 'object') {
        pushPath((f as { path?: string }).path);
      }
    }
  }

  if (refs.length === 0) return base;
  const attachmentBlock = [
    'Attached workspace files (paths relative to the session workspace root):',
    ...refs.map((p) => `- @${p}`),
    'Use the Read tool (or equivalent) on these paths when needed.',
  ].join('\n');
  return base ? `${base}\n\n${attachmentBlock}` : attachmentBlock;
}

/** Server `sessions.engine` 的取值域。两个引擎,由 store.create_session 校验。 */
export type AwbSessionEngine = 'claude' | 'codex';

/**
 * Resolve (or create) the durable AWB Server session for a desktop session.
 *
 * Continuity contract:
 * 1. process map
 * 2. local DB awb_session_id(旧数据兜底读 sdkSessionId 的 `awb:<id>`)+ Server session_get
 * 3. only then session_create (and persist the binding)
 *
 * `engine` 只在第 3 步(真正新建)生效,但每个调用方都必须给:Server 的
 * 节点按这条会话行匹配引擎会话,建行时不带引擎就全落 claude,
 * codex 会话的 token 在管理端被记到 Claude 头上。
 */
export async function ensureAwbServerSession(
  desktopSessionId: string,
  workdir: string | null | undefined,
  engine: AwbSessionEngine,
): Promise<string> {
  // `ssh://host/dir` 项目在 Server 上的工作区是 scratch(`awb://ssh-<slug>`)。原样
  // 解析会把路径最后一段当成工作区名, 绑到另一个(甚至不存在的)工作区上。send 路径
  // 在外面已经归一化过, 这里兜住 goal 恢复 / `/clear` 这类直接递原始路径的入口。
  const workspace = parseAwbWorkdir(awbAttachmentWorkdir(workdir, null) ?? workdir ?? 'default');
  // 不做 workspace_list 探测：Server session_create 对不存在的工作区返回
  // 404 且不会自动创建（createIfMissing:false 语义由 Server 侧保证），
  // 探测是纯 RPC 开销（每次 send 都会走到这里）。
  const scope = activeOwnerScopeKey();
  const assertOwnerCurrent = () => {
    if (activeOwnerScopeKey() !== scope || isAppSessionBoundaryPending()) {
      throw new AwbHttpError('Kwork 账号已切换，请重试', 'account_changed');
    }
  };
  assertOwnerCurrent();
  const c = client();

  const remember = async (awbSessionId: string, source: string): Promise<string> => {
    assertOwnerCurrent();
    sessionMap.set(desktopSessionId, { awbSessionId, workspace });
    await persistDesktopAwbBinding(desktopSessionId, awbSessionId, assertOwnerCurrent);
    assertOwnerCurrent();
    log.info('mapped desktop session → AWB', {
      desktopSessionId,
      awbSessionId,
      workspace,
      source,
      // 建行时用的引擎:管理端的 token 归属全靠它,记错了没有任何报错。
      engine,
    });
    return awbSessionId;
  };

  const tryReuse = async (awbSessionId: string, source: string): Promise<string | null> => {
    let sess: { id: string; workspace_name?: string; engine?: string };
    try {
      sess = await c.rpc<{
        id: string;
        workspace_name?: string;
        engine?: string;
      }>('session_get', { session_id: awbSessionId });
    } catch (err) {
      const code = (err as { code?: string })?.code;
      // 只有「确认不存在」才另建：超时、5xx 这类抖动当成不存在，会另起一行 Server 会话，
      // 旧行的 resume_id 就此丢失，本轮按全新对话跑。抖动直接让这次发送报错。
      if (!isAwbNotFound(err)) throw err;
      log.warn('AWB session_get not found; will create', {
        desktopSessionId,
        awbSessionId,
        source,
        code,
        err: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
    assertOwnerCurrent();
    const name = String(sess.workspace_name || '').trim();
    if (name && name !== workspace) {
      log.warn('AWB session workspace mismatch; creating new binding', {
        desktopSessionId,
        awbSessionId,
        expectedWorkspace: workspace,
        actualWorkspace: name,
        source,
      });
      return null;
    }
    // 复用判定必须带 engine：引擎列是建行时写死的，换引擎那次同步一旦失败（网络 /
    // CP 抖动），旧代码会继续复用这条会话，此后每一轮 token / 用量都记到旧引擎上。
    // 这里按实际列对账，并把 resume_id 一起清掉（服务端在同一次写入里做）。
    const actualEngine = String(sess.engine || '').trim();
    if (actualEngine && actualEngine !== engine) {
      log.warn('AWB session engine mismatch; syncing to target engine', {
        desktopSessionId,
        awbSessionId,
        expectedEngine: engine,
        actualEngine,
        source,
      });
      try {
        await c.rpc('session_set_engine', { session_id: awbSessionId, engine });
        const after = await c.rpc<{ engine?: string }>('session_get', { session_id: awbSessionId });
        const synced = String(after.engine || '').trim();
        if (synced !== engine) {
          throw new AwbHttpError(
            `AWB 会话引擎仍是 ${synced || '未知'}，本次发送已中止`,
            'session_engine_mismatch',
          );
        }
      } catch (err) {
        if (err instanceof AwbHttpError) throw err;
        throw new AwbHttpError(
          `同步 AWB 会话引擎失败：${err instanceof Error ? err.message : String(err)}`,
          'session_engine_mismatch',
        );
      }
    }
    return remember(sess.id || awbSessionId, source);
  };

  // 内存绑定也必须重验：learn-* 应用/放弃后会删除 Server 工作区与 session。
  // 继续信任内存会让活着的 cc-mgr Session 绕过 workspace_list，出现「工作区
  // 已不存在但仍能聊」。session_get 失败则落到 session_create，由 Server 对
  // 当前 operator + workspace 做最终存在性检查（缺失即 404）。
  const cached = sessionMap.get(desktopSessionId);
  if (cached) {
    if (cached.workspace === workspace) {
      const reused = await tryReuse(cached.awbSessionId, 'memory');
      if (reused) return reused;
    }
    assertOwnerCurrent();
    sessionMap.delete(desktopSessionId);
  }

  const binding = await readDesktopAwbBinding(desktopSessionId);
  assertOwnerCurrent();
  if (binding.awbSessionId) {
    const reused = await tryReuse(binding.awbSessionId, 'db');
    if (reused) return reused;
  }

  assertOwnerCurrent();
  const sess = await c.rpc<{ id: string }>('session_create', {
    workspace,
    title: desktopSessionId.slice(0, 48),
    engine,
  });
  return remember(sess.id, binding.awbSessionId ? 'recreate-after-miss' : 'create');
}

/**
 * Warm the desktop→AWB binding when a session is opened (not only on first send).
 * Best-effort: failures must not block UI open.
 */
export async function attachAwbServerSession(
  desktopSessionId: string,
  workdir: string | null | undefined,
  engine: AwbSessionEngine,
): Promise<{ awbSessionId: string } | null> {
  try {
    const awbSessionId = await ensureAwbServerSession(desktopSessionId, workdir, engine);
    return { awbSessionId };
  } catch (err) {
    log.warn('attachAwbServerSession failed', {
      desktopSessionId,
      err: err instanceof Error ? err.message : String(err),
    });
    if (isAwbNotFound(err)) throw err;
    return null;
  }
}

/**
 * Server `sessions.resume_id` 的读回。engine 决定两件事,都不可含糊:
 * 取哪一种标识(Claude 是 `--resume` uuid,codex 是 app-server threadId),
 * 以及 —— 会话行还不存在时 —— 用哪个引擎把它建出来。
 *
 * 过滤器两个引擎共用:`awb:` / `resume_` / `usage:` / 占位符是 AWB 会话桥自己的
 * 约定,与引擎无关(服务端 `awb_common/resume_id.py` 同一份口径)。
 *
 * RPC 失败一律抛出:这里返回 undefined 等于「这条会话没有历史」,调用方会静默开一条
 * 全新对话。查不到才算没有,查询本身失败要让这次发送报错。
 */
async function resolveAwbServerResumeId(
  engine: AwbSessionEngine,
  desktopSessionId: string,
  workdir: string | null | undefined,
  localSdkSessionId?: string | null,
  requireExisting = false,
): Promise<string | undefined> {
  const local = claudeResumeSessionId(localSdkSessionId);
  if (local) return local;
  if (requireExisting) {
    const owner = activeOwnerScopeKey();
    const c = client();
    const awbSessionId = await readAwbSessionIdBinding(desktopSessionId, { db: localSdkSessionId });
    if (!awbSessionId) return undefined;
    try {
      const workspace = parseAwbWorkdir(awbAttachmentWorkdir(workdir, null) ?? workdir ?? 'default');
      const session = await c.rpc<{ workspace_name?: string; engine?: string; resume_id?: string | null }>(
        'session_get', { session_id: awbSessionId },
      );
      if (activeOwnerScopeKey() !== owner || isAppSessionBoundaryPending()) {
        throw new AwbHttpError('Kwork 账号已切换，请重试', 'account_changed');
      }
      if ((session.workspace_name && session.workspace_name !== workspace) ||
        (session.engine && session.engine !== engine)) return undefined;
      return claudeResumeSessionId(session.resume_id);
    } catch (error) {
      if (isAwbNotFound(error)) return undefined;
      throw error;
    }
  }
  const awbSessionId = await ensureAwbServerSession(desktopSessionId, workdir, engine);
  const sess = await client().rpc<{ resume_id?: string | null }>('session_get', {
    session_id: awbSessionId,
  });
  return claudeResumeSessionId(sess?.resume_id);
}

/** Read history from the existing binding without creating or rebinding a Server session. */
export async function readAwbNativeHistoryResumeId(
  engine: AwbSessionEngine,
  row: {
    awbSessionId: string | null;
    sdkSessionId: string | null;
    workingDir: string;
    remoteHostId: string | null;
  },
): Promise<string | undefined> {
  const awbSessionId = row.awbSessionId?.trim() || decodeAwbSdkSessionId(row.sdkSessionId);
  if (!awbSessionId) return claudeResumeSessionId(row.sdkSessionId);

  const sess = await client().rpc<{
    engine: AwbSessionEngine;
    workspace_name: string;
    resume_id: string | null;
  }>('session_get', { session_id: awbSessionId });
  const workspace = parseAwbWorkdir(
    awbAttachmentWorkdir(row.workingDir, row.remoteHostId) ?? row.workingDir,
  );
  if (sess.engine !== engine || sess.workspace_name !== workspace) return undefined;
  return claudeResumeSessionId(sess.resume_id);
}

/**
 * Claude `--resume` uuid for an AWB desktop session.
 * Never returns the `awb:<serverId>` binding marker.
 * Looks up Server sessions.resume_id after ensuring the desktop↔Server bind.
 */
export function resolveAwbClaudeResumeId(
  desktopSessionId: string,
  workdir: string | null | undefined,
  localSdkSessionId?: string | null,
  requireExisting?: boolean,
): Promise<string | undefined> {
  return resolveAwbServerResumeId('claude', desktopSessionId, workdir, localSdkSessionId, requireExisting);
}

/**
 * Codex `thread/resume` 的 threadId。
 *
 * 本地那份靠不住:AWB 会话每次 attach 都会把 `sessions.sdk_session_id` 写成
 * `awb:<serverSessionId>` 绑定,codex 的 threadId 会被盖掉,冷启动只剩 Server
 * 这一份(执行节点记录引擎会话号时写入)。
 */
export function resolveAwbCodexResumeId(
  desktopSessionId: string,
  workdir: string | null | undefined,
  localSdkSessionId?: string | null,
  requireExisting?: boolean,
): Promise<string | undefined> {
  return resolveAwbServerResumeId('codex', desktopSessionId, workdir, localSdkSessionId, requireExisting);
}

export async function assertAwbSessionWorkspaceAvailable(desktopSessionId: string): Promise<void> {
  const binding = await readDesktopAwbBinding(desktopSessionId);
  if (!isAwbBackedSession(binding.workingDir, binding.remoteHostId)) return;
  const workingDir = binding.workingDir;
  if (!workingDir) return;
  const workspace = parseAwbWorkdir(
    awbAttachmentWorkdir(workingDir, binding.remoteHostId) ?? workingDir,
  );
  // workspace_get is scoped by the current operator token. Missing or another
  // operator's same-named workspace is a hard 404 and must abort dispatch.
  await client().rpc('workspace_get', { name: workspace });
}

/** Drop in-memory desktop→AWB maps (session logout / session delete). */
export async function clearAwbSessionMap(desktopSessionId?: string): Promise<void> {
  if (desktopSessionId) {
    sessionMap.delete(desktopSessionId);
  } else {
    sessionMap.clear();
  }
}

/**
 * Unbind the Server-side `resume_id` for a desktop session (`/clear` path).
 *
 * `/clear` already nulls the local DB `sdk_session_id`; without also clearing
 * the Server `sessions.resume_id`, the next message re-reads the stale Claude
 * uuid via `resolveAwbClaudeResumeId` and resumes a dead conversation
 * (`No conversation found` → SDK crash → socket hang up). Best-effort: never
 * throws — a failed unbind only leaves the stale id, which the read path
 * tolerates (fresh start still works when the resume id is dead).
 */
export async function clearAwbServerResumeBinding(
  desktopSessionId: string,
  workdir: string | null | undefined,
  engine: AwbSessionEngine,
): Promise<void> {
  try {
    const awbSessionId = await ensureAwbServerSession(desktopSessionId, workdir, engine);
    await client().rpc('session_set_resume', {
      session_id: awbSessionId,
      resume_id: null,
    });
    log.info('cleared AWB Server resume binding', {
      desktopSessionId,
      awbSessionId,
    });
  } catch (err) {
    log.warn('clearAwbServerResumeBinding failed (non-fatal)', {
      desktopSessionId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * 把 Server 会话行的引擎改成切换后的目标引擎（同一会话中途换引擎）。
 *
 * 与 `/clear` 的 `clearAwbServerResumeBindingForSession` 同取向：先用内存绑定、
 * 再回落到本地 DB 绑定，**绝不重新建行**（此刻重读会拿到刚改过的 agentKind，按新
 * 引擎建出一条重复会话）。没有绑定就什么都不做。resume_id 由服务端一并清空。
 */
export async function syncAwbServerSessionEngineForSession(
  desktopSessionId: string,
  engine: AwbSessionEngine,
): Promise<void> {
  try {
    const awbSessionId = await resolveBoundAwbSessionId(desktopSessionId);
    if (!awbSessionId) return;
    const res = await client().rpc<{ updated?: boolean; previous_engine?: string | null }>(
      'session_set_engine',
      { session_id: awbSessionId, engine },
    );
    log.info('synced AWB Server session engine', {
      desktopSessionId,
      awbSessionId,
      engine,
      previousEngine: res?.previous_engine ?? null,
      updated: res?.updated !== false,
    });
  } catch (err) {
    // 同步失败只让这条会话继续记不上账（旧行为），不该让整次切换失败。
    // 但必须留日志：这正是「聊了一整天额度不动」的成因，静默会把现场抹掉。
    log.warn('syncAwbServerSessionEngine failed (non-fatal); this session may stop metering', {
      desktopSessionId,
      engine,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * 已经把 Server 会话建出来的那条绑定（内存优先、回落到本地 DB），不新建。
 *
 * `agent-switch` 用：此刻本地 DB 的 `agent_kind` 已是目标引擎，任何会「查不到就
 * 建」的入口都会按新引擎再建一条会话行。
 */
async function resolveBoundAwbSessionId(desktopSessionId: string): Promise<string | null> {
  const cached = sessionMap.get(desktopSessionId);
  if (cached?.awbSessionId) return cached.awbSessionId;
  const binding = await readDesktopAwbBinding(desktopSessionId);
  return binding.awbSessionId ?? null;
}

/**
 * `/clear` unbind helper that resolves the Server session itself so callers
 * don't need to plumb it through. Returns early for sessions with no binding.
 *
 * Prefers the in-memory sessionMap (still populated during `/clear`: the
 * INPUT_CLEAR_SESSION handler runs before CLOSE_SESSION clears the map). Falls
 * back to the DB binding. Never re-creates a Server session — if the binding
 * was already dropped, there is nothing to unbind.
 */
export async function clearAwbServerResumeBindingForSession(
  desktopSessionId: string,
): Promise<void> {
  try {
    const cached = sessionMap.get(desktopSessionId);
    if (cached?.awbSessionId) {
      await client().rpc('session_set_resume', {
        session_id: cached.awbSessionId,
        resume_id: null,
      });
      log.info('cleared AWB Server resume binding (memory binding)', {
        desktopSessionId,
        awbSessionId: cached.awbSessionId,
      });
      return;
    }
    const binding = await readDesktopAwbBinding(desktopSessionId);
    if (!binding.awbSessionId) {
      // No Server binding — nothing to unbind (fresh session).
      return;
    }
    // 到这里绑定行已存在,ensureAwbServerSession 走复用不会新建;engine 取 DB 里
    // 的权威 agentKind,别让「万一新建」把一条 codex 会话记成 claude。
    // 懒加载:messagePersistBroadcaster 反向依赖本模块,顶层 import 会成环。
    const { getSessionDbAgentKind } = await import('../messagePersistBroadcaster.js');
    await clearAwbServerResumeBinding(
      desktopSessionId,
      binding.workingDir,
      getSessionDbAgentKind(desktopSessionId) === 'codex' ? 'codex' : 'claude',
    );
  } catch (err) {
    log.warn('clearAwbServerResumeBindingForSession failed (non-fatal)', {
      desktopSessionId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Read a workflow per-agent tree from AWB Server (`wf_*.json` in the
 * operator Claude home). Best-effort: missing binding / missing file /
 * RPC failure all return null so the UI can fall back to the live card.
 */
export async function fetchAwbWorkflowProgress(
  desktopSessionId: string,
  taskId: string,
  liveSdkSessionId?: string | null,
): Promise<WorkflowProgress | null> {
  if (!taskId) return null;
  try {
    const cached = sessionMap.get(desktopSessionId);
    const awbSessionId =
      cached?.awbSessionId ?? (await readDesktopAwbBinding(desktopSessionId)).awbSessionId;
    if (!awbSessionId) return null;
    const sdkSessionId = claudeResumeSessionId(liveSdkSessionId);
    const res = await client().rpc<{ progress?: WorkflowProgress | null }>(
      'workflow_progress_get',
      {
        session_id: awbSessionId,
        task_id: taskId,
        ...(sdkSessionId ? { sdk_session_id: sdkSessionId } : {}),
      },
    );
    const progress = res?.progress;
    if (!progress || typeof progress !== 'object' || !progress.runId) return null;
    return progress;
  } catch (err) {
    log.warn('fetchAwbWorkflowProgress failed', {
      desktopSessionId,
      taskId,
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * 后台 Bash 任务输出文件的尾部(只读,best-effort)。
 *
 * 文件在 Server 容器 operator HOME 的 Claude 临时目录下,工作区外 —— `fs_read`
 * 够不着,走专用 RPC。路径由任务事件的 `output_file` 提供,Server 侧再做 HOME
 * 归属与 `tasks/<taskId>.output` 形状校验。读不到一律返回 null,由面板显示
 * 「暂无输出」。
 */
export async function fetchAwbTaskOutput(
  desktopSessionId: string,
  taskId: string,
  outputFile: string,
  tailBytes?: number,
): Promise<TaskOutputTail | null> {
  if (!taskId || !outputFile) return null;
  try {
    const res = await client().rpc<{ output?: TaskOutputTail | null }>('task_output_get', {
      task_id: taskId,
      path: outputFile,
      ...(tailBytes ? { tail_bytes: tailBytes } : {}),
    });
    const output = res?.output;
    return output && typeof output.content === 'string' ? output : null;
  } catch (err) {
    log.warn('fetchAwbTaskOutput failed', {
      desktopSessionId,
      taskId,
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export { AWB_REMOTE_HOST_ID, isAwbRemoteHostId };
