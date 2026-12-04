/**
 * 钉钉连接专有的两块（照 Multica settings/components/dingtalk-tab.tsx 的 DingTalkConnectionLabel、DingTalkBotGroups）：
 * 「已连接机器人：名字」，缺 qyapi_chat_manage 权限时给个提示；「近期钉群」列出机器人所在、有人 @ 过它的群，
 * 超过 90 天没活跃的折叠起来，团队空间 owner / admin 能「忘记」某个群。员工详情「集成」和设置「消息渠道」共用。
 */
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { ChevronDown, ChevronRight, Info } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { TeamApiError } from '../api';
import { TeamTip } from '../components/TeamTip';
import { teamQueryClient } from '../query/client';
import { channelGroupsOptions, channelKeys, inactiveChannelGroupsOptions } from '../query/pageQueries';
import { STATE } from '../stateColors';
import {
  channelApi,
  DINGTALK_CHAT_MANAGE_PERMISSION,
  MISSING_CHAT_MANAGE,
  type ChannelGroup,
  type ChannelInstallation,
} from './model';

export function DingTalkConnectionLabel({ inst, showLinkedIdentity, showPermissionHelp }: {
  inst: ChannelInstallation;
  /** 能管的人才看得到关联了哪些 Staff ID */
  showLinkedIdentity: boolean;
  showPermissionHelp: boolean;
}) {
  const { t } = useTranslation('teamChannels');
  const name = inst.bot_name || t('dingtalk.botIdentityUnavailable');
  const linked = showLinkedIdentity && inst.bound_user_ids.length > 0
    ? t('dingtalk.identityLabel', { identity: inst.bound_user_ids.join(', ') })
    : '';
  const permission = (
    <span className="leading-relaxed">
      {t('dingtalk.permissionPrefix')}{' '}
      <code className="rounded-sm bg-[var(--surface-chip)] px-1.5 py-0.5 font-mono text-11" translate="no">
        {DINGTALK_CHAT_MANAGE_PERMISSION}
      </code>{' '}
      {t('dingtalk.permissionSuffix')}
    </span>
  );
  return (
    <span className="inline-flex min-w-0 items-center gap-2 text-12 text-muted-foreground" data-testid="dingtalk-connection-label">
      <span aria-hidden className={cn('inline-block h-1.5 w-1.5 shrink-0 rounded-full', STATE.green.dot)} />
      <span className="inline-flex min-w-0 items-center">
        <span className="shrink-0">{t('dingtalk.botConnected')}</span>
        {linked ? (
          <TeamTip text={linked}>
            <button type="button" className="ml-1 min-w-0 cursor-help truncate rounded-sm text-left text-[var(--text-primary)]">
              {name}
            </button>
          </TeamTip>
        ) : (
          <span className="ml-1 truncate text-[var(--text-primary)]">{name}</span>
        )}
        {inst.bot_identity_issue === MISSING_CHAT_MANAGE && showPermissionHelp && (
          <TeamTip text={permission} contentClassName="max-w-80 whitespace-normal">
            <button type="button" aria-label={`${t('dingtalk.permissionPrefix')} ${DINGTALK_CHAT_MANAGE_PERMISSION} ${t('dingtalk.permissionSuffix')}`}
              className="-my-1 ml-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:text-[var(--text-primary)]">
              <Info size={14} aria-hidden />
            </button>
          </TeamTip>
        )}
      </span>
    </span>
  );
}

function useTimeAgo() {
  const { i18n } = useTranslation();
  return (value: string) => {
    const format = new Intl.RelativeTimeFormat(i18n.language, { numeric: 'auto' });
    const seconds = Math.round((new Date(value).getTime() - Date.now()) / 1000);
    const abs = Math.abs(seconds);
    if (abs < 60) return format.format(seconds, 'second');
    if (abs < 3600) return format.format(Math.round(seconds / 60), 'minute');
    if (abs < 86400) return format.format(Math.round(seconds / 3600), 'hour');
    if (abs < 86400 * 30) return format.format(Math.round(seconds / 86400), 'day');
    if (abs < 86400 * 365) return format.format(Math.round(seconds / (86400 * 30)), 'month');
    return format.format(Math.round(seconds / (86400 * 365)), 'year');
  };
}

