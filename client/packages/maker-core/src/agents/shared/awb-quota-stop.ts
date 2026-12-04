/**
 * Kwork 账号额度叫停。
 *
 * 账号在当前 5 小时档的 token 额度用完时,AWB 节点停掉正在跑的轮次,并在流里留一条
 * 标记(Claude:cc-mgr 合成的 assistant 错误信封上的 `awb_quota` 字段;Codex:节点
 * 推的 `error` 通知里 `error.awbQuota`),形状都是 `{ code: 'QUOTA_EXCEEDED', resetAt }`。
 * 两个 translator 据此产出带 {@link AWB_QUOTA_EXCEEDED_REASON} 的终态 error,
 * 和订阅限流(sdkError 'rate_limit' / codexErrorInfo usageLimitExceeded)分开。
 */

/** error 事件的稳定 reason key;桌面按它显示额度提示、到点自动续跑。 */
export const AWB_QUOTA_EXCEEDED_REASON = 'awb_quota_exceeded';

/** 读额度叫停标记;不是就返回 null。resetAt 是 unix ms,Server 拿不到重置点时为 null。 */
export function readAwbQuotaStop(marker: unknown): { resetAt: number | null } | null {
  if (!marker || typeof marker !== 'object') return null;
  const m = marker as { code?: unknown; resetAt?: unknown };
  if (m.code !== 'QUOTA_EXCEEDED') return null;
  const resetAt = typeof m.resetAt === 'number' && Number.isFinite(m.resetAt) && m.resetAt > 0 ? m.resetAt : null;
  return { resetAt };
}
