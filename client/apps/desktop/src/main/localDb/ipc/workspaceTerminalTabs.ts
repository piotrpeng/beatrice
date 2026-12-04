/**
 * 工作区级终端页签的持久化 IPC。
 *
 * 5 个 channel（全部 `local-db:workspace-terminal-tabs:*`）：
 *   - `:list`      按 workspaceKey 拉终端列表 + activeTabId
 *   - `:upsert`    新增 / 更新单条终端（state JSON / position）
 *   - `:close`     删除单条
 *   - `:setActive` 切换激活（先清同工作区旧 active 再设新）
 *   - `:reorder`   一次性重写同工作区全部 position
 *
 * 与 `rightSidebarTabs` 的差别只在键：那边按 sessionId 分桶并级联会话删除，
 * 这边按 workspaceKey 分桶、**不随任何会话删除而消失** —— 一条终端属于那台机器，
 * 删掉开它的对话不该把终端也带走（这正是原来那套的行为，本次一并修掉）。
 *
 * 条数上限不在这里强制：真正的闸在服务端（每工作区 / 每账号），客户端多存一条
 * 行不会造成额外资源占用（PTY 由服务端持有）。这里只做形状与大小校验。
 */

import { ipcMain } from 'electron';
import { asc, eq } from 'drizzle-orm';

import { getDbClient } from '../client/current.js';
import { workspaceTerminalTabs } from '../schema.js';
import { MAX_STATE_JSON_BYTES } from '../../../shared/rightSidebarTabState.js';
import { assertTrustedAppRendererEvent } from '../../security/trustedAppRenderer.js';
import { requireObject, requireString, throwIpcError } from '../../utils/ipcValidate.js';
import { createLogger } from '../../logger.js';

const log = createLogger('workspaceTerminalTabs');

export interface WorkspaceTerminalTabRow {
  id: string;
  workspaceKey: string;
  position: number;
  state: unknown;
  isActive: boolean;
  createdAt: number;
  updatedAt: number;
}

function parseState(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    // 写入时已 stringify，走到这里说明行被外力改坏了 —— 保守返回 null。
    return null;
  }
}

function rowToTab(row: typeof workspaceTerminalTabs.$inferSelect): WorkspaceTerminalTabRow {
  return {
    id: row.id,
    workspaceKey: row.workspaceKey,
    position: row.position,
    state: parseState(row.state),
    isActive: row.isActive,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function requireInt(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throwIpcError('INVALID_PARAMS', `${name} must be a non-negative integer`);
  }
  return value;
}

function serializeState(value: unknown): string {
  if (value === undefined) return '{}';
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    throwIpcError('INVALID_PARAMS', 'terminal state must be JSON-serializable');
  }
  if (typeof json !== 'string') {
    throwIpcError('INVALID_PARAMS', 'terminal state must be JSON-serializable');
  }
  if (Buffer.byteLength(json, 'utf8') > MAX_STATE_JSON_BYTES) {
    throwIpcError(
      'RIGHT_SIDEBAR_STATE_TOO_LARGE',
      `terminal state JSON too large (limit ${MAX_STATE_JSON_BYTES} bytes)`,
    );
  }
  return json;
}

