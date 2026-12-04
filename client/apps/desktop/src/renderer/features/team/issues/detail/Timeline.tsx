/**
 * 任务时间线：动态（一句话）与评论线程按时间排列。
 * 线程：回复框常驻在线程底部（先是外观一样的静态壳，点进去就能打，照 Multica ReplyInput）、解决 / 重开、把回复设为结论（一条讨论一个结论）、表情、编辑删除、墓碑「评论已删除」、附件卡片（上传者或 owner / admin 可删）。
 * 编辑用和发评论同一个评论框（CommentComposer editing）：@ 候选、只算新加 @ 的触发预览、能再加附件。
 * 已解决的线程折叠成「首条 + 结论」，可展开。快捷操作发出的评论折叠成一行卡片。
 * 工作流交接和同一次写入里的改状态 / 改负责人合成一句「状态改为 X，交给 Y」。
 * 内容相同的「运行报错」（同一个失败重试几次各留一条）只留最新那条、标「×N」，报错原文默认收在「查看日志」里。
 * 评论文字可选中批注（comments/useCommentAnnotations），批注进这条讨论的回复草稿。
 * 评论菜单有「从这条评论创建子任务」；从通知 / 来源快照定位到某条评论时展开它所在的折叠、高亮它（commentFocus）。
 * Virtuoso 虚拟滚动以正文栏为容器，视口上下各多画 800px。深链接和查找都按索引挂载目标行。
 * 动态段、讨论、未关联讨论的运行分别作为列表项。
 */
import {
  AlarmClock,
  Bell,
  Calendar,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  MessageSquarePlus,
  MoreHorizontal,
  Pencil,
  RotateCcw,
  ScrollText,
  SmilePlus,
  Star,
  Tag,
  Trash2,
} from 'lucide-react';
import { createContext, forwardRef, Fragment, memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type HTMLAttributes, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Virtuoso, type Components, type VirtuosoHandle } from 'react-virtuoso';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { MENU_ITEM_CLASS } from '@/features/cc-agent/sidebar/menuStyles';
import { toast } from '@/lib/toast';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../../api';
import { draftKeys } from '../../comments/drafts';
import { useContextMenu } from '../../components/contextMenu';
import { useCommentAnnotations } from '../../comments/useCommentAnnotations';
import { useComposerPrefs } from '../../comments/composerPrefs';
import { QuickActionCommentCard } from '../../quick-actions/QuickActionCommentCard';
import { describeTrigger, type Wakeup } from '../../wakeups/model';
import { useConditionNames } from '../../wakeups/useConditionNames';
import { AttachmentCards, useAttachmentRemoval } from '../attachments';
import { useIssueCatalog } from '../catalog';
import { catalogProject } from '../../projects/model';
import { PriorityIcon, StatusIcon } from '../icons';
import { displayMentions, TeamMarkdown } from '../mentions';
import { ActorAvatar } from '../../avatar/ActorAvatar';
import { useStatusLabel } from '../pickers';
import { platformSentence } from '../../platformText';
import type { ActivityEntry, TeamComment, TeamIssue, TeamRun, TeamSupplement, TimelineEntry } from '../types';
import { CommentComposer } from './CommentComposer';
import { DeferredTimelineReply } from './DeferredTimelineReply';
import { LazyReplyComposer } from './LazyReplyComposer';
import { revealThread } from './reveal';
import { landOnRun, registerTimelineNav } from './timelineNav';
import { TimelineSkeleton } from './IssueDetailSkeleton';
import { useCommentFocus } from './commentFocus';
import { useFindHit } from './IssueFind';
import { ResolvedThreadBar } from './ResolvedThreadBar';
import { retryPath, RunTranscriptDialog, useRunAction } from './ExecutionLog';
import { InlineRunBlock, inlineRunsOf } from './InlineRunBlock';
import { NewRunIdsContext, useNewRunIds } from './runMotion';
import { EmojiPicker, Reactions } from './Reactions';
import { forgetResolvedExpanded, resolveThreadVisibility, setThreadRoots, useResolvedExpanded, useThreadFold } from './threadFold';
import { applyResolution, resolutionOf, type Resolution } from './timelineEdits';
import { TeamTip } from '../../components/TeamTip';
import { useTimeLabel } from '../../components/TimeLabel';

type CommentEntry = Extract<TimelineEntry, { type: 'comment' }>;


// ---------------------------------------------------------------------------
// 动态
// ---------------------------------------------------------------------------

/** 交接动态和它前后几秒内同一人的改状态 / 改负责人是同一次写入。 */
const HANDOFF_WINDOW_MS = 10_000;

/** 去掉被工作流交接覆盖的 status_changed / assignee_changed（交接那句已经说了改成什么、交给谁）。 */
export function mergeHandoffs(entries: TimelineEntry[]): TimelineEntry[] {
  const handoffs = entries.filter((e): e is ActivityEntry => e.type === 'activity' && e.action === 'workflow_handoff');
  if (!handoffs.length) return entries;
  const covered = (e: ActivityEntry) =>
    handoffs.some((h) => {
      if (h.actor_type !== e.actor_type || h.actor_id !== e.actor_id) return false;
      if (Math.abs(Date.parse(h.created_at) - Date.parse(e.created_at)) > HANDOFF_WINDOW_MS) return false;
      if (e.action === 'status_changed') return e.details.to === h.details.status;
      return e.action === 'assignee_changed' && e.details.to_id === h.details.to_id;
    });
  return entries.filter((e) => e.type !== 'activity' || !covered(e));
}

/**
 * 内容相同的「运行报错」只留最新那条（有回复的不并），`repeats` 记它一共出现了几次。
 * 同一个失败（比如克隆仓库失败）重试几次，动态区不再被同一段报错占满。
 */
export function mergeRepeatedRunErrors(entries: TimelineEntry[]): { entries: TimelineEntry[]; repeats: Map<string, number> } {
  const replied = new Set(entries.filter((e) => e.type === 'comment' && e.id !== e.thread_root_id).map((e) => (e as CommentEntry).thread_root_id));
  const isRunError = (e: TimelineEntry): e is CommentEntry =>
    e.type === 'comment' && e.comment_type === 'system' && e.author_type !== 'system' && e.id === e.thread_root_id &&
    !e.deleted_at && !replied.has(e.id);
  const latest = new Map<string, CommentEntry>();
  const count = new Map<string, number>();
  for (const e of entries) {
    if (!isRunError(e)) continue;
    const key = e.content.trim();
    latest.set(key, e);
    count.set(key, (count.get(key) ?? 0) + 1);
  }
  const repeats = new Map<string, number>();
  for (const [key, e] of latest) if (count.get(key)! > 1) repeats.set(e.id, count.get(key)!);
  if (!repeats.size) return { entries, repeats };
  return { entries: entries.filter((e) => !isRunError(e) || latest.get(e.content.trim()) === e), repeats };
}

