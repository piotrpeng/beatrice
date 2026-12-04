import type { LiziMcpSessionContext } from '@cindy/mcps';

/**
 * thread → 所属会话与调用者种类。AWB 会话的桌面能力不走本机 HTTP 桥,而是经节点
 * 代理 bundle 回连桌面;那条路没有桥的 thread 路由,靠这里按请求 `_meta.threadId`
 * 认出是不是本会话的根 thread(子代理 thread 的 kind 是 descendant)。
 * 由 codexEnvironment 的 thread 上下文注册 / 注销同步维护。
 */
const callerByThread = new Map<
  string,
  { sessionId: string; mcpCallerKind?: LiziMcpSessionContext['mcpCallerKind']; mcpCallerAttested?: boolean }
>();

export function recordCodexThreadCaller(threadId: string, ctx: LiziMcpSessionContext): void {
  if (!ctx.sessionId) {
    callerByThread.delete(threadId);
    return;
  }
  callerByThread.set(threadId, {
    sessionId: ctx.sessionId,
    mcpCallerKind: ctx.mcpCallerKind,
    mcpCallerAttested: ctx.mcpCallerAttested,
  });
}

export function forgetCodexThreadCaller(threadId: string): void {
  callerByThread.delete(threadId);
}

/** 该 thread 属于 sessionId 且已被证明是根代理时返回 true;其余一律 false(fail-closed)。 */
export function isAttestedCodexRootThread(threadId: string | undefined, sessionId: string): boolean {
  if (!threadId) return false;
  const caller = callerByThread.get(threadId);
  return (
    caller !== undefined
    && caller.sessionId === sessionId
    && caller.mcpCallerKind === 'root'
    && caller.mcpCallerAttested === true
  );
}
