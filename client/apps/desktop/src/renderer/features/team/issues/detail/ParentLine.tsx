/**
 * 子任务标题下的「属于父任务」一行（照 Multica issue-detail）：父任务状态图标 + 编号 + 标题 + 完成进度环，
 * 点一下回父任务。从评论创建的子任务有自己的来源条（SourceContextBadge），不重复画。
 */
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { ProgressRing } from '../../issue-views/display';
import { teamPath, useTeamSpaceId } from '../../nav';
import { teamQueryClient } from '../../query/client';
import { issueChildrenOptions } from '../../query/issueDetail';
import { useIssueCatalog } from '../catalog';
import { StatusIcon } from '../icons';
import type { TeamIssue } from '../types';

/** 父任务的子任务完成数：到达 done / closed 类状态的个数，和子任务区同一口径（读父任务的子任务缓存，兄弟任务变了由实时层失效） */
export function useParentProgress(parentId: string) {
  const { data } = useQuery(issueChildrenOptions(parentId), teamQueryClient);
  return useMemo(
    () => (data ? { done: data.groups.reduce((n, g) => n + g.closed, 0), total: data.groups.reduce((n, g) => n + g.total, 0) } : null),
    [data],
  );
}

export function ParentLine({ parent }: { parent: TeamIssue }) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const progress = useParentProgress(parent.id);
  return (
    <button
      type="button"
      className="group/parent mt-2 flex max-w-full min-w-0 items-center gap-1.5 text-xs text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
      onClick={() => navigate(teamPath(spaceId, `issues/${parent.id}`))}
      data-parent-line
    >
      <span className="shrink-0 font-medium">{t('sourceContext.subIssueOf')}</span>
      <StatusIcon status={catalog.status(parent.status)} className="h-3.5 w-3.5 shrink-0" />
      <span className="shrink-0 tabular-nums">{parent.identifier}</span>
      <span className="truncate">{parent.title}</span>
      {progress && progress.total > 0 && (
        <span
          className="ml-1 inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--surface-hover)] px-1.5 py-0.5 tabular-nums"
          data-parent-progress
        >
          <ProgressRing done={progress.done} total={progress.total} size={11} />
          {progress.done}/{progress.total}
        </span>
      )}
    </button>
  );
}
