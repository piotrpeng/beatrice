/** 执行 main 已裁决并推给当前 renderer host 的 RSB command。 */
// Modified by the Kwork project.

import type { RsbWindowCommand } from '../../../../shared/rightSidebarWindow';
import { openTerminalInHost } from '@/features/workspace-terminal/actions';
import {
  closeOrcaWorkersTabAfterTeamEnd,
  ensureOrcaWorkersTab,
} from '../plugins/orca-workers/actions';
import {
  openDirInSidebarFileBrowser,
  openExternalFileInSidebarFileBrowser,
  openFileInSidebarFileBrowser,
} from './openInSidebarFileBrowser';
import { openBackgroundTasksTab } from './openBackgroundTasksTab';
import { openSubagentsTab } from './openSubagentsTab';
import { openTurnReview } from './openTurnReview';
import { openUrlInSidebarBrowser } from './openInSidebarBrowser';
import { openSideChatTab } from './openSideChatTab';

/** 在 main 已选定的当前 renderer host 中执行命令，不自行选择宿主。 */
export async function executeSidebarCommand(command: RsbWindowCommand): Promise<void> {
  if (command.type === 'open-web-browser') {
    await openUrlInSidebarBrowser(command.sessionId, command.url);
    return;
  }
  if (command.type === 'open-file-browser') {
    if (command.targetKind === 'external-file') {
      await openExternalFileInSidebarFileBrowser(command.sessionId, command.absPath);
    } else if (command.targetKind === 'directory') {
      await openDirInSidebarFileBrowser(command.sessionId, command.relPath);
    } else {
      await openFileInSidebarFileBrowser(command.sessionId, command.relPath);
    }
    return;
  }
  if (command.type === 'ensure-orca-workers-tab') {
    await ensureOrcaWorkersTab(command.sessionId, {
      focusWorkerSessionId: command.focusWorkerSessionId,
      searchJump: command.searchJump,
      focusTab: command.focusTab === true,
    });
    return;
  }
  if (command.type === 'open-side-chat') {
    await openSideChatTab(command.sessionId, {
      ...(command.forkAtMessageClientId
        ? { forkAtMessageClientId: command.forkAtMessageClientId }
        : {}),
      ...(command.quote ? { quote: command.quote } : {}),
    });
    return;
  }
  if (command.type === 'close-orca-workers-tab') {
    await closeOrcaWorkersTabAfterTeamEnd(command.sessionId);
    return;
  }
  if (command.type === 'open-background-tasks-tab') {
    // 被路由端再调 openBackgroundTasksTab:其内部 routeSidebarCommand 在子窗口
    // 直接裁决 'attached',落本地 store(与 open-file-browser 的复用同构)。
    await openBackgroundTasksTab(command.targetSessionId ?? command.sessionId, {
      ...(command.targetSessionId ? { hostSessionId: command.sessionId } : {}),
      ...(command.focusTaskId ? { focusTaskId: command.focusTaskId } : {}),
    });
    return;
  }
  if (command.type === 'open-subagents-tab') {
    await openSubagentsTab(command.sessionId, {
      ...(command.focusRunId && command.focusProvider
        ? { focusRunId: command.focusRunId, focusProvider: command.focusProvider }
        : {}),
      focusTab: command.focusTab !== false,
      revealSidebar: command.revealSidebar !== false,
      userInitiated: false,
    });
    return;
  }
  if (command.type === 'open-turn-review') {
    await openTurnReview(command.sessionId, command.changeSetIds, {
      selectedDiffId: command.selectedDiffId ?? null,
      selectedPath: command.selectedPath ?? null,
      requestNonce: command.requestNonce,
      hostSessionId: command.hostSessionId ?? null,
    });
    return;
  }
  if (command.type === 'open-terminal') {
    // 终端不是 RSB 页签：它归工作区，页签直接进宿主页签行（见 workspace-terminal）。
    // 这里只把「打开终端」落到**本 renderer** 的宿主工作区上 —— 命令经 main 路由到
    // 持有侧栏的那个窗口，就是用户能看见终端的地方。
    await openTerminalInHost();
    return;
  }
}
