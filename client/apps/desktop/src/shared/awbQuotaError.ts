/**
 * Kwork 账号额度(每个账号每 5 小时 token 上限)用完。
 *
 * 和 Claude / ChatGPT **订阅**限流是两回事,二者可能单独或同时发生:订阅限流走
 * `renderer/lib/usageLimitRecovery.ts` 与 goal-host 原有逻辑,这里只认 Kwork 自己的标记。
 *
 * - 实时:Server 在轮次跑到一半时叫停,两个引擎的 error 事件都带
 *   `reason: 'awb_quota_exceeded'`(另有 `usageLimit: true`、可选 `usageResetAt`)。
 *   判定只认这个结构化 reason,不做 /quota|rate limit/ 之类宽泛文本匹配 —— 订阅限流的
 *   报错也会命中。
 * - 兜底:历史落库的错误行、发送时被拒的报错只有文案,认 Server 的信封码
 *   `QUOTA_EXCEEDED`(与 `maker-cc-manager` 的 `QUOTA_EXCEEDED_ERROR_CODE` 同值)
 *   和 Server 中文原文里的「token 额度已用完」。
 */

export const AWB_QUOTA_EXCEEDED_REASON = 'awb_quota_exceeded';

/** `sessions.awb_quota_resume_at` 的哨兵:没有重置时刻,等轮询发现额度恢复。 */
export const AWB_QUOTA_RESUME_WHEN_RECOVERED = 0;

/** 实时 error 事件的 data 是不是 Kwork 额度叫停。 */
export function isAwbQuotaStopData(data: unknown): boolean {
  return (
    !!data &&
    typeof data === 'object' &&
    (data as { reason?: unknown }).reason === AWB_QUOTA_EXCEEDED_REASON
  );
}

/** 叫停事件自带的重置时刻(unix ms);Server 拿不到重置点时为 null。 */
export function readAwbQuotaResetAt(data: unknown): number | null {
  if (!data || typeof data !== 'object') return null;
  const v = (data as { usageResetAt?: unknown }).usageResetAt;
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
}

/** 横幅判定:实时 reason 优先,历史行 / 发送被拒只有文案时按信封码与 Server 原文兜底。 */
export function isAwbQuotaError(message: string | null | undefined, reason?: string | null): boolean {
  if (reason === AWB_QUOTA_EXCEEDED_REASON) return true;
  if (typeof message !== 'string') return false;
  return /\bQUOTA_EXCEEDED\b/.test(message) || message.includes('token 额度已用完');
}
