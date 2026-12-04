/**
 * 悬停卡片（照 Multica issue-hover-card / link-hover-card）：鼠标在提及或链接上停一会儿弹出，移到卡片上不关。
 *
 * - 任务：编号 · 状态、优先级、完整标题、描述前两行、负责人、项目、截止日期（Multica 还有父任务、子任务进度、PR、创建者，这里不取）
 * - 项目：图标 + 名称、状态、描述前三行、负责人
 * - 目标：状态、标题、描述前两行、负责人、截止日期（判据、额度在目标详情里看）
 * - 数字员工：和员工头像同一张资料卡（employees/EmployeeProfileCard）；成员：和成员头像同一张资料卡（members/MemberBits MemberProfileCard）
 * - 外链（TeamMarkdown 里的 http(s) 链接）：地址 + 复制 / 打开
 *
 * 卡片内容只在打开时才挂载，打开前不发请求。
 */
import { Copy, ExternalLink } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import { toast } from '@/lib/toast';

import { TeamTip } from '../components/TeamTip';
import { useHoverOpen } from '../components/HoverCard';
import { EmployeeProfileCard } from '../employees/EmployeeProfileCard';
import { useIssueCatalog } from '../issues/catalog';
import { isOverdue } from '@/components/ui/date-picker';
import { PriorityIcon, StatusIcon } from '../issues/icons';
import { ActorAvatar } from '../avatar/ActorAvatar';
import { useStatusLabel } from '../issues/pickers';
import { MemberProfileCard } from '../members/MemberBits';
import { catalogProject } from '../projects/model';
import { ProjectIcon } from '../projects/pickers';
import { teamQueryClient } from '../query/client';
import { issueDetailOptions } from '../query/issueDetail';
import { goalDetailOptions, projectDetailOptions } from '../query/pageQueries';
import { GoalStatusIcon } from '../goals/GoalBits';
import { Skeleton } from '../components/LoadStates';

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="whitespace-nowrap text-[var(--text-tertiary)]">{label}</dt>
      <dd className="flex min-w-0 items-center gap-1.5 text-[var(--text-primary)]">{children}</dd>
    </>
  );
}

