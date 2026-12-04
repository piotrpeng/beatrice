import { useAppShortcutDisplay } from '@/hooks/useAppShortcut';
/**
 * 收件箱（照 Multica inbox-page）：左侧通知列表（同一任务合并成一行、演员头像、类型文案、未读点、状态图标、筛选、
 * 右键 / 行菜单），右侧嵌所选任务的详情；目标通知（停滞、待决定、计划待确认等，没有任务）行上写目标标题，右侧嵌目标详情。详情打开即标已读；「标为未读」后即使开着也保持未读。
 * 运行失败的任务行带红色「执行失败」，第二行是归纳后的原因。归档后提示条可「撤销」。
 * 标题栏直接切换收件箱、已延后或已归档。归档视图支持恢复、分页和服务端筛选。实时收 `inbox:*` / `issue:*` / `goal:*` 重取。
 * 窄窗口（页面宽度不够同时放列表、正文和属性栏）选中后只显示详情，面包屑前「收件箱」返回列表。
 * `?issue=<任务 id 或通知 id>`（`&view=archived`）选中那一项：点角落角色时带上；
 * 「在任务页打开」前也把当前选中写进地址，从任务页返回时恢复。
 * 评论类通知打开任务时滚到那条评论并高亮；从评论创建子任务交给数字员工失败时，右侧给「保留上下文重试」。
 */
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  ArrowUpRight,
  ArrowLeft,
  BellOff,
  Check,
  CheckCheck,
  CircleDot,
  Clock3,
  Filter,
  Inbox,
  MoreHorizontal,
  Settings,
} from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso';

import { STATE } from '../stateColors';
import { matchesKeyboardEvent } from '../../../../shared/appShortcuts';
import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { useAuth } from '@/contexts/AuthContext';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { getAppShortcutCombos } from '@/lib/appShortcutStore';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../api';
import { useTeamEvents } from '../events';
import { LoadFailed, Skeleton } from '../components/LoadStates';
import { ShimmerText, TOAST_ACTION_MS, useReportNavigating, useScrollParent } from '../components/motion';
import { useScrollRestore } from '../components/scrollRestore';
import { TeamTip } from '../components/TeamTip';
import { formatResetsAt, parseQuotaResetsAt } from '../employees/quotaError';
import { ActorAvatar } from '../avatar/ActorAvatar';
import { EmptyState } from '../inbox/EmptyState';
import {
  EMPTY_FILTERS,
  EXTRA_INBOX_FILTERS,
  actorKey,
  archiveFilters,
  failureKind,
  filterCount,
  filterItems,
  GOAL_CONTRACT_TYPES,
  goalIdOf,
  groupKey,
  inboxFilterValues,
  localDateKey,
  toggle,
  type InboxFilters,
  type InboxItem,
  type InboxLanding,
  type InboxView,
} from '../inbox/inboxModel';
import { GoalDetailEmbed, IssueDetailEmbed } from '../inbox/IssueDetailEmbed';
import { InboxSnoozeDialog, InboxSnoozeMenu } from '../inbox/InboxSnooze';
import { useActiveIssueIds, type IssueActivity } from '../inbox/useActiveIssueIds';
import { refreshSnoozedInbox, useInboxList, type ArchivedFacets } from '../inbox/useInboxList';
import { useInboxIssuePrefetch, type InboxPrefetchIntent } from '../inbox/useInboxIssuePrefetch';
import { GoalStatusIcon } from '../goals/GoalBits';
import { useIssueCatalog } from '../issues/catalog';
import { CreateIssueDialog, type IssueDraft } from '../issues/CreateIssueDialog';
import { StatusIcon } from '../issues/icons';
import { EMPTY_VIRTUOSO_COMPONENTS, VIRTUOSO_SEED_COUNT, VirtuosoSeed } from '../issues/virtual';
import { matches, useStatusLabel } from '../issues/pickers';
import type { StatusCategory } from '../issues/types';
import { teamSettingsPath, useTeamSpaceId } from '../nav';
import { teamQueryClient } from '../query/client';
import { issueChildrenOptions, issueDetailKeys, issueDetailOptions, issueSubscribersOptions, issueTimelineThreadOptions, type TimelineData } from '../query/issueDetail';
import { goalDetailOptions } from '../query/pageQueries';
import { useListColumnWidth } from '../useListColumnWidth';
import { useTeamShortcut } from '../useTeamShortcut';
import {
  LIST_PANE_HEADER,
  LIST_PANE_HEADER_STYLE,
  LIST_PANE_SCROLL,
  LIST_ROW_AVATAR_SIZE,
  LIST_ROW_AVATAR_SLOT,
  LIST_ROW_BASE,
  LIST_ROW_DOT,
  LIST_ROW_DOT_SLOT,
  LIST_ROW_HOVER_HIDE,
  LIST_ROW_MENU_TRIGGER,
  LIST_ROW_META,
  LIST_ROW_TIME,
  LIST_ROW_TITLE,
  LIST_ROW_TWO_LINE,
  LIST_ROW_ONE_LINE,
  listRowSecondaryColor,
  listRowState,
  listRowTitleWeight,
} from '../components/listRow';

type T = (key: string, opts?: Record<string, unknown>) => string;
/** 状态 key → 状态库里的显示名（和任务详情、我的任务同一个叫法） */
type StatusName = (key: string) => string;

function useStatusName(): StatusName {
  const catalog = useIssueCatalog();
  const label = useStatusLabel();
  return (key) => label(catalog.status(key), key);
}

/** 列表一行的估高（py-2.5 + 两行文字）：Virtuoso 量到真实高度前用它估滚动条长度 */
import type { IssueOpeningSummary } from '../issues/detail/IssueDetailSkeleton';

const INBOX_DENSITY_KEY = 'team.inbox.compact';
const COMPACT_ROW_HEIGHT = 40;
const INBOX_ROW_HEIGHT = 56;

/** 页面比这窄就放不下「列表 360 + 正文 + 属性栏 320」：选中后只显示详情 */
const NARROW_WIDTH = 1000;

/** 列表栏宽度：可拖，记在本机，双击拖柄还原（Multica 是 240~400；我们默认 360 比它宽，上下限同比放宽） */

function priorityLabel(t: T, key: string): string {
  const label = t(`priorities.${key}`);
  return label === `priorities.${key}` ? key : label;
}

function shortDate(value: string, lang: string): string {
  const [y, m, d] = value.split('-').map(Number);
  if (!y || !m || !d) return value;
  return new Date(y, m - 1, d).toLocaleDateString(lang, { month: 'short', day: 'numeric' });
}

/** 列表第二行：这条通知说了什么（照 Multica inbox-detail-label）。 */
/** 失败行的一句人话；Kwork 5 小时额度用完带上几点恢复 */
export function failureLabel(t: T, text: string | undefined, lang = 'en'): string {
  const kind = failureKind(text);
  if (kind !== 'window') return t(`failure.${kind}`);
  const time = formatResetsAt(parseQuotaResetsAt(text), lang);
  return time ? t('failure.window', { time }) : t('failure.window_soon');
}

/** 额度通知（第 25 项）：已用多少、几点恢复 */
function quotaLabel(t: T, item: InboxItem, lang: string): string {
  const d = item.details ?? {};
  const time = formatResetsAt(d.resets_at != null ? String(d.resets_at) : null, lang);
  const pct = d.used_pct !== '' && d.used_pct != null ? Math.floor(Number(d.used_pct)) : null;
  if (item.type === 'quota_exhausted') return time ? t('labels.quota_exhausted', { time }) : t('labels.quota_exhausted_soon');
  if (pct == null) return t('types.quota_warning');
  return time ? t('labels.quota_warning', { pct, time }) : t('labels.quota_warning_soon', { pct });
}

/** 按 id 从团队字典取成员 / 数字员工 / 小队的名字（ADR-0030）；字典里没有就返回空串 */
export type ActorNameOf = (type: string, id: string) => string;

/** 改派通知里新负责人的名字：字典里按 id 取得到就用字典的，取不到才用通知里存的快照 */
function newAssigneeName(d: InboxItem['details'], nameOf?: ActorNameOf): string {
  const fromDict = d.new_assignee_id ? nameOf?.(String(d.new_assignee_type ?? ''), String(d.new_assignee_id)) : '';
  return fromDict || (d.new_assignee_name ? String(d.new_assignee_name) : '');
}

