/**
 * 首条消息交接(pendingFirstMessage)在 AWB 会话上要不要等 workspace_list。
 *
 * 只有**桌面斜杠命令**要等:`/review` `/learn` `/cmd` 这类的副作用由渲染进程直接
 * 执行,不经过 main 的发送边界,工作区已被删 / 换号时没有任何东西拦得住它们。
 *
 * 普通正文不等。工作区是否仍归当前 operator,main 每一轮派发前都会向 Server 重验
 * (`maker-ipc/register.ts` 的 `beforeDispatchUserTurn` → `workspace_get`,404 fail
 * closed),而那次校验发生在用户消息**落库之后** —— 工作区真没了的结果是「气泡留着
 * + 明确报错」。在渲染层再拷贝一份更弱的校验(只能问"名字在我刚拉的列表里吗"),
 * 一分安全没多买,却让每条首发消息为一次网络往返买单:页面已经跳过去了,气泡要等
 * RPC 回来才出现,用户看到的就是空白几秒。
 */

/**
 * 与 `maybeDispatchDesktopSlashCommand` 的匹配式逐字一致(含不 trim 前导空白)——
 * 两边判据必须同步,否则会出现「闸放行了,但派发时又当成斜杠命令」的错位。
 */
const SLASH_COMMAND_RE = /^\/(\S+)(?:\s+(.*))?$/s;

export function shouldDeferPendingFirstMessage(input: {
  isAwbSession: boolean;
  /** `useAwbWorkspaceProjects` 的 status === 'ready'。 */
  workspaceListReady: boolean;
  /** 工作区不在当前 operator 的列表里(只在 ready 时才可能为 true)。 */
  workspaceForeign: boolean;
  /** 待交接的正文;没有待交接项时传 undefined。 */
  pendingText: string | undefined;
}): boolean {
  if (!input.isAwbSession) return false;
  if (input.workspaceListReady && !input.workspaceForeign) return false;
  return SLASH_COMMAND_RE.test(input.pendingText ?? '');
}
