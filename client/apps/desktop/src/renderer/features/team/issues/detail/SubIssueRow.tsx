/**
 * 子任务行（照 Multica SubIssueRow）：状态、负责人在行上直接改，左边优先级图标悬停时换成勾选框（批量操作用）。
 * 标题区是一个按钮，打开这条子任务；状态 / 负责人下拉和勾选框是它的兄弟节点，点它们不会跳转。
 * 右键是和列表行同一份任务菜单。改状态 / 负责人走 useIssueWriter，派给数字员工时照常问「确认指派 / 暂不开始」。
 */
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

import { useContextMenu } from '../../components/contextMenu';
import { ProgressRing } from '../../issue-views/display';
import { useIssueCatalog } from '../catalog';
import type { WorkingEmployee } from '../useIssues';
import { isOverdue } from '@/components/ui/date-picker';
import { IssueActionsMenu } from '../IssueActionsMenu';
import { PriorityIcon, StatusIcon } from '../icons';
import { CardDate, CustomProps, SELECTED, WorkingBadge, type CardDisplay } from '../IssueViews';
import { ActorAvatar } from '../../avatar/ActorAvatar';
import { AssigneePicker, LabelChips, StatusPicker, type HandoffChoice } from '../pickers';
import type { ActorType, TeamIssue } from '../types';

export function SubIssueRow({
  issue,
  display,
  working,
  selected,
  onSelect,
  onOpen,
  onEdit,
}: {
  issue: TeamIssue;
  display: CardDisplay;
  /** 正在跑这条子任务的数字员工 */
  working?: WorkingEmployee[];
  selected: boolean;
  onSelect: (on: boolean) => void;
  onOpen: (issue: TeamIssue) => void;
  onEdit: (issue: TeamIssue, patch: Record<string, unknown>, handoff?: HandoffChoice) => void;
}) {
  const { t } = useTranslation('teamIssueViews');
  const catalog = useIssueCatalog();
  const ctx = useContextMenu();
  const card = display.card;
  const finished = issue.status_category === 'done' || issue.status_category === 'closed';
  const assignee = issue.assignee_type ? catalog.actorName(issue.assignee_type, issue.assignee_id) : '';
  return (
    <div
      role="listitem"
      data-issue-id={issue.id}
      data-selected={selected || undefined}
      onContextMenu={ctx.onContextMenu}
      className={cn(
        'group flex h-9 items-center gap-2 px-3 text-sm transition-colors',
        selected ? SELECTED : 'hover:bg-[var(--surface-hover)]',
      )}
    >
      {/* 优先级 ⇄ 勾选框：悬停 / 聚焦 / 已选中时让位给勾选框（用透明度换，勾选框仍可用键盘 Tab 到） */}
      <div className="relative flex h-4 w-4 shrink-0 items-center justify-center">
        {card.priority && (
          <span
            data-testid="sub-row-priority"
            className={cn('flex transition-opacity', selected ? 'opacity-0' : 'group-focus-within:opacity-0 group-hover:opacity-0')}
          >
            <PriorityIcon priority={issue.priority} />
          </span>
        )}
        <input
          type="checkbox"
          checked={selected}
          onChange={(e) => onSelect(e.target.checked)}
          aria-label={t('selectIssue', { id: issue.identifier })}
          className={cn(
            'absolute inset-0 cursor-pointer transition-opacity',
            selected ? 'opacity-100' : 'opacity-0 focus-visible:opacity-100 group-hover:opacity-100',
          )}
        />
      </div>
      <StatusPicker
        value={issue.status}
        projectId={issue.project_id}
        issue={{ id: issue.id, identifier: issue.identifier }}
        onChange={(status, handoff) => onEdit(issue, { status }, handoff)}
        trigger={
          <button type="button" className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md hover:bg-[var(--surface-hover)]">
            <StatusIcon status={catalog.status(issue.status)} category={issue.status_category} />
          </button>
        }
      />
      <button type="button" data-issue-open className="flex h-full min-w-0 flex-1 items-center gap-2 overflow-hidden text-left" onClick={() => onOpen(issue)}>
        <span className="w-16 shrink-0 truncate text-xs text-[var(--text-tertiary)]">{issue.identifier}</span>
        <WorkingBadge employees={working} />
        <span className={cn('min-w-0 flex-1 truncate', finished && 'text-[var(--text-tertiary)]')} title={issue.title}>
          {issue.title}
        </span>
        {card.labels && issue.labels.length > 0 && (
          <span className="hidden max-w-[220px] min-[1100px]:flex">
            <LabelChips labels={issue.labels} max={2} />
          </span>
        )}
        <span className="hidden items-center gap-2 min-[1100px]:flex">
          <CustomProps issue={issue} display={display} />
        </span>
        {card.childProgress && !!issue.child_progress?.total && (
          <span
            className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--surface-hover)] px-1.5 py-0.5 text-xs tabular-nums text-[var(--text-tertiary)]"
            title={`${issue.child_progress.done}/${issue.child_progress.total}`}
          >
            <ProgressRing done={issue.child_progress.done} total={issue.child_progress.total} size={11} />
            {issue.child_progress.done}/{issue.child_progress.total}
          </span>
        )}
      </button>
      {card.dueDate && (
        <span className="flex w-[88px] shrink-0 justify-end">
          {issue.due_date ? (
            <CardDate
              value={issue.due_date}
              overdue={isOverdue(issue.due_date, issue.status_category)}
              label={t('card.dueDate')}
              onChange={(due_date) => onEdit(issue, { due_date })}
            />
          ) : null}
        </span>
      )}
      {card.assignee && (
        <AssigneePicker
          type={issue.assignee_type}
          id={issue.assignee_id}
          onChange={(type: ActorType | null, id: string | null) => onEdit(issue, { assignee_type: type, assignee_id: id })}
          trigger={
            <button type="button" className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full" title={assignee || undefined}>
              {issue.assignee_type ? (
                <ActorAvatar name={assignee} type={issue.assignee_type} id={issue.assignee_id} hoverCard size="sm" />
              ) : (
                <span aria-hidden className="h-5 w-5 rounded-full border border-dashed border-[var(--text-tertiary)] opacity-60" />
              )}
            </button>
          }
        />
      )}
      <IssueActionsMenu issue={issue} ctx={ctx} />
    </div>
  );
}
