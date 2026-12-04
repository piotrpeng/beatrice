/**
 * 「这条会话的工作区能不能被补丁改写」——撤销 / 重新应用的唯一准入判定。
 *
 * IPC 入口和 store 各写一份判定过, 结果是放开了里层、外层照旧拒绝, AWB 会话点撤销
 * 必报「无法安全撤销」。两处共用这一个函数, 判定只有一处可改。
 *
 * 放行的是「工作区归 Kwork 管」的会话:本机会话直接落盘, AWB / SSH 项目的补丁
 * 由 Server 侧 git apply 回放。device-link 与真·另一台机器的远程会话没有回放通道。
 */

import { isAwbBackedSession } from '../../shared/awbProfile.js';

export function canRestoreSessionWorkspace(session: {
  workingDir: string | null | undefined;
  remoteHostId: string | null | undefined;
  deviceLinkDeviceId?: string | null;
}): boolean {
  if (session.deviceLinkDeviceId) return false;
  if (!session.remoteHostId) return true;
  return isAwbBackedSession(session.workingDir, session.remoteHostId, session.deviceLinkDeviceId);
}

/** 用户可见的拒绝原因(两处共用同一句)。 */
export const WORKSPACE_RESTORE_UNSUPPORTED = 'Remote workspace restore is not available.';
