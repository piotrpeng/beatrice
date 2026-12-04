/**
 * Kwork 5 小时额度用完（`quota.window_exhausted`）的报错尾巴：节点写成
 * `[quota.window_exhausted resets_at=<ISO> payer=<user_id>]`。数字员工自己没有额度，用完的是叫它干活的那个人
 * （`payer`）的额度；`resets_at` 是那个人的额度几点恢复。
 *
 *   parseQuotaResetsAt(run.error)   // 几点恢复（ISO）
 *   parseQuotaPayer(run.error)      // 谁的额度用完了（user id）
 */
import { formatQuotaResetAt } from '@/components/status/usageCardModel';

export const WINDOW_EXHAUSTED = 'quota.window_exhausted';

const TAIL_RE = /\[quota\.window_exhausted(?: resets_at=([^\]\s]+))?(?: payer=([^\]\s]+))?\]/;

export function parseQuotaResetsAt(raw: string | null | undefined): string | null {
  return TAIL_RE.exec(raw ?? '')?.[1] ?? null;
}

export function parseQuotaPayer(raw: string | null | undefined): string | null {
  return TAIL_RE.exec(raw ?? '')?.[2] ?? null;
}

/** ISO → 「15:00」（不是今天带上日期）；解析不了返回 null */
export function formatResetsAt(iso: string | null | undefined, lang?: string): string | null {
  const ms = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(ms) ? formatQuotaResetAt(ms / 1000, Date.now(), lang) : null;
}
