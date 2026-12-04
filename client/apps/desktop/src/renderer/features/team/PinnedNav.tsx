/**
 * 侧栏「置顶」区（照 Multica app-sidebar PinRow）：图标按类型画（任务 = 状态圈、项目 = 项目图标、保存的视图 = 图层），
 * 悬停出 ✕ 取消置顶，超过 5 项只显示前 5 个、底部「再显示 N 项…」/「收起」。能拖着排序（和 Solo 侧栏同一个 SortableList）。
 * 任务行：点状态圈就地改状态（同任务详情的状态选择器，参考 Multica #9756）；右键弹精简任务菜单（参考 Multica #9749，见 PinIssueMenu）。
 */
import { useQuery } from '@tanstack/react-query';
import { Layers, X } from 'lucide-react';
import { lazy, Suspense, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation } from 'react-router-dom';

import { AvatarStack } from '@/components/avatar/AvatarStack';
import { SortableList } from '@/components/sidebar/SortableList';
import { toast } from '@/lib/toast';
import { TruncatedTooltip } from '@/components/ui/truncated-tooltip';
import { cn } from '@/lib/utils';

import { ActorFace } from './avatar/ActorAvatar';
import { useIssueCatalog } from './issues/catalog';
import { executionActors } from './issues/executionActors';
import { activityState, useWorkingRuns, type RunningRun } from './issues/useIssues';
import { decodeTeamError } from './api';
import { TeamTip } from './components/TeamTip';
import { useContextMenu } from './components/contextMenu';
import { useIssueWriter } from './issues/runConfirm';
import { StatusIcon } from './issues/icons';
import { StatusPicker } from './issues/pickers';
import type { StatusCategory, TeamIssue } from './issues/types';
import { teamPath } from './nav';
import { teamQueryClient } from './query/client';
import { issueDetailOptions } from './query/issueDetail';
import { NAV_ROW_ACTIVE_CLASS, NAV_ROW_CLASS, TeamNavLink } from './NavBits';
import { ProjectIcon } from './projects/pickers';
import { PrivateProjectLock } from './projects/ProjectAccess';

const PinIssueMenu = lazy(() => import('./PinIssueMenu'));

export interface TeamPinItem {
  id: string;
  item_type: 'issue' | 'project' | 'view';
  item_id: string;
  title?: string;
  /** 任务：我有未读（数字员工跑完、我还没打开），行右侧画圆点 */
  unread?: boolean;
  unread_landing?: { run_id: string; comment_id: string | null } | null;
  /** 任务：状态 key / 分类 / 颜色 */
  status?: string;
  status_category?: StatusCategory | null;
  status_color?: string;
  /** 项目：图标 */
  icon?: string;
  visibility?: 'workspace' | 'private';
  view_scope?: 'issues' | 'my';
}

export const PINNED_PREVIEW_LIMIT = 5;

/** 置顶项的页面：任务 / 项目详情；保存的视图打开任务页并选中它。 */
export function pinPath(pin: TeamPinItem, openUnread = false): string {
  const id = encodeURIComponent(pin.item_id);
  if (pin.item_type === 'view') return `${pin.view_scope === 'my' ? 'my-issues' : 'issues'}?view=${id}`;
  if (pin.item_type === 'issue' && openUnread && pin.unread && pin.unread_landing) {
    const { comment_id, run_id } = pin.unread_landing;
    const target = comment_id ? `comment=${encodeURIComponent(comment_id)}` : `run=${encodeURIComponent(run_id)}`;
    return `issues/${id}?${target}`;
  }
  return `${pin.item_type === 'project' ? 'projects' : 'issues'}/${id}`;
}

const pinId = (pin: TeamPinItem) => pin.id;

/** 任务的状态圈在行左边，盖在链接上面（{@link PinStatus}）；这里只留它的位置 */
function PinIcon({ pin }: { pin: TeamPinItem }) {
  if (pin.item_type === 'view') return <Layers size={15} strokeWidth={1.8} className="shrink-0" />;
  if (pin.item_type === 'project') {
    return (
      <span className="flex w-[15px] shrink-0 items-center justify-center text-13 leading-none">
        <ProjectIcon value={pin.icon ?? ''} />
      </span>
    );
  }
  return <span aria-hidden className="w-[15px] shrink-0" />;
}

