/**
 * 小队详情·成员页签（照 Multica SquadMembersTab）：标题行右侧「新建数字员工」「添加成员」；每个成员一张卡片：
 * 第一行名字（数字员工点了进员工详情）、类型、队长徽标、状态点，第二行角色（能管理的人点了就地改，没填时是淡色「添加角色」），
 * 第三行在办任务（状态图标 + 编号 + 标题，整行点了进任务）/ 最近活跃。
 * 查看数字员工、设为队长、移出小队：统一收进行内「⋯」菜单和右键菜单。
 */
import { Crown, MoreHorizontal, Plus, UserPlus } from 'lucide-react';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { formatRelative } from '@/hooks/useRelativeTime';
import { cn } from '@/lib/utils';

import { STATE } from '../stateColors';
import { TeamTip } from '../components/TeamTip';
import { useContextMenu } from '../components/contextMenu';
import { useIssueCatalog } from '../issues/catalog';
import { StatusIcon } from '../issues/icons';
import { ActorAvatar } from '../avatar/ActorAvatar';
import { revealBottom } from '../components/scrollFollow';
import { teamPath } from '../nav';
import type { SpaceMember } from '../spaces/useSpace';
import { AddSquadMemberDialog } from './AddSquadMemberDialog';
import type { Squad, SquadMember, SquadMemberStatus, SquadMemberType, TeamEmployeeLite } from './squadData';

/** 成员状态点按状态六色表：工作中橙，空闲、已归档灰 */
const STATUS_DOT: Record<string, string> = {
  working: STATE.orange.dot,
  idle: STATE.gray.dot,
  archived: STATE.gray.dot,
};

function RoleEditor({ role, editable, label, onSave }: {
  role: string;
  editable: boolean;
  label: string;
  onSave: (role: string) => void;
}) {
  const { t } = useTranslation('teamSquads');
  const [draft, setDraft] = useState<string | null>(null);
  if (!editable) return role ? <div className="mt-0.5 min-w-0 break-words text-12 text-[var(--text-secondary)]">{role}</div> : null;
  if (draft === null) {
    return (
      <button type="button" aria-label={label} onClick={() => setDraft(role)}
        className={cn('mt-0.5 block min-w-0 max-w-full break-words text-left text-12 transition-colors',
          role ? 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            : 'text-[var(--text-tertiary)] hover:text-[var(--text-secondary)] hover:underline')}>
        {role || t('members.roleEmpty')}
      </button>
    );
  }
  const commit = () => {
    if (draft.trim() !== role) onSave(draft.trim());
    setDraft(null);
  };
  return (
    <Input size="sm" autoFocus value={draft} onChange={setDraft} maxLength={256} ariaLabel={label}
      className="mt-1 max-w-sm" placeholder={t('members.rolePlaceholder')} onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) commit();
        if (e.key === 'Escape') setDraft(null);
      }} />
  );
}

