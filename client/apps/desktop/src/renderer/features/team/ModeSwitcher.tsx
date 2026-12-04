/**
 * 侧栏抬头的模式切换器：Solo（显示成登录账号的名字和头像）+ 我加入的团队空间 + 「新建团队空间」。
 * 切模式和切团队是同一个动作。它显示哪个模式，就把哪个模式记为「上次所在」。
 * 展开的侧栏里它独占标题栏下面一整行；侧栏收起时缩成头像放在标题栏。
 *
 * 按钮上的数字是「别处」团队空间的未读总数（Solo 里是全部团队空间，Team 里不算当前空间——它的数在收件箱那行），
 * 悬停逐个空间列出。菜单里当前空间只打对勾、不重复挂它的未读数。
 * 点有未读的空间直接进它的收件箱，没有未读才回上次所在的页面。
 * 「新建团队空间」进整页的新建流程（onboarding/TeamOnboarding：建空间 → 启用 Amadeus），取消时回到点之前的页面。
 */
import { Check, ChevronDown, Pin, PinOff, Plus } from 'lucide-react';
import { arrayMove } from '@dnd-kit/sortable';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useAuth } from '@/contexts/AuthContext';
import { cn } from '@/lib/utils';
import { TruncatedTooltip } from '@/components/ui/truncated-tooltip';
import { Avatar } from '@/components/avatar/Avatar';

import { toast } from '@/lib/toast';
import { decodeTeamError, teamApi } from './api';
import { teamQueryClient } from './query/client';
import { workspaceKeys } from './query/queries';
import { TeamTip } from './components/TeamTip';
import { modeSpaceId, resolveModePath, saveMode, saveRoute, teamMode, type AppMode } from './modeStore';
import { ONBOARDING_PATH } from './onboarding/onboardingCommon';
import { teamPath } from './nav';
import { UnreadBadge } from './NavBits';
import { TeamQueryProvider } from './query/TeamQueryProvider';
import { useTeamSpaces, type TeamSpace, type TeamSpacesState } from './useTeamSpaces';

/** Team 里换到另一个团队空间时停在同类页面（任务页切过去还是任务页）；详情页回到对应列表。 */
function samePageIn(pathname: string, spaceId: string): string {
  const page = pathname.match(/^\/team\/[^/]+\/([^/?]+)/)?.[1];
  return teamPath(spaceId, page ?? 'inbox');
}

function readSpaceOrder(key: string): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? 'null');
    return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

