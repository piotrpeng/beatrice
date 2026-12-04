import type { TeamEmployeeLite, TeamMember, TeamIssue } from './types';

/**
 * 能不能删任务（照 Multica canDeleteIssue）：空间 owner / admin 删任意任务；成员删自己建的，或自己名下数字员工建的。
 * 只决定删除入口给不给，服务端 `can_delete_issue` 才是准绳。
 */
export function canDeleteIssue(
  issue: Pick<TeamIssue, 'creator_type' | 'creator_id'>,
  me: TeamMember | undefined,
  employees: readonly Pick<TeamEmployeeLite, 'id' | 'owner_id'>[],
): boolean {
  if (!me) return false;
  if (me.role === 'owner' || me.role === 'admin') return true;
  if (issue.creator_type === 'member') return issue.creator_id === me.user_id;
  if (issue.creator_type === 'employee') {
    return employees.some((e) => e.id === issue.creator_id && e.owner_id === me.user_id);
  }
  return false;
}