export function SquadMembersTab({
  squad,
  members,
  statuses,
  canManage,
  spaceMembers,
  employees,
  onAdd,
  onRemove,
  onRole,
  onMakeLeader,
}: {
  squad: Squad;
  members: SquadMember[];
  statuses: SquadMemberStatus[];
  canManage: boolean;
  spaceMembers: SpaceMember[];
  /** 添加成员时可选的数字员工（已按权限过滤） */
  employees: TeamEmployeeLite[];
  onAdd: (type: SquadMemberType, id: string, role: string) => Promise<boolean>;
  onRemove: (member: SquadMember) => void;
  onRole: (member: SquadMember, role: string) => void;
  onMakeLeader: (member: SquadMember) => void;
}) {
  const { t } = useTranslation('teamSquads');
  const common = useTranslation().t;
  const navigate = useNavigate();
  const catalog = useIssueCatalog();
  const [adding, setAdding] = useState(false);
  const list = useRef<HTMLUListElement>(null);
  // 成员卡片上右键弹「…」那份菜单，记住右键的是哪位
  const ctx = useContextMenu();
  const [menuKey, setMenuKey] = useState('');
  const statusOf = new Map(statuses.map((s) => [`${s.member_type}:${s.member_id}`, s]));

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-medium text-[var(--text-primary)]">{t('members.title')}</h2>
          <p className="text-12 text-[var(--text-secondary)]">{t('members.count', { count: members.length })}</p>
        </div>
        {canManage && (
          <>
            <Button size="sm" variant="secondary" compact onClick={() => navigate(`${teamPath(squad.space_id, 'employees')}?new=1&squad=${encodeURIComponent(squad.id)}`)}>
              <Plus size={14} />
              {t('members.createEmployee')}
            </Button>
            <Button size="sm" variant="secondary" compact onClick={() => setAdding(true)}>
              <UserPlus size={14} />
              {t('members.add')}
            </Button>
          </>
        )}
      </div>
      <ul ref={list} className="flex flex-col gap-2">
        {members.map((m) => {
          const isEmployee = m.member_type === 'employee';
          const isLeader = isEmployee && m.member_id === squad.leader_id;
          const st = statusOf.get(`${m.member_type}:${m.member_id}`);
          const issue = st?.active_issues[0];
          const extra = (st?.active_issues.length ?? 0) - 1;
          const lastActive = st?.last_active_at && st.status !== 'working' ? Date.parse(st.last_active_at) : NaN;
          const canLead = canManage && isEmployee && !isLeader && st?.status !== 'archived';
          const canRemove = canManage && !isLeader;
          const employeePath = teamPath(squad.space_id, `employees/${m.member_id}`);
          const key = `${m.member_type}:${m.member_id}`;
          const hasMenu = isEmployee || canRemove;
          const items = (
            <>
              {isEmployee && (
                <DropdownMenuItem onSelect={() => navigate(employeePath)}>{t('members.viewEmployee')}</DropdownMenuItem>
              )}
              {canLead && <DropdownMenuItem onSelect={() => onMakeLeader(m)}>{t('members.makeLeader')}</DropdownMenuItem>}
              {canRemove && (
                <DropdownMenuItem className="text-[var(--error-fg)]" onSelect={() => onRemove(m)}>
                  {t('members.remove')}
                </DropdownMenuItem>
              )}
            </>
          );
          return (
            <li key={key} aria-label={m.name}
              onContextMenu={hasMenu ? (e) => {
                setMenuKey(key);
                ctx.onContextMenu(e);
              } : undefined}
              className="group flex items-start gap-3 rounded-lg border border-[var(--settings-theme-card-border)] p-3">
              <ActorAvatar name={m.name} type={m.member_type} id={m.member_id} hoverCard
                size="lg" />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  {isEmployee ? (
                    <button type="button" className="truncate text-13 font-medium text-[var(--text-primary)] hover:underline"
                      onClick={() => navigate(employeePath)}>
                      {m.name}
                    </button>
                  ) : (
                    <span className="truncate text-13 font-medium text-[var(--text-primary)]">{m.name}</span>
                  )}
                  <span className="text-12 text-[var(--text-tertiary)]">{t(`memberType.${m.member_type}`)}</span>
                  {isLeader && (
                    <span className="inline-flex items-center gap-0.5 rounded bg-[var(--warning-bg-soft)] px-1.5 py-px text-11 font-medium text-[var(--warning-fg)]">
                      <Crown size={11} strokeWidth={2} aria-hidden />
                      {t('members.leader')}
                    </span>
                  )}
                  {st?.status && (
                    <span className="flex items-center gap-1 text-12 text-[var(--text-secondary)]">
                      <span className={cn('inline-block size-1.5 rounded-full', STATUS_DOT[st.status])} />
                      {t(`status.${st.status}`)}
                    </span>
                  )}
                </div>
                <RoleEditor role={isLeader && m.role === 'leader' ? '' : m.role} editable={canManage}
                  label={t('members.roleLabel', { name: m.name })} onSave={(role) => onRole(m, role)} />
                {issue && (
                  <div className="mt-1 flex min-w-0 items-center gap-1.5 text-12 text-[var(--text-secondary)]">
                    <button type="button" className="flex min-w-0 items-center gap-1.5 hover:text-[var(--text-primary)] hover:underline"
                      onClick={() => navigate(teamPath(squad.space_id, `issues/${issue.issue_id}`))}>
                      <StatusIcon status={catalog.status(issue.issue_status)} className="h-3 w-3" />
                      <span className="shrink-0">{issue.identifier}</span>
                      <span className="truncate">{issue.title}</span>
                    </button>
                    {extra > 0 && <span className="shrink-0">· {t('members.moreIssues', { count: extra })}</span>}
                  </div>
                )}
                {!Number.isNaN(lastActive) && (
                  <div className="mt-0.5 text-12 text-[var(--text-tertiary)]">
                    {t('members.lastActive', { time: formatRelative(lastActive, Date.now(), common) })}
                  </div>
                )}
              </div>
              {hasMenu && (
                <div className="relative shrink-0">
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <TeamTip text={t('members.menu', { name: m.name })}>
                        <Button size="xs" variant="secondary" tone="quiet" compact aria-label={t('members.menu', { name: m.name })}>
                          <MoreHorizontal size={14} />
                        </Button>
                      </TeamTip>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">{items}</DropdownMenuContent>
                  </DropdownMenu>
                </div>
              )}
              {menuKey === key && ctx.menu(items)}
            </li>
          );
        })}
      </ul>
      <AddSquadMemberDialog
        open={adding}
        onOpenChange={setAdding}
        members={spaceMembers}
        employees={employees}
        existing={new Set(members.map((m) => `${m.member_type}:${m.member_id}`))}
        onAdd={(type, id, role) =>
          onAdd(type, id, role).then((ok) => {
            if (ok) revealBottom(() => list.current, undefined, true);
            return ok;
          })
        }
      />
    </div>
  );
}
