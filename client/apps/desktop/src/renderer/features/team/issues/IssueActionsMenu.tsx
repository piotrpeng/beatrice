/**
 * 任务的操作菜单（照 Multica issue-actions-menu-items）：列表行、看板卡片、甘特图的行、子任务行右键，
 * 和任务详情头部的「…」是同一份。
 *   重命名｜状态 ▸、优先级 ▸、负责人 ▸、开始日期 ▸、截止日期 ▸｜置顶｜新建子任务｜关系 ▸｜删除任务
 * Multica 的「在新标签页打开」「复制链接 / workdir 路径」、插件项我们没有对应能力，不放。
 * 改状态遇到工作流交接先弹交接确认（同看板拖拽）；派给数字员工照常问「确认指派 / 暂不开始」（useIssueWriter）。
 * 菜单关掉后才打开的东西（改名、负责人、选任务的弹窗）挂在这里，不随菜单卸载。
 * `variant="sidebar"`：侧栏置顶任务的右键精简菜单（照 Multica sidebar variant，参考 #9749）：头部写编号和标题，
 * 状态 / 优先级 / 负责人右边写当前值，只留打开 / 置顶 / 复制编号，运行中的每次运行一条「停止」（`onStopRun`，由调用方确认并停）。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { copyTitleAsLink, issueTitleLink } from '../components/titleLink';
import { Archive, ArchiveRestore, ArrowDown, ArrowUp, Calendar, CalendarClock, Check, CircleEqual, Copy, ExternalLink, Network, Pencil, Pin, PinOff, Plus, Square, Trash2, Unlink, UserRound, Zap } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { MENU_ITEM_CLASS, MENU_ROW_CLASS } from '@/features/cc-agent/sidebar/menuStyles';
import { toast } from '@/lib/toast';

import { decodeTeamError, teamApi } from '../api';
import { removeDeletedIssuesFromInbox } from '../inbox/useInboxList';
import { outcomeMessage, quickActionErrorText, runPath, useQuickActions, type QuickAction, type QuickActionComment } from '../quick-actions/model';
import { refreshTeamQueries, teamQueryClient } from '../query/client';
import { issueDetailKeys, issueRunsOptions } from '../query/issueDetail';
import { issueKeys, projectKeys } from '../query/queries';
import { type ContextMenuState } from '../components/contextMenu';
import { patchPins, refreshPins, usePinList } from '../query/pins';
import type { TeamPinItem } from '../PinnedNav';
import { localDate } from '../wakeups/model';
import { useIssueStatuses } from '../workflows/useIssueStatuses';
import { WorkflowHandoffConfirm } from '../workflows/WorkflowHandoffConfirm';
import { useIssueCatalog } from './catalog';
import { CreateIssueDialog } from './CreateIssueDialog';
import { UnblockDialog } from './detail/BlockedOn';
import { IssuePickDialog, MarkDuplicateDialog } from './detail/DuplicatesSection';
import { canDeleteIssue } from './deletePermission';
import { PriorityIcon, StatusIcon } from './icons';
import { issueStatusChoices, PRIORITIES, useAssigneeOptions, useRecordAssigneePick, shownPickerOptions, useStatusLabel, type HandoffChoice, type PickerOption } from './pickers';
import { useIssueWriter } from './runConfirm';
import type { TeamIssue, TeamRun } from './types';

/**
 * 任务置顶（个人偏好）：和侧栏共用置顶缓存，别处置顶 / 取消时跟着变（pin:* 事件由实时同步失效）。
 * 置顶列表没取到（loaded 为 false）时不知道当前是否已置顶，调用方禁用入口；一次只跑一个请求，连点不重发；
 * 服务端说已置顶（team_pin_exists，别处刚置顶过）就刷新列表，不当失败。
 */
