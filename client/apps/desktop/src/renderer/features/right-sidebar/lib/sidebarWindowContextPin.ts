/**
 * 独立侧栏窗口的「按工作区认人」上下文合并。
 *
 * 内嵌侧栏按 sessionId 分桶(切会话 = 换一套 tab),这是主窗聊天流旁的正确语义。
 * 但弹成独立窗口后用户预期它像 IDE 侧栏:同一个项目里换会话,文件浏览器不该重建
 * (选中文件 / 展开目录 / 滚动 / 树宽全丢)。所以子窗口收到主窗 context 推送时,
 * 只要工作区没变就继续钉住先前那个 sessionId;工作区变了才整体跟着切过去。
 *
 * 工作区身份 = workdir + remoteHostId + deviceLinkDeviceId:同一路径在 AWB / ssh /
 * device-link 下是不同机器上的不同目录,不能当同一个项目。
 */

import type { RsbWindowContext } from '../../../../shared/rightSidebarWindow';

function sameWorkspace(prev: RsbWindowContext, next: RsbWindowContext): boolean {
  return (
    Boolean(prev.workdir) &&
    prev.workdir === next.workdir &&
    (prev.remoteHostId ?? null) === (next.remoteHostId ?? null) &&
    (prev.deviceLinkDeviceId ?? null) === (next.deviceLinkDeviceId ?? null)
  );
}

/** 合并主窗推来的新 context:同工作区保留已钉住的 sessionId,否则整体采纳 next。 */
export function pinSidebarWindowContext(
  prev: RsbWindowContext | null,
  next: RsbWindowContext,
): RsbWindowContext {
  if (!prev?.available || !prev.sessionId) return next;
  if (!next.available || !next.sessionId) return next;
  if (!sameWorkspace(prev, next)) return next;
  return { ...next, sessionId: prev.sessionId };
}
