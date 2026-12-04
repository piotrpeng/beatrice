/**
 * Codex 侧边对话首启的「从宿主分叉」决策。
 *
 * 对标 Claude 的 `side-chat-fork.ts`，但两条引擎的分叉原语不同：
 *   - Claude：SDK forkSession + resumeSessionAt（按 message uuid 截断）；
 *   - Codex：协议无 message uuid，按原生 turn 边界 thread/fork 宿主线程；
 *     按持久化的原生轮次 ID 或事件时间确定边界。
 *
 * 与 Claude 共享同一条不变量：**要么真分叉、要么不动**。侧边对话若 resume 了宿主
 * 线程却没成功 fork，它的消息会直接写进主任务转录 —— 不可逆。所以这里只产出
 * 分叉来源及边界，真正的执行由调用方在失败时直接抛错，
 * 绝不退回「resume 宿主」。
 */

export interface CodexSideChatForkInput {
  /** 本会话自己的 thread id。有值 = 首轮已跑过，分叉早已完成。 */
  ownSdkSessionId?: string | null;
  /** 宿主任务的 thread id（vendorOptions.forkFromSdkSessionId）。 */
  vendorForkFrom?: unknown;
  /** 要丢弃的尾部完整 turn 数（vendorOptions.forkTailTurnsToDrop）。 */
  vendorForkTailTurnsToDrop?: unknown;
  vendorForkLastTurnId?: unknown;
  vendorForkAtTimestampMs?: unknown;
}

export interface CodexSideChatForkDecision {
  /** 非空 = 本次要从这个宿主线程分叉出新的 thread。 */
  forkFrom?: string;
  /** forkFrom 非空时有效：新 thread 要丢弃的尾部 turn 数。 */
  tailTurnsToDrop: number;
  lastTurnId?: string;
  forkAtTimestampMs?: number;
}

function normalizeTurns(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

export function resolveCodexSideChatFork(input: CodexSideChatForkInput): CodexSideChatForkDecision {
  if (input.ownSdkSessionId) return { tailTurnsToDrop: 0 };
  const forkFrom =
    typeof input.vendorForkFrom === 'string' && input.vendorForkFrom.length > 0
      ? input.vendorForkFrom
      : undefined;
  if (!forkFrom) return { tailTurnsToDrop: 0 };
  const { vendorForkLastTurnId, vendorForkAtTimestampMs } = input;
  return {
    forkFrom,
    tailTurnsToDrop: normalizeTurns(input.vendorForkTailTurnsToDrop),
    ...(typeof vendorForkLastTurnId === 'string' && vendorForkLastTurnId
      ? { lastTurnId: vendorForkLastTurnId } : {}),
    ...(typeof vendorForkAtTimestampMs === 'number' ? { forkAtTimestampMs: vendorForkAtTimestampMs } : {}),
  };
}