export function DingTalkBotGroups({ spaceId, inst, canForget, showDescription = true }: {
  spaceId: string;
  inst: ChannelInstallation;
  /** 团队空间 owner / admin（Multica：忘记群只有工作区 owner / admin 能做） */
  canForget: boolean;
  showDescription?: boolean;
}) {
  const { t } = useTranslation('teamChannels');
  const { confirm } = useConfirmDialog();
  const timeAgo = useTimeAgo();
  const active = useQuery(channelGroupsOptions(spaceId, inst.id), teamQueryClient);
  const inactiveCount = active.data?.inactive_count ?? 0;
  const [expanded, setExpanded] = useState(false);
  const inactive = useInfiniteQuery(inactiveChannelGroupsOptions(spaceId, inst.id, expanded && inactiveCount > 0), teamQueryClient);
  const groups = active.data?.groups ?? [];

  const forget = async (group: ChannelGroup) => {
    const ok = await confirm({
      title: t('dingtalk.groupForgetTitle'),
      description: t('dingtalk.groupForgetDesc'),
      confirmText: t('dingtalk.groupForgetConfirm'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    try {
      await channelApi.forgetGroup(inst.id, group.conversation_id);
      toast.success(t('dingtalk.groupForgetSuccess'));
    } catch (error) {
      toast.error(error instanceof TeamApiError ? error.message : t('dingtalk.groupForgetFailed'));
    } finally {
      void teamQueryClient.invalidateQueries({ queryKey: channelKeys.groups(spaceId, inst.id) });
    }
  };

  const render = (entries: ChannelGroup[]) => entries.map((group) => (
    <div key={group.conversation_id} className="group space-y-1.5 border-t border-[var(--settings-theme-card-border)] py-2.5"
      data-testid="dingtalk-group-item">
      <div className="flex min-w-0 items-baseline justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-baseline gap-3">
          <p className="min-w-0 truncate text-12 font-medium">{group.title || t('dingtalk.groupUntitled')}</p>
          {canForget && (
            <button type="button" onClick={() => void forget(group)}
              className="pointer-events-none shrink-0 text-11 text-muted-foreground underline-offset-2 opacity-0 transition-opacity hover:text-[var(--text-primary)] hover:underline focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100">
              {t('dingtalk.groupForget')}
            </button>
          )}
        </div>
        <TeamTip text={t('dingtalk.conversationIdLabel')}>
          <code tabIndex={0} translate="no" aria-label={`${t('dingtalk.conversationIdLabel')} ${group.conversation_id}`}
            className="block min-w-0 max-w-[60%] truncate font-mono text-11 text-[var(--text-tertiary)] group-hover:text-muted-foreground">
            {group.conversation_id}
          </code>
        </TeamTip>
      </div>
      {group.last_active_at && (
        <p className="text-11 tabular-nums text-muted-foreground" data-testid="dingtalk-group-activity">
          {t('dingtalk.groupLastActive', { time: timeAgo(group.last_active_at) })}
          <span className="mx-1.5" aria-hidden>·</span>
          {t('dingtalk.groupMentions', { count: group.mention_count })}
        </p>
      )}
    </div>
  ));

  return (
    <div className="space-y-2 pt-3" data-testid="dingtalk-bot-groups">
      <div className="flex items-center gap-2">
        <h4 className="text-13 font-medium">{t('dingtalk.groupsTitle')}</h4>
        <span className="text-12 text-[var(--text-tertiary)]">{groups.length}</span>
      </div>
      {showDescription && groups.length > 0 && <p className="text-12 leading-5 text-muted-foreground">{t('dingtalk.groupsDescription')}</p>}
      {active.isLoading ? (
        <p className="text-12 text-muted-foreground">{t('dingtalk.groupsLoading')}</p>
      ) : active.isError ? (
        <p className="text-12 text-[var(--error-fg)]">
          {t('dingtalk.groupsError')}{' '}
          <button type="button" className="underline" onClick={() => void active.refetch()}>{t('dingtalk.groupsRetry')}</button>
        </p>
      ) : groups.length === 0 ? (
        <p className="text-12 text-muted-foreground">{inactiveCount > 0 ? t('dingtalk.groupsNoRecent') : t('dingtalk.groupsEmpty')}</p>
      ) : (
        <div>{render(groups)}</div>
      )}
      {!active.isLoading && !active.isError && inactiveCount > 0 && (
        <div className="pt-1">
          <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
            className="inline-flex items-center gap-1 text-12 text-muted-foreground hover:text-[var(--text-primary)]">
            {expanded ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
            {t('dingtalk.groupsInactive', { count: inactiveCount })}
          </button>
          {expanded && (
            <div className="mt-1">
              {inactive.isLoading ? (
                <p className="text-12 text-muted-foreground">{t('dingtalk.groupsLoading')}</p>
              ) : inactive.isError ? (
                <button type="button" className="text-12 underline" onClick={() => void inactive.refetch()}>{t('dingtalk.groupsRetry')}</button>
              ) : (
                <>
                  {render(inactive.data?.pages.flatMap((page) => page.groups) ?? [])}
                  {inactive.hasNextPage && (
                    <button type="button" disabled={inactive.isFetchingNextPage} onClick={() => void inactive.fetchNextPage()}
                      className="mt-1 text-12 text-muted-foreground hover:text-[var(--text-primary)]">
                      {inactive.isFetchingNextPage ? t('dingtalk.groupsLoading') : t('dingtalk.groupsLoadMore')}
                    </button>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