export function registerWorkspaceTerminalTabsIpc(): void {
  ipcMain.handle('local-db:workspace-terminal-tabs:list', async (event, payload: unknown) => {
    assertTrustedAppRendererEvent(event);
    const obj = requireObject(payload, 'list payload');
    const workspaceKey = requireString(obj.workspaceKey, 'workspaceKey');
    const rows = await getDbClient()
      .drizzle.select()
      .from(workspaceTerminalTabs)
      .where(eq(workspaceTerminalTabs.workspaceKey, workspaceKey))
      .orderBy(asc(workspaceTerminalTabs.position));
    return {
      tabs: rows.map(rowToTab),
      activeTabId: rows.find((r) => r.isActive)?.id ?? null,
    };
  });

  ipcMain.handle('local-db:workspace-terminal-tabs:upsert', async (event, payload: unknown) => {
    assertTrustedAppRendererEvent(event);
    const obj = requireObject(payload, 'upsert payload');
    const id = requireString(obj.id, 'id');
    const workspaceKey = requireString(obj.workspaceKey, 'workspaceKey');
    const position = requireInt(obj.position, 'position');
    const stateJson = serializeState(obj.state);
    const now = Date.now();
    await getDbClient()
      .drizzle.insert(workspaceTerminalTabs)
      .values({ id, workspaceKey, position, state: stateJson, isActive: false, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: workspaceTerminalTabs.id,
        set: { workspaceKey, position, state: stateJson, updatedAt: now },
      });
    return { ok: true };
  });

  ipcMain.handle('local-db:workspace-terminal-tabs:close', async (event, payload: unknown) => {
    assertTrustedAppRendererEvent(event);
    const obj = requireObject(payload, 'close payload');
    const id = requireString(obj.id, 'id');
    const db = getDbClient().drizzle;
    // SELECT 验证存在再 DELETE（本仓不用 drizzle 的 delete().returning()）。
    const exists = await db
      .select({ id: workspaceTerminalTabs.id })
      .from(workspaceTerminalTabs)
      .where(eq(workspaceTerminalTabs.id, id))
      .limit(1);
    if (exists.length === 0) {
      throwIpcError('NOT_FOUND', `terminal ${id} not found`);
    }
    await db.delete(workspaceTerminalTabs).where(eq(workspaceTerminalTabs.id, id));
    return { ok: true };
  });

  // setActive 两步（先全清再设一）不在事务里：同工作区行数为个位数，中间态最坏
  // 就是 UI 短暂显示「无激活终端」，用户再点一下即可 —— 与 rightSidebarTabs 同取舍。
  ipcMain.handle('local-db:workspace-terminal-tabs:setActive', async (event, payload: unknown) => {
    assertTrustedAppRendererEvent(event);
    const obj = requireObject(payload, 'setActive payload');
    const workspaceKey = requireString(obj.workspaceKey, 'workspaceKey');
    const targetId = obj.id === null ? null : requireString(obj.id, 'id');
    const db = getDbClient().drizzle;
    const now = Date.now();
    await db
      .update(workspaceTerminalTabs)
      .set({ isActive: false, updatedAt: now })
      .where(eq(workspaceTerminalTabs.workspaceKey, workspaceKey));
    if (targetId !== null) {
      const exists = await db
        .select({ id: workspaceTerminalTabs.id })
        .from(workspaceTerminalTabs)
        .where(eq(workspaceTerminalTabs.id, targetId))
        .limit(1);
      if (exists.length === 0) {
        throwIpcError('NOT_FOUND', `terminal ${targetId} not found`);
      }
      await db
        .update(workspaceTerminalTabs)
        .set({ isActive: true, updatedAt: now })
        .where(eq(workspaceTerminalTabs.id, targetId));
    }
    return { ok: true };
  });

  ipcMain.handle('local-db:workspace-terminal-tabs:reorder', async (event, payload: unknown) => {
    assertTrustedAppRendererEvent(event);
    const obj = requireObject(payload, 'reorder payload');
    const workspaceKey = requireString(obj.workspaceKey, 'workspaceKey');
    if (!Array.isArray(obj.orderedIds)) {
      throwIpcError('INVALID_PARAMS', 'orderedIds must be an array');
    }
    const orderedIds = (obj.orderedIds as unknown[]).map((id, i) => {
      if (typeof id !== 'string' || id === '') {
        throwIpcError('INVALID_PARAMS', `orderedIds[${i}] must be a non-empty string`);
      }
      return id;
    });
    const db = getDbClient().drizzle;
    const now = Date.now();
    for (let i = 0; i < orderedIds.length; i += 1) {
      await db
        .update(workspaceTerminalTabs)
        .set({ position: i, updatedAt: now })
        .where(eq(workspaceTerminalTabs.id, orderedIds[i]));
    }
    return { ok: true };
  });

  log.info('workspaceTerminalTabs IPC handlers registered');
}
