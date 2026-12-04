// Modified by the Kwork project.
export const DEFAULT_CONTEXT_WINDOW = 200_000;

interface ResolveDisplayContextWindowOptions {
  sdkContextWindow: number;
  modelContextWindow?: number;
  verifiedContextWindow?: number | null;
  /** modelContextWindow 来自 AWB Server 目录:SDK 回默认 200K 时,以它为准(含更小的窗口)。 */
  serverAuthoritative?: boolean;
}

/**
 * 运行时快照里的窗口就是已应用的工作预算；目录值（已核实路由窗口在前、模型声明在后）只补缺失。
 *
 * 唯一的例外是 Claude Code 对目录外模型回的 200K 默认值：AWB / ssh:// 的网关模型（1M 窗口的
 * 裸 id）首轮 SDK 常报这个默认值，此时模型声明的更大窗口才是真实上限。
 */
export function resolveDisplayContextWindow({
  sdkContextWindow,
  modelContextWindow,
  verifiedContextWindow,
  serverAuthoritative,
}: ResolveDisplayContextWindowOptions): number {
  const configured =
    Number.isFinite(modelContextWindow) && (modelContextWindow ?? 0) > 0
      ? Math.floor(modelContextWindow!)
      : undefined;
  if (!(Number.isFinite(sdkContextWindow) && sdkContextWindow > 0)) {
    return Number.isFinite(verifiedContextWindow) && (verifiedContextWindow ?? 0) > 0
      ? Math.floor(verifiedContextWindow!)
      : (configured ?? DEFAULT_CONTEXT_WINDOW);
  }
  const sdk = Math.floor(sdkContextWindow);
  return configured && sdk <= DEFAULT_CONTEXT_WINDOW && (configured > sdk || serverAuthoritative)
    ? configured
    : sdk;
}

/**
 * 已用 token 占窗口的百分比，钳制在 [0,100]；窗口未知(≤0)时返回 0。
 *
 * 圆环的进度/配色与「上下文占用提示」共用这一份口径 —— 两处各算一遍，迟早会漂移成
 * 「圆环变黄但提示不出现」这类对不上的现象。
 */
export function contextUsagePercent(usedTokens: number, contextWindow: number): number {
  if (!(contextWindow > 0)) return 0;
  const used = Math.min(Math.max(0, usedTokens), contextWindow);
  return Math.min(100, Math.max(0, (used / contextWindow) * 100));
}
