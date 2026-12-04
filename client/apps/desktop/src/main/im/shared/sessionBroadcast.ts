/**
 * main/im/shared/sessionBroadcast.ts
 * ---------------------------------------------------------------------------
 * IM 渠道新建会话行后的 renderer 通知。sidebar 的 Projects 列表靠
 * `local-db:sessions:created` push 增量感知新会话(renderer sessionsStore.onCreated
 * → 重拉列表),不广播的话 IM 进来的新会话要等用户手动刷新才出现。
 * 创建通知统一走 emitSessionCreated。
 */
// Modified by the Kwork project.

import { BrowserWindow } from 'electron';

import { tapWindowBroadcast } from '../../device-link/broadcast-tap';
import { emitSessionCreated } from '../../localDb/ipc/sessionCreatedBroadcast';

/** 广播「session 行已创建」到本机所有窗口 + device-link 控制端。best-effort。 */
export function broadcastSessionCreated(sessionId: string): void {
  emitSessionCreated(sessionId);
}