/**
 * 任务的状态圈：点了就地弹出状态选择器（同任务详情，列表跟着任务所在项目的工作流，交接先确认）。
 * 项目 / 工作流要等任务详情取回来才知道，所以第一次点击才取详情；取回前圈不动，取回来后选择器原地打开。
 */
function PinStatus({ pin }: { pin: TeamPinItem }) {
  const { t } = useTranslation('teamIssues');
  const [asked, setAsked] = useState(false);
  const detail = useQuery({ ...issueDetailOptions(pin.item_id), enabled: asked }, teamQueryClient);
  const icon = (
    <button
      type="button"
      data-no-drag
      aria-label={t('field.status')}
      // 行是可拖的，按住状态圈不能把它拖走
      onPointerDown={(e) => e.stopPropagation()}
      onClick={() => setAsked(true)}
      className="absolute left-3 top-1/2 z-10 flex size-[15px] -translate-y-1/2 items-center justify-center rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] focus-visible:outline-ring"
    >
      <StatusIcon statusKey={pin.status} category={pin.status_category} color={pin.status_color || undefined} />
    </button>
  );
  const issue = detail.data;
  // 详情可能已在缓存里（从详情页 / 别处取过）：没点过就不挂选择器，不然一挂上就 defaultOpen 弹出来
  if (!asked || !issue) return icon;
  return <PinStatusPicker issue={issue} trigger={icon} />;
}

/** 写状态要任务字典（useIssueCatalog），侧栏每行都渲染，所以只在选择器真的挂上时才用它 */
function PinStatusPicker({ issue, trigger }: { issue: TeamIssue; trigger: ReactNode }) {
  const write = useIssueWriter();
  return (
    <StatusPicker
      value={issue.status}
      projectId={issue.project_id}
      issue={issue}
      trigger={trigger}
      defaultOpen
      onChange={(status, handoff) => {
        write(issue, { status }, handoff).catch((e) => toast.error(decodeTeamError(e).message));
      }}
    />
  );
}

function PinActivity({ runs }: { runs: RunningRun[] }) {
  const catalog = useIssueCatalog();
  const { t } = useTranslation('teamIssues');
  const active = runs.filter((run) => activityState(run) === 'running');
  const running = active.length > 0;
  const actors = executionActors(running ? active : runs, catalog);
  const status = t(running ? 'agentActivity.running' : 'agentActivity.queued');
  return (
    <span data-testid="pin-execution-actors" role="img" aria-label={`${status} · ${actors.map((actor) => actor.name).join('、')}`}
      className={cn('flex shrink-0 items-center', !running && 'opacity-50')}>
      <AvatarStack size="xs" more={actors.length - 2}>
        {actors.slice(0, 2).map((actor) => <ActorFace key={`${actor.type}:${actor.id}`} type={actor.type} id={actor.id} name={actor.name} />)}
      </AvatarStack>
    </span>
  );
}

