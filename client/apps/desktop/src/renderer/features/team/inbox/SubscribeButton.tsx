/**
 * 任务详情「动态」标题右边的订阅控件（照 Multica issue-detail 订阅区）：订阅 / 取消订阅（有子任务时可选「连同子任务」），
 * 订阅者头像组，点开可勾选成员与数字员工的订阅。订阅者列表没取到之前不显示按钮，免得点出反效果。
 *
 * 头像和任务详情其他地方同一个 ActorAvatar（数字员工用员工头像）。
 *
 *   <SubscribeButton issueId={issue.id} />
 */
import { Bell, BellOff, Users } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { AvatarStack } from '@/components/avatar/AvatarStack';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { toast } from '@/lib/toast';

import { teamApi } from '../api';
import { actorOption } from '../components/ActorField';
import { OptionsPicker } from '../issues/pickers';
import { teamSettingsPath, useTeamSpaceId } from '../nav';
import { teamQueryClient } from '../query/client';
import { issueChildrenOptions, issueDetailKeys, issueSubscribersOptions } from '../query/issueDetail';
import { employeeListOptions } from '../query/queries';
import { useSpace } from '../spaces/useSpace';
import { ActorAvatar } from '../avatar/ActorAvatar';

export interface IssueSubscriber {
  issue_id: string;
  user_id: string;
  user_type: 'member' | 'employee';
  name: string;
  reason: string;
  delivery?: 'all' | 'key_updates' | 'delegated';
  created_at: string;
}

interface EmployeeLite {
  id: string;
  name: string;
  archived_at?: string | null;
}

const ACTION_CLASS =
  'flex h-6 items-center rounded-md border border-[var(--border-default)] px-2 text-12 text-muted-foreground transition-colors hover:bg-sidebar-item-hover hover:text-foreground disabled:opacity-50 max-[900px]:px-1.5';

/** 窗口窄于 900 时收成图标 */
function ActionLabel({ text, subscribed }: { text: string; subscribed: boolean }) {
  const Icon = subscribed ? BellOff : Bell;
  return (
    <>
      <span className="max-[900px]:hidden">{text}</span>
      <Icon size={13} className="hidden max-[900px]:block" aria-hidden />
    </>
  );
}

