/**
 * 侧栏置顶任务的右键菜单（参考 Multica #9749）。PinnedNav 第一次右键时才动态加载这个文件，侧栏本身不背上整套任务菜单。
 * 任务详情菜单开了才拉（之后走缓存）；停止运行用执行日志的 useRunActions：二次确认、同一个取消接口。
 */
import { useQuery } from '@tanstack/react-query';

import type { ContextMenuState } from './components/contextMenu';
import { IssueActionsMenu } from './issues/IssueActionsMenu';
import { useRunActions } from './issues/detail/ExecutionLog';
import { teamQueryClient } from './query/client';
import { issueDetailKeys, issueDetailOptions } from './query/issueDetail';

export default function PinIssueMenu({ issueId, ctx }: { issueId: string; ctx: ContextMenuState }) {
  const detail = useQuery({ ...issueDetailOptions(issueId), enabled: ctx.at !== null }, teamQueryClient);
  const actions = useRunActions(() => void teamQueryClient.invalidateQueries({ queryKey: issueDetailKeys.runs(issueId) }));
  if (!detail.data) return null;
  return <IssueActionsMenu issue={detail.data} ctx={ctx} variant="sidebar" onStopRun={(run) => void actions.stop(run)} />;
}