export function useActivitySentence(requesterId?: string | null): (entry: ActivityEntry) => string {
  const { t } = useTranslation('teamIssues');
  const { t: tw } = useTranslation('teamWakeups');
  const { t: ts } = useTranslation('teamSpaces');
  const catalog = useIssueCatalog();
  const statusLabel = useStatusLabel();
  const conditionNames = useConditionNames();
  const actor = (type: string, id: string) => (type === 'system' ? t('activity.system') : catalog.actorName(type, id) || t('activity.someone'));
  const status = (key: string | null | undefined) => statusLabel(catalog.status(key ?? ''), key ?? '');
  return (e) => {
    const d = e.details as Record<string, string | null | undefined>;
    const who = actor(e.actor_type, e.actor_id);
    const val = (v: string | null | undefined) => v || t('activity.empty');
    // 合并的几次改动中间经过的值（「待办」→「进行中」→「待规划」合成一行时写出「进行中」）
    const via = (label: (v: string) => string) => {
      const steps = (e.details.via as string[] | undefined) ?? [];
      return steps.length ? t('activity.via', { names: steps.map(label).join('」→「') }) : '';
    };
    const wakeup = () => {
      const w = e.details.wakeup as Wakeup | undefined;
      if (w) return describeTrigger(tw, w, conditionNames);
      // 系统规则「子任务结束时唤醒负责人」只记了当时的进度，没有 wakeup 对象
      if (d.rule !== 'child_done') return '';
      // 阶段号可能是 0；进度是触发那一刻的（右栏唤醒区显示的是现在的进度）
      const title = e.details.stage != null ? tw('system.title_stage', { stage: d.stage }) : tw('system.title_all');
      return d.total ? `${title} · ${tw('system.progress', { done: d.total, total: d.total })}` : title;
    };
    // 改了又改回原值：照 Multica 留一行（灰字），写清中间改成过什么
    if (e.details.reverted) {
      const field = REVERT_FIELD[e.action] ? t(`field.${REVERT_FIELD[e.action]}`) : e.action;
      const steps = (e.details.via as string[] | undefined) ?? [];
      const label = (v: string) => (e.action === 'priority_changed' ? t(`priority.${v}`) : status(v));
      return steps.length
        ? t('activity.revertedVia', { who, field, via: steps.map(label).join('」→「'), to: label(d.to ?? '') })
        : t('activity.reverted', { who, field });
    }
    switch (e.action) {
      case 'created': {
        const requester = e.actor_type === 'employee' && requesterId ? catalog.actorName('member', requesterId) : '';
        return requester ? t('activity.createdFor', { who, requester }) : t('activity.created', { who });
      }
      case 'status_changed':
        return t('activity.status', { who, from: status(d.from), to: status(d.to) }) + via(status);
      case 'workflow_handoff':
        return d.to_id
          ? t('activity.workflowHandoff', { who, status: status(d.status), to: catalog.actorName(d.to_type, d.to_id) || t('activity.someone') })
          : t('activity.workflowStatus', { who, status: status(d.status) });
      case 'priority_changed':
        return t('activity.priority', { who, from: t(`priority.${d.from}`), to: t(`priority.${d.to}`) }) + via((p) => t(`priority.${p}`));
      case 'assignee_changed':
        return d.to_id
          ? t('activity.assignee', { who, to: catalog.actorName(d.to_type, d.to_id) || t('activity.someone') })
          : t('activity.unassigned', { who });
      case 'title_changed':
        return t('activity.title', { who, to: val(d.to) });
      case 'description_updated':
        return t('activity.description', { who });
      case 'archived':
        return t('activity.archived', { who });
      case 'unarchived':
        return t('activity.unarchived', { who });
      case 'start_date_changed':
        return t('activity.startDate', { who, to: val(d.to) });
      case 'due_date_changed':
        return t('activity.dueDate', { who, to: val(d.to) });
      case 'project_changed':
        return t('activity.project', { who, to: catalogProject(catalog, d.to)?.title ?? val(d.to && '…') });
      case 'parent_changed':
        return d.to ? t('activity.parent', { who }) : t('activity.parentRemoved', { who });
      case 'run_cancelled':
        return t('activity.runCancelled', { who, employee: catalog.actorName('employee', d.employee_id) || t('activity.someone') });
      case 'pr_auto_completed':
        return t('activity.prAutoCompleted', { prs: d.pull_requests || 'MR', to: status(d.to) });
      case 'pr_auto_complete_changed':
        return t(e.details.disabled ? 'activity.prAutoCompleteOff' : 'activity.prAutoCompleteOn', { who });
      case 'wakeup_created': {
        // 定时 / 周期规则的说明自己已带「唤醒」（「14:00 唤醒」「每小时唤醒」），不再套「设置了唤醒：」（照 Multica #9497）
        const w = e.details.wakeup as Wakeup | undefined;
        return w && !w.condition && w.kind !== 'event'
          ? t('activity.wakeupCreatedScheduled', { who, trigger: wakeup() })
          : t('activity.wakeupCreated', { who, trigger: wakeup() });
      }
      case 'wakeup_triggered':
        return t('activity.wakeupTriggered', { trigger: wakeup() });
      case 'child_attention':
        return t('activity.childAttention', { identifier: val(d.child_identifier), status: status(d.status) });
      case 'wakeup_timed_out':
        return t('activity.wakeupTimedOut', { trigger: wakeup() });
      case 'wakeup_paused':
        return t(`activity.wakeupPaused.${d.reason === 'max_fires' ? 'max_fires' : d.reason === 'loop' ? 'loop' : 'rate'}`, {
          trigger: wakeup(),
          limit: e.details.limit as number,
        });
      case 'wakeup_checkin':
        return d.note ? t('activity.wakeupCheckinNote', { who, note: d.note }) : t('activity.wakeupCheckin', { who });
      case 'squad_member_handoff': {
        const target = catalog.actorName(d.target_type === 'member' ? 'member' : 'employee', d.to) || t('activity.someone');
        if (d.reason === 'direct' || d.reason === 'leader_dispatch' || d.reason === 'human') {
          return t(d.reason === 'direct' && d.round ? 'activity.squadHandoffRound' : 'activity.squadHandedOff',
            { who, target, round: d.round });
        }
        if (d.reason === 'named_leader') return t('activity.squadHandedOff', { who, target });
        const reason = t(`activity.handoffReason.${d.reason || 'missing_recipient'}`);
        return t('activity.squadHandedBack', { who, target, reason });
      }
      case 'squad_leader_evaluated': {
        const outcome = t(`activity.evalOutcome.${d.outcome === 'no_action' || d.outcome === 'failed' ? d.outcome : 'action'}`);
        const squad = catalog.actorName('squad', d.squad_id) || t('activity.someone');
        return d.reason
          ? t('activity.squadEvaluatedReason', { who, squad, outcome, reason: d.reason })
          : t('activity.squadEvaluated', { who, squad, outcome });
      }
      case 'run_blocked':
        return t('activity.runBlockedSshDisabled', { employee: catalog.actorName('employee', d.employee_id) || t('activity.someone') });
      case 'blocked_on': {
        const blockers = e.details?.issues;
        const identifiers = Array.isArray(blockers) ? blockers.map((item) => item.identifier).join(', ') : d.identifier;
        if (!identifiers && !d.owner_id) return t('blocked.notSet');
        return identifiers
          ? t('activity.blockedOnIssue', { who, identifier: identifiers })
          : t('activity.blockedOn', {
              who,
              name: catalog.actorName(d.owner_type, d.owner_id) || val(d.owner_name),
              ask: val(d.ask),
            });
      }
      case 'duplicate_marked':
        return d.original_identifier ? t('activity.duplicateMarked', { who, identifier: val(d.original_identifier) })
          : t('activity.duplicateReferenceHidden', { who });
      case 'duplicate_unmarked':
        if (d.reason === 'original_deleted') return t('activity.duplicateUnmarkedDeleted');
        if (!d.original_identifier) return t('activity.duplicateReferenceHidden', { who });
        return d.to
          ? t('activity.duplicateUnmarkedTo', { who, identifier: val(d.original_identifier), status: status(d.to) })
          : t('activity.duplicateUnmarked', { who, identifier: val(d.original_identifier) });
      case 'duplicate_added':
        return d.duplicate_identifier ? t('activity.duplicateAdded', { who, identifier: val(d.duplicate_identifier) })
          : t('activity.duplicateReferenceHidden', { who });
      case 'duplicate_removed':
        return d.duplicate_identifier ? t('activity.duplicateRemoved', { who, identifier: val(d.duplicate_identifier) })
          : t('activity.duplicateReferenceHidden', { who });
      case 'labels_changed': {
        // 合并后的起点 / 终点比出增删；名字优先用现在的，标签删了用当时记下的
        const from = (e.details.from as string[] | undefined) ?? [];
        const to = (e.details.to as string[] | undefined) ?? [];
        const recorded = (e.details.names as Record<string, string> | undefined) ?? {};
        const names = (ids: string[]) =>
          ids.map((id) => catalog.labels.find((l) => l.id === id)?.name ?? recorded[id] ?? '…').join('、');
        const added = to.filter((id) => !from.includes(id));
        const removed = from.filter((id) => !to.includes(id));
        if (added.length && removed.length) return t('activity.labelsChanged', { who, added: names(added), removed: names(removed) });
        return added.length
          ? t('activity.labelsAdded', { who, names: names(added) })
          : t('activity.labelsRemoved', { who, names: names(removed) });
      }
      case 'employee_owner_transferred':
        return t('activity.ownerTransferred', {
          who,
          employee: catalog.actorName('employee', d.employee_id) || t('activity.someone'),
          to: catalog.actorName('member', d.to_owner_id) || t('activity.someone'),
        });
      case 'member_role_changed':
        return t('activity.memberRoleChanged', {
          who,
          member: catalog.actorName('member', d.user_id) || t('activity.someone'),
          from: ts(`roles.${d.from_role === 'owner' || d.from_role === 'admin' ? d.from_role : 'member'}`),
          to: ts(`roles.${d.to_role === 'owner' || d.to_role === 'admin' ? d.to_role : 'member'}`),
        });
      default:
        return t('activity.other', { who, action: e.action });
    }
  };
}