export function useIssuePin(spaceId: string, issueId: string) {
  const pins = usePinList(spaceId).data;
  const pin = pins?.find((p) => p.item_type === 'issue' && p.item_id === issueId) ?? null;
  const inflight = useRef(false);
  const toggle = async () => {
    if (!pins || inflight.current) return;
    inflight.current = true;
    try {
      if (pin) {
        await teamApi.del(`/team/v1/pins/${pin.id}`);
        patchPins(spaceId, (list) => list.filter((p) => p.id !== pin.id));
      } else {
        const created = await teamApi.post<TeamPinItem>(`/team/v1/spaces/${spaceId}/pins`, { item_type: 'issue', item_id: issueId });
        patchPins(spaceId, (list) => (list.some((p) => p.id === created.id) ? list : [...list, created]));
      }
    } catch (e) {
      if (decodeTeamError(e).code !== 'team_pin_exists') throw e;
      await refreshPins(spaceId);
    } finally {
      inflight.current = false;
    }
  };
  return { pinned: Boolean(pin), loaded: Boolean(pins), toggle };
}

const dayFromNow = (days: number) => {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return localDate(d);
};

type Pending =
  | { kind: 'rename' | 'parent' | 'child' | 'duplicate' | 'create' | 'blocker' }
  | { kind: 'handoff'; status: string };

/**
 * 右键：传 `ctx`（行上的 useContextMenu），菜单在鼠标位置弹出；「…」：传 `trigger`。
 * `onDeleted`：删掉后要离开当前页（任务详情）时给。
 */
