/**
 * Desktop SessionStorage 实现 —— 直接 drizzle 操作 sessions 表。
 *
 * AgentKind 翻译：
 *   maker-core 'claude-code' ⇄ db 'cc'
 *   maker-core 'codex'       ⇄ db 'codex'
 *
 * 注意：本轮 (stage-1) 是新链路独立写入，不会影响老链路 ('local-db:sessions:*' IPC) 的查询/读取。
 * 两边读同一张表，新链路默认 source='desktop'；host-owned Review 在同一 INSERT
 * 原子写 source='review'，自动化 runner 仍会在创建后 backfill 为 'scheduler'。
 */
// Modified by the Kwork project.

import { and, eq, inArray } from 'drizzle-orm';

import { dbToMakerAgentKind, makerToDbAgentKind } from '../../shared/agentKindConversion.js';
import { isAwbBackedSession } from '../../shared/awbProfile.js';

import type {
  AgentKind,
  SessionMeta,
  SessionStorage,
} from '@cindy/maker-core';

import { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { normalizeRemoteHostId } from '../localDb/mapper.js';
import { DESKTOP_VISIBLE_SESSION_SOURCES } from '../../shared/sessionSource.js';
import { normalizeWorkingDirForStorage } from '../../shared/workingDir.js';

type DbAgentKind = 'cc' | 'codex' | 'pi';

// 形态映射走 shared/agentKindConversion 正本(支持 pi;此前 pi 被误落成 codex)。
function toDbKind(k: AgentKind): DbAgentKind {
  return makerToDbAgentKind(k);
}

function fromDbKind(k: string): AgentKind {
  return dbToMakerAgentKind(k);
}

type SessionRow = typeof sessions.$inferSelect;

function rowToMeta(row: SessionRow): SessionMeta {
  // 注意: row.status (DB 的 'active'|'archived'|'deleted') 是产品语义, 由 sidebar IPC 自管,
  // 不映射到 SessionMeta —— maker-core 接口已不再持有 status 字段。
  return {
    id: row.id,
    agentKind: fromDbKind(row.agentKind),
    workDir: row.workingDir ?? '',
    title: row.title,
    model: row.model,
    effort: row.effort,
    permissionMode: row.permissionMode,
    fastMode: row.fastMode,
    ...(row.source === 'review' ? { reviewMode: true as const } : {}),
    sdkSessionId: row.sdkSessionId ?? undefined,
    parentSessionId: row.parentSessionId ?? undefined,
    remoteHostId: row.remoteHostId ?? undefined,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export class DesktopSessionStorage implements SessionStorage {
  async create(meta: Omit<SessionMeta, 'createdAt' | 'updatedAt'>): Promise<SessionMeta> {
    const db = getDbClient().drizzle;
    const now = Date.now();
    const workingDir = normalizeWorkingDirForStorage(meta.workDir);
    await db.insert(sessions).values({
      id: meta.id,
      title: meta.title,
      workingDir,
      model: meta.model,
      effort: meta.effort ?? 'high',
      permissionMode: meta.permissionMode ?? 'ask',
      fastMode: meta.fastMode ?? false,
      status: 'active',
      sdkSessionId: meta.sdkSessionId ?? null,
      agentKind: toDbKind(meta.agentKind),
      parentSessionId: meta.parentSessionId ?? null,
      // null = 本地 session (老 row 也是 null, 兼容); 非空 = 远端 host alias。
      // 与 localDb sessions:create 同一规范化:trim 后非空才算 remote,空串/空白落 null,
      // 避免 maker.createSession (maker:create-session / scheduler / Feishu / Orca 等入口)
      // 把空白 host 原样入库,导致 renderer 按 local 分组、maker 按 remote-like 处理的分裂。
      remoteHostId: normalizeRemoteHostId(meta.remoteHostId),
      // warmup:草稿页预热出来的行,发送前对侧栏 / 搜索不可见(不在
      // DESKTOP_VISIBLE_SESSION_SOURCES 里),首条消息发出时翻成 'desktop'。
      source:
        meta.reviewMode === true ? 'review' : meta.warmup === true ? 'warmup' : 'desktop',
      createdAt: now,
      updatedAt: now,
    });
    return { ...meta, workDir: workingDir ?? '', createdAt: now, updatedAt: now };
  }

  async get(id: string): Promise<SessionMeta | null> {
    const db = getDbClient().drizzle;
    const rows = await db.select().from(sessions).where(eq(sessions.id, id)).limit(1);
    return rows[0] ? rowToMeta(rows[0]) : null;
  }

  /** Read the product lifecycle status without widening maker-core SessionMeta. */
  async getStatus(id: string): Promise<'active' | 'archived' | 'deleted' | null> {
    const db = getDbClient().drizzle;
    const rows = await db
      .select({ status: sessions.status })
      .from(sessions)
      .where(eq(sessions.id, id))
      .limit(1);
    const status = rows[0]?.status;
    return status === 'active' || status === 'archived' || status === 'deleted' ? status : null;
  }

  async list(): Promise<SessionMeta[]> {
    const db = getDbClient().drizzle;
    const rows = await db
      .select()
      .from(sessions)
      .where(inArray(sessions.source, DESKTOP_VISIBLE_SESSION_SOURCES));
    return rows.map(rowToMeta);
  }

  async update(id: string, patch: Partial<SessionMeta>): Promise<SessionMeta> {
    const db = getDbClient().drizzle;
    // updatedAt 是侧栏「最近聊天时间」。这里的调用方(maker-core)只回写 sdkSessionId 等
    // 记账字段,会话被回收后重连也会走到;推时间会让没人说话的会话跳到「刚刚」。
    // 真实活动由 userSendAt / 回合结束的 sessions:update 推进。
    const updateFields: Record<string, unknown> = {};
    if (patch.title !== undefined) updateFields.title = patch.title;
    if (patch.model !== undefined) updateFields.model = patch.model;
    if (patch.sdkSessionId !== undefined) {
      // AWB-backed 会话的 sdk_session_id 存 `awb:<serverSessionId>` —— 桌面 session
      // 与 Server session 行的持久绑定(attachAwbServerSession 写入,与 agentKind 无关)。
      //
      // Claude:maker-core 还会在 `session_id` 事件里给出 live SDK uuid,那是 Server
      // 的 resume_id、不是这一列。用它覆盖绑定会打断 compact(ensureAwbServerSession
      // 丢掉映射 → Server session 为空 → no_resume),所以保留绑定。
      //
      // Codex:这一列存的是 thread id,冷启动 resume 全靠它。绑定优先会让 threadId
      // 永远写不进去,下次开会话只能从头开始 —— 所以 codex 一律写入。
      //
      // 判据走 isAwbBackedSession 而不是比 host id:`ssh://` 项目的 remoteHostId 是
      // 真实 ssh host id,按 host id 判会把这一整类漏掉,Claude 的 awb: 绑定照样被
      // SDK uuid 覆盖。
      const current = await this.get(id);
      const existingId = current?.sdkSessionId;
      const nextId = patch.sdkSessionId;
      const preserveAwbBinding =
        current?.agentKind === 'claude-code' &&
        isAwbBackedSession(current.workDir, current.remoteHostId) &&
        typeof existingId === 'string' &&
        existingId.startsWith('awb:') &&
        typeof nextId === 'string' &&
        nextId.length > 0 &&
        !nextId.startsWith('awb:');
      if (!preserveAwbBinding) {
        updateFields.sdkSessionId = patch.sdkSessionId;
      }
    }
    // DB 的 status 列 ('active'|'archived'|'deleted') 是产品归档语义, 走 IPC local-db:sessions:update,
    // 不在这里写 —— maker-core 接口已经移除了 status 字段。
    if (Object.keys(updateFields).length > 0) {
      await db.update(sessions).set(updateFields).where(eq(sessions.id, id));
    }
    const updated = await this.get(id);
    if (!updated) throw new Error(`Session ${id} not found after update`);
    return updated;
  }

  async compareAndClearSdkSessionId(
    id: string,
    expectedSdkSessionId: string,
  ): Promise<boolean> {
    const db = getDbClient().drizzle;
    const result = await db
      .update(sessions)
      .set({ sdkSessionId: null })
      .where(and(eq(sessions.id, id), eq(sessions.sdkSessionId, expectedSdkSessionId)))
      .run();
    return result.changes > 0;
  }

  async delete(id: string): Promise<void> {
    const db = getDbClient().drizzle;
    await db.delete(sessions).where(eq(sessions.id, id));
  }
}

export const desktopSessionStorage = new DesktopSessionStorage();

/**
 * 标记某 session 创建时注入了 project-context 知识。
 * 由 CREATE_SESSION IPC handler 在 maker.createSession 之后、注入成功时调用。
 * 字段在 schema 默认 false，所以未注入的 session 自然为 false，无需显式写。
 */
export async function markSessionUsedProjectContext(id: string): Promise<void> {
  const db = getDbClient().drizzle;
  await db.update(sessions).set({ usedProjectContext: true }).where(eq(sessions.id, id));
}

export async function readCodexHistoryHasProductPrompt(id: string): Promise<boolean | undefined> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select({ value: sessions.codexHistoryHasProductPrompt })
    .from(sessions)
    .where(eq(sessions.id, id))
    .limit(1);
  const value = rows[0]?.value;
  return typeof value === 'boolean' ? value : undefined;
}

export async function writeCodexHistoryHasProductPrompt(
  id: string,
  value: boolean,
): Promise<void> {
  const db = getDbClient().drizzle;
  await db
    .update(sessions)
    .set({ codexHistoryHasProductPrompt: value })
    .where(eq(sessions.id, id));
}

/**
 * 读 sessions.working_dir(既有会话的权威值)。SEND lazy-create / rehydrate 用它
 * 兜底 caller 传入的陈旧 createOpts.workingDir(典型:输入队列崩溃快照里内嵌的
 * 老路径,启动 sweep 改写 DB 后快照回放仍带旧值,2026-07-20 实报)。
 * 行不存在 / 空值 → null,不抛错。
 */
export async function readSessionWorkingDirFromDb(id: string): Promise<string | null> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select({ workingDir: sessions.workingDir })
    .from(sessions)
    .where(eq(sessions.id, id))
    .limit(1);
  const raw = rows[0]?.workingDir;
  return typeof raw === 'string' && raw.trim() !== '' ? raw : null;
}

/**
 * 读 sessions.model(会话当前选中的模型,目录口径)。
 *
 * SEND 派发前用它给「活着的 Codex thread 与表里模型是否一致」对账:AWB/SSH 的模型
 * 切换只写这张表,而 Codex 的 thread 挂在 per-operator 长命 daemon 上、不会像 Claude
 * 的 cc-mgr 那样空闲回收,导致线程一直用旧模型跑(2026-09-11 实报)。行不存在 / 空值
 * → null,不抛错。
 */
export async function readSessionModelFromDb(id: string): Promise<string | null> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select({ model: sessions.model })
    .from(sessions)
    .where(eq(sessions.id, id))
    .limit(1);
  const raw = rows[0]?.model;
  return typeof raw === 'string' && raw.trim() !== '' ? raw : null;
}

/**
 * 读 sessions.extra_dirs (TEXT JSON 数组) 反序列化为 string[]。
 * SEND lazy-create handler 用它兜底 (renderer 不走 createOpts 透传 extraDirs)。
 * 失败 / 空 / 不是数组 → 返回 []，不抛错。
 */
export async function readSessionExtraDirsFromDb(id: string): Promise<string[]> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select({ extraDirs: sessions.extraDirs })
    .from(sessions)
    .where(eq(sessions.id, id))
    .limit(1);
  const raw = rows[0]?.extraDirs;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) {
      return parsed;
    }
  } catch {
    /* fall through */
  }
  return [];
}