/** 改回原值那一行写的字段名 */
const REVERT_FIELD: Record<string, string> = {
  status_changed: 'status',
  priority_changed: 'priority',
  assignee_changed: 'assignee',
  title_changed: 'title',
  start_date_changed: 'startDate',
  due_date_changed: 'dueDate',
  project_changed: 'project',
  parent_changed: 'parent',
  labels_changed: 'labels',
};

/** 同一人对同一字段的连续修改在这段时间内合并成一行（照 Multica 合并，窗口按评审放宽到 5 分钟） */
export const COALESCE_MS = 5 * 60 * 1000;
/** 每条都带不同对象 / 审计信息的动态不合并（照 Multica NEVER_COALESCE_ACTIONS） */
const NEVER_COALESCE = new Set([
  'created',
  'workflow_handoff',
  'run_cancelled',
  'squad_leader_evaluated',
  'wakeup_created',
  'wakeup_triggered',
  'child_attention',
  'wakeup_timed_out',
  'wakeup_paused',
  'blocked_on',
  'squad_member_handoff',
  'duplicate_marked',
  'duplicate_unmarked',
  'duplicate_added',
  'duplicate_removed',
]);

export interface ActivityRow {
  /** 合并后的动态：时间、终值取最后一条，起点（from）取第一条；改状态 / 优先级的中间值记在 details.via */
  entry: ActivityEntry;
  count: number;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** 改了又改回去（紧急 → 低 → 紧急）：合并后起点和终点一样，这一行标 details.reverted */
function netNoop(row: ActivityRow): boolean {
  if (row.count < 2) return false;
  const d = row.entry.details;
  if ('from' in d && 'to' in d) return same(d.from, d.to);
  if ('from_id' in d || 'to_id' in d) return same(d.from_id, d.to_id) && same(d.from_type, d.to_type);
  return false;
}

/** 合并时记下中间值的动作：「待办 → 进行中」再「进行中 → 待规划」写成「从待办改为待规划（中间经过进行中）」，不丢中间那一步 */
const VIA_ACTIONS = new Set(['status_changed', 'priority_changed']);

/**
 * 一段连续动态 → 显示的行：同一人同一动作、离上一次不超过 5 分钟的合并成一行（×N），
 * 合并后终值等于起点的整行照 Multica 仍留着（不藏审计痕迹），标 details.reverted、灰字写「改为…后又改回…」。
 */
export function coalesceActivities(entries: ActivityEntry[]): ActivityRow[] {
  const rows: ActivityRow[] = [];
  // 时间线按时间升序：同一人同一动作只可能并进它最近的那一行（最近的都超 5 分钟，更早的只会更远），按键记最后一行即可
  const lastOf = new Map<string, ActivityRow>();
  for (const e of entries) {
    const key = `${e.action}\0${e.actor_type}\0${e.actor_id}`;
    const last = NEVER_COALESCE.has(e.action) ? undefined : lastOf.get(key);
    const row = last && Math.abs(Date.parse(e.created_at) - Date.parse(last.entry.created_at)) <= COALESCE_MS ? last : undefined;
    if (!row) {
      const fresh = { entry: e, count: 1 };
      rows.push(fresh);
      lastOf.set(key, fresh);
      continue;
    }
    const first = row.entry.details;
    const details: Record<string, unknown> = { ...e.details };
    for (const k of ['from', 'from_id', 'from_type']) if (k in first) details[k] = first[k];
    if (VIA_ACTIONS.has(e.action)) details.via = [...((first.via as unknown[] | undefined) ?? []), first.to];
    // 标签动态带当时的标签名：合并后保留每一条记下的
    if (first.names || details.names) details.names = { ...(first.names as object), ...(details.names as object) };
    row.entry = { ...e, details };
    row.count += 1;
  }
  return rows.map((r) => (netNoop(r) ? { ...r, entry: { ...r.entry, details: { ...r.entry.details, reverted: true } } } : r));
}

/** 动态行左边的图标：改状态 / 优先级 / 日期 / 唤醒用对应图标，其余用操作人头像（照 Multica） */
function activityIcon(entry: ActivityEntry, catalog: ReturnType<typeof useIssueCatalog>): ReactNode {
  const d = entry.details as Record<string, string | undefined>;
  const status = (key?: string) => <StatusIcon status={catalog.status(key ?? '')} className="h-4 w-4" />;
  switch (entry.action) {
    case 'status_changed':
      return d.to ? status(d.to) : null;
    case 'workflow_handoff':
      return status(d.status);
    case 'duplicate_marked':
      return <StatusIcon category="closed" className="h-4 w-4" />;
    case 'priority_changed':
      return d.to ? <PriorityIcon priority={d.to} className="h-4 w-4" /> : null;
    case 'start_date_changed':
      return <CalendarClock className="h-4 w-4 text-[var(--text-secondary)]" />;
    case 'due_date_changed':
      return <Calendar className="h-4 w-4 text-[var(--text-secondary)]" />;
    case 'labels_changed':
      return <Tag className="h-4 w-4 text-[var(--text-secondary)]" />;
    default:
      if (entry.action.startsWith('wakeup_')) return <AlarmClock className="h-4 w-4 text-[var(--text-secondary)]" />;
      return null;
  }
}

/** 动态那句话里的操作人加粗（句子是整条翻译文案，按名字在句中的第一处切开） */
function BoldActor({ text, name }: { text: string; name: string }) {
  const i = name ? text.indexOf(name) : -1;
  if (i < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, i)}
      <span className="font-medium text-[var(--text-primary)]">{name}</span>
      {text.slice(i + name.length)}
    </>
  );
}

function ActivityLine({ row, requesterId }: { row: ActivityRow; requesterId?: string | null }) {
  const { t, i18n } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const sentence = useActivitySentence(requesterId);
  const timeLabel = useTimeLabel();
  const { entry, count } = row;
  const name = entry.actor_type === 'system' ? t('activity.system') : catalog.actorName(entry.actor_type, entry.actor_id);
  const reverted = !!entry.details.reverted;
  return (
    <div
      className={cn('flex items-center gap-3 py-1 text-13', reverted ? 'text-[var(--text-tertiary)]' : 'text-[var(--text-secondary)]')}
      data-activity={entry.action}
      data-reverted={reverted || undefined}
    >
      <span className="flex w-4 shrink-0 justify-center">
        {activityIcon(entry, catalog) ?? <ActorAvatar type={entry.actor_type} id={entry.actor_id} name={name} hoverCard />}
      </span>
      <span className="min-w-0 flex-1">
        <BoldActor text={sentence(entry)} name={name} />
      </span>
      {count > 1 && (
        <span className="shrink-0 rounded bg-[var(--surface-chip)] px-1.5 text-xs font-medium tabular-nums" data-coalesced={count}>
          {t('activity.coalesced', { count })}
        </span>
      )}
      <TeamTip text={new Date(entry.created_at).toLocaleString(i18n.language)}>
        <span className="shrink-0 cursor-default text-12">{timeLabel(entry.created_at)}</span>
      </TeamTip>
    </div>
  );
}

