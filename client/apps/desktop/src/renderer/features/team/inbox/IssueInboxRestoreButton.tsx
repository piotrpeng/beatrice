/**
 * 任务页头部「恢复到收件箱」（照 Multica #9653 IssueInboxRestoreButton）：从搜索、链接打开的任务，
 * 这条任务在收件箱里的通知已归档时出现，点了取消归档。收件箱里打开的任务由收件箱自己管归档 / 恢复，不挂这个。
 */
import { focusManager, useQuery } from '@tanstack/react-query';
import { ArchiveRestore } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { toast } from '@/lib/toast';

import { decodeTeamError, teamApi } from '../api';
import { TeamTip } from '../components/TeamTip';
import { teamQueryClient } from '../query/client';
import { inboxListKeys } from '../query/queries';
import type { ArchivedPage } from './useInboxList';

export function IssueInboxRestoreButton({ spaceId, issueId }: { spaceId: string; issueId: string }) {
  const { t } = useTranslation('teamIssues');
  // 每个收件箱事件都会让它重取（realtime 整个前缀失效），窗口不在前台时不查
  const { data } = useQuery(
    {
      queryKey: inboxListKeys.group(spaceId, issueId),
      queryFn: () =>
        teamApi.get<ArchivedPage>(`/team/v1/spaces/${encodeURIComponent(spaceId)}/inbox/archived/page?group_id=${encodeURIComponent(issueId)}`),
      enabled: () => focusManager.isFocused(),
      refetchOnWindowFocus: true,
    },
    teamQueryClient,
  );
  const item = data?.items?.find((i) => i.archived);
  if (!item) return null;
  const restore = async () => {
    try {
      await teamApi.post(`/team/v1/inbox/${item.id}/unarchive`);
      toast.success(t('detail.restoredToInbox'));
    } catch (e) {
      toast.error(decodeTeamError(e).message);
    } finally {
      void teamQueryClient.invalidateQueries({ queryKey: inboxListKeys.all(spaceId) });
    }
  };
  return (
    <TeamTip text={t('detail.restoreToInbox')}>
      <button
        type="button"
        aria-label={t('detail.restoreToInbox')}
        data-inbox-restore
        className="rounded-md p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
        onClick={() => void restore()}
      >
        <ArchiveRestore className="h-4 w-4" />
      </button>
    </TeamTip>
  );
}
