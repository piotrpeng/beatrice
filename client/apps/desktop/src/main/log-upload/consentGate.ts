/**
 * 授权闸 —— 各条路径共用的放行条件。
 *
 * 关键约束：
 *  - 唯一的放行条件就是**已登录一台 Server**（`isTargetConfigured`）。日志只回用户自己
 *    登录的那台 Server，不经第三方，所以授权边界就是登录本身（见 `logUploadTarget.ts`）。
 *  - 自动上报**没有开关**：登录着就每天传一次。这是内网自建部署的取舍——排障物料回管理员
 *    自己的机器，不需要再叠一层用户偏好（需求 §4.3 已按此改）。
 *  - **未登录只是「现在传不了」，不是撤回授权**：不清待补传标记（见 uploadRunner 对
 *    `not-configured` 的处置），登录回来照样能补传。
 *
 * 纯逻辑：所有读取注入。
 */
// Modified by the Kwork project.

/**
 * 闸的判定结果。只有两态——原来那个 `unknown`（开关记录读不出来）随开关一起去掉了：
 * 没有可读坏的持久状态，也就没有「结论不明确」这回事。
 */
export type GateVerdict =
  /** 放行。 */
  | { kind: 'allowed' }
  /** 未登录 / 没有可传的目标。 */
  | { kind: 'denied'; reason: 'not-configured' };

export interface ConsentGateDeps {
  /** 当前是否登录着一台 Server（= 有地方可传）。 */
  isTargetConfigured(): boolean;
}

export function evaluateGate(deps: ConsentGateDeps): GateVerdict {
  if (!deps.isTargetConfigured()) return { kind: 'denied', reason: 'not-configured' };
  return { kind: 'allowed' };
}

/** 手动入口是否可用（设置页据此禁用按钮并给出可区分提示）。 */
export function isManualUploadAvailable(deps: ConsentGateDeps): boolean {
  return evaluateGate(deps).kind === 'allowed';
}