/** 最后一段动态展开时最多直接显示这么多行，更早的收在「展开更早 N 条动态」后面（照 Multica） */
const LAST_BLOCK_VISIBLE = 8;

/**
 * 两条评论之间的一段动态（照 Multica ActivityBlock）：两行以上时默认折成一行「› N 条动态」，
 * 最后一段默认展开（回答「刚刚发生了什么」）。
 */
const ActivityBlock = memo(function ActivityBlock({
  id,
  rows,
  expanded,
  onToggle: toggle,
  trailing,
  requesterId,
}: {
  id: string;
  rows: ActivityRow[];
  expanded: boolean;
  onToggle: (id: string) => void;
  trailing: boolean;
  requesterId?: string | null;
}) {
  const onToggle = () => toggle(id);
  const { t } = useTranslation('teamIssues');
  const [showOlder, setShowOlder] = useState(false);
  const toggleClass = 'flex items-center gap-1.5 py-1 text-13 text-[var(--text-secondary)] hover:text-[var(--text-primary)]';
  if (rows.length === 1) return <ActivityLine row={rows[0]} requesterId={requesterId} />;
  if (!expanded) {
    return (
      <button type="button" aria-expanded={false} className={toggleClass} onClick={onToggle} data-activity-block>
        <ChevronRight className="h-3.5 w-3.5 shrink-0" />
        {t('activity.count', { count: rows.length })}
      </button>
    );
  }
  const hidden = trailing && !showOlder ? Math.max(0, rows.length - LAST_BLOCK_VISIBLE) : 0;
  return (
    <div data-activity-block>
      {hidden > 0 ? (
        <button type="button" className={toggleClass} onClick={() => setShowOlder(true)}>
          <ChevronRight className="h-3.5 w-3.5 shrink-0" />
          {t('activity.showOlder', { count: hidden })}
        </button>
      ) : (
        <button type="button" aria-expanded className={toggleClass} onClick={onToggle}>
          <ChevronDown className="h-3.5 w-3.5 shrink-0" />
          {t('activity.count', { count: rows.length })}
        </button>
      )}
      {rows.slice(hidden).map((r) => (
        <ActivityLine key={r.entry.id} row={r} requesterId={requesterId} />
      ))}
    </div>
  );
});

// ---------------------------------------------------------------------------
// 评论
// ---------------------------------------------------------------------------

/** 超过这么长的评论默认折叠成两行预览（点「展开全文」展开，正文末尾「收起评论」折回） */
const LONG_COMMENT_CHARS = 1500;
const LONG_COMMENT_LINES = 24;

export function isLongComment(content: string): boolean {
  return content.length > LONG_COMMENT_CHARS || content.split('\n').length > LONG_COMMENT_LINES;
}