export function SubscribeButton({ issueId }: { issueId: string }) {
  const { t } = useTranslation('teamInbox');
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const { members, myId } = useSpace(spaceId);
  const subsQ = useQuery(issueSubscribersOptions(issueId), teamQueryClient);
  const childrenQ = useQuery(issueChildrenOptions(issueId), teamQueryClient);
  const employeesQ = useQuery(employeeListOptions(spaceId), teamQueryClient);
  // 取回来之前不显示按钮（免得点出反效果）；取失败同样保持 null
  const subscribers: IssueSubscriber[] | null = subsQ.data ?? null;
  const setSubscribers = (next: IssueSubscriber[] | null) =>
    teamQueryClient.setQueryData<IssueSubscriber[]>(issueDetailKeys.subscribers(issueId), next ?? undefined);
  const hasChildren: boolean | null = childrenQ.data ? childrenQ.data.issues.length > 0 : null;
  const employees = useMemo<EmployeeLite[]>(() => (employeesQ.data ?? []).filter((e) => !e.archived_at), [employeesQ.data]);
  const issuePath = `/team/v1/issues/${encodeURIComponent(issueId)}`;
  const refresh = () => void teamQueryClient.invalidateQueries({ queryKey: issueDetailKeys.subscribers(issueId) });

  const mySubscription = myId ? subscribers?.find((subscriber) => subscriber.user_id === myId) : undefined;
  const isSubscribed = !!mySubscription;
  const subscribedViaProject = mySubscription?.reason === 'project';

  /** 照 Multica useToggleIssueSubscriber：先把订阅者列表改成点完的样子，失败退回并 toast，结束都重取对账 */
  const call = async (action: 'subscribe' | 'unsubscribe' | 'unsubscribe/subtree', userId?: string) => {
    const who = userId ?? myId;
    const before = subscribers;
    if (who && before) {
      const bot = employees.find((e) => e.id === who);
      const human = members.find((m) => m.user_id === who);
      setSubscribers(
        action !== 'subscribe'
          ? before.filter((s) => s.user_id !== who)
          : before.some((s) => s.user_id === who)
            ? before.map((s) => s.user_id === who ? { ...s, reason: 'manual', ...(s.user_type === 'member' && { delivery: 'all' }) } : s)
            : [
                ...before,
                {
                  issue_id: issueId,
                  user_id: who,
                  user_type: bot ? 'employee' : 'member',
                  name: bot?.name ?? (human?.display_name || human?.username) ?? '',
                  reason: 'manual',
                  ...(bot ? {} : { delivery: 'all' }),
                  created_at: new Date().toISOString(),
                },
              ],
      );
    }
    try {
      await teamApi.post(`${issuePath}/${action}`, userId ? { user_id: userId } : {});
      if (action === 'unsubscribe/subtree') toast.success(t('subscribe.unsubscribe_subtree_succeeded'));
    } catch {
      setSubscribers(before);
      toast.error(t('subscribe.failed'));
    } finally {
      refresh();
    }
  };

  const options = [
    ...members.filter((m) => m.kind !== 'ai').map((m) => actorOption('member', m.user_id, m.display_name || m.username, m.user_id, {
      group: t('subscribe.members_group'),
      disabled: subscribers === null,
    })),
    ...employees.map((e) => actorOption('employee', e.id, e.name, e.id, {
      group: t('subscribe.employees_group'),
      disabled: subscribers === null,
    })),
  ];

  return (
    <div className="flex items-center gap-2">
      {subscribers !== null &&
        (!isSubscribed || hasChildren === false ? (
          <button
            type="button"
            className={ACTION_CLASS}
            disabled={!myId}
            aria-label={isSubscribed ? t('subscribe.unsubscribe') : t('subscribe.subscribe')}
            title={subscribedViaProject ? t('subscribe.projectUnsubscribeHint') : isSubscribed ? t('subscribe.unsubscribe') : t('subscribe.subscribe')}
            onClick={() => void call(isSubscribed ? 'unsubscribe' : 'subscribe')}
          >
            <ActionLabel
              text={subscribedViaProject ? t('subscribe.viaProject') : isSubscribed ? t('subscribe.unsubscribe') : t('subscribe.subscribe')}
              subscribed={isSubscribed}
            />
          </button>
        ) : (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className={ACTION_CLASS}
                disabled={!myId}
                aria-label={t('subscribe.unsubscribe')}
                title={t('subscribe.unsubscribe')}
              >
                <ActionLabel text={t(subscribedViaProject ? 'subscribe.viaProject' : 'subscribe.unsubscribe')} subscribed />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {subscribedViaProject && <p className="max-w-56 px-2 py-1 text-xs text-muted-foreground">{t('subscribe.projectUnsubscribeHint')}</p>}
              <DropdownMenuItem onSelect={() => void call('unsubscribe')}>{t('subscribe.unsubscribe_this')}</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void call('unsubscribe/subtree')}>
                {t('subscribe.unsubscribe_subtree')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ))}
      {mySubscription?.delivery === 'key_updates' && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-11 text-muted-foreground">
              {t('subscribe.key_updates')}
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="max-w-[min(17rem,90vw)]">
            <p className="px-2 py-1.5 text-12 text-muted-foreground">{t('subscribe.key_updates_hint')}</p>
            <DropdownMenuItem onSelect={() => void call('subscribe')}>{t('subscribe.follow_all')}</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => navigate(teamSettingsPath(spaceId, 'notifications'))}>
              {t('subscribe.change_default')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <OptionsPicker
        multiple
        ariaLabel={t('subscribe.subscribers')}
        searchPlaceholder={t('subscribe.add_placeholder')}
        align="end"
        options={options}
        selected={subscribers?.map((subscriber) => subscriber.user_id) ?? []}
        onSelect={(id) => void call(subscribers?.some((subscriber) => subscriber.user_id === id) ? 'unsubscribe' : 'subscribe', id)}
        trigger={(
          <button
            type="button"
            aria-label={t('subscribe.subscribers')}
            title={t('subscribe.subscribers')}
            className="flex items-center transition-opacity hover:opacity-80"
          >
            {subscribers && subscribers.length > 0 ? (
              <AvatarStack size="md" more={subscribers.length - 4}>
                {subscribers.slice(0, 4).map((s) => (
                  <ActorAvatar
                    key={s.user_id}
                    type={s.user_type}
                    id={s.user_id}
                    name={s.name}
                    size="md"
                  />
                ))}
              </AvatarStack>
            ) : (
              <span className="flex size-6 items-center justify-center rounded-[5px] border border-dashed border-muted-foreground/40 text-muted-foreground">
                <Users size={12} />
              </span>
            )}
          </button>
        )}
      />
    </div>
  );
}