export function ModeSwitcher({
  current,
  state,
  compact = false,
}: {
  current: AppMode;
  state: TeamSpacesState;
  /** 侧栏收起时放在标题栏：只显示头像（28px 见方），名字挪进悬停提示 */
  compact?: boolean;
}) {
  const { t } = useTranslation('team');
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const { dataOwnerId, user } = useAuth();
  const orderKey = 'team.spaceOrder:' + (dataOwnerId ?? '');
  const [order, setOrder] = useState(() => readSpaceOrder(orderKey));
  const [over, setOver] = useState<string | null>(null);
  const dragging = useRef<string | null>(null);
  const pinning = useRef(new Set<string>());
  const ignoreSelectionUntil = useRef(0);
  useEffect(() => setOrder(readSpaceOrder(orderKey)), [orderKey]);
  const saveOrder = (ids: string[]) => {
    setOrder(ids);
    try {
      localStorage.setItem(orderKey, JSON.stringify(ids));
    } catch {
      // 存不了时顺序在当前窗口内生效。
    }
  };
  const rank = new Map(order.map((id, index) => [id, index]));
  const spaces = [...state.spaces].sort((a, b) => {
    const pinned = Number(Boolean(b.pinned_at)) - Number(Boolean(a.pinned_at));
    if (pinned) return pinned;
    return (rank.get(a.id) ?? order.length) - (rank.get(b.id) ?? order.length);
  });
  const reorder = (fromId: string, toId: string) => {
    const from = spaces.findIndex((space) => space.id === fromId);
    const to = spaces.findIndex((space) => space.id === toId);
    if (from < 0 || to < 0 || from === to || Boolean(spaces[from].pinned_at) !== Boolean(spaces[to].pinned_at)) return;
    saveOrder(arrayMove(spaces.map((space) => space.id), from, to));
  };
  const togglePin = async (space: TeamSpace) => {
    if (pinning.current.has(space.id)) return;
    pinning.current.add(space.id);
    try {
      const result = await teamApi.put<Pick<TeamSpace, 'id' | 'pinned_at'>>(
        '/team/v1/spaces/' + encodeURIComponent(space.id) + '/pin', { pinned: !space.pinned_at },
      );
      teamQueryClient.setQueryData<TeamSpace[]>(workspaceKeys.list(), (current) =>
        current?.map((item) => item.id === result.id ? { ...item, pinned_at: result.pinned_at } : item));
      if (result.pinned_at) saveOrder([space.id, ...order.filter((id) => id !== space.id)]);
      else saveOrder(order.filter((id) => id !== space.id));
    } catch (error) {
      toast.error(decodeTeamError(error).message);
    } finally {
      pinning.current.delete(space.id);
    }
  };

  useEffect(() => saveMode(dataOwnerId, current), [dataOwnerId, current]);

  const currentSpaceId = modeSpaceId(current);
  const currentSpace = state.spaces.find((s) => s.id === currentSpaceId);
  const soloName = t('switcher.solo');
  const soloAvatar = <Avatar kind="member" name={user?.name ?? ''} avatar={user?.avatar} />;
  const currentName = currentSpaceId ? (currentSpace?.name ?? t('switcher.team')) : soloName;
  const elsewhere = state.spaces.filter((s) => s.id !== currentSpaceId && (state.unread[s.id] ?? 0) > 0);
  const otherUnread = elsewhere.reduce((sum, s) => sum + state.unread[s.id], 0);
  const unreadLines = elsewhere.map((s) => t('switcher.unreadInSpace', { name: s.name, count: state.unread[s.id] }));
  const tipLines = compact ? [currentName, ...unreadLines] : unreadLines;

  /**
   * 切模式：先记下当前位置，再去 `direct`；没给 `direct` 就回目标模式上次所在的页面，没去过用 `fallback`。
   */
  const go = (mode: AppMode, fallback?: string, direct?: string) => {
    saveRoute(dataOwnerId, current, `${pathname}${search}`);
    saveMode(dataOwnerId, mode);
    if (direct) navigate(direct);
    else void resolveModePath(dataOwnerId, mode, fallback).then((path) => navigate(path));
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <TeamTip
          side="bottom"
          align="start"
          text={tipLines.length ? <div className="whitespace-pre-line break-normal">{tipLines.join('\n')}</div> : null}
        >
          <button
            type="button"
            aria-label={t('switcher.label')}
            className={cn(
              'relative flex min-w-0 items-center rounded-md text-sm text-[var(--sidebar-nav-text)]',
              'transition-colors focus-visible:outline-none',
              compact
                ? 'h-7 w-7 shrink-0 justify-center hover:bg-titlebar-button-hover data-[state=open]:bg-titlebar-button-hover'
                : 'h-9 w-full gap-2 px-2 hover:bg-sidebar-item-hover data-[state=open]:bg-sidebar-item-hover',
            )}
          >
            {currentSpaceId ? (
              <Avatar kind="space" name={currentSpace?.name ?? '?'} avatar={currentSpace?.icon} />
            ) : (
              soloAvatar
            )}
            {compact ? (
              otherUnread > 0 && (
                <span className="absolute -right-1.5 -top-0.5 flex">
                  <UnreadBadge count={otherUnread} className="h-[14px] min-w-[14px] px-1 text-10" />
                </span>
              )
            ) : (
              <>
                <span className="min-w-0 flex-1 truncate text-left font-medium" title={currentName}>{currentName}</span>
                <UnreadBadge count={otherUnread} />
                <ChevronDown size={13} className="shrink-0 text-muted-foreground" />
              </>
            )}
          </button>
        </TeamTip>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-56">
        <DropdownMenuItem onSelect={() => go('solo')}>
          {soloAvatar}
          <span className="ml-2 flex-1 truncate">{soloName}</span>
          {current === 'solo' && <Check size={14} className="ml-2 shrink-0" />}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>{t('switcher.spaces')}</DropdownMenuLabel>
        {spaces.map((space, index) => {
          const Icon = space.pinned_at ? PinOff : Pin;
          return (
            <div key={space.id} className="group/space relative"
              draggable
              onDragStart={(event) => {
                dragging.current = space.id;
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData('text/plain', space.id);
              }}
              onDragOver={(event) => {
                const from = spaces.find((item) => item.id === dragging.current);
                if (!from || from.id === space.id || Boolean(from.pinned_at) !== Boolean(space.pinned_at)) return;
                event.preventDefault();
                setOver(space.id);
              }}
              onDrop={(event) => {
                event.preventDefault();
                if (dragging.current) reorder(dragging.current, space.id);
                ignoreSelectionUntil.current = performance.now() + 160;
                setOver(null);
              }}
              onDragEnd={() => {
                dragging.current = null;
                ignoreSelectionUntil.current = performance.now() + 160;
                setOver(null);
              }}>
              <TruncatedTooltip content={space.name} side="right">
                <DropdownMenuItem
                  className={cn('pr-9', over === space.id && 'ring-1 ring-inset ring-[var(--accent-cta-bg)]')}
                  onKeyDown={(event) => {
                    if (!event.altKey) return;
                    if (event.key.toLowerCase() === 'p') {
                      event.preventDefault();
                      void togglePin(space);
                    }
                    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
                      event.preventDefault();
                      const sibling = spaces[index + (event.key === 'ArrowUp' ? -1 : 1)];
                      if (sibling) reorder(space.id, sibling.id);
                    }
                  }}
                  aria-keyshortcuts="Alt+P Alt+ArrowUp Alt+ArrowDown"
                  onSelect={(event) => {
                    if (dragging.current || performance.now() < ignoreSelectionUntil.current) {
                      event.preventDefault();
                      return;
                    }
                    go(
                      teamMode(space.id),
                      currentSpaceId ? samePageIn(pathname, space.id) : undefined,
                      (state.unread[space.id] ?? 0) > 0 ? teamPath(space.id, 'inbox') : undefined,
                    );
                  }}
                >
                  <Avatar kind="space" name={space.name} avatar={space.icon} />
                  <span className="ml-2 min-w-0 flex-1 truncate">{space.name}</span>
                  {space.id === currentSpaceId ? (
                    <Check size={14} className="ml-2 shrink-0" />
                  ) : (
                    <UnreadBadge count={state.unread[space.id] ?? 0} className="ml-2" />
                  )}
                </DropdownMenuItem>
              </TruncatedTooltip>
              <TeamTip text={t(space.pinned_at ? 'switcher.unpinSpace' : 'switcher.pinSpace', { name: space.name })}>
                <button type="button" onClick={() => void togglePin(space)}
                  aria-pressed={!!space.pinned_at}
                  aria-label={t(space.pinned_at ? 'switcher.unpinSpace' : 'switcher.pinSpace', { name: space.name })}
                  className={cn('absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground',
                    !space.pinned_at && 'opacity-0 focus-visible:opacity-100 group-hover/space:opacity-100')}>
                  <Icon size={13} />
                </button>
              </TeamTip>
            </div>
          );
        })}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={() => {
            const here = `${pathname}${search}`;
            saveRoute(dataOwnerId, current, here);
            navigate(ONBOARDING_PATH, { state: { back: here } });
          }}
        >
          <Plus size={15} strokeWidth={1.8} className="mr-2 shrink-0" />
          {t('switcher.createSpace')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Solo 外壳里用：自己取团队空间列表。 */
export function SoloModeSwitcher({ compact = false }: { compact?: boolean }) {
  return (
    <TeamQueryProvider>
      <SoloModeSwitcherInner compact={compact} />
    </TeamQueryProvider>
  );
}

function SoloModeSwitcherInner({ compact }: { compact: boolean }) {
  return <ModeSwitcher current="solo" state={useTeamSpaces()} compact={compact} />;
}