const previewText = (content: string) =>
  displayMentions(content)
    .replace(/[#*>`_~|]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

const SUPPLEMENT_TONE: Record<TeamSupplement['status'], string> = {
  pending: 'text-[var(--text-tertiary)]',
  delivering: 'text-[var(--text-tertiary)]',
  delivered: 'text-[var(--text-secondary)]',
  failed: 'text-[var(--error-fg)]',
};

/** 发评论 / 编辑 / 设为结论直接改时间线；没接的地方（预览、测试）退回整条重取 */
interface TimelineEdits {
  upsert?: (c: TeamComment) => void;
  update?: (fn: (entries: TimelineEntry[]) => TimelineEntry[]) => void;
}
const TimelineEditsContext = createContext<TimelineEdits>({});

/** 整串收起时挂在串首评论头部的控制：预览 + 回复数 + 展开收起箭头 */
interface ThreadFold {
  folded: boolean;
  replyCount: number;
  onToggle: () => void;
}

const CommentCard = memo(function CommentCard({
  comment,
  root,
  issue,
  runs,
  supplement,
  repeat,
  fold,
  onChanged,
}: {
  comment: TeamComment;
  root: TeamComment;
  issue: TeamIssue;
  runs: TeamRun[];
  supplement?: TeamSupplement;
  /** 同样的运行报错一共几次（合并后只显示这一条） */
  repeat?: number;
  /** 只有讨论首条带：整串收起 */
  fold?: ThreadFold;
  onChanged: () => void;
}) {
  const { t, i18n } = useTranslation('teamIssues');
  const { imageLayout } = useComposerPrefs();
  const { t: tr } = useTranslation('teamRuns');
  const catalog = useIssueCatalog();
  const edits = useContext(TimelineEditsContext);
  const dialog = useOptionalConfirmDialog();
  const timeLabel = useTimeLabel();
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const runAction = useRunAction(onChanged);
  // 时间线里 `type` 是条目种类（comment），评论自己的类型在 comment_type
  const kind = (comment as Partial<CommentEntry>).comment_type ?? comment.type;
  const statusLabel = useStatusLabel();
  // 平台写的句子（卡住纠偏、委派回传）按 details 用当前语言显示；人写的照原文
  const text = platformSentence(t, comment.details, (key) => statusLabel(catalog.status(key), key)) ?? comment.content;
  const long = kind !== 'system' && isLongComment(text);
  const [expanded, setOpen] = useState(!long);
  const [logShown, setShowLog] = useState(false);
  const [transcript, setTranscript] = useState<TeamRun | null>(null);
  const sourceRun = kind !== 'system' && comment.source_run_id ? runs.find((r) => r.id === comment.source_run_id) : undefined;
  // 查找词在收起的正文 / 报错原文里时跟着展开
  const found = useFindHit(() => [displayMentions(text)]);
  const open = expanded || found;
  const showLog = logShown || found;
  const ctx = useContextMenu();
  const focus = useCommentFocus();
  useEffect(() => {
    if (focus.target === comment.id) setOpen(true);
  }, [focus.target, comment.id]);
  const highlight = focus.highlighted === comment.id && 'rounded-md bg-[color-mix(in_srgb,var(--accent-cta-bg)_10%,transparent)]';
  const subIssue = focus.onCreateSubIssue && kind === 'comment' ? focus.onCreateSubIssue : undefined;
  const me = catalog.me;
  const isMine = comment.author_type === 'member' && comment.author_id === me?.user_id;
  const isAdmin = me?.role === 'owner' || me?.role === 'admin';
  const canEdit = isMine || (isAdmin && comment.author_type !== 'employee');
  const canDelete = isMine || isAdmin;
  const isRoot = comment.id === root.id;
  const isConclusion = root.conclusion_comment_id === comment.id;
  /** 运行失败时系统替数字员工记下的报错（照 Multica system comment）：标成「运行报错」、原文用等宽小字，带重试。
   *  平台自己发的提示（作者是系统：@ 没触发、卡住待人处理）不是报错，照普通评论显示 */
  const runError = kind === 'system' && comment.author_type !== 'system';
  const name = comment.author_type === 'system' ? t('activity.system') : catalog.actorName(comment.author_type, comment.author_id);

  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      setError(null);
      onChanged();
    } catch (e) {
      setError(decodeTeamError(e).message);
    }
  };
  /** 设为结论 / 重新打开：先改本地，失败再回滚并提示（照 Multica useResolveComment） */
  const resolve = async (next: Resolution | null, call: () => Promise<unknown>) => {
    if (!edits.update) return act(call);
    const before = resolutionOf(root);
    edits.update((es) => applyResolution(es, root.id, next));
    try {
      await call();
    } catch (e) {
      edits.update((es) => applyResolution(es, root.id, before));
      toast.error(decodeTeamError(e).message);
    }
  };
  const resolved = (conclusionId: string | null): Resolution => ({
    resolved_at: new Date().toISOString(),
    resolved_by_type: 'member',
    resolved_by_id: me?.user_id ?? null,
    conclusion_comment_id: conclusionId,
  });
  const removal = useAttachmentRemoval(onChanged, setError);
  const react = (emoji: string, mine: boolean) =>
    act(() =>
      mine
        ? teamApi.del(`/team/v1/comments/${comment.id}/reactions`, { emoji })
        : teamApi.post(`/team/v1/comments/${comment.id}/reactions`, { emoji }),
    );

  // 分组照 Multica：解决 / 编辑 | 复制 / 创建子任务 | 删除（单独一组）
  const toggleItem = isRoot ? (
    root.resolved_at ? (
      <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={() => void resolve(null, () => teamApi.del(`/team/v1/comments/${root.id}/resolve`))}>
        <RotateCcw className="h-3.5 w-3.5" />
        {t('comment.reopen')}
      </DropdownMenuItem>
    ) : (
      <DropdownMenuItem
        className={MENU_ITEM_CLASS}
        onSelect={() => void resolve(resolved(null), () => teamApi.post(`/team/v1/comments/${root.id}/resolve`))}
      >
        <CheckCircle2 className="h-3.5 w-3.5" />
        {t('comment.resolve')}
      </DropdownMenuItem>
    )
  ) : (
    !isConclusion && (
      <DropdownMenuItem
        className={MENU_ITEM_CLASS}
        onSelect={() => void resolve(resolved(comment.id), () => teamApi.post(`/team/v1/comments/${comment.id}/resolve`))}
      >
        <CheckCircle2 className="h-3.5 w-3.5" />
        {t('comment.markConclusion')}
      </DropdownMenuItem>
    )
  );
  const hasReplies = isRoot && (fold?.replyCount ?? 0) > 0;
  const menuItems = (
    <>
      {toggleItem}
      {canEdit && (
        <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={() => setEditing(true)}>
          <Pencil className="h-3.5 w-3.5" />
          {t('action.edit')}
        </DropdownMenuItem>
      )}
      {(canEdit || toggleItem) && <DropdownMenuSeparator />}
      {/* 照 Multica 每条评论都能复制原文（Markdown）；复制链接没有：桌面端没有网页地址（ADR-0024 第 17 条） */}
      <DropdownMenuItem
        className={MENU_ITEM_CLASS}
        onSelect={() =>
          void navigator.clipboard
            .writeText(comment.content)
            .then(() => toast.success(t('comment.copied')))
            .catch(() => toast.error(t('comment.copyFailed')))
        }
      >
        <Copy className="h-3.5 w-3.5" />
        {t('comment.copy')}
      </DropdownMenuItem>
      {subIssue && (
        <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={() => subIssue(comment.id)}>
          <MessageSquarePlus className="h-3.5 w-3.5" />
          {t('sourceContext.createAction')}
        </DropdownMenuItem>
      )}
      {canDelete && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="danger"
            className={MENU_ITEM_CLASS}
            onSelect={async () => {
              const ok = dialog
                ? await dialog.confirm({
                    title: t('comment.deleteTitle'),
                    description: t(hasReplies ? 'comment.deleteDescription' : 'comment.deleteDescriptionNoReplies'),
                    confirmText: t('action.delete'),
                    confirmVariant: 'destructive',
                  })
                : true;
              if (ok) void act(() => teamApi.del(`/team/v1/comments/${comment.id}`));
            }}
          >
            <Trash2 className="h-3.5 w-3.5" />
            {t('action.delete')}
          </DropdownMenuItem>
        </>
      )}
    </>
  );

  if (comment.deleted_at) {
    return (
      <div className={cn('py-1.5 text-sm italic text-[var(--text-tertiary)] transition-colors', highlight)} data-comment-id={comment.id} data-deleted>
        {t('comment.deleted')}
      </div>
    );
  }
  return (
    <div
      className={cn('group py-2 transition-colors', highlight)}
      data-comment-id={comment.id}
      data-highlighted={highlight ? true : undefined}
      onContextMenu={ctx.onContextMenu}
    >
      {ctx.menu(menuItems, { className: 'z-[10001]' })}
      {/* 头部照 Multica：头像 + 作者 + 时间，右边「…」常驻，回复 / 表情悬停出现；正文长时头部吸顶，读到底还看得见是谁说的 */}
      <div
        className={cn(
          'flex min-w-0 items-center gap-2 text-xs',
          !fold?.folded && 'sticky top-0 z-10 bg-[var(--msg-user-bg)]',
          !fold?.folded && highlight && 'bg-[color-mix(in_srgb,var(--accent-cta-bg)_10%,var(--msg-user-bg))]',
        )}
        data-comment-header
      >
        <ActorAvatar type={comment.author_type} id={comment.author_id} name={name} hoverCard size="md" />
        <span className="min-w-0 truncate text-14 font-medium text-[var(--text-primary)]">{name}</span>
        {kind === 'progress_update' && (
          <span className="shrink-0 rounded bg-[var(--surface-chip)] px-1 text-[var(--text-secondary)]">{t('comment.progress')}</span>
        )}
        {runError && (
          <span className="shrink-0 rounded bg-[var(--error-bg)] px-1 text-[var(--error-fg)]" data-system-comment>
            {t('comment.systemTag')}
          </span>
        )}
        {runError && repeat && repeat > 1 && (
          <TeamTip text={t('comment.repeated', { count: repeat })}>
            <span className="shrink-0 font-medium text-[var(--error-fg)]" data-repeat={repeat}>×{repeat}</span>
          </TeamTip>
        )}
        {isConclusion && (
          <span className="flex shrink-0 items-center gap-0.5 text-12 font-medium text-[var(--diff-add-fg)]">
            <Star className="h-3 w-3" />
            {t('comment.conclusion')}
          </span>
        )}
        <TeamTip text={new Date(comment.created_at).toLocaleString(i18n.language)}>
          <span className="shrink-0 cursor-default text-12 text-[var(--text-secondary)]">{timeLabel(comment.created_at)}</span>
        </TeamTip>
        {comment.updated_at !== comment.created_at && comment.revision > 1 && (
          <span className="shrink-0 text-[var(--text-secondary)]">{t('comment.edited')}</span>
        )}
        {kind !== 'system' && comment.author_type === 'employee' && sourceRun?.trigger_source === 'wakeup' && (
          <span
            className="inline-flex min-w-0 max-w-64 shrink items-center gap-1 rounded-sm bg-[var(--surface-chip)] px-1.5 py-0.5 text-11 text-[var(--text-secondary)]"
            data-wakeup-source
          >
            <Bell className="h-3 w-3 shrink-0" aria-hidden />
            <span className="truncate">{t('comment.wakeupSource')}</span>
          </span>
        )}
        {sourceRun && (
          <TeamTip text={tr('inline.fullLog')}>
            <button
              type="button"
              aria-label={tr('inline.fullLog')}
              className="shrink-0 rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
              data-comment-run-log={sourceRun.id}
              onClick={() => setTranscript(sourceRun)}
            >
              <ScrollText className="h-3.5 w-3.5" />
            </button>
          </TeamTip>
        )}
        {fold?.folded ? (
          <>
            <span className="min-w-0 flex-1 truncate text-[var(--text-secondary)]" data-thread-preview>
              {previewText(text)}
            </span>
            {fold.replyCount > 0 && (
              <span className="shrink-0 text-[var(--text-secondary)]" data-thread-replies>
                {t('comment.replyCount', { count: fold.replyCount })}
              </span>
            )}
          </>
        ) : (
          <span className="flex-1" />
        )}
        <span className="flex shrink-0 items-center gap-0.5 text-[var(--text-secondary)]">
          {fold && (
            <TeamTip text={fold.folded ? t('comment.expandThread') : t('comment.collapseThread')}>
              <button
                type="button"
                aria-expanded={!fold.folded}
                aria-label={fold.folded ? t('comment.expandThread') : t('comment.collapseThread')}
                className="rounded p-1 hover:bg-[var(--surface-hover)]"
                data-thread-fold
                onClick={fold.onToggle}
              >
                <ChevronRight className={cn('h-4 w-4 transition-transform', !fold.folded && 'rotate-90')} />
              </button>
            </TeamTip>
          )}
          {!fold?.folded && (
          <>
          <EmojiPicker
            onPick={(e) => void react(e, comment.reactions.some((r) => r.emoji === e && r.actor_id === me?.user_id))}
            trigger={
              <button type="button" aria-label={t('comment.react')} className="rounded p-1 hover:bg-[var(--surface-hover)]">
                <SmilePlus className="h-3.5 w-3.5" />
              </button>
            }
          />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" aria-label={t('comment.more')} className="rounded p-1 hover:bg-[var(--surface-hover)]">
                <MoreHorizontal className="h-4 w-4" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="z-[10001]">
              {menuItems}
            </DropdownMenuContent>
          </DropdownMenu>
          </>
          )}
        </span>
      </div>
      {!fold?.folded && (
      <div className="pl-8">
        {editing ? (
          <div className="mt-1">
            <CommentComposer
              issue={issue}
              runs={runs}
              editing={comment}
              autoFocus
              onSent={(c) => {
                setEditing(false);
                if (edits.upsert) edits.upsert(c);
                else onChanged();
              }}
              onCancel={() => setEditing(false)}
            />
          </div>
        ) : (
          <>
            {runError ? (
              <div data-comment-content={comment.id}>
                {/* 原因和建议在标题下的失败卡片里，这里的报错原文（多是 git 输出）默认收起 */}
                <div className="-ml-1.5 mt-0.5 flex flex-wrap items-center gap-1">
                  <button
                    type="button"
                    aria-expanded={showLog}
                    className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                    onClick={() => setShowLog(!showLog)}
                  >
                    <ChevronRight className={cn('h-3 w-3 transition-transform', showLog && 'rotate-90')} />
                    {showLog ? t('comment.hideLog') : t('comment.showLog')}
                  </button>
                  {comment.source_run_id && (
                    <button
                      type="button"
                      className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-60"
                      disabled={runAction.pending(retryPath({ id: comment.source_run_id }))}
                      onClick={() => void runAction.call(retryPath({ id: comment.source_run_id! }), undefined, { fresh: false })}
                    >
                      {runAction.pending(retryPath({ id: comment.source_run_id })) ? <Spinner size={12} /> : <RotateCcw className="h-3 w-3" />}
                      {t('comment.retryRun')}
                    </button>
                  )}
                </div>
                {showLog && (
                  <pre className="mt-1 whitespace-pre-wrap break-words rounded-md bg-[var(--surface-chip)] px-2 py-1.5 font-mono text-xs text-[var(--text-secondary)]">
                    {comment.content}
                  </pre>
                )}
              </div>
            ) : open ? (
              // 正文和 Solo 消息正文同一档字号（TeamMarkdown 自带 text-sm，这里覆盖它的外层）
              <div data-comment-content={comment.id} className="mt-0.5 text-[var(--text-primary)] [&>div]:text-15 [&>div]:leading-[1.6]">
                <TeamMarkdown content={text} attachments={comment.attachments} compactImages={imageLayout === 'thumbnails'} cacheStaticComment />
                {long && expanded && (
                  <button
                    type="button"
                    className="mt-1 inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                    data-comment-collapse={comment.id}
                    data-find-ignore
                    onClick={() => setOpen(false)}
                  >
                    {t('comment.collapseComment')}
                    <ChevronUp className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            ) : (
              <button
                type="button"
                className="mt-0.5 block w-full text-left text-15 leading-[1.6] text-[var(--text-secondary)]"
                onClick={() => setOpen(true)}
              >
                <span className="line-clamp-2" data-comment-preview={comment.id}>
                  {previewText(text)}
                </span>
                <span className="mt-1 inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-hover)]">
                  {t('comment.expandFull')}
                  <ChevronDown className="h-3.5 w-3.5" />
                </span>
              </button>
            )}
          </>
        )}
        {/* 从正文嵌入的图 / 文件卡片在正文里显示，不在这里再列 */}
        <AttachmentCards attachments={comment.attachments.filter((a) => !a.embedded)} {...removal} imageLayout={imageLayout} />
        <Reactions reactions={comment.reactions} meId={me?.user_id} onToggle={(e, mine) => void react(e, mine)} />
        {supplement && (
          <div className={cn('mt-1 text-xs', SUPPLEMENT_TONE[supplement.status])} data-supplement={supplement.status}>
            {t(`steer.status.${supplement.status}`)}
            {supplement.failure_reason ? `：${supplement.failure_reason}` : ''}
          </div>
        )}
        {error && <div className="mt-1 text-xs text-[var(--error-fg)]">{error}</div>}
      </div>
      )}
      {transcript && <RunTranscriptDialog run={transcript} onClose={() => setTranscript(null)} onChanged={onChanged} />}
    </div>
  );
});

const Thread = memo(function Thread({
  root,
  replies,
  issue,
  runs,
  supplements,
  repeat,
  liveRuns,
  runTargeted,
  onChanged,
  scroller,
}: {
  root: TeamComment;
  replies: TeamComment[];
  issue: TeamIssue;
  runs: TeamRun[];
  /** 由这一串里某条评论叫起来、该在回复框上方画运行块的运行 */
  liveRuns: TeamRun[];
  runTargeted?: boolean;
  supplements: Record<string, TeamSupplement>;
  /** 首条是合并过的运行报错时，它一共出现了几次 */
  repeat?: number;
  onChanged: () => void;
  scroller?: HTMLElement | null;
}) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const draftKey = draftKeys.reply(issue.space_id, issue.id, root.id);
  const [expanded, setExpanded] = useResolvedExpanded(issue.id, root.id);
  const edits = useContext(TimelineEditsContext);
  const [threadFolded, toggleThread] = useThreadFold(issue.id, root.id);
  const { target } = useCommentFocus();
  // 回复框常驻但懒挂载（LazyReplyComposer）；点「回复」图标、加批注时唤醒并把光标送进去
  const [focusToken, setFocusToken] = useState(0);
  const focusReply = useCallback(() => setFocusToken((n) => n + 1), []);
  const sources = useMemo(
    () =>
      [root, ...replies]
        .filter((c) => !c.deleted_at && !c.quick_action_id)
        .map((c) => ({ id: c.id, name: catalog.actorName(c.author_type, c.author_id), revision: c.revision })),
    [root, replies, catalog],
  );
  const annotate = useCommentAnnotations({
    draftKey, sources, onAdded: focusReply,
    onSendRequested: () => {
      setExpanded(true);
      if (threadFolded) toggleThread();
    },
  });
  const canReplyTo = (id: string) => sources.some((s) => s.id === id);
  const resolved = Boolean(root.resolved_at);
  const thread = resolveThreadVisibility(resolved, expanded, root.conclusion_comment_id, Boolean(root.quick_action_id));
  // 直接打开某条历史评论时可以临时展开它所在的讨论。查找只在可见范围中选择。
  const targeted = runTargeted || Boolean(target && (target === root.id || replies.some((r) => r.id === target)));
  const targetHidden = targeted && (thread.summaryOnly
    || (thread.onlyReplyId !== undefined && (runTargeted || (target !== root.id && target !== thread.onlyReplyId))));
  const folded = threadFolded && !targeted;
  const barFolded = thread.summaryOnly && !targetHidden;
  const onlyReplyId = targetHidden ? undefined : thread.onlyReplyId;
  const shown = onlyReplyId === undefined ? replies : replies.filter((r) => r.id === onlyReplyId);
  const deferReplies = shown.length > 12 || (shown.length > 1 && shown.reduce((length, reply) =>
    length + (reply.deleted_at ? 0 : reply.content.length), 0) >= 12_000);
  const shownRuns = onlyReplyId === undefined ? liveRuns
    : liveRuns.filter((r) => r.trigger_comment_id === root.id || r.trigger_comment_id === onlyReplyId);
  const hidden = replies.length - shown.length;
  const rootFold = useMemo(
    () => ({ folded, replyCount: replies.length, onToggle: toggleThread }),
    [folded, replies.length, toggleThread],
  );
  const card = (c: TeamComment) =>
    c.quick_action_id && !c.deleted_at ? (
      <div key={c.id} className="py-1.5" data-comment-id={c.id} data-quick-action={c.quick_action_id}>
        <QuickActionCommentCard comment={c} authorName={catalog.actorName(c.author_type, c.author_id) || t('activity.someone')} />
      </div>
    ) : (
      <CommentCard
        key={c.id}
        comment={c}
        root={root}
        issue={issue}
        runs={runs}
        supplement={supplements[c.id]}
        repeat={c.id === root.id ? repeat : undefined}
        fold={c.id === root.id ? rootFold : undefined}
        onChanged={onChanged}
      />
    );
  // 快捷操作卡片自带边框，不再加内边距；其余讨论的内边距落在每一行里，分隔线才能通栏
  const pad = root.quick_action_id ? '' : 'px-4';
  const who = (type: string | null, id: string | null) => (type === 'system' ? t('activity.system') : catalog.actorName(type, id) || t('activity.someone'));
  return (
    <article
      ref={annotate.cardRef}
      {...annotate.captureProps}
      className={cn(
        // 和 Solo 用户气泡同一个不透明表面（开壁纸也读得清）；快捷操作卡片自带边框
        !root.quick_action_id && 'rounded-xl border border-[var(--msg-user-border)] bg-[var(--msg-user-bg)] py-1',
      )}
      data-thread={root.id}
      data-resolved={resolved || undefined}
    >
      {barFolded ? (
        <ResolvedThreadBar
          author={root.deleted_at ? t('comment.deleted') : who(root.author_type, root.author_id)}
          preview={root.deleted_at ? '' : previewText(root.content)}
          resolvedBy={who(root.resolved_by_type, root.resolved_by_id)}
          replyCount={replies.filter((r) => !r.deleted_at).length}
          onExpand={() => setExpanded(true)}
        />
      ) : (
        <>
          {resolved && (
            <div className={cn('flex items-center gap-1 pt-1 text-xs text-[var(--text-secondary)]', pad)}>
              <CheckCircle2 className="h-3.5 w-3.5" />
              {t('comment.resolvedBy', { who: who(root.resolved_by_type, root.resolved_by_id) })}
            </div>
          )}
          <div className={pad}>{card(root)}</div>
          {!folded && (
            <>
              {/* 回复和串首同宽，条与条之间一道通栏分隔线 */}
              {shown.length > 0 && (
                <div className="divide-y divide-[var(--border-default)] border-t border-[var(--border-default)]">
                  {shown.map((c) => (
                    <DeferredTimelineReply key={c.id} id={c.id} revision={c.revision} className={pad}
                      targeted={target === c.id} scroller={scroller} virtualize={deferReplies}>
                      {card(c)}
                    </DeferredTimelineReply>
                  ))}
                </div>
              )}
              {hidden > 0 && (
                <button
                  type="button"
                  className={cn('flex w-full items-center gap-1 py-1 text-xs text-[var(--text-secondary)] hover:underline', pad)}
                  onClick={() => setExpanded(true)}
                >
                  <ChevronRight className="h-3 w-3" />
                  {t('comment.showReplies', { count: hidden })}
                </button>
              )}
              {resolved && expanded && (
                <button
                  type="button"
                  className={cn('flex w-full items-center gap-1 py-1 text-xs text-[var(--text-secondary)] hover:underline', pad)}
                  onClick={() => setExpanded(false)}
                >
                  <ChevronDown className="h-3 w-3" />
                  {t('comment.collapse')}
                </button>
              )}
              {shownRuns.length > 0 && (
                <div className={pad}>
                  {shownRuns.map((r) => (
                    <InlineRunBlock key={r.id} run={r} onChanged={onChanged} showFinalOutput />
                  ))}
                </div>
              )}
              {!root.deleted_at && (
                // 回复框没有外框：头像 + 一行占位字，上沿一道通栏分隔线
                <div className={cn('flex items-start gap-2 border-t border-[var(--border-default)] py-1.5', pad)}>
                  <ActorAvatar
                    type="member"
                    id={catalog.me?.user_id}
                    name={catalog.me?.display_name || catalog.me?.username || ''}
                    hoverCard
                    size="md" className="mt-1"
                  />
                  <div className="min-w-0 flex-1">
                    <LazyReplyComposer
                      issue={issue}
                      runs={runs}
                      parentId={root.id}
                      thread={[root, ...replies]}
                      focusToken={focusToken}
                      canReplyTo={canReplyTo}
                      onSent={(c) => {
                        if (edits.upsert) edits.upsert(c);
                        else onChanged();
                        revealThread(root.id);
                      }}
                    />
                  </div>
                </div>
              )}
            </>
          )}
        </>
      )}
      {annotate.popup}
    </article>
  );
});

