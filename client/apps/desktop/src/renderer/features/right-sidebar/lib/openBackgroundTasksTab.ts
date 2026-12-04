/**
 * openBackgroundTasksTab —— "打开右栏「后台任务」面板"的统一程序化入口。
 *
 * 范式对齐 openInSidebarBrowser:ensureHydrated → addOrFocusSingletonTab →
 * requestRightSidebarVisibility。差异:
 *  - 单例 kind:已有 tab 时聚焦而非新开(与 review 同款语义)。
 *  - focusTaskId(可选):写进 tab state,Body 消费后进对应 workflow 详情并清空;
 *    tab 已存在时经 patchTabState 补写(store 无单例 state patch 快捷 API)。
 *  - detached 路由:先经 routeSidebarCommand 由 main 裁决宿主(与
 *    openInSidebarFileBrowser 同范式)——「侧栏在新窗口」偏好下命令送 detached
 *    renderer 执行,本窗口只在 'attached' 裁决时写本地 store。
 */
// Modified by the Kwork project.

import { addOrFocusSingletonTab, ensureHydrated, patchTabState } from '../store';
import { requestRightSidebarVisibility } from './sidebarCommands';
import { routeSidebarCommand } from './detachedSidebarRouting';
import { yieldSidebarToTabs } from '../../workspace-terminal/useTerminalDock';

/** Open the panel in its host sidebar and read the tasks of the originating session. */
export async function openBackgroundTasksTab(
  sessionId: string,
  opts?: { focusTaskId?: string; hostSessionId?: string },
): Promise<void> {
  const hostSessionId = opts?.hostSessionId ?? sessionId;
  const targetSessionId = hostSessionId === sessionId ? null : sessionId;
  const focusTaskId = opts?.focusTaskId ?? null;
  const routeResult = await routeSidebarCommand({
    type: 'open-background-tasks-tab',
    sessionId: hostSessionId,
    ...(targetSessionId ? { targetSessionId } : {}),
    focusTaskId,
  });
  if (routeResult !== 'attached') {
    if (routeResult === 'routed') requestRightSidebarVisibility('open', { sessionId: hostSessionId });
    return;
  }
  await ensureHydrated(hostSessionId);
  const tab = await addOrFocusSingletonTab(hostSessionId, 'background-tasks', {
    focusTaskId,
    ...(targetSessionId ? { targetSessionId } : {}),
  });
  const current = tab.state as { focusTaskId?: string; targetSessionId?: string } | null;
  if ((current?.focusTaskId ?? null) !== focusTaskId ||
      (current?.targetSessionId ?? null) !== targetSessionId) {
    await patchTabState(hostSessionId, tab.id, () => ({ focusTaskId, targetSessionId }));
  }
  yieldSidebarToTabs();
  requestRightSidebarVisibility('open', { sessionId: hostSessionId });
}
