// Modified by the Kwork project.
import { createLogger } from '../../logger.js';
import { randomUUID } from 'node:crypto';
import { ipcMain, BrowserWindow } from 'electron';
import { TASK_TAG_PRESETS, type TaskTagRequest, type TaskTagResult } from '@cindy/maker-shared/task-tags';
import { getDbClient } from '../client/current';
import {
  assertTrustedAppRendererEvent,
  isTrustedAppRendererWindow,
} from '../../security/trustedAppRenderer.js';
import {
  tapWindowBroadcast,
  captureDataOwnerBroadcastScope,
  isDataOwnerBroadcastScopeCurrent,
} from '../../device-link/broadcast-tap.js';
import { broadcastSessionPatched } from './sessions';

const log = createLogger('taskTags');
export const TASK_TAG_CHANNEL = 'local-db:task-tags:execute';

/**
 * 全部标签操作(列表 / 新建 / 改名改色 / 收藏排序 / 打标签 / 摘标签 / 删除 / 按标签
 * 查会话)共用这一份校验、事务与 owner-scoped 会话 patch 广播。标签只存本机 profile
 * 数据库,不同步 Server;任何来源(desktop / IM / 自动化)的会话都能打标签。
 */
export async function executeTaskTags(request: TaskTagRequest): Promise<TaskTagResult> {
  const scope = captureDataOwnerBroadcastScope();
  const assertCurrent = () => {
    if (!isDataOwnerBroadcastScopeCurrent(scope)) throw new Error('[NOT_FOUND] Owner changed');
  };
  assertCurrent();
  // 只有已登记的预置才能认领稳定的本地化身份;普通标签即便重名也走随机 id。
  const preset =
    request.action === 'create' && request.presetId !== undefined
      ? TASK_TAG_PRESETS.find((tag) => tag.id === request.presetId)
      : undefined;
  if (
    request.action === 'create' &&
    request.presetId !== undefined &&
    (!preset || request.name !== preset.name || request.color !== preset.color)
  ) {
    throw new Error('[INVALID_PARAMS] Invalid task tag preset');
  }
  const client = getDbClient();
  const result = await client.tx('taskTags.execute', {
    ...request,
    newId: preset?.id ?? randomUUID(),
  });
  assertCurrent();
  if (['create', 'update', 'delete', 'attach', 'detach'].includes(request.action)) {
    for (const row of result.sessions)
      broadcastSessionPatched(row.sessionId, { tags: row.tags }, scope);
  }
  if (['create', 'update', 'delete', 'reorder', 'attach', 'detach'].includes(request.action)) {
    const payload = { tags: result.tags };
    // 渲染窗口已关闭不能让一条已经写库成功的请求变成失败。
    try {
      tapWindowBroadcast('local-db:task-tags:changed', payload, scope.ownerStamp);
    } catch {
      log.warn('task tag device-link broadcast failed');
    }
    for (const window of BrowserWindow.getAllWindows()) {
      try {
        if (isTrustedAppRendererWindow(window))
          window.webContents.send('local-db:task-tags:changed', payload, scope.ownerStamp);
      } catch {
        log.warn('task tag renderer broadcast failed');
      }
    }
  }
  return result;
}

export function registerTaskTagsIpc(): void {
  ipcMain.handle(TASK_TAG_CHANNEL, async (event, request: TaskTagRequest) => {
    assertTrustedAppRendererEvent(event);
    return executeTaskTags(request);
  });
}