type Block = { kind: 'activities'; id: string; rows: ActivityRow[] } | { kind: 'thread'; root: CommentEntry };
type Item = Block | { kind: 'loose'; run: TeamRun };

/** 时间线 → 段：评论线程各自一段，两条评论之间的动态合成一段（回复在线程里，不打断动态段） */
export function timelineBlocks(entries: TimelineEntry[]): Block[] {
  const blocks: Block[] = [];
  let run: ActivityEntry[] = [];
  const flush = () => {
    const rows = coalesceActivities(run);
    if (rows.length) blocks.push({ kind: 'activities', id: run[0].id, rows });
    run = [];
  };
  for (const e of mergeHandoffs(entries)) {
    if (e.type === 'activity') run.push(e);
    else if (e.id === e.thread_root_id) {
      flush();
      blocks.push({ kind: 'thread', root: e });
    }
  }
  flush();
  return blocks;
}

const NO_COMMENTS: TeamComment[] = [];

/** 视口上下各多画 800px（照 Multica）：快速滚动时不见空白 */
const VIEWPORT_EXTRA = { top: 800, bottom: 800 };
const itemKey = (_i: number, b: Item) => (b.kind === 'thread' ? `thread:${b.root.id}` : b.kind === 'activities' ? `activities:${b.id}` : `run:${b.run.id}`);
/** Virtuoso 的列表容器：保留 role="feed"（模块级，引用稳定） */
const FeedList = forwardRef<HTMLDivElement, HTMLAttributes<HTMLDivElement>>(function FeedList(props, ref) {
  return <div {...props} ref={ref} role="feed" />;
});
const TIMELINE_COMPONENTS: Components<Item> = { List: FeedList };
const NO_RUNS: TeamRun[] = [];

