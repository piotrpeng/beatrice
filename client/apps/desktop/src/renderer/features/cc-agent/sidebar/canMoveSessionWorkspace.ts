/**
 * 会话能不能换工作区(「移动到项目 / 对话」)。
 *
 * AWB 与 SSH 会话都可以:两者的 Claude 都跑在 Server 上,目标列表(AWB 工作区 +
 * SSH 项目)对它们同样有效,换的时候连 `remoteHostId` 一起改就是了。原先这里挡的是
 * 「有 remoteHostId」,而产品模式下每条会话都有,等于这个功能整个消失。
 *
 * 仍然挡住 device-link:那种会话的工作区归属在对端设备上,本机改了不算数。
 */
export function canMoveSessionWorkspace(session: {
  remoteHostId?: string | null;
  deviceLinkDeviceId?: string | null;
}): boolean {
  return !session.deviceLinkDeviceId;
}