const plain = (md: string) =>
  md
    .replace(/\[@?([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[#*>`_~|]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

function Missing({ label }: { label: string }) {
  const { t } = useTranslation('teamIssues');
  return (
    <div className="flex flex-col gap-1">
      <span className="font-medium text-[var(--text-secondary)]">{label}</span>
      <span className="text-[var(--text-tertiary)]">{t('hoverCard.notFound')}</span>
    </div>
  );
}

const Loading = () => (
  <Skeleton className="h-10 rounded" aria-busy />
);

function IssueCard({ id, label }: { id: string; label: string }) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const statusLabel = useStatusLabel();
  // 和任务详情页同一份缓存，任务改状态 / 标题的实时事件一到就跟着变
  const q = useQuery(issueDetailOptions(id), teamQueryClient);
  if (q.isPending) return <Loading />;
  const issue = q.data?.id ? q.data : null;
  if (!issue) return <Missing label={label} />;
  const status = catalog.status(issue.status);
  const assignee =
    issue.assignee_type && issue.assignee_id
      ? catalog.actorName(issue.assignee_type, issue.assignee_id)
      : '';
  const project = catalogProject(catalog, issue.project_id);
  const preview = plain(issue.description || '');
  return (
    <div className="flex flex-col gap-2" data-hover-card="issue">
      <div className="flex items-center justify-between gap-3 text-[var(--text-secondary)]">
        <span className="flex min-w-0 items-center gap-1.5">
          <StatusIcon status={status} category={issue.status_category} />
          <span className="shrink-0 font-medium">{issue.identifier}</span>
          <span aria-hidden>·</span>
          <span className="truncate">{statusLabel(status, issue.status)}</span>
        </span>
        {issue.priority && issue.priority !== 'none' && (
          <span className="flex shrink-0 items-center gap-1">
            <PriorityIcon priority={issue.priority} />
            {t(`priority.${issue.priority}`)}
          </span>
        )}
      </div>
      <p className="break-words text-sm font-medium text-[var(--text-primary)]">{issue.title}</p>
      {preview && <p className="line-clamp-2 text-[var(--text-secondary)]">{preview}</p>}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-1.5 border-t border-[var(--border-default)] pt-2">
        <Row label={t('field.assignee')}>
          {assignee ? (
            <>
              <ActorAvatar name={assignee} type={issue.assignee_type} id={issue.assignee_id} />
              <span className="truncate">{assignee}</span>
            </>
          ) : (
            <span className="text-[var(--text-tertiary)]">{t('hoverCard.unassigned')}</span>
          )}
        </Row>
        {project && (
          <Row label={t('field.project')}>
            <ProjectIcon value={project.icon} size={13} />
            <span className="truncate">{project.title}</span>
          </Row>
        )}
        {issue.due_date && (
          <Row label={t('field.dueDate')}>
            <span className={isOverdue(issue.due_date, issue.status_category) ? 'text-[var(--error-fg)]' : undefined}>{issue.due_date}</span>
          </Row>
        )}
      </dl>
    </div>
  );
}

function ProjectCard({ id, label }: { id: string; label: string }) {
  const { t } = useTranslation('teamIssues');
  const { t: tp } = useTranslation('teamProjects');
  const catalog = useIssueCatalog();
  const q = useQuery(projectDetailOptions(catalog.spaceId, id), teamQueryClient);
  if (q.isPending) return <Loading />;
  const project = q.data?.id ? q.data : null;
  if (!project) return <Missing label={label} />;
  const lead =
    project.lead_type && project.lead_id
      ? catalog.actorName(project.lead_type, project.lead_id)
      : '';
  const preview = plain(project.description || '');
  return (
    <div className="flex flex-col gap-2" data-hover-card="project">
      <div className="flex min-w-0 items-center gap-1.5">
        <ProjectIcon value={project.icon} size={14} />
        <span className="truncate text-sm font-medium text-[var(--text-primary)]">
          {project.title}
        </span>
        <span className="ml-auto shrink-0 text-[var(--text-secondary)]">
          {tp(`status.${project.status}`)}
        </span>
      </div>
      {preview && <p className="line-clamp-3 text-[var(--text-secondary)]">{preview}</p>}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-1.5 border-t border-[var(--border-default)] pt-2">
        <Row label={t('hoverCard.lead')}>
          {lead ? (
            <>
              <ActorAvatar name={lead} type={project.lead_type} id={project.lead_id} />
              <span className="truncate">{lead}</span>
            </>
          ) : (
            <span className="text-[var(--text-tertiary)]">{t('hoverCard.unassigned')}</span>
          )}
        </Row>
        <Row label={t('hoverCard.issues')}>
          {t('hoverCard.issueProgress', { done: project.done_count, total: project.issue_count - project.cancelled_count })}
        </Row>
      </dl>
    </div>
  );
}

function GoalCard({ id, label }: { id: string; label: string }) {
  const { t } = useTranslation('teamGoals');
  const catalog = useIssueCatalog();
  const q = useQuery(goalDetailOptions(catalog.spaceId, id), teamQueryClient);
  if (q.isPending) return <Loading />;
  const goal = q.data?.id ? q.data : null;
  if (!goal) return <Missing label={label} />;
  const owner = catalog.actorName(goal.owner_type, goal.owner_id);
  const preview = plain(goal.description || '');
  return (
    <div className="flex flex-col gap-2" data-hover-card="goal">
      <span className="flex min-w-0 items-center gap-1.5 text-[var(--text-secondary)]">
        <GoalStatusIcon status={goal.status} />
        <span className="truncate">{t(`status.${goal.status}`)}</span>
      </span>
      <p className="break-words text-sm font-medium text-[var(--text-primary)]">{goal.title}</p>
      {preview && <p className="line-clamp-2 text-[var(--text-secondary)]">{preview}</p>}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-1.5 border-t border-[var(--border-default)] pt-2">
        <Row label={t('field.owner')}>
          <ActorAvatar name={owner} type={goal.owner_type} id={goal.owner_id} />
          <span className="truncate">{owner}</span>
        </Row>
        {goal.due_date && <Row label={t('field.dueDate')}>{goal.due_date}</Row>}
      </dl>
    </div>
  );
}

/** 有悬停卡片的提及种类；其余（小队、自动化、@all）只是 chip */
export function mentionCard(kind: string, id: string, label: string): ReactNode | null {
  switch (kind) {
    case 'issue':
      return <IssueCard id={id} label={label} />;
    case 'project':
      return <ProjectCard id={id} label={label} />;
    case 'goal':
      return <GoalCard id={id} label={label} />;
    case 'employee':
      return <EmployeeProfileCard employeeId={id} />;
    case 'member':
      return <MemberProfileCard userId={id} />;
    default:
      return null;
  }
}

/**
 * 容器里 http(s) 外链的悬停卡片（照 Multica useLinkHover）：在容器上监听 mouseover，不改 Markdown 渲染。
 * 提及 chip 不是 <a>，不会弹。
 */
export function useLinkHoverCard(container: RefObject<HTMLElement | null>): ReactNode {
  const { t } = useTranslation('teamIssues');
  const hover = useHoverOpen();
  const [link, setLink] = useState<{ href: string; rect: DOMRect } | null>(null);
  useEffect(() => {
    const el = container.current;
    if (!el) return;
    const over = (e: MouseEvent) => {
      const a = (e.target as HTMLElement).closest?.('a');
      const href = a?.getAttribute('href') ?? '';
      if (!a || !/^https?:\/\//i.test(href)) return;
      setLink({ href, rect: a.getBoundingClientRect() });
      hover.schedule(true);
    };
    const out = (e: MouseEvent) => {
      if ((e.target as HTMLElement).closest?.('a')) hover.schedule(false);
    };
    el.addEventListener('mouseover', over);
    el.addEventListener('mouseout', out);
    return () => {
      el.removeEventListener('mouseover', over);
      el.removeEventListener('mouseout', out);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [container]);
  if (!link) return null;
  const { href, rect } = link;
  return (
    <Popover open={hover.open} onOpenChange={hover.setOpen}>
      {createPortal(
        <PopoverAnchor asChild>
          <span
            aria-hidden
            style={{
              position: 'fixed',
              left: rect.left,
              top: rect.top,
              width: rect.width,
              height: rect.height,
              pointerEvents: 'none',
            }}
          />
        </PopoverAnchor>,
        document.body,
      )}
      <PopoverContent
        align="start"
        role="dialog"
        aria-label={t('hoverCard.link')}
        className="z-[10001] flex w-auto max-w-[min(28rem,calc(100vw-1rem))] items-center gap-1 p-1 pl-2.5 text-xs"
        onOpenAutoFocus={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => e.preventDefault()}
        onMouseEnter={hover.keep}
        onMouseLeave={() => hover.schedule(false)}
        data-hover-card="link"
      >
        <span className="min-w-0 truncate text-[var(--text-secondary)]" title={href}>
          {href}
        </span>
        <TeamTip text={t('hoverCard.copyLink')}>
          <button
            type="button"
            aria-label={t('hoverCard.copyLink')}
            className="shrink-0 rounded p-1 hover:bg-[var(--surface-hover)]"
            onClick={() =>
              void navigator.clipboard
                ?.writeText(href)
                .then(() => toast.success(t('hoverCard.linkCopied')))
                .catch(() => {})
            }
          >
            <Copy className="h-3.5 w-3.5" />
          </button>
        </TeamTip>
        <TeamTip text={t('hoverCard.openLink')}>
          <button
            type="button"
            aria-label={t('hoverCard.openLink')}
            className="shrink-0 rounded p-1 hover:bg-[var(--surface-hover)]"
            onClick={() => void window.electronAPI?.openExternal(href)}
          >
            <ExternalLink className="h-3.5 w-3.5" />
          </button>
        </TeamTip>
      </PopoverContent>
    </Popover>
  );
}