export function detailLabel(t: T, item: InboxItem, statusName: StatusName, lang = 'en', nameOf?: ActorNameOf): string {
  const d = item.details ?? {};
  const to = d.to != null ? String(d.to) : '';
  switch (item.type) {
    case 'snooze_due':
      return typeof d.updates === 'number' && d.updates > 0 ? t('snooze.updatesWhileAway', { count: d.updates }) : t('types.snooze_due');
    case 'status_changed':
      return to ? `${t('labels.set_status_to')} ${statusName(to)}` : t(`types.${item.type}`);
    case 'priority_changed':
      return to ? `${t('labels.set_priority_to')} ${priorityLabel(t, to)}` : t(`types.${item.type}`);
    case 'issue_assigned':
    case 'assignee_changed': {
      const name = newAssigneeName(d, nameOf);
      return name ? t('labels.assigned_to', { name }) : t(`types.${item.type}`);
    }
    case 'unassigned': {
      // 改派给了别人：写新负责人；清空负责人才是「移除了负责人」
      const name = newAssigneeName(d, nameOf);
      return name ? t('labels.reassigned_to', { name }) : t('labels.removed_assignee');
    }
    case 'quota_warning':
    case 'quota_exhausted':
      return quotaLabel(t, item, lang);
    case 'start_date_changed':
      return to ? t('labels.set_start_date_to', { date: shortDate(to, lang) }) : t('labels.removed_start_date');
    case 'due_date_changed':
      return to ? t('labels.set_due_date_to', { date: shortDate(to, lang) }) : t('labels.removed_due_date');
    case 'new_comment':
    case 'mentioned':
      return item.body ? item.body.replace(/\s+/g, ' ').trim() : t(`types.${item.type}`);
    case 'reaction_added':
      return d.emoji
        ? t(d.comment_id ? 'labels.reacted_to_comment' : 'labels.reacted_to_issue', { emoji: String(d.emoji) })
        : t('types.reaction_added');
    case 'goal_paused': {
      const reason = d.reason != null ? String(d.reason) : '';
      return reason ? t(`labels.goal_paused.${reason}`) : t('types.goal_paused');
    }
    case 'unblock_resolved':
      return t('types.unblock_resolved');
    case 'unblock_request':
      return d.ask ? t('labels.unblock_request', { ask: String(d.ask) }) : t('types.unblock_request');
    case 'children_done': {
      // 带上触发时的子任务数：之后再加的子任务不算，免得和任务里的「1/4」对不上
      const total = d.total != null ? String(d.total) : '';
      if (d.stage != null) {
        const stage = String(d.stage);
        return total ? t('labels.children_done_stage_total', { stage, total }) : t('labels.children_done_stage', { stage });
      }
      return total ? t('labels.children_done_total', { total }) : t('types.children_done');
    }
    case 'goal_digest':
    case 'goal_budget_warning':
      if (item.body) return item.body.split('\n')[0].trim();
    // falls through：没有正文时和其它类型一样显示类型名
    default: {
      const label = t(`types.${item.type}`);
      return label === `types.${item.type}` ? item.type : label;
    }
  }
}

function useTimeAgo(t: T) {
  return (value: string) => {
    const minutes = Math.floor((Date.now() - new Date(value).getTime()) / 60000);
    if (minutes < 1) return t('list.time.just_now');
    if (minutes < 60) return t('list.time.minutes', { count: minutes });
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return t('list.time.hours', { count: hours });
    return t('list.time.days', { count: Math.floor(hours / 24) });
  };
}

// ---------------------------------------------------------------------------
// 行菜单（右键与「…」共用同一组动作）
// ---------------------------------------------------------------------------

interface RowActions {
  onOpen: (item: InboxItem) => void;
  onMarkRead: (item: InboxItem) => void;
  onMarkUnread: (item: InboxItem) => void;
  onToggleArchive: (item: InboxItem) => void;
  onUnsubscribeArchive: (item: InboxItem, scope: 'issue' | 'subtree') => void;
  onSnooze: (item: InboxItem, until: string | null) => void;
  onSnoozeCustom: (item: InboxItem) => void;
}

function UnsubscribeScopeItems({ item, actions, t }: Pick<RowMenuProps, 'item' | 'actions' | 't'>) {
  return (
    <>
      <DropdownMenuItem onSelect={() => actions.onUnsubscribeArchive(item, 'issue')}>{t('subscribe.unsubscribe_this')}</DropdownMenuItem>
      <DropdownMenuItem onSelect={() => actions.onUnsubscribeArchive(item, 'subtree')}>{t('subscribe.unsubscribe_subtree')}</DropdownMenuItem>
    </>
  );
}

type RowMenuProps = { item: InboxItem; view: InboxView; actions: RowActions; t: T };

