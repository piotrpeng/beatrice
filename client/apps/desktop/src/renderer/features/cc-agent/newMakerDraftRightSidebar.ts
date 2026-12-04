// Modified by the Kwork project.
import { isAwbBackedSession } from '../../../shared/awbProfile';
import {
  isProjectDraftRightSidebarSessionId,
  makeProjectDraftRightSidebarSessionId,
} from '../../../shared/rightSidebarDraftSession';
import { NEW_MAKER_DRAFT_KEY } from './newMakerDraftKeys';

export interface NewMakerDraftRightSidebarInput {
  workingDir: string | null | undefined;
  remoteHostId: string | null | undefined;
  deviceLinkDeviceId: string | null | undefined;
}

export interface NewMakerDraftRightSidebarState {
  available: boolean;
  sessionId: string | null;
  workdir: string | null;
  remoteHostId: string | null;
  /** device-link 会话归属：null = 已确认本机，undefined = 尚未解析。 */
  deviceLinkDeviceId?: string | null;
}

/**
 * RSB bucket sessionId → 该 bucket 可见 composer 的 composerDraftStore 键。
 *
 * 项目草稿页的 RSB bucket 是合成 id(上面的 prefix),但页面上挂载的 composer
 * 用 `NEW_MAKER_DRAFT_KEY` 存草稿 —— 页面评论(browser-comment-chip)等"从
 * RSB 写进 composer 草稿"的功能必须经本函数换算,直接拿 bucket id 当草稿键
 * 会写进没有任何 ChatInput 读取的键(toast 成功但胶囊不出现)。真实会话的
 * sessionId 原样返回(会话页 composer 的草稿键就是 sessionId)。
 */
export function composerDraftKeyForRightSidebarSession(sessionId: string): string {
  return isProjectDraftRightSidebarSessionId(sessionId)
    ? NEW_MAKER_DRAFT_KEY
    : sessionId;
}

export function resolveNewMakerDraftRightSidebar(
  input: NewMakerDraftRightSidebarInput,
): NewMakerDraftRightSidebarState {
  const workdir = input.workingDir?.trim() || null;
  const remoteHostId = input.remoteHostId ?? null;
  const deviceLinkDeviceId = input.deviceLinkDeviceId ?? null;
  // Kwork Server 托管的远端(awb:// 工作区与 ssh:// 项目)：file-browser / terminal
  // 已接 awb:// 与 ssh:// 路由，新建草稿页也应能打开右栏（不必先发消息建真实 session）。
  // device-link 草稿仍无可靠 session 映射与本机 PTY cwd，继续禁用。
  const isAwbDraft = isAwbBackedSession(workdir, remoteHostId, deviceLinkDeviceId);
  const isUnsupportedRemote = Boolean(deviceLinkDeviceId) || (Boolean(remoteHostId) && !isAwbDraft);

  if (!workdir || isUnsupportedRemote) {
    return {
      available: false,
      sessionId: null,
      workdir: null,
      remoteHostId: null,
      deviceLinkDeviceId,
    };
  }

  return {
    available: true,
    sessionId: makeProjectDraftRightSidebarSessionId(workdir, isAwbDraft ? remoteHostId : null),
    workdir,
    remoteHostId: isAwbDraft ? remoteHostId : null,
    deviceLinkDeviceId: null,
  };
}