export function IssueActionsMenu({
  issue,
  ctx,
  trigger,
  onDeleted,
  variant = 'full',
  onStopRun,
}: {
  issue: TeamIssue;
  ctx?: ContextMenuState;
  trigger?: ReactNode;
  onDeleted?: () => void;
  variant?: 'full' | 'sidebar';
  onStopRun?: (run: TeamRun) => void;
}) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const write = useIssueWriter();
  const [pending, setPending] = useState<Pending | null>(null);
  const close = () => setPending(null);

  const change = async (patch: Record<string, unknown>, handoff?: HandoffChoice, target: TeamIssue = issue) => {
    try {
      return await write(target, patch, handoff);
    } catch (e) {
      toast.error(decodeTeamError(e).message);
      return null;
    }
  };
  /** 菜单关掉、焦点放下之后再打开下一步（不然弹窗刚出来就被菜单的收尾抢走焦点） */
  const later = (next: Pending) => setTimeout(() => setPending(next));

  const open = (kind: 'rename' | 'parent' | 'child' | 'duplicate' | 'create' | 'blocker') => later({ kind });
  const onStatus = (status: string) => later({ kind: 'handoff', status });
  const items =
    variant === 'sidebar' ? (
      <SidebarMenuItems issue={issue} change={change} onStatus={onStatus} onStopRun={onStopRun} />
    ) : (
      <IssueMenuItems issue={issue} change={change} open={open} onStatus={onStatus} onDeleted={onDeleted} />
    );

  return (
    <>
      {ctx
        ? ctx.menu(items, { className: variant === 'sidebar' ? 'w-60' : 'min-w-48' })
        : (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              {trigger}
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-48" onClick={(e) => e.stopPropagation()}>
              {items}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      {pending?.kind === 'rename' && (
        <RenameIssueDialog issue={issue} onClose={close} onSave={(title) => void change({ title, expected_revision: issue.revision })} />
      )}
      {pending?.kind === 'handoff' && (
        <WorkflowHandoffConfirm
          spaceId={catalog.spaceId}
          issue={issue}
          toStatus={pending.status}
          onCancel={close}
          onConfirm={(choice) => {
            close();
            void change({ status: pending.status }, choice);
          }}
        />
      )}
      {pending?.kind === 'blocker' && (
        <UnblockDialog
          issue={issue}
          open
          initialMode="issues"
          onOpenChange={(open) => !open && close()}
          onConfirm={(unblock) => {
            if (unblock || issue.status === 'blocked') {
              void change({ status: 'blocked', unblock, expected_revision: issue.revision });
            }
          }}
        />
      )}
      {pending?.kind === 'parent' && (
        <IssuePickDialog
          spaceId={issue.space_id}
          excludeIds={[issue.id]}
          open
          onOpenChange={(open) => !open && close()}
          title={t('menu.setParent')}
          onPick={(parent) => void change({ parent_id: parent.id })}
        />
      )}
      {pending?.kind === 'child' && (
        <IssuePickDialog
          spaceId={issue.space_id}
          excludeIds={[issue.id]}
          open
          onOpenChange={(open) => !open && close()}
          title={t('menu.addSubIssue')}
          onPick={(child) => void change({ parent_id: issue.id }, undefined, child)}
        />
      )}
      {pending?.kind === 'duplicate' && (
        <MarkDuplicateDialog
          issue={issue}
          open
          onOpenChange={(open) => !open && close()}
          onPick={(original) => change({ duplicate_of_issue_id: original.id })}
        />
      )}
      {pending?.kind === 'create' && (
        <CreateIssueDialog
          spaceId={issue.space_id}
          open
          onOpenChange={(open) => !open && close()}
          copyFromParent={issue}
          defaults={{ parent_id: issue.id, project_id: issue.project_id }}
        />
      )}
    </>
  );
}

function IssueRelationItems({ issue, change, open }: {
  issue: TeamIssue;
  change: (patch: Record<string, unknown>) => Promise<TeamIssue | null>;
  open: (kind: 'parent' | 'child' | 'duplicate' | 'blocker') => void;
}) {
  const { t } = useTranslation('teamIssues');
  const flow = useIssueStatuses(issue.space_id, issue.project_id);
  return (
    <>
      {flow.isAllowed('blocked') && (
        <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={() => open('blocker')}>
          <Network size={14} />
          {t('blocked.addDependency')}
        </DropdownMenuItem>
      )}
      <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={() => open('parent')}>
        <ArrowUp size={14} />
        {t('menu.setParent')}
      </DropdownMenuItem>
      {issue.parent_id && (
        <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={() => void change({ parent_id: null })}>
          <Unlink size={14} />
          {t('menu.removeParent')}
        </DropdownMenuItem>
      )}
      <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={() => open('child')}>
        <ArrowDown size={14} />
        {t('menu.addSubIssue')}
      </DropdownMenuItem>
      {flow.isAllowed('cancelled') && (
        <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={() => open('duplicate')}>
          <CircleEqual size={14} />
          {t('menu.markDuplicate')}
        </DropdownMenuItem>
      )}
    </>
  );
}

/** 菜单项本身：只在菜单打开时挂上，取置顶状态、工作流的状态列表 */
function IssueMenuItems({
  issue,
  change,
  open,
  onStatus,
  onDeleted,
}: {
  issue: TeamIssue;
  change: (patch: Record<string, unknown>) => Promise<TeamIssue | null>;
  open: (kind: 'rename' | 'parent' | 'child' | 'duplicate' | 'create' | 'blocker') => void;
  /** 进入的状态会交接：先确认 */
  onStatus: (status: string) => void;
  onDeleted?: () => void;
}) {
  const { t } = useTranslation('teamIssues');
  const { t: tw } = useTranslation('teamWorkflows');
  const { t: tq } = useTranslation('teamQuickActions');
  const quickActions = useQuickActions(issue.space_id).actions.filter((action) => action.status === 'active');
  const runQuickAction = async (action: QuickAction) => {
    try {
      const comment = await teamApi.post<QuickActionComment>(runPath(issue.id, action.id, 'run'));
      const { kind, message } = outcomeMessage(tq, comment.trigger_outcomes?.[0], action.target_name || tq('section.targetFallback'));
      toast[kind](message);
    } catch (error) {
      toast.error(quickActionErrorText(tq, error));
    }
  };
  const catalog = useIssueCatalog();
  const statusLabel = useStatusLabel();
  const dialog = useOptionalConfirmDialog();
  const flow = useIssueStatuses(catalog.spaceId, issue.project_id);
  const { pinned, loaded: pinsLoaded, toggle } = useIssuePin(issue.space_id, issue.id);
  const statuses = issueStatusChoices(flow, issue.status, catalog.statuses);
  // 没项目的任务只列 Default 的步骤，菜单顶上写明（和状态选择器一样）
  const noProjectHeader = issue.project_id === null && flow.workflow?.is_default
    ? t('picker.headerNoProject', { workflow: tw('defaultName') })
    : null;
  const mark = (on: boolean) => on && <Check className="ml-auto h-3.5 w-3.5" />;

  const setStatus = (key: string) => {
    if (key === issue.status) return;
    if (flow.handlerLabel(key)) return onStatus(key);
    void change({ status: key });
  };
  const canDelete = canDeleteIssue(issue, catalog.me, catalog.employees);
  const remove = async () => {
    if (!canDelete) return;
    const ok = dialog
      ? await dialog.confirm({
          title: t('detail.deleteTitle'),
          description: t('detail.deleteDescription'),
          confirmText: t('action.delete'),
          confirmVariant: 'destructive',
        })
      : true;
    if (!ok) return;
    try {
      await teamApi.del(`/team/v1/issues/${issue.id}`);
      void removeDeletedIssuesFromInbox(issue.space_id, [issue.id]);
      void refreshTeamQueries({ queryKey: issueKeys.all(issue.space_id) });
      if (issue.project_id) void refreshTeamQueries({ queryKey: projectKeys.all(issue.space_id) });
      if (issue.parent_id) void refreshTeamQueries({ queryKey: issueDetailKeys.children(issue.parent_id) });
      toast.success(t('detail.deleted', { id: issue.identifier }));
      onDeleted?.();
    } catch (e) {
      toast.error(decodeTeamError(e).message);
    }
  };
  const dates = (field: 'start_date' | 'due_date') => (
    <>
      <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={() => void change({ [field]: dayFromNow(0) })}>
        {t('menu.today')}
      </DropdownMenuItem>
      <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={() => void change({ [field]: dayFromNow(1) })}>
        {t('menu.tomorrow')}
      </DropdownMenuItem>
      <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={() => void change({ [field]: dayFromNow(7) })}>
        {t('menu.nextWeek')}
      </DropdownMenuItem>
      {issue[field] && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={() => void change({ [field]: null })}>
            {t('menu.clearDate')}
          </DropdownMenuItem>
        </>
      )}
    </>
  );

  return (
    <>
      <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={() => void copyTitleAsLink(
        [issue.identifier, issue.title].filter(Boolean).join(' '), issueTitleLink(issue.space_id, issue.id),
      ).then(() => toast.success(t('menu.titleLinkCopied')), () => toast.error(t('menu.titleLinkFailed')))}>
        <Copy size={14} /> {t('menu.copyTitleLink')}
      </DropdownMenuItem>
      <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={() => open('rename')}>
        <Pencil size={14} />
        {t('menu.rename')}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuSub>
        <DropdownMenuSubTrigger className={MENU_ROW_CLASS}>
          <StatusIcon status={catalog.status(issue.status)} category={issue.status_category} />
          {t('field.status')}
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="max-h-[60vh] min-w-44 overflow-y-auto">
          {noProjectHeader && <div className="truncate px-2 pb-1 pt-1.5 text-xs text-[var(--text-tertiary)]">{noProjectHeader}</div>}
          {statuses.map((s) => (
            <DropdownMenuItem key={s.key} className={MENU_ITEM_CLASS} onSelect={() => setStatus(s.key)}>
              <StatusIcon status={s} />
              {statusLabel(s)}
              {mark(s.key === issue.status)}
            </DropdownMenuItem>
          ))}
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger className={MENU_ROW_CLASS}>
          <PriorityIcon priority={issue.priority} />
          {t('field.priority')}
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="min-w-36">
          {PRIORITIES.map((p) => (
            <DropdownMenuItem key={p} className={MENU_ITEM_CLASS} onSelect={() => p !== issue.priority && void change({ priority: p })}>
              <PriorityIcon priority={p} />
              {t(`priority.${p}`)}
              {mark(p === issue.priority)}
            </DropdownMenuItem>
          ))}
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      <AssigneeSubMenu issue={issue} change={change} />
      {quickActions.length > 0 && (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger className={MENU_ROW_CLASS}><Zap size={14} />{tq('section.title')}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="max-h-[60vh] max-w-72 overflow-y-auto">
            {quickActions.map((action) => (
              <DropdownMenuItem key={action.id} className={MENU_ITEM_CLASS} onSelect={() => void runQuickAction(action)}>
                <span className="min-w-0 flex-1 truncate" title={action.name}>{action.name}</span>
                {action.target_name && <span className="max-w-24 truncate text-xs text-muted-foreground" title={action.target_name}>{action.target_name}</span>}
              </DropdownMenuItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      )}
      <DropdownMenuSub>
        <DropdownMenuSubTrigger className={MENU_ROW_CLASS}>
          <CalendarClock size={14} />
          {t('field.startDate')}
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="min-w-32">{dates('start_date')}</DropdownMenuSubContent>
      </DropdownMenuSub>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger className={MENU_ROW_CLASS}>
          <Calendar size={14} />
          {t('field.dueDate')}
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="min-w-32">{dates('due_date')}</DropdownMenuSubContent>
      </DropdownMenuSub>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        className={MENU_ITEM_CLASS}
        disabled={!pinsLoaded}
        onSelect={() => void toggle().catch((e) => toast.error(decodeTeamError(e).message))}
      >
        {pinned ? <PinOff size={14} /> : <Pin size={14} />}
        {pinned ? t('detail.unpin') : t('detail.pin')}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      {/* 放在顶层而不是「关系」里：长任务上子任务区的「+」够不着，这份菜单固定在头部（照上游 #9450） */}
      <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={() => open('create')}>
        <Plus size={14} />
        {t('menu.createSubIssue')}
      </DropdownMenuItem>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger className={MENU_ROW_CLASS}>
          <Network size={14} />
          {t('menu.relations')}
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="min-w-40">
          <IssueRelationItems issue={issue} change={change} open={open} />
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      <DropdownMenuSeparator />
      {(issue.archived_at || issue.status_category === 'done' || issue.status_category === 'closed') && (
        <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={() => void change({ archived: !issue.archived_at })}>
          {issue.archived_at ? <ArchiveRestore size={14} /> : <Archive size={14} />}
          {issue.archived_at ? t('menu.unarchive') : t('menu.archive')}
        </DropdownMenuItem>
      )}
      <DropdownMenuItem className={MENU_ITEM_CLASS} variant="danger" disabled={!canDelete}
        title={canDelete ? undefined : t('detail.deleteRestricted')} onSelect={() => void remove()}>
        <Trash2 size={14} />
        {t('detail.delete')}
      </DropdownMenuItem>
    </>
  );
}

/**
 * 「负责人」子菜单（照上游 #9752：悬停展开，和状态 / 优先级一样在菜单里展开）：顶上搜索，列出成员、数字员工、小队，
 * 选中后整个菜单关掉。选项和属性栏的负责人选择器用同一份（useAssigneeOptions）。
 */
function AssigneeSubMenu({
  issue,
  change,
  current: currentLabel,
}: {
  issue: TeamIssue;
  change: (patch: Record<string, unknown>) => Promise<TeamIssue | null>;
  /** 侧栏精简菜单在触发行右边写当前负责人 */
  current?: string;
}) {
  const { t } = useTranslation('teamIssues');
  const options = useAssigneeOptions();
  const recordPick = useRecordAssigneePick();
  const [query, setQuery] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const q = query.trim().toLowerCase();
  const shown = shownPickerOptions(options, q);
  const current = issue.assignee_type && issue.assignee_id ? `${issue.assignee_type}:${issue.assignee_id}` : 'none';
  const pick = (o: PickerOption) => {
    if (o.disabled) return;
    if (o.value === 'none') return void change({ assignee_type: null, assignee_id: null });
    if (o.value !== current) recordPick(o.value);
    const [kind, ...rest] = o.value.split(':');
    void change({ assignee_type: kind, assignee_id: rest.join(':') });
  };
  let lastGroup: string | undefined;
  return (
    <DropdownMenuSub onOpenChange={(open) => !open && setQuery('')}>
      <DropdownMenuSubTrigger className={MENU_ROW_CLASS}>
        <UserRound size={14} />
        <span className="flex-1">{t('field.assignee')}</span>
        {currentLabel && <span className="max-w-28 truncate text-[var(--text-secondary)]">{currentLabel}</span>}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent
        className="w-60"
        // 用键盘（→ / 回车）打开时 Radix 把焦点给子菜单本身，这里转给搜索框，直接打字就能搜；
        // 鼠标悬停打开时 Radix 不动焦点，也就不会被抢走（Radix 子菜单不让覆盖 onOpenAutoFocus）
        onFocus={(e) => {
          if (e.target === e.currentTarget) inputRef.current?.focus();
        }}
      >
        <input
          ref={inputRef}
          aria-label={t('picker.search')}
          placeholder={t('picker.search')}
          value={query}
          className="mb-1 w-full rounded-md border border-[var(--border-default)] bg-transparent px-2 py-1 text-sm outline-none"
          onChange={(e) => setQuery(e.target.value)}
          // 字母、数字这些键归输入框：不让菜单的首字母跳转抢走（照上游）
          onKeyDown={(e) => {
            if (e.key.length === 1) e.stopPropagation();
          }}
        />
        {shown.length === 0 && <div className="px-2 py-1.5 text-sm text-[var(--text-tertiary)]">{t('picker.empty')}</div>}
        {shown.map((o) => {
          const header = o.group && o.group !== lastGroup ? o.group : null;
          lastGroup = o.group;
          return (
            <div key={o.value}>
              {header && <div className="px-2 pb-0.5 pt-1.5 text-xs text-[var(--text-tertiary)]">{header}</div>}
              <DropdownMenuItem className={MENU_ITEM_CLASS} disabled={o.disabled} title={o.hint} onSelect={() => pick(o)}>
                {o.icon}
                <span className="min-w-0 flex-1 truncate">{o.label}</span>
                {o.hint && o.disabled && <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{o.hint}</span>}
                {o.value === current && <Check className="h-3.5 w-3.5 shrink-0" />}
              </DropdownMenuItem>
            </div>
          );
        })}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/** 侧栏置顶任务的右键菜单项（`variant="sidebar"`）：和完整菜单同一套状态、优先级、置顶、交接规则，只是项少、右边带当前值 */
function SidebarMenuItems({
  issue,
  change,
  onStatus,
  onStopRun,
}: {
  issue: TeamIssue;
  change: (patch: Record<string, unknown>) => Promise<TeamIssue | null>;
  onStatus: (status: string) => void;
  onStopRun?: (run: TeamRun) => void;
}) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const statusLabel = useStatusLabel();
  const flow = useIssueStatuses(catalog.spaceId, issue.project_id);
  const { pinned, loaded: pinsLoaded, toggle } = useIssuePin(issue.space_id, issue.id);
  const statuses = issueStatusChoices(flow, issue.status, catalog.statuses);
  const mark = (on: boolean) => on && <Check className="ml-auto h-3.5 w-3.5" />;
  const setStatus = (key: string) => {
    if (key === issue.status) return;
    if (flow.handlerLabel(key)) return onStatus(key);
    void change({ status: key });
  };
  const assignee = issue.assignee_type && issue.assignee_id ? catalog.actorName(issue.assignee_type, issue.assignee_id) : t('hoverCard.unassigned');
  const openWindow = () =>
    void window.electronAPI.team.openIssueWindow(issue.space_id, issue.id).catch((e) => toast.error(decodeTeamError(e).message));
  const copyIdentifier = () =>
    void navigator.clipboard
      ?.writeText(issue.identifier)
      .then(() => toast.success(t('menu.identifierCopied', { identifier: issue.identifier })))
      .catch(() => {});
  return (
    <>
      <div className="px-2 pt-1 pb-1.5">
        <div className="text-caption text-muted-foreground">{issue.identifier}</div>
        <div className="line-clamp-2 text-body font-medium break-words text-pretty">{issue.title}</div>
      </div>
      <DropdownMenuSeparator />
      <DropdownMenuSub>
        <DropdownMenuSubTrigger className={MENU_ROW_CLASS}>
          <StatusIcon status={catalog.status(issue.status)} category={issue.status_category} />
          <span className="flex-1">{t('field.status')}</span>
          <span className="max-w-28 truncate text-[var(--text-secondary)]">{statusLabel(catalog.status(issue.status), issue.status)}</span>
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="max-h-[60vh] min-w-44 overflow-y-auto">
          {statuses.map((s) => (
            <DropdownMenuItem key={s.key} className={MENU_ITEM_CLASS} onSelect={() => setStatus(s.key)}>
              <StatusIcon status={s} />
              {statusLabel(s)}
              {mark(s.key === issue.status)}
            </DropdownMenuItem>
          ))}
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger className={MENU_ROW_CLASS}>
          <PriorityIcon priority={issue.priority} />
          <span className="flex-1">{t('field.priority')}</span>
          <span className="max-w-28 truncate text-[var(--text-secondary)]">{t(`priority.${issue.priority}`)}</span>
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="min-w-36">
          {PRIORITIES.map((p) => (
            <DropdownMenuItem key={p} className={MENU_ITEM_CLASS} onSelect={() => p !== issue.priority && void change({ priority: p })}>
              <PriorityIcon priority={p} />
              {t(`priority.${p}`)}
              {mark(p === issue.priority)}
            </DropdownMenuItem>
          ))}
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      <AssigneeSubMenu issue={issue} change={change} current={assignee} />
      <DropdownMenuSeparator />
      <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={openWindow}>
        <ExternalLink size={14} />
        {t('detail.openInWindow')}
      </DropdownMenuItem>
      <DropdownMenuItem
        className={MENU_ITEM_CLASS}
        disabled={!pinsLoaded}
        onSelect={() => void toggle().catch((e) => toast.error(decodeTeamError(e).message))}
      >
        {pinned ? <PinOff size={14} /> : <Pin size={14} />}
        {pinned ? t('detail.unpin') : t('detail.pin')}
      </DropdownMenuItem>
      <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={copyIdentifier}>
        <Copy size={14} />
        {t('menu.copyIdentifier')}
      </DropdownMenuItem>
      <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={() => void copyTitleAsLink(
        [issue.identifier, issue.title].filter(Boolean).join(' '), issueTitleLink(issue.space_id, issue.id),
      ).then(() => toast.success(t('menu.titleLinkCopied')), () => toast.error(t('menu.titleLinkFailed')))}>
        <Copy size={14} /> {t('menu.copyTitleLink')}
      </DropdownMenuItem>
      {onStopRun && <SidebarStopRunItems issueId={issue.id} onStopRun={onStopRun} />}
    </>
  );
}

/** 运行中的每次运行一条「停止 X 的运行」（危险色）；多个 agent 同时跑就多条。只在侧栏菜单打开时取运行列表。 */
function SidebarStopRunItems({ issueId, onStopRun }: { issueId: string; onStopRun: (run: TeamRun) => void }) {
  const { t } = useTranslation('teamIssues');
  const { data: runs = [] } = useQuery(issueRunsOptions(issueId), teamQueryClient);
  const running = runs.filter((r) => r.status === 'running');
  if (running.length === 0) return null;
  return (
    <>
      <DropdownMenuSeparator />
      {running.map((run) => (
        <DropdownMenuItem key={run.id} className={MENU_ITEM_CLASS} variant="danger" onSelect={() => onStopRun(run)}>
          <Square size={14} />
          {t('menu.stopAgentRun', { name: run.employee_name })}
        </DropdownMenuItem>
      ))}
    </>
  );
}

/** 重命名任务：一行输入框，回车保存，Esc 取消 */
function RenameIssueDialog({ issue, onClose, onSave }: { issue: TeamIssue; onClose: () => void; onSave: (title: string) => void }) {
  const { t } = useTranslation('teamIssues');
  const [value, setValue] = useState(issue.title);
  const save = () => {
    const next = value.trim();
    if (next && next !== issue.title) onSave(next);
    onClose();
  };
  return (
    <Dialog.Root open onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-x-0 top-[15vh] z-[10000] mx-auto h-fit w-[480px] max-w-[calc(100vw-32px)] p-3"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          <Dialog.Title className="mb-2 text-sm font-medium">{t('menu.rename')}</Dialog.Title>
          <input
            autoFocus
            aria-label={t('field.title')}
            className="w-full rounded-md border border-[var(--border-default)] bg-transparent px-2 py-1.5 text-sm outline-none"
            value={value}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                save();
              }
            }}
          />
          <div className="mt-3 flex justify-end gap-2">
            <Button variant="secondary" size="sm" onClick={onClose}>
              {t('action.cancel')}
            </Button>
            <Button size="sm" disabled={!value.trim()} onClick={save}>
              {t('action.save')}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
