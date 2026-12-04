import { formatCompactTokens } from '@/lib/usageFormat';

export const usageTokens = (v: number | null | undefined) =>
  v == null ? '—' : (v < 0 ? '−' : '') + formatCompactTokens(Math.abs(v));

export type NodeRef = { id: string; name: string };
export type QuotaMember = {
  user_id: string;
  name: string;
  username: string;
  available: boolean;
  token_quota_used: number | null;
  token_quota_limit: number | null;
  token_quota_used_percent: number | null;
  token_quota_resets_at: number | null;
};
export type Quotas = { node: NodeRef; updated_at: string; members: QuotaMember[] };
export type Member = {
  account_key: string;
  user_id: string | null;
  name: string;
  kind: string;
  daily: { day: string; total_tokens: number }[];
};
export type History = {
  node: NodeRef;
  updated_at: string;
  start_date: string;
  end_date: string;
  member_count: number;
  members: Member[];
  daily_by_engine_model: unknown[];
  avatars: Record<string, string>;
};
export type QuotaState = 'unavailable' | 'unlimited' | 'exhausted' | 'near' | 'available';
export function quotaState(q: QuotaMember): QuotaState {
  if (!q.available || q.token_quota_used == null) return 'unavailable';
  if (q.token_quota_limit == null || q.token_quota_limit === 0) return 'unlimited';
  if (q.token_quota_resets_at == null) return 'unavailable';
  if (q.token_quota_used >= q.token_quota_limit) return 'exhausted';
  return q.token_quota_used / q.token_quota_limit >= 0.8 ? 'near' : 'available';
}
export function quotaRemaining(q: QuotaMember): number | null {
  return quotaState(q) !== 'unavailable' &&
    q.available &&
    q.token_quota_limit != null &&
    q.token_quota_limit > 0 &&
    q.token_quota_used != null
    ? Math.max(0, q.token_quota_limit - q.token_quota_used)
    : null;
}
export async function nodeUsageRequest<T>(params: Record<string, unknown>): Promise<T> {
  const api = window.electronAPI?.awb;
  if (!api) throw new Error('Kwork service unavailable');
  const response = await api.rpc('node_usage', params);
  return ((response as { result?: T })?.result ?? response) as T;
}

/** 报表与节点账本统一按 Asia/Shanghai 切日；重置时刻仍按用户本地时区显示。 */
export function nodeUsageDay(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const pick = (type: string) => parts.find((p) => p.type === type)!.value;
  return `${pick('year')}-${pick('month')}-${pick('day')}`;
}
