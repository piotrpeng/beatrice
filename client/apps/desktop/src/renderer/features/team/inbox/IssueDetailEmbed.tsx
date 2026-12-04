/**
 * 在收件箱右侧嵌任务 / 目标详情：直接渲染详情页组件，用嵌套路由把 id 作为路由参数交给它；
 * 详情页头部右侧多一个「在任务页打开」/「在目标页打开」。
 * - `returnTo`：能恢复当前选中的收件箱地址。打开详情页前先把它换进历史，详情页面包屑前的「收件箱」和后退都回到这里。
 * - `onBack`：窄窗口只显示详情时给，面包屑前出「收件箱」返回列表。
 * - `commentId` / `runId`：通知所指的时间线条目，任务详情打开后滚过去高亮。
 */
import { ExternalLink } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Route, Routes, useLocation, useNavigate } from 'react-router-dom';

import { teamPath, useTeamSpaceId } from '../nav';
import type { IssueOpeningSummary } from '../issues/detail/IssueDetailSkeleton';
import { GoalDetailPage } from '../pages/GoalDetailPage';
import { IssueDetailPage } from '../pages/IssueDetailPage';

interface EmbedProps {
  returnTo: string;
  onBack?: () => void;
}

interface IssueEmbedActions {
  summary?: IssueOpeningSummary;
  commentId?: string;
  runId?: string;
  landingAttempt?: number;
  /** 任务详情头部「标记为已完成 / 归档」处理完后调：归档这条通知 */
  onDone?: () => void;
  onDeleted?: () => void;
  extraActions?: ReactNode;
}

function DetailEmbed({ kind, id, returnTo, onBack, onDone, onDeleted, commentId, runId, landingAttempt, extraActions, summary }: EmbedProps & IssueEmbedActions & { kind: 'issue' | 'goal'; id: string }) {
  const { t } = useTranslation('teamInbox');
  const navigate = useNavigate();
  const spaceId = useTeamSpaceId();
  const { pathname } = useLocation();
  const base = pathname.replace(/\/+$/, '');
  const open = (
    <button
      type="button"
      onClick={() => {
        navigate(returnTo, { replace: true });
        navigate(teamPath(spaceId, `${kind}s/${encodeURIComponent(id)}`), { state: { from: returnTo, issueSummary: summary } });
      }}
      className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-12 text-muted-foreground hover:bg-sidebar-item-hover hover:text-foreground"
    >
      <ExternalLink size={13} />
      {t(kind === 'issue' ? 'detail.open_issue' : 'detail.open_goal')}
    </button>
  );
  const back = onBack && { label: t('page.title'), onClick: onBack };
  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <Routes location={`${base}/${encodeURIComponent(id)}`}>
        {kind === 'issue' ? (
          <Route path=":issueId" element={<IssueDetailPage summary={summary} extraActions={<>{extraActions}{open}</>} onDone={onDone}
            onDeleted={onDeleted} back={back} highlightCommentId={commentId} highlightRunId={runId}
            landingAttempt={landingAttempt} readsInbox={false} />} />
        ) : (
          <Route path=":goalId" element={<GoalDetailPage extraActions={open} back={back} />} />
        )}
      </Routes>
    </div>
  );
}

export function IssueDetailEmbed({ issueId, ...rest }: EmbedProps & IssueEmbedActions & { issueId: string }) {
  return <DetailEmbed kind="issue" id={issueId} {...rest} />;
}

export function GoalDetailEmbed({ goalId, ...rest }: EmbedProps & { goalId: string }) {
  return <DetailEmbed kind="goal" id={goalId} {...rest} />;
}
