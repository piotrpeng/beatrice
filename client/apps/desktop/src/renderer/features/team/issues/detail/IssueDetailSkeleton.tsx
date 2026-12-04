/**
 * 任务详情加载中的骨架（照 Multica IssueDetailSkeleton / TimelineSkeleton）：
 * 数据没回来时按详情的真实版面画灰块（标题 / 描述 / 评论 / 右栏属性），而不是整页空白。
 *
 *   if (!issue) return <TeamPage title=… aside={peek ? undefined : <IssueAsideSkeleton />}><IssueBodySkeleton /></TeamPage>;
 *   {detail.timelineLoaded ? <Timeline … /> : <TimelineSkeleton />}
 */
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

import { Skeleton } from '../../components/LoadStates';
import type { TeamIssue } from '../types';

export type IssueOpeningSummary = Pick<TeamIssue, 'id' | 'space_id' | 'title' | 'status' | 'status_category' | 'status_name'>
  & { viewerId: string | null };

export function issueOpeningSummary(issue: Omit<IssueOpeningSummary, 'viewerId'>, viewerId: string | null): IssueOpeningSummary {
  const { id, space_id, title, status, status_category, status_name } = issue;
  return { id, space_id, title, status, status_category, status_name, viewerId };
}

/** 正文栏：标题条 + 几行描述 + 两条评论 */
export function IssueBodySkeleton({ heading }: { heading?: ReactNode } = {}) {
  const { t } = useTranslation('team');
  return (
    <div role="status" aria-label={t('state.loading')} data-testid="issue-detail-skeleton" className="mx-auto max-w-3xl px-6 py-4">
      {heading ?? <Skeleton className="h-7 w-2/3" />}
      <div className="mt-5 flex flex-col gap-2.5">
        <Skeleton className="h-3.5 w-full" />
        <Skeleton className="h-3.5 w-11/12" />
        <Skeleton className="h-3.5 w-3/4" />
      </div>
      <div className="mt-8">
        <Skeleton className="mb-3 h-4 w-16" />
        <TimelineSkeleton />
      </div>
    </div>
  );
}

/** 评论区：两组「头像 + 名字 + 文字线」 */
export function TimelineSkeleton({ className }: { className?: string }) {
  const { t } = useTranslation('team');
  return (
    <div role="status" aria-label={t('state.loading')} data-testid="timeline-skeleton" className={cn('flex flex-col gap-5', className)}>
      {[0, 1].map((i) => (
        <div key={i} className="flex gap-3">
          <Skeleton className="h-7 w-7 shrink-0 rounded-full" />
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <Skeleton className="h-3.5 w-28" />
            <Skeleton className="h-3.5" style={{ width: `${88 - i * 18}%` }} />
            <Skeleton className="h-3.5" style={{ width: `${62 - i * 14}%` }} />
          </div>
        </div>
      ))}
    </div>
  );
}

/** 右栏属性：一列「标签 + 值」 */
export function IssueAsideSkeleton() {
  return (
    <div aria-hidden className="flex flex-col gap-4 py-4 pl-4">
      {Array.from({ length: 7 }, (_, i) => (
        <div key={i} className="flex items-center gap-3">
          <Skeleton className="h-3.5 w-14 shrink-0" />
          <Skeleton className="h-3.5 flex-1" style={{ maxWidth: `${70 - (i % 3) * 14}%` }} />
        </div>
      ))}
    </div>
  );
}
