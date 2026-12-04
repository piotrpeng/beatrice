/**
 * 评论框 @ 候选的纯逻辑（照 Multica mention-suggestion）：名字 / 拼音匹配、最近 @ 过的人排前面、已取消的任务沉到最后、
 * 按「用户 / 最近 / 任务 / 已取消」分段，以及输入法组词时不抢回车 / 方向键。
 */
import { matchesPinyin } from '../../employees/activity';
import type { MentionKind } from '../mentions';
import type { StatusCategory } from '../types';

export interface MentionOption {
  kind: MentionKind;
  id: string;
  label: string;
  hint?: string;
  /** 任务候选带状态，行首画状态图标；已关闭的置灰 */
  status?: string;
  category?: StatusCategory | null;
}

export type MentionGroup = 'users' | 'recent' | 'issues' | 'cancelled';

/** 名字包含，或拼音（全拼、首字母、混拼）前缀匹配 */
export function matchesMention(label: string, query: string): boolean {
  const q = query.trim().toLowerCase();
  return !q || label.toLowerCase().includes(q) || matchesPinyin(label, q);
}

/** 编号（整串或只打数字）或标题全文命中：用户明确要这一条，不沉底（照 Multica isIssueDirectHit） */
function isDirectHit(o: MentionOption, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return false;
  return (
    o.label.toLowerCase() === q ||
    (/^\d+$/.test(q) && o.label.toLowerCase().endsWith(`-${q}`)) ||
    o.hint?.toLowerCase() === q
  );
}

/** 已取消的任务不排在活着的前面，也不挤掉活着的名额；空 @ 列的是最近看过的，不沉底（照 Multica 的 recent 组） */
export function isDemoted(o: MentionOption, query: string): boolean {
  return o.kind === 'issue' && o.category === 'closed' && !!query.trim() && !isDirectHit(o, query);
}

/** 完成 / 取消的任务置灰（完成的只置灰，取消的还沉到最后） */
export const isClosedIssue = (o: MentionOption) => o.kind === 'issue' && (o.category === 'done' || o.category === 'closed');

export const mentionGroupOf = (o: MentionOption, query: string): MentionGroup =>
  isDemoted(o, query) ? 'cancelled' : o.kind === 'issue' || o.kind === 'project' ? (query.trim() ? 'issues' : 'recent') : 'users';

const GROUP_ORDER: MentionGroup[] = ['users', 'recent', 'issues', 'cancelled'];

/** 按分段排好（段内保持原顺序）；排好的下标就是弹层里的显示顺序，键盘上下选直接用它 */
export function orderMentionOptions(options: MentionOption[], query: string): MentionOption[] {
  return GROUP_ORDER.flatMap((g) => options.filter((o) => mentionGroupOf(o, query) === g));
}

/** 输入法正在组词：回车 / 方向键是给输入法的，不能当成选中候选 */
export const isImeComposing = (e: Pick<KeyboardEvent, 'isComposing' | 'keyCode'>) => e.isComposing || e.keyCode === 229;

/** 这台设备上每个团队空间最近 @ 过谁（照 Multica mention-recency）：`kind:id` → 时间戳，只存人 / 小队 / @all */
const recencyKey = (spaceId: string) => `team.mentionRecency.${spaceId}`;
const MAX_RECENCY = 200;

export function mentionRecency(spaceId: string): Record<string, number> {
  try {
    const map: unknown = JSON.parse(localStorage.getItem(recencyKey(spaceId)) ?? '{}');
    return map && typeof map === 'object' ? (map as Record<string, number>) : {};
  } catch {
    return {};
  }
}

export function rememberMention(spaceId: string, o: Pick<MentionOption, 'kind' | 'id'>): void {
  const entries = Object.entries({ ...mentionRecency(spaceId), [`${o.kind}:${o.id}`]: Date.now() });
  const kept = entries.sort(([, a], [, b]) => b - a).slice(0, MAX_RECENCY);
  try {
    localStorage.setItem(recencyKey(spaceId), JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // 存不下就不记
  }
}

/** 最近 @ 过的排前面，没 @ 过的保持原顺序 */
export const byMentionRecency = <T extends Pick<MentionOption, 'kind' | 'id'>>(options: T[], recency: Record<string, number>): T[] =>
  [...options].sort((a, b) => (recency[`${b.kind}:${b.id}`] ?? 0) - (recency[`${a.kind}:${a.id}`] ?? 0));