/** 每串的数组：内容和上一份逐项相同就沿用上一份，让 memo 的 Thread 在别的串变化时不重画 */
function reuseGroups<T>(prev: Map<string, T[]>, next: Map<string, T[]>): Map<string, T[]> {
  for (const [k, v] of next) {
    const p = prev.get(k);
    if (p && p.length === v.length && p.every((x, i) => x === v[i])) next.set(k, p);
  }
  return next;
}

export const Timeline = memo(function Timeline({
  issue,
  entries,
  runs,
  supplements,
  onChanged,
  onComment,
  onUpdate,
  scroller,
  runsLoaded = true,
  unreadRunId,
}: {
  issue: TeamIssue;
  entries: TimelineEntry[];
  runs: TeamRun[];
  supplements: Record<string, TeamSupplement>;
  onChanged: () => void;
  /** 发出 / 编辑后的评论直接并进时间线；不传就整条重取 */
  onComment?: (c: TeamComment) => void;
  /** 乐观改时间线（设为结论 / 重新打开）；不传就等重取 */
  onUpdate?: (fn: (entries: TimelineEntry[]) => TimelineEntry[]) => void;
  /**
   * 正文栏的滚动容器，Virtuoso 的 customScrollParent（照 Multica）：null = 还没拿到，画骨架；
   * 不传（单测 / 没有滚动容器的地方）= 平铺全部
   */
  scroller?: HTMLElement | null;
  /** 运行列表第一次取回来了：没取回来时不记「已知运行」，免得首批当成新到 */
  runsLoaded?: boolean;
  /** 置顶未读链接指向一轮没有跟帖的运行，即使它没有输出，也给出可定位的运行块。 */
  unreadRunId?: string | null;
}) {
  const newRunIds = useNewRunIds(issue.id, runsLoaded ? runs : undefined);
  const edits = useMemo(() => ({ upsert: onComment, update: onUpdate }), [onComment, onUpdate]);
  /** 用户点过的动态段：id → 展开 / 收起（没点过的按默认：最后一段展开，其余收起） */
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const repliesCache = useRef(new Map<string, TeamComment[]>());
  const replies = useMemo(() => {
    const next = new Map<string, TeamComment[]>();
    for (const c of entries) {
      // 删掉的回复不画（照 Multica：只有讨论首条留「已删除」占位），它的子回复平铺在原处
      if (c.type !== 'comment' || c.id === c.thread_root_id || c.deleted_at) continue;
      const list = next.get(c.thread_root_id);
      if (list) list.push(c);
      else next.set(c.thread_root_id, [c]);
    }
    return (repliesCache.current = reuseGroups(repliesCache.current, next));
  }, [entries]);
  const merged = useMemo(() => mergeRepeatedRunErrors(entries), [entries]);
  const blocks = useMemo(() => timelineBlocks(merged.entries), [merged]);
  const lastActivities = blocks.findLast((b) => b.kind === 'activities')?.id;
  // 命令面板的「收起全部评论」要知道当前有哪些串
  useEffect(() => {
    const threads = blocks.flatMap((b) => (b.kind === 'thread' ? [b.root] : []));
    setThreadRoots(
      issue.id,
      threads.map((r) => r.id),
      threads.filter((r) => r.resolved_at).map((r) => r.id),
    );
    return () => setThreadRoots(issue.id, []);
  }, [issue.id, blocks]);
  useEffect(() => () => forgetResolvedExpanded(issue.id), [issue.id]);
  const byThreadCache = useRef(new Map<string, TeamRun[]>());
  // 运行块按触发它的评论落到那一串；没有触发评论（指派、唤醒、定时）或那条评论不在时间线里的，放在时间线末尾
  const { byThread, loose } = useMemo(() => {
    const roots = new Set(blocks.flatMap((b) => (b.kind === 'thread' ? [b.root.id] : [])));
    const rootOf = new Map<string, string>();
    const sourceRunIds = new Set<string>();
    for (const e of entries) {
      if (e.type !== 'comment') continue;
      rootOf.set(e.id, e.thread_root_id);
      if (e.source_run_id) sourceRunIds.add(e.source_run_id);
    }
    const byThread = new Map<string, TeamRun[]>();
    const loose: TeamRun[] = [];
    for (const r of inlineRunsOf(runs, sourceRunIds, unreadRunId)) {
      const root = r.trigger_comment_id ? rootOf.get(r.trigger_comment_id) : undefined;
      if (root && roots.has(root)) {
        const list = byThread.get(root);
        if (list) list.push(r);
        else byThread.set(root, [r]);
      }
      else loose.push(r);
    }
    return { byThread: (byThreadCache.current = reuseGroups(byThreadCache.current, byThread)), loose };
  }, [entries, runs, blocks, unreadRunId]);
  const toggleActivity = useCallback(
    (id: string) => setToggled((m) => ({ ...m, [id]: !(m[id] ?? id === lastActivities) })),
    [lastActivities],
  );
  const items = useMemo<Item[]>(() => [...blocks, ...loose.map((run): Item => ({ kind: 'loose', run }))], [blocks, loose]);
  const renderItem = useCallback(
    (_index: number, b: Item) => {
      if (b.kind === 'activities') {
        return (
          <ActivityBlock
            id={b.id}
            rows={b.rows}
            requesterId={issue.requester_id}
            expanded={toggled[b.id] ?? b.id === lastActivities}
            trailing={b.id === lastActivities}
            onToggle={toggleActivity}
          />
        );
      }
      if (b.kind === 'loose') {
        return (
          <div className="py-1.5" data-inline-runs-loose>
            <InlineRunBlock run={b.run} onChanged={onChanged} showFinalOutput />
          </div>
        );
      }
      return (
        <div className="py-1.5">
          <Thread
            root={b.root}
            replies={replies.get(b.root.id) ?? NO_COMMENTS}
            issue={issue}
            runs={runs}
            supplements={supplements}
            repeat={merged.repeats.get(b.root.id)}
            liveRuns={byThread.get(b.root.id) ?? NO_RUNS}
            runTargeted={Boolean(unreadRunId && byThread.get(b.root.id)?.some((run) => run.id === unreadRunId))}
            onChanged={onChanged}
            scroller={scroller}
          />
        </div>
      );
    },
    [toggled, lastActivities, toggleActivity, onChanged, replies, issue, runs, supplements, merged, byThread, scroller, unreadRunId],
  );
  const virtuoso = useRef<VirtuosoHandle>(null);
  const virtual = Boolean(scroller);
  // 小地图跳到没挂在 DOM 里的评论：按索引让 Virtuoso 滚过去；回复要等它所在的讨论画出来再对齐到它自己
  useEffect(() => {
    if (!virtual || !scroller) return;
    const rootOf = new Map<string, string>();
    for (const e of entries) if (e.type === 'comment') rootOf.set(e.id, e.thread_root_id);
    /** 让 Virtuoso 先把第 index 项画出来，再等 DOM 里出现 selector 对应的元素后对齐 / 高亮它 */
    const reveal = (index: number, find: () => HTMLElement | undefined, land: (el: HTMLElement) => void) => {
      virtuoso.current?.scrollToIndex({ index, align: 'start', offset: -16 });
      let frames = 0;
      const settle = () => {
        const el = find();
        if (el) land(el);
        else if (++frames < 30) requestAnimationFrame(settle);
      };
      requestAnimationFrame(settle);
    };
    return registerTimelineNav(issue.id, {
      comment: (commentId) => {
        const rootId = rootOf.get(commentId) ?? commentId;
        const index = items.findIndex((it) => it.kind === 'thread' && it.root.id === rootId);
        if (index < 0) return;
        if (commentId === rootId) {
          virtuoso.current?.scrollToIndex({ index, align: 'start', offset: -16 });
          return;
        }
        reveal(index, () => [...scroller.querySelectorAll<HTMLElement>('[data-reply-anchor], [data-comment-id]')]
          .find((x) => (x.dataset.replyAnchor ?? x.dataset.commentId) === commentId),
          (el) => { scroller.scrollTop += el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 16; });
      },
      run: (runId, flash = true) => {
        const rootId = [...byThread].find(([, rs]) => rs.some((r) => r.id === runId))?.[0];
        const index = rootId
          ? items.findIndex((it) => it.kind === 'thread' && it.root.id === rootId)
          : items.findIndex((it) => it.kind === 'loose' && it.run.id === runId);
        if (index < 0) return false;
        if (flash) {
          reveal(index, () => [...scroller.querySelectorAll<HTMLElement>('[data-inline-run]')].find((x) => x.dataset.inlineRun === runId),
            landOnRun);
        } else virtuoso.current?.scrollToIndex({ index, align: 'start', offset: -16 });
        return true;
      },
    });
  }, [virtual, scroller, entries, items, issue.id, byThread]);
  return (
    <TimelineEditsContext.Provider value={edits}>
      <NewRunIdsContext.Provider value={newRunIds}>
        {scroller === null ? (
          <TimelineSkeleton />
        ) : virtual ? (
          <Virtuoso
            key={issue.id}
            ref={virtuoso}
            customScrollParent={scroller!}
            data={items}
            increaseViewportBy={VIEWPORT_EXTRA}
            computeItemKey={itemKey}
            skipAnimationFrameInResizeObserver
            components={TIMELINE_COMPONENTS}
            itemContent={renderItem}
          />
        ) : (
          <div role="feed">
            {items.map((b, i) => (
              <Fragment key={itemKey(i, b)}>{renderItem(i, b)}</Fragment>
            ))}
          </div>
        )}
      </NewRunIdsContext.Provider>
    </TimelineEditsContext.Provider>
  );
});
