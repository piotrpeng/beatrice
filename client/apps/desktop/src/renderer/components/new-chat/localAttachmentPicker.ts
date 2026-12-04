// Modified by the Kwork project.
import { isAwbBackedSession } from '@/../shared/awbProfile';

interface LocalAttachmentPickerContext {
  sessionId?: string;
  runtimeAgentKind?: string | null;
  workingDir?: string | null;
  remoteHostId?: string | null;
  deviceLinkDeviceId?: string | null;
}

/**
 * Composer「添加文件」入口是否可用。
 *
 * - 本机会话：直接选本机路径挂附件。
 * - Server 会话(AWB 工作区与 `ssh://host/dir` 项目)：允许入口；选中后由 ChatInput
 *   走 fileBrowser.uploadLocal 上传到该会话的 Server 工作区(SSH 项目落在它的
 *   scratch 工作区，见 awbAttachmentWorkdir)，附件 path 改写为工作区相对路径。
 * - device-link 与真远端主机：关闭，没有统一上传到被控端的 composer 路径。
 *
 * 新建草稿没有 sessionId，可直接按远程标记判定；已建会话则必须等 runtime
 * 身份回流，避免 device-link 冷启动首帧把控制端路径摄入附件状态。SSH 项目的
 * workingDir 也是异步回填的，未解析前 isAwbBackedSession 为假、入口保持关闭。
 */
export function canUseLocalAttachmentPicker({
  sessionId,
  runtimeAgentKind,
  workingDir,
  remoteHostId,
  deviceLinkDeviceId,
}: LocalAttachmentPickerContext): boolean {
  if (deviceLinkDeviceId) return false;
  if (remoteHostId && !isAwbBackedSession(workingDir, remoteHostId, deviceLinkDeviceId)) {
    return false;
  }
  if (sessionId && !runtimeAgentKind) return false;
  return true;
}