function RowUnsubscribeArchive({ item, actions, t }: Pick<RowMenuProps, 'item' | 'actions' | 't'>) {
  const children = useQuery(issueChildrenOptions(item.issue_id ?? ''), teamQueryClient).data;
  if (children?.issues.length === 0) {
    return <DropdownMenuItem onSelect={() => actions.onUnsubscribeArchive(item, 'issue')}>
      <BellOff size={14} className="mr-2" />{t('context_menu.unsubscribe_archive')}
    </DropdownMenuItem>;
  }
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger><BellOff size={14} className="mr-2" />{t('context_menu.unsubscribe_archive')}</DropdownMenuSubTrigger>
      <DropdownMenuSubContent><UnsubscribeScopeItems item={item} actions={actions} t={t} /></DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

function UnsubscribeArchiveHeader({ item, actions, t }: Pick<RowMenuProps, 'item' | 'actions' | 't'>) {
  const [open, setOpen] = useState(false);
  const children = useQuery(issueChildrenOptions(item.issue_id ?? ''), teamQueryClient).data;
  const subscribers = useQuery(issueSubscribersOptions(item.issue_id ?? ''), teamQueryClient).data;
  const offered = subscribers?.some((s) => s.user_id === item.recipient_id && s.user_type === 'member');
  const action = () => children?.issues.length === 0 ? actions.onUnsubscribeArchive(item, 'issue') : setOpen(true);
  useTeamShortcut('team-unsubscribe-archive-inbox', offered ? action : null);
  if (!offered) return null;
  const label = t('context_menu.unsubscribe_archive');
  const button = (
    <button type="button" aria-label={label} title={label}
      className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-item-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
      onClick={children?.issues.length === 0 ? action : undefined}>
      <BellOff size={14} />
    </button>
  );
  return children?.issues.length === 0 ? button : (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>
      <DropdownMenuContent align="end"><UnsubscribeScopeItems item={item} actions={actions} t={t} /></DropdownMenuContent>
    </DropdownMenu>
  );
}

function RowMenuItems({ item, view, actions, t }: RowMenuProps) {
  return (
    <>
      <DropdownMenuItem onSelect={() => actions.onOpen(item)}>
        <ArrowUpRight size={14} className="mr-2" />
        {t('context_menu.open')}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      {view === 'inbox' &&
        (item.read ? (
          <DropdownMenuItem onSelect={() => actions.onMarkUnread(item)}>
            <CircleDot size={14} className="mr-2" />
            {t('context_menu.mark_unread')}
          </DropdownMenuItem>
        ) : (
          <DropdownMenuItem onSelect={() => actions.onMarkRead(item)}>
            <Check size={14} className="mr-2" />
            {t('context_menu.mark_read')}
          </DropdownMenuItem>
        ))}
      {item.issue_id && view !== 'archived' && (
        <InboxSnoozeMenu nested snoozed={view === 'snoozed'} onSelect={(until) => actions.onSnooze(item, until)} onCustom={() => actions.onSnoozeCustom(item)} />
      )}
      <DropdownMenuItem onSelect={() => actions.onToggleArchive(item)}>
        {view === 'archived' ? <ArchiveRestore size={14} className="mr-2" /> : <Archive size={14} className="mr-2" />}
        {t(view === 'archived' ? 'context_menu.unarchive' : 'context_menu.archive')}
      </DropdownMenuItem>
      {item.can_unsubscribe_archive && view !== 'archived' && <RowUnsubscribeArchive item={item} actions={actions} t={t} />}
    </>
  );
}

// Virtuoso 每次移动可见范围都会调用 itemContent；同一组没变化时复用已画好的行。
const InboxRow = memo(function InboxRow({
  item,
  view,
  selected,
  compact,
  onSelect,
  onPrefetch,
  cancelPrefetch,
  onContextMenu,
  actions,
  activity,
  t,
  lang,
}: {
  item: InboxItem;
  view: InboxView;
  selected: boolean;
  compact: boolean;
  /** 这条任务上数字员工的状态；时间旁出「正在工作 / 排队中」（只给徽标，不弹悬停卡，照 Multica） */
  activity?: IssueActivity;
  onSelect: (item: InboxItem) => void;
  onPrefetch: (item: InboxItem, anchor: HTMLElement, intent: InboxPrefetchIntent) => void;
  cancelPrefetch: (anchor: HTMLElement, intent: InboxPrefetchIntent) => void;
  onContextMenu: (item: InboxItem, event: MouseEvent) => void;
  actions: RowActions;
  t: T;
  lang: string;
}) {
  const timeAgo = useTimeAgo(t);
  const catalog = useIssueCatalog();
  const statusName = useStatusName();
  const unread = !item.read && view === 'inbox';
  const title = item.issue_title ?? item.goal_title ?? item.title;
  const canSnooze = Boolean(item.issue_id) && view !== 'archived';
  const snoozeLabel = t(view === 'snoozed' ? 'snooze.change' : 'snooze.action');
  const updatedValue = item.failed ? null : item.details?.to;
  const updatedStatus = item.type === 'status_changed' && typeof updatedValue === 'string' ? updatedValue : null;
  const updatedPriority = item.type === 'priority_changed' && typeof updatedValue === 'string' ? updatedValue : null;
  const updateName = updatedStatus ? statusName(updatedStatus) : updatedPriority ? priorityLabel(t, updatedPriority) : null;
  const time = item.snoozed_until ? new Date(item.snoozed_until).toLocaleString(lang, { dateStyle: 'short', timeStyle: 'short' }) : timeAgo(item.created_at);
  const statusMark = item.issue_status ? <TeamTip text={statusName(item.issue_status)}>
    <span className="flex shrink-0"><StatusIcon status={catalog.status(item.issue_status)}
      category={item.issue_status_category as StatusCategory | null}
      className={cn(!catalog.status(item.issue_status) && 'text-muted-foreground')} /></span>
  </TeamTip> : item.goal_status ? <GoalStatusIcon status={item.goal_status} /> : null;
  return (
    <div
      role="button"
      tabIndex={0}
      data-testid="inbox-row"
      aria-current={selected || undefined}
      onClick={() => onSelect(item)}
      onPointerEnter={(e) => {
        if (e.pointerType === 'mouse') onPrefetch(item, e.currentTarget, 'pointer');
      }}
      onPointerLeave={(e) => cancelPrefetch(e.currentTarget, 'pointer')}
      onFocus={(e) => {
        if (e.target === e.currentTarget) onPrefetch(item, e.currentTarget, 'focus');
      }}
      onBlur={(e) => {
        if (e.target === e.currentTarget) cancelPrefetch(e.currentTarget, 'focus');
      }}
      onKeyDown={(e) => {
        // 行内按钮（标已读 / 归档）自己处理回车和空格，不当成选中这一行
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect(item);
        }
      }}
      onContextMenu={(event) => onContextMenu(item, event)}
      data-compact={compact || undefined}
      className={cn('group relative cursor-default select-none text-left', LIST_ROW_BASE, compact ? LIST_ROW_ONE_LINE : LIST_ROW_TWO_LINE, listRowState(selected))}
      style={{ height: compact ? COMPACT_ROW_HEIGHT : INBOX_ROW_HEIGHT }}
    >
      <span className={LIST_ROW_AVATAR_SLOT}>
        <ActorAvatar type={item.actor_type} id={item.actor_id} name={item.actor_name} size={compact ? 'md' : LIST_ROW_AVATAR_SIZE} hoverCard />
      </span>
      <div className="min-w-0 flex-1">
        {/* 标题行：标题 + 状态图标 + 未读点（和对话列表行的状态点同一位置） */}
        <div className={cn('flex items-center gap-1.5', canSnooze && 'group-hover:pr-7 group-focus-within:pr-7 group-has-[[aria-expanded=true]]:pr-7')}>
          {compact && statusMark}
          <span className={cn('min-w-0 flex-1 truncate', LIST_ROW_TITLE, listRowTitleWeight(unread))}
            title={compact ? (item.failed ? failureLabel(t, item.failure_text, lang) : title) : undefined}>{title}</span>
          {compact && item.failed && (
            <TeamTip text={failureLabel(t, item.failure_text, lang)}>
              <span data-testid="inbox-failed-badge" role="img" aria-label={t('list.failed_badge')} className="shrink-0 text-[var(--error-fg)]">
                <AlertCircle size={13} />
              </span>
            </TeamTip>
          )}
          {compact && activity && (
            <TeamTip text={t(activity === 'running' ? 'list.activity_running' : 'list.activity_queued')}>
              <span data-testid="inbox-activity-badge" data-activity={activity} role="img"
                aria-label={t(activity === 'running' ? 'list.activity_running' : 'list.activity_queued')}
                className={cn('shrink-0', activity === 'running' ? STATE.orange.text : 'text-muted-foreground')}>
                {activity === 'running' ? <CircleDot size={12} /> : <Clock3 size={12} />}
              </span>
            </TeamTip>
          )}
          <span className={cn('flex shrink-0 items-center gap-1.5', LIST_ROW_HOVER_HIDE)}>
            {unread && (
              <TeamTip text={t('list.unread')}>
                <span className={LIST_ROW_DOT_SLOT}>
                  <span
                    data-testid="inbox-unread-dot"
                    role="img"
                    aria-label={t('list.unread')}
                    className={cn(LIST_ROW_DOT, item.failed ? 'bg-[var(--card-status-error)]' : 'bg-[var(--card-status-done)]')}
                  />
                </span>
              </TeamTip>
            )}
            {compact && <span className={LIST_ROW_TIME}>{time}</span>}
          </span>
        </div>
        {/* 第二行：说明 + 时间（「正在工作 / 排队中」徽标在时间旁） */}
        {!compact && <div className={cn('mt-0.5 flex items-center gap-1.5', LIST_ROW_META)}>
          <p
            className={cn('flex min-w-0 flex-1 items-center', listRowSecondaryColor(unread))}
            title={item.failed ? item.failure_text || undefined : undefined}
          >
            {/* 任务状态图标和编号放一起：描述的是任务；标题行右侧只留「要我处理」的点 */}
            {statusMark && <span className="mr-1.5 flex shrink-0">{statusMark}</span>}
            {item.failed && (
              <span
                data-testid="inbox-failed-badge"
                className="mr-1.5 shrink-0 rounded bg-[var(--error-bg)] px-1 text-11 font-medium leading-4 text-[var(--error-fg)]"
              >
                {t('list.failed_badge')}
              </span>
            )}
            {item.issue_identifier && <span className="mr-1.5 shrink-0">{item.issue_identifier}</span>}
            {updateName ? (
              <span className="flex min-w-0 items-baseline gap-1" title={detailLabel(t, item, statusName, lang, catalog.actorName)}>
                <span className="min-w-0 truncate">{t(updatedStatus ? 'labels.set_status_to' : 'labels.set_priority_to')}{' '}</span>
                <span className="max-w-[75%] shrink-0 truncate">{updateName}</span>
              </span>
            ) : (
              <span className="truncate">
                {item.failed ? failureLabel(t, item.failure_text, lang) : detailLabel(t, item, statusName, lang, catalog.actorName)}
              </span>
            )}
          </p>
          <span className={cn('flex items-center gap-2', LIST_ROW_TIME)}>
            {activity && (
              <span data-testid="inbox-activity-badge" data-activity={activity}>
                {activity === 'running' ? (
                  <ShimmerText className={STATE.orange.text}>{t('list.activity_running')}</ShimmerText>
                ) : (
                  t('list.activity_queued')
                )}
              </span>
            )}
            <span>{time}</span>
          </span>
        </div>}
      </div>
      {canSnooze && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={snoozeLabel}
              title={snoozeLabel}
              onClick={(e) => e.stopPropagation()}
              className={cn(LIST_ROW_MENU_TRIGGER, 'right-9')}
            >
              <Clock3 size={14} />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
            <InboxSnoozeMenu snoozed={view === 'snoozed'} onSelect={(until) => actions.onSnooze(item, until)} onCustom={() => actions.onSnoozeCustom(item)} />
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={t('list.actions_aria')}
            onClick={(e) => e.stopPropagation()}
            className={LIST_ROW_MENU_TRIGGER}
          >
            <MoreHorizontal size={14} />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
          <RowMenuItems item={item} view={view} actions={actions} t={t} />
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
});

// ---------------------------------------------------------------------------
// 筛选
// ---------------------------------------------------------------------------

function FilterMenu({
  items,
  facets,
  archived,
  onOpenChange,
  filters,
  setFilters,
  activeIssueIds,
  t,
}: {
  items: InboxItem[];
  /** 有数字员工在跑的任务（「没有数字员工在工作」的计数用；已归档视图没有这一项） */
  activeIssueIds: { has(id: string): boolean };
  facets?: ArchivedFacets | null;
  archived: boolean;
  onOpenChange: (open: boolean) => void;
  filters: InboxFilters;
  setFilters: (f: InboxFilters) => void;
  t: T;
}) {
  const count = filterCount(archived ? archiveFilters(filters) : filters);
  const tPicker = useTranslation('teamIssues').t;
  const [actorQuery, setActorQuery] = useState('');
  const statusName = useStatusName();
  const catalog = useIssueCatalog();
  const statuses = facets
    ? [...new Set([...filters.statuses, ...Object.keys(facets.statuses)])]
    : [...new Set(items.flatMap((i) => (i.issue_status ? [i.issue_status] : [])))];
  const priorities = ['urgent', 'high', 'medium', 'low', 'none'].filter((p) =>
    facets ? p in facets.priorities || filters.priorities.includes(p) : items.some((i) => i.issue_priority === p),
  );
  const actors = new Map<string, Pick<InboxItem, 'actor_type' | 'actor_id' | 'actor_name'>>();
  if (facets) {
    for (const key of new Set([...filters.actors, ...Object.keys(facets.actors)])) {
      const [actor_type, actor_id = null] = key.split(':');
      actors.set(key, { actor_type, actor_id, actor_name: facets.actor_names[key] ?? '' });
    }
  }
  for (const i of facets ? [] : items) {
    const key = actorKey(i);
    if (key && !actors.has(key)) actors.set(key, i);
  }
  const countOf = (pred: (i: InboxItem) => boolean) => items.filter(pred).length;
  const statusCount = (s: string) => (facets ? facets.statuses[s] ?? 0 : countOf((i) => i.issue_status === s));
  const priorityCount = (p: string) => (facets ? facets.priorities[p] ?? 0 : countOf((i) => i.issue_priority === p));
  const actorCount = (key: string) => (facets ? facets.actors[key] ?? 0 : countOf((x) => actorKey(x) === key));
  const filterLabel = (dim: (typeof EXTRA_INBOX_FILTERS)[number], key: string) => {
    if (dim === 'types') return key.startsWith('group:') ? t(`filters.typeGroups.${key.slice(6)}`) : t(`types.${key}`, { defaultValue: key });
    if (dim === 'received_dates') return t(`filters.received.${key}`);
    if (dim === 'due_dates') return t(`filters.dates.${key}`);
    if (key === 'none') return t('filters.none');
    if (dim === 'projects') return catalog.projects.find((p) => p.id === key)?.title || key;
    if (dim === 'labels') return catalog.labels.find((l) => l.id === key)?.name || key;
    const [type, id] = key.split(':');
    return catalog.actorName(type, id) || key;
  };
  const negate = (dimension: string) => (
    <DropdownMenuCheckboxItem checked={filters.negated?.includes(dimension) ?? false}
      onCheckedChange={() => setFilters({ ...filters, negated: toggle(filters.negated ?? [], dimension) })}
      onSelect={(event) => event.preventDefault()}>
      {t('filters.excludeSelected')}
    </DropdownMenuCheckboxItem>
  );
  return (
    <DropdownMenu onOpenChange={onOpenChange}>
      <TeamTip text={t('filters.tooltip')}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={t('filters.tooltip')}
            className={cn(
              'flex h-7 items-center gap-1 rounded-md px-1.5 text-muted-foreground hover:bg-sidebar-item-hover hover:text-foreground',
              count > 0 && 'text-foreground',
            )}
          >
            <Filter size={15} strokeWidth={1.8} />
            {count > 0 && <span className="text-12 tabular-nums">{count}</span>}
          </button>
        </DropdownMenuTrigger>
      </TeamTip>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuCheckboxItem
          checked={filters.unreadOnly}
          onCheckedChange={() => setFilters({ ...filters, unreadOnly: !filters.unreadOnly })}
          onSelect={(e) => e.preventDefault()}
        >
          {/* 勾选框外框常显：没勾时也看得出这一项能勾（勾号由菜单项自己画在框里） */}
          <span aria-hidden className="absolute left-2 size-3.5 rounded-[4px] border border-muted-foreground/60" />
          {t('filters.unread_only')}
        </DropdownMenuCheckboxItem>
        {/* 已归档在服务端筛选，没有这一维 */}
        {!archived && (
          <DropdownMenuCheckboxItem
            checked={filters.idleOnly}
            onCheckedChange={() => setFilters({ ...filters, idleOnly: !filters.idleOnly, runningOnly: false })}
            onSelect={(e) => e.preventDefault()}
          >
            <span aria-hidden className="absolute left-2 size-3.5 rounded-[4px] border border-muted-foreground/60" />
            <span className="flex-1">{t('filters.no_agents_working')}</span>
            <span className="ml-3 text-12 text-muted-foreground">
              {facets?.idle_count ?? filterItems(items, { ...filters, idleOnly: true }, { activeIssueIds }).length}
            </span>
          </DropdownMenuCheckboxItem>
        )}
        {!archived && (
          <DropdownMenuCheckboxItem checked={filters.runningOnly ?? false}
            onCheckedChange={() => setFilters({ ...filters, runningOnly: !filters.runningOnly, idleOnly: false })}
            onSelect={(event) => event.preventDefault()}>
            <span className="flex-1">{t('filters.agents_working')}</span>
            <span className="ml-3 text-12 text-muted-foreground">
              {facets?.running_count ?? filterItems(items, { ...filters, idleOnly: false, runningOnly: true }, { activeIssueIds }).length}
            </span>
          </DropdownMenuCheckboxItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuSub>
          <DropdownMenuSubTrigger disabled={statuses.length === 0}>{t('filters.status')}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            {negate('statuses')}
            {statuses.map((s) => (
              <DropdownMenuCheckboxItem
                key={s}
                checked={filters.statuses.includes(s)}
                onCheckedChange={() => setFilters({ ...filters, statuses: toggle(filters.statuses, s) })}
                onSelect={(e) => e.preventDefault()}
              >
                <span className="flex-1">{statusName(s)}</span>
                <span className="ml-3 text-12 text-muted-foreground">{statusCount(s)}</span>
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger disabled={priorities.length === 0}>{t('filters.priority')}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            {negate('priorities')}
            {priorities.map((p) => (
              <DropdownMenuCheckboxItem
                key={p}
                checked={filters.priorities.includes(p)}
                onCheckedChange={() => setFilters({ ...filters, priorities: toggle(filters.priorities, p) })}
                onSelect={(e) => e.preventDefault()}
              >
                <span className="flex-1">{priorityLabel(t, p)}</span>
                <span className="ml-3 text-12 text-muted-foreground">{priorityCount(p)}</span>
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSub onOpenChange={(open) => !open && setActorQuery('')}>
          <DropdownMenuSubTrigger disabled={actors.size === 0}>{t('filters.from')}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="max-h-96 overflow-y-auto">
            {/* 和其它选人列表一样：多于 8 个人就能搜（含拼音）；字母键归输入框，不让菜单首字母跳转抢走 */}
            {actors.size > 8 && (
              <input
                aria-label={tPicker('picker.search')}
                placeholder={tPicker('picker.search')}
                value={actorQuery}
                className="mb-1 w-full rounded-md border border-[var(--border-default)] bg-transparent px-2 py-1 text-sm outline-none"
                onChange={(e) => setActorQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key.length === 1) e.stopPropagation();
                }}
              />
            )}
            {negate('actors')}
            {[...actors].filter(([, i]) => !actorQuery.trim() || matches(i.actor_name || t('list.system'), actorQuery.trim().toLowerCase())).map(([key, i]) => (
              <DropdownMenuCheckboxItem
                key={key}
                checked={filters.actors.includes(key)}
                onCheckedChange={() => setFilters({ ...filters, actors: toggle(filters.actors, key) })}
                onSelect={(e) => e.preventDefault()}
              >
                <ActorAvatar type={i.actor_type} id={i.actor_id} name={i.actor_name} size="sm" className="mr-2" />
                <span className="flex-1 truncate">{i.actor_name || t('list.system')}</span>
                <span className="ml-3 text-12 text-muted-foreground">{actorCount(key)}</span>
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        {EXTRA_INBOX_FILTERS.map((dim) => {
          const choices = facets?.[dim] ?? {};
          if (!facets) {
            const now = new Date();
            for (const item of items) {
              for (const value of inboxFilterValues(item, dim, now)) {
                choices[value] = (choices[value] ?? 0) + 1;
              }
            }
          }
          const keys = [...new Set([...(filters[dim] ?? []), ...Object.keys(choices).filter((key) => dim !== 'types' || key.startsWith('group:'))])];
          const options = keys.map((key) => ({ key, label: filterLabel(dim, key) })).sort((a, b) => a.label.localeCompare(b.label));
          return (
            <DropdownMenuSub key={dim}>
              <DropdownMenuSubTrigger disabled={!options.length}>{t(`filters.${dim}`)}</DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="max-h-96 max-w-64 overflow-y-auto">
                {dim !== 'received_dates' && negate(dim)}
                {options.map(({ key, label }) => (
                  <DropdownMenuCheckboxItem
                    key={key}
                    checked={filters[dim]?.includes(key) ?? false}
                    disabled={(filters[dim]?.length ?? 0) >= 100 && !filters[dim]?.includes(key)}
                    onCheckedChange={() => setFilters({ ...filters, [dim]: toggle(filters[dim] ?? [], key) })}
                    onSelect={(e) => e.preventDefault()}
                  >
                    <span className="min-w-0 flex-1 truncate" title={label}>{label}</span>
                    <span className="ml-3 shrink-0 text-12 text-muted-foreground">
                      {choices[key] ?? 0}
                    </span>
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          );
        })}
        {count > 0 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => setFilters(EMPTY_FILTERS)}>{t('filters.clear')}</DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// ---------------------------------------------------------------------------
// 页面
// ---------------------------------------------------------------------------

const INBOX_PAGE_SIZE = 50;

function inboxFilterQuery(f: InboxFilters, pinnedIdleKey: string, archived: boolean): string {
  const q = new URLSearchParams();
  if (!archived && filterCount(f) === 0) return '';
  q.set('limit', String(INBOX_PAGE_SIZE));
  if (f.statuses.length) q.set('statuses', [...f.statuses].sort().join(','));
  if (f.priorities.length) q.set('priorities', [...f.priorities].sort().join(','));
  if (f.actors.length) q.set('actors', [...f.actors].sort().join(','));
  for (const dim of EXTRA_INBOX_FILTERS) {
    const values = f[dim];
    if (values?.length) q.set(dim, [...values].sort().join(','));
  }
  q.set('today', localDateKey(new Date()));
  q.set('time_zone', Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  if (f.negated?.length) q.set('negated', [...f.negated].sort().join(','));
  if (!archived && f.runningOnly) q.set('running_only', 'true');
  if (f.unreadOnly) q.set('unread_only', 'true');
  if (f.idleOnly) {
    q.set('idle_only', 'true');
    if (pinnedIdleKey) q.set('pinned_group_id', pinnedIdleKey);
  }
  return q.toString();
}

const BULK = [
  { action: 'mark-all-read', label: 'menu.mark_all_read', icon: CheckCheck },
  { action: 'archive-all', label: 'menu.archive_all', icon: Archive },
  { action: 'archive-all-read', label: 'menu.archive_all_read', icon: Archive },
  { action: 'archive-completed', label: 'menu.archive_completed', icon: Archive },
] as const;

export function InboxPage() {
  return <InboxBody />;
}

const inboxKey = (_: number, item: InboxItem) => groupKey(item);

/** 有待处理的目标通知优先打开目标，即使通知同时关联了任务。 */
function detailGoalId(item: InboxItem | null): string {
  if (!item) return '';
  return GOAL_CONTRACT_TYPES.has(item.type) ? (goalIdOf(item) ?? '') : (!item.issue_id ? (item.goal_id ?? '') : '');
}

function notificationSummary(item: InboxItem | null, spaceId: string, viewerId: string | null): IssueOpeningSummary | undefined {
  if (!item?.issue_id || !item.issue_title || !item.issue_status) return undefined;
  return { id: item.issue_id, space_id: spaceId, title: item.issue_title, status: item.issue_status,
    status_name: '', status_category: item.issue_status_category as StatusCategory | null, viewerId };
}

type InboxSelection = { key: string; landing: InboxLanding | null; attempt?: number };

function InboxBody() {
  const { t: rawT, i18n } = useTranslation('teamInbox');
  const { t: teamT } = useTranslation('team');
  const loadingLabel = teamT('state.loading');
  const { t: issueT } = useTranslation('teamIssues');
  const { t: goalT } = useTranslation('teamGoals');
  const resizeLabel = useTranslation('teamChat').t('dock.resize');
  const t = rawT as unknown as T;
  const { dataOwnerId, user } = useAuth();
  const viewerId = dataOwnerId ?? user?.id ?? null;
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const urlIssue = params.get('issue') ?? '';
  const viewParam = params.get('view');
  const view: InboxView = viewParam === 'archived' || viewParam === 'snoozed' ? viewParam : 'inbox';
  const [requestedKey, setRequestedKey] = useState(urlIssue);
  const [chosenLanding, setChosenLanding] = useState<InboxSelection | null>(null);
  const [displayed, setDisplayed] = useState<(InboxSelection & { scope: string; filters: InboxFilters }) | null>(null);
  const [filters, setFilters] = useState<InboxFilters>(EMPTY_FILTERS);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [archiveAll, setArchiveAll] = useState(false);
  const [compact, setCompact] = useState(() => {
    try { return localStorage.getItem(INBOX_DENSITY_KEY) === '1'; } catch { return false; }
  });
  const rowHeight = compact ? COMPACT_ROW_HEIGHT : INBOX_ROW_HEIGHT;
  const changeDensity = (enabled: boolean) => {
    setCompact(enabled);
    try { localStorage.setItem(INBOX_DENSITY_KEY, enabled ? '1' : '0'); } catch { /* 仍应用当前窗口设置 */ }
  };
  const [retained, setRetained] = useState<{ spaceId: string; item: InboxItem; view: InboxView; reason?: 'agent_triggered' | 'issue_status_terminal'; index?: number } | null>(null);
  const preserveTabNavigation = useRef(false);
  const undoLatest = useRef<(() => void) | null>(null);
  const undoKey = useAppShortcutDisplay('team-undo-inbox');
  const [undoItem, setUndoItem] = useState<string | null>(null);
  const canUndo = undoItem !== null;
  const [menu, setMenu] = useState<{ item: InboxItem; x: number; y: number } | null>(null);
  const [customSnooze, setCustomSnooze] = useState<InboxItem | null>(null);
  const [snoozeMenuKey, setSnoozeMenuKey] = useState('');
  /** 快速创建失败后「在完整表单中编辑」：原话预填进手动创建的表单 */
  const [manualDraft, setManualDraft] = useState<Partial<IssueDraft> | null>(null);
  const { key: navKey, pathname } = useLocation();
  const scope = `${spaceId}:${view}:${navKey}`;
  const undoScope = `${viewerId}:${scope}`;
  const currentUndoScope = useRef(undoScope);
  useLayoutEffect(() => { currentUndoScope.current = undoScope; }, [undoScope]);
  const { schedule: schedulePrefetch, cancel: cancelPrefetch } = useInboxIssuePrefetch(scope, viewerId);
  // 横幅、命令面板与从任务页返回都用地址还原收件箱视图和选中项。
  useLayoutEffect(() => {
    if (preserveTabNavigation.current) {
      preserveTabNavigation.current = false;
      return;
    }
    setRequestedKey(urlIssue);
    setChosenLanding(null);
    setSnoozeMenuKey('');
    setRetained(null);
    undoLatest.current = null;
    setUndoItem(null);
  }, [spaceId, urlIssue, navKey, viewerId]);

  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  // 滚动容器放 state：Virtuoso 的 customScrollParent 要等它挂上才有
  const [listEl, setListEl] = useScrollParent<HTMLDivElement>();
  const virtuosoRef = useRef<VirtuosoHandle>(null);
  const setListRef = useCallback((el: HTMLDivElement | null) => {
    listRef.current = el;
    setListEl(el);
  }, [setListEl]);
  const listResize = useListColumnWidth();
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => setNarrow(entry.contentRect.width < NARROW_WIDTH));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const base = `/team/v1/spaces/${encodeURIComponent(spaceId)}/inbox`;
  const effectiveFilters = useMemo(() => (view === 'archived' ? archiveFilters(filters) : filters), [view, filters]);
  const previous = displayed?.scope === scope ? displayed : null;
  const keptKey = previous?.filters === filters ? previous.key : '';
  const pinnedIdleKey = effectiveFilters.idleOnly ? keptKey : '';
  const query = inboxFilterQuery(effectiveFilters, pinnedIdleKey, view === 'archived');
  const activeIssueIds = useActiveIssueIds(spaceId, view !== 'archived');
  const { raw, loaded, loadError, hasMore: cursor, loadingMore, loadMoreError, facets, loadMore, retry, refresh, patch, resetExtra, rememberOpenGroup, snoozedSummary } = useInboxList(
    spaceId,
    view,
    query,
    requestedKey,
    groupKey,
    filtersOpen,
    keptKey,
    inboxFilterQuery(EMPTY_FILTERS, '', true),
  );
  // 滚到底自动翻下一页（失败后不自动重试，等点「重试」）
  const sentinelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !cursor || loadMoreError || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => entry.isIntersecting && loadMore());
    observer.observe(el);
    return () => observer.disconnect();
  }, [cursor, loadMoreError, loadMore]);

  // 服务端已按任务合并成一行（每组最新一条）
  const grouped = raw;
  const openGroupKey = view === 'inbox' && keptKey ? keptKey : undefined;
  // 在「没人在跑」下打开的那组：在详情里回复会让数字员工跑起来，不能让它从眼前消失；筛选刚打开时已经在跑的仍然筛掉
  const visible = useMemo(
    () =>
      filterItems(grouped, effectiveFilters, {
        activeIssueIds,
        pinnedIdleKey: pinnedIdleKey || null,
        openGroupKey,
      }),
    [grouped, effectiveFilters, activeIssueIds, pinnedIdleKey, openGroupKey],
  );
  const requestedRow = visible.find((item) => groupKey(item) === requestedKey);
  const retainedRow = retained?.spaceId === spaceId && groupKey(retained.item) === requestedKey ? retained : null;
  const requested = requestedRow ?? retainedRow?.item ?? null;
  const isRetained = !requestedRow && !!retainedRow;
  const requestedGoal = detailGoalId(requested);
  const requestedIssue = requestedGoal ? '' : (requested?.issue_id ?? '');
  const issueQ = useQuery(issueDetailOptions(requestedIssue), teamQueryClient);
  const goalQ = useQuery(goalDetailOptions(spaceId, requestedGoal), teamQueryClient);
  const requestedDetail = requestedIssue ? issueQ : requestedGoal ? goalQ : null;
  const requestedLanding = chosenLanding?.key === requestedKey ? chosenLanding : null;
  const target = requestedLanding ? requestedLanding.landing : requested?.landing;
  // 冷通知取基础详情时也并行发出目标讨论查询，保住评论直达的速度。
  const commentId = requestedIssue && target?.kind === 'comment' ? target.id : '';
  const timeline = teamQueryClient.getQueryData<TimelineData>(issueDetailKeys.timeline(requestedIssue));
  useQuery({ ...issueTimelineThreadOptions(requestedIssue, commentId),
    enabled: !!commentId && !timeline?.pages.some((page) => page.entries.some((entry) => entry.id === commentId)),
  }, teamQueryClient);

  // 同一条通知同时决定高亮、详情、标题栏和快捷键。冷请求完成前保留仍可见的上一条。
  const failedStatus = requestedDetail?.isError ? decodeTeamError(requestedDetail.error).status : undefined;
  const detailMissing = failedStatus === 403 || failedStatus === 404;
  const detailReady = !requestedDetail || (requestedDetail.data != null && !detailMissing);
  const switching = !!requested && !detailReady && (!requestedDetail?.isError || requestedDetail.isFetching);
  const detailFailed = !!requested && !detailReady && !switching;
  const previousItem = previous?.key !== requestedKey ? visible.find((item) => groupKey(item) === previous?.key) : undefined;
  const shown = detailReady ? requested : previousItem ?? null;
  const shownKey = shown ? groupKey(shown) : '';
  const prefetchRows = useRef({ visible, shownKey });
  useLayoutEffect(() => {
    prefetchRows.current = { visible, shownKey };
  }, [visible, shownKey]);
  const prefetchRow = useCallback((item: InboxItem, anchor: HTMLElement, intent: InboxPrefetchIntent) => {
    const key = groupKey(item);
    schedulePrefetch(anchor, intent, () => {
      const current = prefetchRows.current;
      // The row may stay focused while a newer notification changes its target.
      const row = current.visible.find((candidate) => groupKey(candidate) === key);
      if (!row?.issue_id || detailGoalId(row) || key === current.shownKey) return;
      return { issueId: row.issue_id, commentId: row.landing?.kind === 'comment' ? row.landing.id : undefined };
    });
  }, [schedulePrefetch]);
  const shownSelection = shownKey && detailReady && requestedLanding ? requestedLanding : previous?.key === shownKey ? previous : null;
  const landing = shownSelection ? shownSelection.landing : shown?.landing;
  const landingAttempt = shownSelection?.attempt;
  const shownGoal = detailGoalId(shown);
  const canActOnShown = !!shown && (!isRetained || groupKey(shown) !== requestedKey);
  useTeamEvents((event) => {
    if (event.type === 'project_access:changed' || event.type === 'reset'
        || (event.space_id === spaceId && (event.type === 'member:removed' || event.type === 'space:deleted'))) {
      cancelPrefetch();
    }
    const payload = event.payload as { issue_id?: string; reason?: string } | undefined;
    const reason = payload?.reason;
    if (view === 'inbox' && event.type === 'inbox:batch' && event.space_id === spaceId
        && (reason === 'agent_triggered' || reason === 'issue_status_terminal')
        && shown?.issue_id && shown.issue_id === payload?.issue_id && requestedKey === shownKey) {
      setRetained({ spaceId, item: { ...shown, archived: true }, view: 'archived', reason,
        index: visible.findIndex((row) => groupKey(row) === shownKey) });
    }
  });
  useReportNavigating(switching);
  useLayoutEffect(() => {
    if (!shown || (previous?.key === shownKey && previous.filters === filters && previous.attempt === landingAttempt)) return;
    rememberOpenGroup(shown);
    setDisplayed({ scope, filters, key: shownKey, landing: landing ?? null, attempt: landingAttempt });
  }, [shown, previous, shownKey, filters, landing, landingAttempt, rememberOpenGroup, scope]);
  useLayoutEffect(() => {
    setSnoozeMenuKey((key) => key === shownKey ? key : '');
  }, [shownKey]);
  const blank = loaded && grouped.length === 0 && filterCount(effectiveFilters) === 0;
  const statusName = useStatusName();
  const catalog = useIssueCatalog();
  const shownLabel = shown ? detailLabel(t, shown, statusName, i18n?.language, catalog.actorName) : '';
  const detailOnly = narrow && !!(shown ? shown.issue_id || shownGoal : requestedIssue || requestedGoal);
  const failedTitle = requestedGoal ? requested?.goal_title : requested?.issue_title;
  const failedMessage = detailMissing ? (requestedGoal ? goalT('detail.notFound') : issueT('detail.notFound')) : teamT('state.loadFailed');
  // 切到别的页再回来，列表回到离开时的位置（Virtuoso 用的是这个外层滚动容器，直接滚它）
  useScrollRestore(`inbox:${spaceId}:${view}`, listEl, loaded);

  // 选中项滚进可见区（从任务页返回、横幅点开、上下键时）；行还没画出来（在窗口外）就让 Virtuoso 滚到它
  const selectedIndex = shown ? visible.findIndex((i) => groupKey(i) === shownKey) : -1;
  useEffect(() => {
    if (!shownKey || !loaded) return;
    const row = listRef.current?.querySelector('[data-testid="inbox-row"][aria-current="true"]');
    if (row) row.scrollIntoView({ block: 'nearest' });
    else if (selectedIndex >= 0) virtuosoRef.current?.scrollToIndex({ index: selectedIndex, align: 'center' });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在选中 / 加载好 / 版式变化时滚，行序变动不重滚
  }, [shownKey, loaded, detailOnly, selectedIndex >= 0]);

  const run = useCallback(async (path: string, errorKey: string) => {
    try {
      await teamApi.post(path);
      return true;
    } catch {
      toast.error(t(errorKey));
      return false;
    } finally {
      refresh();
    }
  }, [refresh, t]);

  const patchLocal = useCallback((item: InboxItem, change: Partial<InboxItem>) =>
    patch((list) => list.map((i) => (i.id === item.id ? { ...i, ...change } : i))), [patch]);

  // 等这条详情真的打开才记已读。连点略过的通知留在未读，标回未读后也不会再改回去。
  const readSelection = useRef<InboxSelection | null>(null);
  useEffect(() => {
    if (!chosenLanding || chosenLanding === readSelection.current || !shown || chosenLanding.key !== shownKey) return;
    readSelection.current = chosenLanding;
    if (view !== 'inbox' || shown.read) return;
    patchLocal(shown, { read: true });
    void run(`/team/v1/inbox/${encodeURIComponent(shown.id)}/read`, 'errors.mark_read_failed');
  }, [chosenLanding, shown, shownKey, view, patchLocal, run]);

  const dropDisplayed = (key: string) => {
    setRetained((current) => current && groupKey(current.item) === key ? null : current);
    setDisplayed((current) => current?.key === key ? null : current);
    setSnoozeMenuKey((current) => current === key ? '' : current);
  };

  const onIssueDeleted = (item: InboxItem) => {
    const key = groupKey(item);
    dropDisplayed(key);
    patch((list) => list.filter((row) => groupKey(row) !== key));
    setRequestedKey((current) => (current === key ? '' : current));
    if (urlIssue === key) {
      const next = new URLSearchParams(params);
      next.delete('issue');
      setParams(next, { replace: true });
    }
  };

  const select = (item: InboxItem) => {
    cancelPrefetch();
    setRetained(null);
    const key = groupKey(item);
    setRequestedKey(key);
    setChosenLanding((previous) => ({ key, landing: item.landing ?? null, attempt: (previous?.attempt ?? 0) + 1 }));
  };

  const settled = isRetained && retainedRow?.reason && view === 'inbox' ? retainedRow : null;
  const leaveSettled = () => {
    if (!settled) return;
    const index = Math.max(settled.index ?? 0, 0);
    const next = visible[index] ?? visible[index - 1];
    if (next) select(next);
    else {
      dropDisplayed(groupKey(settled.item));
      setRequestedKey('');
    }
  };
  const restoreSettled = async () => {
    if (!settled) return;
    const restored = await run(`/team/v1/inbox/${encodeURIComponent(settled.item.id)}/unarchive`, 'errors.unarchive_failed');
    if (restored) setRetained((current) => current === settled ? { ...settled, reason: undefined, view: 'inbox' } : current);
  };

  const selectAdjacent = (item: InboxItem) => {
    const key = groupKey(item);
    dropDisplayed(key);
    if (key !== requestedKey) return;
    const index = visible.findIndex((i) => groupKey(i) === key);
    const next = visible[index + 1] ?? visible[index - 1];
    setRequestedKey((current) => current === key ? (next ? groupKey(next) : '') : current);
  };

  const rememberUndo = (item: InboxItem, reverse: () => void) => {
    let used = false;
    const undo = () => {
      if (used) return;
      used = true;
      if (undoLatest.current === undo) {
        undoLatest.current = null;
        setUndoItem(null);
      }
      reverse();
    };
    if (currentUndoScope.current === undoScope) {
      undoLatest.current = undo;
      setUndoItem(item.title);
    }
    return undo;
  };

  const changeSnooze = async (item: InboxItem, until: string | null, undo = false) => {
    if (!item.issue_id) return;
    try {
      const result = await teamApi.put<{ previous_until: string | null }>(
        `/team/v1/issues/${encodeURIComponent(item.issue_id)}/inbox/snooze`, { until });
      if ((view === 'snoozed') !== Boolean(until)) selectAdjacent(item);
      if (!undo) {
        const reverse = () => void changeSnooze(item, result.previous_until, true);
        const undoAction = view === 'inbox' && until ? rememberUndo(item, reverse) : reverse;
        toast.info(t(until ? 'snooze.snoozed' : 'snooze.returned'), {
          duration: TOAST_ACTION_MS,
          action: { label: t('toast.undo'), onClick: undoAction },
        });
      }
    } catch {
      toast.error(t('snooze.failed'));
    } finally {
      refreshSnoozedInbox(spaceId);
    }
  };

  const actions: RowActions = {
    onOpen: select,
    onSnooze: (item, until) => void changeSnooze(item, until),
    onSnoozeCustom: setCustomSnooze,
    onUnsubscribeArchive: (item, scope) => {
      const path = `/team/v1/inbox/${encodeURIComponent(item.id)}/unsubscribe-archive`;
      void (async () => {
        try {
          const result = await teamApi.post<{ unsubscribed_at: string | null }>(path, { scope });
          selectAdjacent(item);
          patch((items) => items.filter((row) => groupKey(row) !== groupKey(item)));
          const undo = scope === 'issue' ? rememberUndo(item, () => void undoUnsubscribeArchive(path, result.unsubscribed_at)) : undefined;
          toast.info(t('toast.unsubscribed_archived'), {
            duration: TOAST_ACTION_MS,
            ...(undo && { action: { label: t('toast.undo'), onClick: undo } }),
          });
        } catch (error) {
          toast.error(decodeTeamError(error).message);
        } finally {
          refresh();
        }
      })();
    },
    onMarkRead: (item) => {
      patchLocal(item, { read: true });
      void run(`/team/v1/inbox/${encodeURIComponent(item.id)}/read`, 'errors.mark_read_failed');
    },
    onMarkUnread: (item) => {
      patchLocal(item, { read: false });
      void run(`/team/v1/inbox/${encodeURIComponent(item.id)}/unread`, 'errors.mark_unread_failed');
    },
    onToggleArchive: (item) => {
      const key = groupKey(item);
      selectAdjacent(item);
      patch((list) => list.filter((i) => groupKey(i) !== key));
      const id = encodeURIComponent(item.id);
      if (view === 'archived') {
        void run(`/team/v1/inbox/${id}/unarchive`, 'errors.unarchive_failed');
        return;
      }
      const archived = run(`/team/v1/inbox/${id}/archive`, 'errors.archive_failed');
      const undo = rememberUndo(item, () => {
        void archived.then((saved) => saved && run(`/team/v1/inbox/${id}/unarchive`, 'errors.unarchive_failed'));
      });
      toast.info(t('toast.archived'), {
        duration: TOAST_ACTION_MS,
        action: { label: t('toast.undo'), onClick: undo },
      });
    },
  };

  const undoUnsubscribeArchive = async (path: string, unsubscribedAt: string | null) => {
    try {
      await teamApi.post(`${path}/undo`, { unsubscribed_at: unsubscribedAt });
    } catch (error) {
      toast.error(decodeTeamError(error).message);
    } finally {
      refresh();
    }
  };

  // E、H 和标题栏都操作此刻所见的通知。
  useTeamShortcut('team-undo-inbox', settled ? () => void restoreSettled()
    : canUndo ? () => undoLatest.current?.() : null);
  useTeamShortcut('team-archive-inbox', settled ? leaveSettled : shown && canActOnShown ? () => actions.onToggleArchive(shown) : null);
  useTeamShortcut('team-snooze-inbox', shown?.issue_id && canActOnShown && !shownGoal && view !== 'archived' && !customSnooze
    ? () => setSnoozeMenuKey(shownKey) : null);

  /** 列表里上下选（默认 ↑ ↓，「应用设置 → 键盘快捷键」可改） */
  const onListKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const matches = (id: 'team-inbox-prev' | 'team-inbox-next') => getAppShortcutCombos(id).some((c) => matchesKeyboardEvent(e, c));
    const step = matches('team-inbox-next') ? 1 : matches('team-inbox-prev') ? -1 : 0;
    if (!step || visible.length === 0) return;
    e.preventDefault();
    const cur = visible.findIndex((i) => groupKey(i) === requestedKey);
    const next = cur < 0 ? (step === 1 ? 0 : visible.length - 1) : Math.min(Math.max(cur + step, 0), visible.length - 1);
    if (next !== cur) select(visible[next]);
  };

  const backToList = () => {
    setRetained(null);
    setRequestedKey('');
    setDisplayed(null);
    setChosenLanding(null);
    setSnoozeMenuKey('');
  };
  const switchView = (next: InboxView) => {
    if (next === view) return;
    setMenu(null);
    if (shown && !narrow) {
      setRetained(retainedRow ?? { spaceId, item: shown, view });
      setRequestedKey(shownKey);
      preserveTabNavigation.current = true;
    } else backToList();
    resetExtra();
    setParams((current) => {
      const query = new URLSearchParams(current);
      if (shown && !narrow) query.set('issue', shownKey);
      else query.delete('issue');
      if (next === 'inbox') query.delete('view');
      else query.set('view', next);
      return query;
    });
  };

  /** 能恢复当前选中的收件箱地址（「在任务页打开」后返回用） */
  const returnTo = shownKey
    ? `${pathname}?issue=${encodeURIComponent(shownKey)}${view !== 'inbox' ? `&view=${view}` : ''}`
    : pathname;

  const openRowMenu = useCallback((item: InboxItem, event: MouseEvent) => {
    event.preventDefault();
    setMenu({ item, x: event.clientX, y: event.clientY });
  }, []);

  const renderRow = (_: number, item: InboxItem) => (
    <InboxRow
      item={item}
      view={view}
      selected={groupKey(item) === shownKey}
      compact={compact}
      onSelect={select}
      onPrefetch={prefetchRow}
      cancelPrefetch={cancelPrefetch}
      onContextMenu={openRowMenu}
      actions={actions}
      activity={item.issue_id ? activeIssueIds.get(item.issue_id) : undefined}
      t={t}
      lang={i18n?.language ?? 'en'}
    />
  );

  const emptyState =
    view === 'archived' ? (
      <EmptyState icon={Archive} title={t('list.archived_empty')} />
    ) : view === 'snoozed' ? (
      <EmptyState icon={Clock3} title={t('snooze.empty')} />
    ) : !narrow ? null : (
      <EmptyState
        icon={Inbox}
        title={t('list.empty')}
        action={narrow && canUndo ? (
          <Button variant="secondary" size="sm" compact onClick={() => undoLatest.current?.()}>
            {t('toast.undo')}
          </Button>
        ) : (
          <Button variant="secondary" size="sm" compact onClick={() => navigate(teamSettingsPath(spaceId, 'notifications'))}>
            <Settings className="h-3.5 w-3.5" />{t('list.notification_settings')}
          </Button>
        )
        }
      />
    );

  return (
    <div ref={rootRef} className={cn('team-enter flex h-full min-w-0 flex-1', listResize.isDragging && 'cursor-col-resize select-none')}>
      <div
        data-testid="inbox-list-pane"
        className={cn('relative flex flex-col', 'shrink-0 border-r border-[var(--border-default)]', detailOnly && 'hidden')}
        style={{ width: listResize.width }}
      >
        {/* 拖右缘改宽度，双击还原；只在两栏并排时有（窄窗口选中后只剩详情，列表不显示） */}
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={resizeLabel}
          data-testid="inbox-list-resize"
          className="group/handle absolute -right-[3px] top-0 z-10 h-full w-[4px] cursor-col-resize"
          onPointerDown={listResize.handleDragStart}
          onDoubleClick={listResize.resetWidth}
        >
          <div className="h-full w-px bg-transparent transition-colors group-hover/handle:bg-[var(--settings-section-desc)]" />
        </div>
        <header
          className={LIST_PANE_HEADER}
          style={{ ...WINDOW_DRAG_STYLE, ...LIST_PANE_HEADER_STYLE }}
        >
          <div className="flex min-w-0 flex-1 items-center gap-0.5" style={WINDOW_NO_DRAG_STYLE} role="group" aria-label={t('page.title')}>
            {([
              ['inbox', Inbox, 'page.title'],
              ['snoozed', Clock3, 'snooze.view'],
              ['archived', Archive, 'list.archived_title'],
            ] as const).map(([id, Icon, label]) => (
              <TeamTip key={id} text={t(label)}>
                <button
                  type="button" aria-label={t(label)} aria-pressed={view === id} onClick={() => switchView(id)}
                  className={cn('flex h-7 min-w-0 items-center gap-1.5 rounded-md px-1.5 text-xs hover:bg-sidebar-item-hover focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                    view === id ? 'bg-sidebar-item-hover font-medium' : 'shrink-0 text-muted-foreground')}
                >
                  <Icon size={14} className="shrink-0" />
                  {view === id && <span className="truncate">{t(label)}</span>}
                </button>
              </TeamTip>
            ))}
          </div>
          <div className="flex shrink-0 items-center gap-0.5" style={WINDOW_NO_DRAG_STYLE}>
            <FilterMenu
              items={grouped}
              facets={facets}
              archived={view === 'archived'}
              onOpenChange={setFiltersOpen}
              filters={filters}
              activeIssueIds={activeIssueIds}
              setFilters={setFilters}
              t={t}
            />
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    aria-label={t('menu.more')}
                    className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-item-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                  >
                    <MoreHorizontal size={15} strokeWidth={1.8} />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuCheckboxItem checked={compact} onCheckedChange={changeDensity}>
                    {t('menu.compact')}
                  </DropdownMenuCheckboxItem>
                  {view === 'inbox' && BULK.map(({ action, label, icon: Icon }) => (
                    <DropdownMenuItem
                      key={action}
                      onSelect={() => action === 'archive-all' ? setArchiveAll(true)
                        : void run(`${base}/${action}`, `errors.${action.replace(/-/g, '_')}_failed`)}
                    >
                      <Icon size={14} className="mr-2" />
                      {t(label)}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
          </div>
        </header>

        {!loaded ? (
          <div role="status" aria-label={loadingLabel} className={cn(LIST_PANE_SCROLL, 'py-1')}>
            {Array.from({ length: 5 }, (_, i) => (
              <div key={i} className={cn(LIST_ROW_BASE, compact ? LIST_ROW_ONE_LINE : LIST_ROW_TWO_LINE)}>
                <Skeleton className="size-8 shrink-0 rounded-full" />
                <div className="flex-1 space-y-2">
                  <Skeleton className="h-4 w-3/4" />
                  {!compact && <Skeleton className="h-3 w-1/2" />}
                </div>
              </div>
            ))}
          </div>
        ) : loadError ? (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 py-16 text-muted-foreground">
            <p role="alert" className="text-13 text-[var(--error-fg)]">
              {t('errors.load_failed')}
            </p>
            <Button variant="secondary" size="sm" compact onClick={retry}>
              {t('list.retry')}
            </Button>
          </div>
        ) : blank ? (
          <div className="min-h-0 flex-1 overflow-y-auto">{emptyState}</div>
        ) : (
          <div ref={setListRef} tabIndex={-1} onKeyDown={onListKeyDown} className={cn(LIST_PANE_SCROLL, 'py-1 outline-none')}>
            {listEl ? (
              <Virtuoso
                ref={virtuosoRef}
                customScrollParent={listEl}
                data={visible}
                computeItemKey={inboxKey}
                initialItemCount={Math.min(visible.length, VIRTUOSO_SEED_COUNT)}
                fixedItemHeight={rowHeight}
                increaseViewportBy={{ top: 400, bottom: 400 }}
                components={EMPTY_VIRTUOSO_COMPONENTS}
                itemContent={renderRow}
              />
            ) : (
              <VirtuosoSeed data={visible} itemContent={renderRow} computeItemKey={inboxKey} estimatedItemHeight={rowHeight} />
            )}
            {loaded && visible.length === 0 && (
              <div className="flex flex-col items-center justify-center gap-3 py-16 text-muted-foreground">
                <Filter size={28} strokeWidth={1.5} className="opacity-60" />
                <p className="text-13">{t('filters.empty')}</p>
                <Button variant="secondary" size="sm" compact onClick={() => setFilters(EMPTY_FILTERS)}>
                  {t('filters.clear')}
                </Button>
              </div>
            )}
            {(cursor || loadMoreError) && (
              <div ref={sentinelRef} className="flex flex-col items-center gap-1 py-3">
                {loadMoreError && (
                  <p role="alert" className="text-12 text-[var(--error-fg)]">
                    {t('errors.archived_load_failed')}
                  </p>
                )}
                <Button variant="secondary" size="sm" compact disabled={loadingMore} onClick={retry}>
                  {loadingMore ? t('list.loading_more') : loadMoreError ? t('list.retry') : t('list.load_more')}
                </Button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* 列表在左边时详情不贴窗口左缘，不用给收起导航后浮着的按钮让位 */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col" aria-busy={switching || undefined}
        style={detailOnly ? undefined : ({ '--team-chrome-inset': '0px' } as CSSProperties)}>
        {detailOnly && !shown && (
          <div className="flex h-[46px] shrink-0 items-center px-4" style={WINDOW_DRAG_STYLE}>
            <button type="button" aria-label={t('list.back_to_inbox')}
              className="flex items-center gap-1 rounded-sm text-sm focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              style={WINDOW_NO_DRAG_STYLE} onClick={backToList}>
              <ArrowLeft size={15} />{t('page.title')}
            </button>
          </div>
        )}
        {detailFailed && (
          <LoadFailed
            className={shown ? 'shrink-0 flex-row border-b border-[var(--border-default)] p-2' : 'flex-1'}
            message={[failedTitle || requested?.title, failedMessage].filter(Boolean).join(' · ')}
            onRetry={detailMissing ? undefined : () => void requestedDetail?.refetch()}
          />
        )}
        {(!loaded || switching) && !shown ? (
          <div className="flex min-w-0 flex-1 flex-col">
            {!detailOnly && <div className="h-[46px] shrink-0" style={WINDOW_DRAG_STYLE} />}
            <div className="p-6">
              <Skeleton className="h-6 w-48" />
              <Skeleton className="mt-4 h-4 w-32" />
            </div>
          </div>
        ) : shownGoal ? (
          <div className="flex min-h-0 min-w-0 flex-1">
            <GoalDetailEmbed
              key={shownGoal}
              goalId={shownGoal}
              returnTo={returnTo}
              onBack={detailOnly ? backToList : undefined}
            />
          </div>
        ) : shown?.issue_id ? (
          <IssueDetailEmbed
            key={shown.issue_id}
            issueId={shown.issue_id}
            summary={notificationSummary(shown, spaceId, viewerId)}
            commentId={landing?.kind === 'comment' ? landing.id : undefined}
            runId={landing?.kind === 'run' ? landing.id : undefined}
            landingAttempt={landingAttempt}
            returnTo={returnTo}
            onBack={detailOnly ? backToList : undefined}
            onDone={view === 'inbox' && canActOnShown ? () => actions.onToggleArchive(shown) : undefined}
            onDeleted={() => onIssueDeleted(shown)}
            extraActions={settled ? <>
              <span role="status" className="truncate text-xs text-muted-foreground">
                {t(settled.reason === 'agent_triggered' ? 'detail.archived_triggered' : 'detail.archived_terminal')}
              </span>
              <Button variant="secondary" size="sm" compact onClick={() => void restoreSettled()}>{t('toast.undo')}</Button>
              <Button variant="secondary" size="sm" compact onClick={leaveSettled}>
                {t(visible.length ? 'detail.next_notification' : 'list.back_to_inbox')}
              </Button>
            </> : isRetained && retainedRow?.view === 'archived' ? <span className="shrink-0 text-xs text-muted-foreground">{t('list.archived_title')}</span> : canActOnShown && view !== 'archived' && (<>
              {shown.can_unsubscribe_archive && <UnsubscribeArchiveHeader item={shown} actions={actions} t={t} />}
              <DropdownMenu open={snoozeMenuKey === shownKey}
                onOpenChange={(open) => setSnoozeMenuKey((key) => open ? shownKey : key === shownKey ? '' : key)}>
                <TeamTip text={t(view === 'snoozed' ? 'snooze.change' : 'snooze.action')}>
                  <DropdownMenuTrigger asChild>
                    <button type="button" aria-label={t(view === 'snoozed' ? 'snooze.change' : 'snooze.action')} className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-item-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]">
                      <Clock3 size={14} />
                    </button>
                  </DropdownMenuTrigger>
                </TeamTip>
                <DropdownMenuContent align="end">
                  <InboxSnoozeMenu snoozed={view === 'snoozed'} onSelect={(until) => actions.onSnooze(shown, until)} onCustom={() => actions.onSnoozeCustom(shown)} />
                </DropdownMenuContent>
              </DropdownMenu>
            </>)}
          />
        ) : detailFailed && !shown ? null : (
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="h-[46px] shrink-0" style={WINDOW_DRAG_STYLE} />
            {blank && !loadError && view === 'inbox' && !narrow && (
              <EmptyState icon={Inbox} title={t('list.empty')} action={
                <div className="flex flex-col items-center gap-2">
                  {canUndo && <div className="flex min-w-0 items-center gap-2 text-xs">
                    <span className="max-w-60 truncate" title={undoItem ?? undefined}>{undoItem}</span>
                    <Button variant="secondary" size="sm" compact onClick={() => undoLatest.current?.()}>
                      {t('toast.undo')} {undoKey && <kbd>{undoKey}</kbd>}
                    </Button>
                  </div>}
                  {snoozedSummary?.count ? (
                    <Button variant="secondary" tone="quiet" size="sm" compact onClick={() => switchView('snoozed')}>
                      {t('snooze.view')} · {snoozedSummary.count}
                      {snoozedSummary.next && <time dateTime={snoozedSummary.next}>{new Date(snoozedSummary.next).toLocaleString(i18n.language, { dateStyle: 'short', timeStyle: 'short' })}</time>}
                    </Button>
                  ) : null}
                </div>
              } />
            )}
            {!blank && (
              <div className="flex flex-1 flex-col items-center justify-center text-[var(--text-secondary)]">
                <Inbox size={40} strokeWidth={1.3} className="mb-3 opacity-60" />
                <p className="text-13">{shown ? shownLabel : t('detail.select_prompt')}</p>
                {/* 快速创建失败：照 Multica 给出原话，可「保留上下文重试」（带来源上下文的）或「在完整表单中编辑」 */}
                {shown?.type === 'quick_create_failed' && (
                  <>
                    {shown.details?.original_prompt && (
                      <div
                        className="mt-3 w-full max-w-[480px] rounded-md border border-[var(--border-default)] px-3 py-2 text-left"
                        data-testid="quick-create-original"
                      >
                        <p className="text-12 text-[var(--text-tertiary)]">{t('detail.original_input')}</p>
                        <p className="mt-1 whitespace-pre-wrap break-words text-13 text-[var(--text-primary)]">
                          {String(shown.details.original_prompt)}
                        </p>
                      </div>
                    )}
                    <div className="mt-3 flex gap-2">
                      {shown.details?.source_context_id && shown.details?.run_id && (
                        <Button
                          variant="secondary"
                          size="sm"
                          data-testid="retry-source-context"
                          onClick={() =>
                            void teamApi
                              .post(`/team/v1/runs/${shown.details.run_id}/retry-source-context`)
                              .then(() => toast.success(t('toast.source_context_retry_started')))
                              .catch((e) =>
                                toast.error(
                                  t(decodeTeamError(e).code === 'source_context_retry_unavailable'
                                    ? 'errors.source_context_retry_unavailable'
                                    : 'errors.source_context_retry_failed'),
                                ),
                              )
                          }
                        >
                          {t('detail.retry_with_context')}
                        </Button>
                      )}
                      {/* 原话进描述、原来选的数字员工当负责人（都还能改）；预填了状态，弹窗固定手动模式 */}
                      <Button
                        variant="secondary"
                        size="sm"
                        data-testid="quick-create-edit-advanced"
                        onClick={() =>
                          setManualDraft({
                            status: 'todo',
                            description: String(shown.details?.original_prompt ?? ''),
                            ...(shown.details?.employee_id
                              ? { assignee_type: 'employee' as const, assignee_id: String(shown.details.employee_id) }
                              : {}),
                          })
                        }
                      >
                        {t('detail.edit_advanced')}
                      </Button>
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      <ConfirmDialog
        open={archiveAll}
        onOpenChange={setArchiveAll}
        title={t('menu.archive_all')}
        description={t('menu.archive_all_confirmation')}
        confirmText={t('menu.archive_all')}
        onConfirm={() => { setArchiveAll(false); void run(`${base}/archive-all`, 'errors.archive_all_failed'); }}
      />
      <CreateIssueDialog
        spaceId={spaceId}
        open={manualDraft !== null}
        onOpenChange={(o) => !o && setManualDraft(null)}
        defaults={manualDraft ?? undefined}
      />
      {customSnooze && (
        <InboxSnoozeDialog
          initial={customSnooze.snoozed_until}
          onCancel={() => setCustomSnooze(null)}
          onSave={(until) => {
            setCustomSnooze(null);
            void changeSnooze(customSnooze, until);
          }}
        />
      )}

      {menu && (
        <DropdownMenu open onOpenChange={(open) => !open && setMenu(null)}>
          <DropdownMenuTrigger asChild>
            <span aria-hidden className="pointer-events-none fixed size-px" style={{ left: menu.x, top: menu.y }} />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" data-testid="inbox-context-menu">
            <RowMenuItems item={menu.item} view={view} actions={actions} t={t} />
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}