function PinRow({ spaceId, pin, onUnpin, runs }: { spaceId: string; pin: TeamPinItem; onUnpin: (id: string) => void; runs?: RunningRun[] }) {
  const { t } = useTranslation('team');
  const ctx = useContextMenu();
  // 菜单第一次打开才加载；之后留着，菜单关掉后还在跑的改负责人弹窗不会随之卸载
  const [armed, setArmed] = useState(false);
  const isIssue = pin.item_type === 'issue';
  // 保存的视图都指向任务页、只差 ?view=：NavLink 的 isActive 不看查询参数，会把每个置顶视图都标成当前页
  const location = useLocation();
  const viewActive =
    pin.item_type === 'view'
      ? location.pathname === teamPath(spaceId, pin.view_scope === 'my' ? 'my-issues' : 'issues') && new URLSearchParams(location.search).get('view') === pin.item_id
      : null;
  const rowContent = (
    <>
      <PinIcon pin={pin} />
      <span className="flex min-w-0 flex-1 items-center gap-1">
        <span className="min-w-0 truncate">{pin.title || pin.item_id}</span>
        {pin.item_type === 'project' && pin.visibility === 'private' && <PrivateProjectLock />}
      </span>
      {runs?.length ? <PinActivity runs={runs} /> : null}
      {pin.unread && (
        <span
          data-testid="pin-unread-dot"
          role="img"
          aria-label={t('nav.unread')}
          className="size-2 shrink-0 rounded-full"
          style={{ backgroundColor: 'var(--card-status-done)' }}
        />
      )}
    </>
  );
  return (
    <div
      className="group/pin relative"
      onContextMenu={
        isIssue
          ? (e) => {
              setArmed(true);
              ctx.onContextMenu(e);
            }
          : undefined
      }
    >
      {isIssue && <PinStatus pin={pin} />}
      <TruncatedTooltip content={pin.title || pin.item_id} side="right">
        {viewActive === null ? (
          <TeamNavLink
            to={teamPath(spaceId, pinPath(pin, true))}
            draggable={false}
            className={cn(runs?.length && 'pr-8', ctx.at && 'bg-sidebar-item-hover')}
          >
            {rowContent}
          </TeamNavLink>
        ) : (
          <Link
            to={teamPath(spaceId, pinPath(pin))}
            draggable={false}
            aria-current={viewActive ? 'page' : undefined}
            className={cn(NAV_ROW_CLASS, viewActive && NAV_ROW_ACTIVE_CLASS, ctx.at && 'bg-sidebar-item-hover')}
          >
            {rowContent}
          </Link>
        )}
      </TruncatedTooltip>
      {armed && isIssue && (
        <Suspense fallback={null}>
          <PinIssueMenu issueId={pin.item_id} ctx={ctx} />
        </Suspense>
      )}
      {/* 放在链接外面，不进链接的可访问名；盖在行尾，data-no-drag 让它不起拖拽 */}
      <TeamTip text={t('nav.unpin')}>
        <button
          type="button"
          data-no-drag
          aria-label={t('nav.unpin')}
          className="absolute right-2 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded-full bg-sidebar-item-hover text-[var(--sidebar-list-muted)] opacity-0 transition-opacity hover:text-[var(--sidebar-nav-text)] focus-visible:opacity-100 group-hover/pin:opacity-100"
          onClick={() => onUnpin(pin.id)}
        >
          <X size={12} strokeWidth={2} />
        </button>
      </TeamTip>
    </div>
  );
}

export function PinnedList({
  spaceId,
  pins,
  onReorder,
  onUnpin,
}: {
  spaceId: string;
  pins: TeamPinItem[];
  onReorder: (ids: string[]) => void;
  onUnpin: (id: string) => void;
}) {
  const { t } = useTranslation('team');
  // 展开态只记当前这个空间（切走再切回收起，同 Multica）
  const [expandedSpace, setExpandedSpace] = useState<string | null>(null);
  const expanded = expandedSpace === spaceId;
  const shown = expanded ? pins : pins.slice(0, PINNED_PREVIEW_LIMIT);
  const hidden = pins.slice(shown.length);
  const { activityByIssue } = useWorkingRuns(spaceId);
  return (
    <>
      <SortableList
        items={shown}
        getId={pinId}
        // 只显示前 5 个时，拖的是这 5 个：藏起来的接在后面，不丢
        onReorder={(ids) => onReorder([...ids, ...hidden.map(pinId)])}
        // 默认的 filter 不让从链接起拖；置顶行整行就是链接
        filter="button, input, textarea, select, [data-no-drag]"
        className="space-y-0.5"
        renderItem={(pin) => <PinRow spaceId={spaceId} pin={pin} onUnpin={onUnpin} runs={pin.item_type === 'issue' ? activityByIssue.get(pin.item_id) : undefined} />}
      />
      {pins.length > PINNED_PREVIEW_LIMIT && (
        <button
          type="button"
          aria-expanded={expanded}
          className={cn(NAV_ROW_CLASS, 'h-7 text-[var(--sidebar-list-muted)]')}
          onClick={() => setExpandedSpace(expanded ? null : spaceId)}
        >
          <span className="min-w-0 flex-1 truncate text-left">
            {expanded ? t('nav.showFewerPins') : t('nav.showMorePins', { count: pins.length - PINNED_PREVIEW_LIMIT })}
          </span>
        </button>
      )}
    </>
  );
}
