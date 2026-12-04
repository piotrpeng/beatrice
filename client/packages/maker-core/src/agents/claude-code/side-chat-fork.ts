/**
 * 侧边对话首启的分叉决策。
 *
 * 单独抽出来是为了让那条不变量可测:**resume 到宿主转录 与 forkSession 必须同真同假**。
 * 一旦 resume 了宿主却没 fork,侧边对话的消息会写进主任务的转录 —— 不可逆。
 */

export interface SideChatForkInput {
  /** 本会话自己的 SDK 转录 id。有值 = 首轮已跑过,分叉早已完成。 */
  ownSdkSessionId?: string | null;
  /** fresh 重建(invalid-resume 自愈):要的是干净起会话,不分叉。 */
  fresh?: boolean;
  /** vendorOptions.forkFromSdkSessionId —— 宿主任务的 SDK 转录 id。 */
  vendorForkFrom?: unknown;
}

export interface SideChatForkDecision {
  /** 非空 = 本次 query 的 resume 目标应改为宿主转录。 */
  forkFrom?: string;
  /** forkFrom 非空时恒为 true —— 两者绑定,调用方无法只取其一。 */
  forkSession: boolean;
}

export function resolveSideChatFork(input: SideChatForkInput): SideChatForkDecision {
  if (input.ownSdkSessionId || input.fresh) return { forkSession: false };
  const forkFrom =
    typeof input.vendorForkFrom === 'string' && input.vendorForkFrom.length > 0
      ? input.vendorForkFrom
      : undefined;
  return forkFrom ? { forkFrom, forkSession: true } : { forkSession: false };
}

/**
 * 告诉 CLI:分叉源(宿主任务)还活着。CLI 首启 resume 时会扫一遍继承来的转录,把
 * 「有启动、没完成记录」的后台命令 / 子 agent 当成上个进程留下的孤儿,标 stopped
 * 并发 task_notification —— 而那些其实是宿主正在跑的任务,侧边对话里就会冒出
 * 几张无名的任务卡,模型也被告知宿主的服务「已停止」。
 *
 * 值是分叉时刻:CLI 只扫这之后的消息,继承的历史不扫;也不再把宿主的文件历史快照
 * 拷进分叉(回退到宿主那段的检查点会盖掉宿主正在改的文件)。CLI 自己分叉活会话时
 * 用的就是这个变量。每次建 query 都调:只在本次真分叉时带上,之后的重建一律去掉。
 */
export const RESUME_SOURCE_ALIVE_ENV = 'CLAUDE_CODE_RESUME_SOURCE_ALIVE';

export function applyForkSourceAliveEnv(
  env: Record<string, string>,
  decision: SideChatForkDecision,
  now: Date = new Date(),
): void {
  if (decision.forkFrom) env[RESUME_SOURCE_ALIVE_ENV] = now.toISOString();
  else delete env[RESUME_SOURCE_ALIVE_ENV];
}
