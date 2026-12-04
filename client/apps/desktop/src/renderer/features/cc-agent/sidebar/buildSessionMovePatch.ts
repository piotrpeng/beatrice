import { AWB_DEFAULT_WORKDIR, AWB_REMOTE_HOST_ID } from '../../../../shared/awbProfile';
import { awbRequireRemoteWorkspace } from '../../../../shared/awbProductMode';
import { resolveAwbWorkspaceTarget } from '../../../../shared/awbWorkspaceTarget';

export interface SessionMovePatch {
  workingDir?: string;
  remoteHostId?: string | null;
}

/**
 * 「移动到项目 / 对话」写库用的补丁。
 *
 * 抽出来是因为侧栏和会话头部各有一份 handleMoveSession,而两份曾经走偏过:头部的
 * 「对话」分支没换工作目录,留下一条对话却指着 `awb://某项目` 的行。
 *
 * 两条规则:
 *  - 产品模式的「对话」是 Server 上的 `default` 工作区;其余场景「对话」= 清空工作目录;
 *  - 换项目时 `remoteHostId` 必须跟着路径走(`awb://` 归 awb,`ssh://<host>/dir`
 *    归那台机器),否则会得到 host 与路径自相矛盾的行。
 */
export function buildSessionMovePatch(
  target: { kind: 'dialogue' } | { kind: 'project'; workingDir: string },
  session: { deviceLinkDeviceId?: string | null },
): SessionMovePatch {
  const productMode = awbRequireRemoteWorkspace();
  if (target.kind === 'dialogue') {
    if (productMode && !session.deviceLinkDeviceId) {
      return {
        workingDir: AWB_DEFAULT_WORKDIR,
        remoteHostId: AWB_REMOTE_HOST_ID,
      };
    }
    return { workingDir: '' };
  }
  if (!productMode) return { workingDir: target.workingDir };
  return { workingDir: target.workingDir, ...resolveAwbWorkspaceTarget(target.workingDir) };
}
