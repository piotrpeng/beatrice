/**
 * 受阻任务「等谁、等什么」（控制面 issues.unblock_view；Paperclip unblockDescriptor）。
 * 等人：`{owner_type, owner_id, owner_name, ask}`；等另一个任务：`{issue_id, identifier, title, status}`。
 */
export interface IssueBlocker {
  issue_id: string;
  identifier: string;
  title: string;
  status: string;
}

export interface IssueUnblock {
  owner_type?: 'member' | 'employee';
  owner_id?: string;
  owner_name?: string;
  ask?: string;
  issues?: IssueBlocker[];
}

type T = (key: string, opts?: Record<string, unknown>) => string;

/** 只有内置 blocked 是受阻（自定义状态只继承终态语义，见 statuses.effective_status） */
export const isBlocked = (status: string | null | undefined): boolean => status === 'blocked';

/** 从别的状态改成受阻时才弹「等谁 / 做什么」 */
export const promptsUnblock = (current: string, next: unknown): boolean => isBlocked(next as string) && !isBlocked(current);

/** 「等 张三：提供密码」/「等任务 S-12」；没写明时空串 */
export function unblockText(t: T, u: IssueUnblock | null | undefined): string {
  if (!u) return '';
  if (u.issues?.length) return t('blocked.onIssue', { identifier: u.issues.map((issue) => issue.identifier).join(', ') });
  return t('blocked.onOwner', { name: u.owner_name || t('activity.someone'), ask: u.ask ?? '' });
}

/** 弹窗填的值 → PATCH 的 `unblock`；人或事缺一样就当没填（null） */
export function unblockPayload(
  owner: { type: string | null; id: string | null },
  ask: string,
): { owner_type: string; owner_id: string; ask: string } | null {
  const text = ask.trim();
  if (!owner.id || !text || (owner.type !== 'member' && owner.type !== 'employee')) return null;
  return { owner_type: owner.type, owner_id: owner.id, ask: text };
}
