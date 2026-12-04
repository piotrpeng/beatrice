/**
 * 对话列表（照 Multica chat-thread-list + new-chat-button）：置顶 / 最近两组，已归档收在底部入口里单独一屏；
 * 每行两行：标题 + 时间（在任务页「私聊」发起的对话标题前有任务小图标），最后一条消息预览；
 * 标题行右侧要我处理时换成点（蓝＝等我回答、红＝失败、绿＝未读）；员工在回复时第二行换成扫光的「正在回复…」，时间照旧；
 * 行的外壳、字号、状态点和时间和收件箱行同一套（components/listRow.ts）：选中行浅色底加描边；
 * 悬停「…」菜单（ChatActionsMenu）：置顶、重命名、归档 / 取消归档、删除；菜单开着时行保持悬停底色，只显示「…」不显示时间。
 * 悬停时只给正在运行的行提供「停止」图标（点了第二行换成「停止这次运行？ 继续运行 / 停止运行」的行内确认条；不弹窗、不进菜单；只停头部那一轮，排在后面的消息不动）。置顶 / 归档 / 恢复 / 删除统一从右侧「…」菜单进入；删除在列表行内确认「删除对话 取消 / 删除」，对话头部的「…」菜单仍弹窗。
 * 归档的是正在看的对话时（图标、「…」菜单、头部菜单都一样），右边切到列表里相邻的未归档对话，没有就回到新对话页（窄窗口回列表），不停在只读页上。
 * 列表头和收件箱同一个 46px 标题行（底部分隔线）：「对话」标题右边紧跟「新建对话 +」；列表单独占满窗口时标题行右侧给窗口控制区让位。
 * 标题行下面一排「常用员工」头像（照 Multica quick-agent-bar，每人每个空间存在服务端，最多 5 个）：点头像开新对话、
 * 悬停看名字、右键「移出常用」，「+」从能对话的员工里加；空间里没有能对话的员工时整排不出现。
 * 列表空着只写一行灰字「还没有对话」（照 Multica no_previous，不管有没有员工）；空间里还没有能对话的数字员工时「+」置灰（tooltip「先创建数字员工」），点开写明原因并给「去创建数字员工」。
 */
import {
  Archive,
  ArrowLeft,
  Bot,
  Clock,
  ListTodo,
  MoreHorizontal,
  Pin,
  Plus,
  Square,
} from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Virtuoso } from 'react-virtuoso';

import { Button } from '@/components/ui/button';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { toast } from '@/lib/toast';
import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../api';
import { useContextMenu } from '../components/contextMenu';
import { EmployeeHoverCard } from '../members/MemberBits';
import { useTeamSpaceId } from '../nav';
import { ActorFace } from '../avatar/ActorAvatar';
import { ENGINE_LABEL, type TeamEmployee } from '../employees/types';
import { OptionsPicker } from '../issues/pickers';
import { EMPTY_VIRTUOSO_COMPONENTS, VIRTUOSO_SEED_COUNT, VirtuosoSeed } from '../issues/virtual';
import { teamQueryClient } from '../query/client';
import { chatArchivedListOptions, chatKeys } from '../query/queries';
import { ChatActionsMenu, RenameInput } from './ChatMenu';
import { chatApi, formatChatTime, groupChats, MAX_PINNED_EMPLOYEES, toPreview, type ChatPinnedEmployee, type TeamChat } from './model';
import { usableEmployees } from './useChatData';
import { TeamTip } from '../components/TeamTip';
import { ShimmerText, useScrollParent } from '../components/motion';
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
  listRowSecondaryColor,
  listRowState,
  listRowTitleWeight,
} from '../components/listRow';

/** 行内确认条（照 Multica ConfirmRow）：替换预览那一行，不遮挡别的行；停止和删除共用 */
export function ConfirmRow({
  label,
  cancelText,
  confirmText,
  pending = false,
  onCancel,
  onConfirm,
  ...attrs
}: {
  label: string;
  cancelText: string;
  confirmText: string;
  pending?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  [attr: `data-${string}`]: boolean | undefined;
}) {
  return (
    <div
      className="flex min-w-0 flex-1 items-center gap-2"
      {...attrs}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <span className="min-w-0 flex-1 truncate text-[var(--error-fg)]">{label}</span>
      <button
        type="button"
        disabled={pending}
        className="shrink-0 text-[var(--text-tertiary)] hover:text-[var(--text-primary)] disabled:opacity-50"
        onClick={onCancel}
      >
        {cancelText}
      </button>
      <button
        type="button"
        disabled={pending}
        className="shrink-0 text-[var(--error-fg)] hover:underline disabled:opacity-50"
        onClick={onConfirm}
      >
        {confirmText}
      </button>
    </div>
  );
}

/** 悬停时出现在行尾的图标钮（TeamTip 提示，不用原生 title） */
export function RowIcon({
  label,
  onClick,
  children,
  ...attrs
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
  [attr: `data-${string}`]: boolean | undefined;
}) {
  return (
    <TeamTip text={label}>
      <button
        type="button"
        aria-label={label}
        {...attrs}
        className={cn(
          'flex h-6 w-6 items-center justify-center rounded hover:bg-[var(--surface-chip)]',
          'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
        )}
        onClick={(e) => {
          e.stopPropagation();
          onClick();
        }}
        onKeyDown={(e) => e.stopPropagation()}
      >
        {children}
      </button>
    </TeamTip>
  );
}

/** 空间里没有能对话的数字员工：写明原因，给去创建的入口 */
export function NoEmployees({ onCreateEmployee }: { onCreateEmployee: () => void }) {
  const { t } = useTranslation('teamChat');
  return (
    <div className="flex flex-col items-center gap-3 px-3 py-4 text-center" data-chat-no-employees>
      <Bot size={22} className="text-[var(--text-tertiary)]" />
      <p className="text-sm text-[var(--text-secondary)]">{t('list.noEmployees')}</p>
      <Button variant="cta" size="sm" compact onClick={onCreateEmployee}>
        {t('list.createEmployee')}
      </Button>
    </div>
  );
}

export function NewChatButton({
  employees,
  loaded = true,
  onPick,
  onCreateEmployee,
  trigger,
}: {
  employees: TeamEmployee[];
  /** 数字员工列表取回来了（没取回来前不说「还没有」） */
  loaded?: boolean;
  onPick: (employeeId: string) => void;
  onCreateEmployee: () => void;
  trigger?: ReactNode;
}) {
  const { t } = useTranslation('teamChat');
  const usable = usableEmployees(employees);
  const none = loaded && !usable.length;
  const button = trigger ?? (
    <TeamTip text={none ? t('list.needEmployee') : t('list.new')}>
      <button
        type="button"
        aria-label={t('list.new')}
        className={cn(
          'flex h-7 w-7 items-center justify-center rounded-md hover:bg-[var(--surface-hover)]',
          none ? 'text-[var(--text-placeholder)]' : 'text-[var(--text-secondary)]',
        )}
      >
        <Plus size={15} strokeWidth={1.8} />
      </button>
    </TeamTip>
  );
  if (none) {
    return (
      <Popover>
        <PopoverTrigger asChild>{button}</PopoverTrigger>
        <PopoverContent align="start" className="z-[10001] w-64 p-1">
          <NoEmployees onCreateEmployee={onCreateEmployee} />
        </PopoverContent>
      </Popover>
    );
  }
  return (
    <OptionsPicker
      ariaLabel={t('list.new')}
      options={usable.map((e) => ({
        value: e.id,
        label: e.name,
        icon: <ActorFace type="employee" id={e.id} name={e.name} size="sm" />,
        trailing: <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{ENGINE_LABEL[e.engine]}</span>,
      }))}
      selected={[]}
      onSelect={onPick}
      width="w-72"
      trigger={button}
    />
  );
}

/** 常用员工：一排头像，点了开新对话（照 Multica QuickAgentBar） */
export function QuickEmployeeBar({ employees, onStart }: { employees: TeamEmployee[]; onStart: (employeeId: string) => void }) {
  const { t } = useTranslation('teamChat');
  const spaceId = useTeamSpaceId();
  const [pinned, setPinned] = useState<ChatPinnedEmployee[]>([]);
  const ctx = useContextMenu();
  const [menuId, setMenuId] = useState<string | null>(null);
  // 连着发出的几次读取，只认最后一次发出的；失败时保留已有的置顶，不闪成空
  const loadSeq = useRef(0);
  const load = useCallback(() => {
    const seq = ++loadSeq.current;
    chatApi
      .pinnedEmployees(spaceId)
      .then((list) => seq === loadSeq.current && setPinned(Array.isArray(list) ? list : []))
      .catch(() => {});
  }, [spaceId]);
  useEffect(load, [load]);
  const change = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      toast.error(decodeTeamError(e).message);
    }
    load();
  };
  const usable = usableEmployees(employees);
  const byId = new Map(usable.map((e) => [e.id, e]));
  const shown = pinned.map((p) => byId.get(p.employee_id)).filter((e): e is TeamEmployee => Boolean(e));
  const addable = usable.filter((e) => !pinned.some((p) => p.employee_id === e.id));
  const canAdd = addable.length > 0 && shown.length < MAX_PINNED_EMPLOYEES;
  if (!usable.length || (!shown.length && !canAdd)) return null;
  return (
    <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto px-4 pb-1.5 pt-2" aria-label={t('list.quickBar')} data-chat-quick-bar>
      {shown.map((e) => (
        <TeamTip key={e.id} text={e.name}>
        <button
          type="button"
          aria-label={e.name}
          className="flex size-[34px] shrink-0 items-center justify-center rounded-full outline-none focus-visible:ring-1 focus-visible:ring-ring"
          onClick={() => onStart(e.id)}
          onContextMenu={(ev) => {
            setMenuId(e.id);
            ctx.onContextMenu(ev);
          }}
          data-chat-quick-employee={e.id}
        >
          <EmployeeHoverCard employeeId={e.id}><ActorFace type="employee" id={e.id} name={e.name} size="lg" /></EmployeeHoverCard>
        </button>
        </TeamTip>
      ))}
      {canAdd && (
        <OptionsPicker
          ariaLabel={t('list.addPinned')}
          options={addable.map((e) => ({
            value: e.id,
            label: e.name,
            icon: <ActorFace type="employee" id={e.id} name={e.name} size="sm" />,
            trailing: <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{ENGINE_LABEL[e.engine]}</span>,
          }))}
          selected={[]}
          onSelect={(id) => void change(() => chatApi.pinEmployee(spaceId, id))}
          width="w-72"
          trigger={
            <TeamTip text={t('list.addPinned')}>
              <button
                type="button"
                aria-label={t('list.addPinned')}
                className="flex size-[34px] shrink-0 items-center justify-center rounded-full bg-[var(--surface-hover)] text-[var(--text-tertiary)] shadow-[inset_0_0_0_1px_var(--border-default)] hover:text-[var(--text-primary)]"
              >
                <Plus size={15} />
              </button>
            </TeamTip>
          }
        />
      )}
      {menuId &&
        ctx.menu(
          <DropdownMenuItem onSelect={() => void change(() => chatApi.unpinEmployee(spaceId, menuId))}>
            {t('list.unpinEmployee')}
          </DropdownMenuItem>,
        )}
    </div>
  );
}

export function ChatThreadList({
  chats,
  activeId,
  employees,
  employeesLoaded,
  running,
  awaiting,
  onSelect,
  onNew,
  onDeleted,
  onArchived,
  onCreateEmployee,
  windowInset = false,
}: {
  chats: TeamChat[];
  activeId: string | null;
  employees: TeamEmployee[];
  employeesLoaded: boolean;
  /** 有一轮还没结束的对话 → 它当前这一轮（头部那条）的运行 id */
  running: ReadonlyMap<string, string>;
  /** 有交互在等用户回答的对话 */
  awaiting: ReadonlySet<string>;
  onSelect: (chat: TeamChat) => void;
  onNew: (employeeId: string) => void;
  onDeleted: (chatId: string) => void;
  /** 归档了某个对话（归档后调用）：页面据此把右边从它身上切走 */
  onArchived: (chat: TeamChat) => void;
  onCreateEmployee: () => void;
  /** 列表单独占满窗口（窄窗口）：标题行右侧给 Windows 的最小化 / 最大化 / 关闭让位 */
  windowInset?: boolean;
}) {
  const { t, i18n } = useTranslation('teamChat');
  const spaceId = useTeamSpaceId();
  const [view, setView] = useState<'history' | 'archived'>('history');
  const { data: followUps = {} } = useQuery({
    queryKey: chatKeys.wakeupsSummary(spaceId),
    queryFn: () => teamApi.get<Record<string, number>>(
      '/team/v1/spaces/' + encodeURIComponent(spaceId) + '/chats/wakeups-summary',
    ),
    enabled: Boolean(spaceId) && view === 'history' && chats.length > 0,
  }, teamQueryClient);
  const [renaming, setRenaming] = useState<string | null>(null);
  /** 正在行内确认「停止这次运行？」的对话 */
  const [confirmStop, setConfirmStop] = useState<string | null>(null);
  /** 正在行内确认「删除对话」的对话；删除请求在路上时 deleting 为真 */
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const groups = groupChats(chats);
  // 归档列表不跟主列表一起拉：只有点开「已归档」时才请求一次
  const archivedQuery = useQuery({ ...chatArchivedListOptions(spaceId), enabled: view === 'archived' }, teamQueryClient);
  const archivedChats = archivedQuery.data ?? [];
  const archivedLoaded = archivedQuery.isSuccess;
  const shownChats = view === 'archived' ? archivedChats : chats;
  // 右键弹的是「…」那份菜单：整张列表一份，记住右键的是哪条
  const ctx = useContextMenu();
  const [menuId, setMenuId] = useState<string | null>(null);
  const menuChat = menuId ? shownChats.find((c) => c.id === menuId) : undefined;

  useEffect(() => {
    // 取回来确实是空的才退回主列表；请求还没回来时停在归档视图（否则刚点开就被弹回去）
    if (view === 'archived' && archivedLoaded && archivedChats.length === 0) setView('history');
  }, [view, archivedLoaded, archivedChats.length]);

  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      toast.error(decodeTeamError(e).message);
    }
  };

  const stopRun = (chatId: string) => {
    const runId = running.get(chatId);
    setConfirmStop(null);
    if (runId) void run(() => chatApi.stop(runId));
  };

  const remove = async (chat: TeamChat) => {
    setDeleting(true);
    await run(async () => {
      await chatApi.remove(chat.id);
      onDeleted(chat.id);
    });
    setDeleting(false);
    setConfirmDelete(null);
  };

  const row = (chat: TeamChat) => {
    const archived = chat.status === 'archived';
    const title = chat.title || t('untitled');
    // 归档的对话不计未读：侧栏「对话」徽标只数进行中的对话（服务端 unread-count 同口径）
    const unread = !archived && chat.has_unread && chat.id !== activeId;
    const last = chat.last_message;
    const typing = running.has(chat.id);
    const waiting = awaiting.has(chat.id);
    const stopping = typing && confirmStop === chat.id;
    const deleteAsk = confirmDelete === chat.id;
    // 在跑时第二行换成扫光的「正在回复…」（在等我回答时让给右侧蓝点）；标题行右侧只放「要我处理」的点（等我回答 / 失败 / 未读）或时间
    const failed = Boolean(last?.failure_reason);
    const preview = typing && !waiting ? (
      <ShimmerText className="text-[var(--text-secondary)]" data-chat-typing>
        {t('list.typing')}
      </ShimmerText>
    ) : (
      <span className={cn('block truncate', listRowSecondaryColor(unread))}>
        {last ? `${last.role === 'user' ? t('list.you') : ''}${toPreview(last.content)}` : t('list.noMessages')}
      </span>
    );
    return (
      <div
        key={chat.id}
        role="button"
        tabIndex={0}
        data-chat-id={chat.id}
        aria-current={chat.id === activeId ? 'true' : undefined}
        className={cn(
          'group relative cursor-pointer',
          LIST_ROW_BASE,
          LIST_ROW_TWO_LINE,
          listRowState(chat.id === activeId),
          // 「…」菜单打开时行保持悬停底色
          chat.id !== activeId && 'has-[[aria-expanded=true]]:bg-[var(--surface-hover)]',
        )}
        onClick={() => onSelect(chat)}
        onKeyDown={(e) => e.target === e.currentTarget && e.key === 'Enter' && onSelect(chat)}
        onContextMenu={(e) => {
          setMenuId(chat.id);
          ctx.onContextMenu(e);
        }}
      >
        <span className={LIST_ROW_AVATAR_SLOT}>
          <EmployeeHoverCard employeeId={chat.employee_id}><ActorFace type="employee" id={chat.employee_id} name={chat.employee_name} size={LIST_ROW_AVATAR_SIZE} /></EmployeeHoverCard>
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            {renaming === chat.id ? (
              <RenameInput
                className="flex-1"
                initial={chat.title}
                onRegenerate={() => chatApi.regenerateTitle(chat.id)}
                onDone={(next) => {
                  setRenaming(null);
                  if (next) void run(() => chatApi.update(chat.id, { title: next }));
                }}
              />
            ) : (
              <span className={cn('flex min-w-0 flex-1 items-center gap-1', LIST_ROW_TITLE, listRowTitleWeight(unread))} title={title}>
                {chat.issue_id && (
                  <ListTodo size={13} className="shrink-0 text-[var(--text-tertiary)]" aria-label={t('list.issueChat')} data-chat-issue />
                )}
                <span className="min-w-0 truncate">{title}</span>
              </span>
            )}
            <span className={cn('flex shrink-0 items-center gap-1.5', LIST_ROW_HOVER_HIDE)}>
              {chat.pinned && !archived && <Pin size={11} className="shrink-0 text-[var(--text-tertiary)]" aria-label={t('list.pinned')} />}
              {!archived && (followUps[chat.id] ?? 0) > 0 && (
                <TeamTip text={t('wakeups.heading', { count: followUps[chat.id] })}>
                  <Clock size={12} className="shrink-0 text-[var(--text-tertiary)]"
                    aria-label={t('wakeups.heading', { count: followUps[chat.id] })} data-chat-wakeup />
                </TeamTip>
              )}
              {waiting ? (
                <span
                  className={LIST_ROW_DOT_SLOT}
                  role="img"
                  aria-label={t('list.awaiting')}
                  title={t('list.awaiting')}
                  data-chat-awaiting
                >
                  <span className={cn(LIST_ROW_DOT, 'bg-[var(--card-status-awaiting)]')} aria-hidden />
                </span>
              ) : failed ? (
                <span
                  className={LIST_ROW_DOT_SLOT}
                  role="img"
                  aria-label={t('list.failed')}
                  title={t('list.failed')}
                  data-chat-failed
                >
                  <span className={cn(LIST_ROW_DOT, 'bg-[var(--card-status-error)]')} aria-hidden />
                </span>
              ) : unread ? (
                <span
                  className={LIST_ROW_DOT_SLOT}
                  role="img"
                  aria-label={t('list.unread')}
                  title={t('list.unread')}
                  data-chat-unread
                >
                  <span className={cn(LIST_ROW_DOT, 'bg-[var(--card-status-done)]')} aria-hidden />
                </span>
              ) : (
                <span className={LIST_ROW_TIME}>
                  {formatChatTime(last?.created_at ?? chat.updated_at, i18n.language)}
                </span>
              )}
            </span>
          </div>
          <div className={cn('mt-0.5 flex items-center gap-1.5', LIST_ROW_META)}>
            {deleteAsk ? (
              <ConfirmRow
                data-chat-delete-confirm
                label={t('list.deleteTitle')}
                cancelText={t('list.deleteCancel')}
                confirmText={deleting ? t('list.deleting') : t('delete.confirm')}
                pending={deleting}
                onCancel={() => setConfirmDelete(null)}
                onConfirm={() => void remove(chat)}
              />
            ) : stopping ? (
              <ConfirmRow
                data-chat-stop-confirm
                label={t('list.stopTitle')}
                cancelText={t('list.stopKeep')}
                confirmText={t('list.stopConfirm')}
                onCancel={() => setConfirmStop(null)}
                onConfirm={() => stopRun(chat.id)}
              />
            ) : (
              <div className="min-w-0 flex-1">{preview}</div>
            )}
          </div>
        </div>
        {!stopping && !deleteAsk && typing && (
          <div className="absolute bottom-1 right-2 flex items-center rounded bg-inherit pl-1 opacity-0 focus-within:opacity-100 group-hover:opacity-100">
            <RowIcon
              label={t('list.stopAria')}
              data-chat-stop
              onClick={() => setConfirmStop(chat.id)}
            >
              <Square size={11} fill="currentColor" />
            </RowIcon>
          </div>
        )}
        <ChatActionsMenu
          chat={chat}
          onRename={() => setRenaming(chat.id)}
          onDeleted={onDeleted}
          onArchived={onArchived}
          onDelete={() => setConfirmDelete(chat.id)}
          trigger={
            <button
              type="button"
              aria-label={t('list.menu', { title })}
              className={LIST_ROW_MENU_TRIGGER}
              onClick={(e) => e.stopPropagation()}
            >
              <MoreHorizontal size={14} />
            </button>
          }
        />
      </div>
    );
  };

  const header = (label: string) => <div className="px-2 pb-1 pt-3 text-xs text-[var(--text-tertiary)]">{label}</div>;
  // 列表行 + 组标题拍平成 Virtuoso 的数据源；几百条对话只挂视野里的那几行
  type Entry = { key: string; kind: 'header'; label: string } | { key: string; kind: 'chat'; chat: TeamChat };
  const entries = useMemo<Entry[]>(() => {
    if (view === 'archived') return archivedChats.map((chat) => ({ key: `chat:${chat.id}`, kind: 'chat' as const, chat }));
    return [
      ...(groups.pinned.length ? [{ key: 'header:pinned', kind: 'header' as const, label: t('list.pinnedGroup') }] : []),
      ...groups.pinned.map((chat) => ({ key: `chat:${chat.id}`, kind: 'chat' as const, chat })),
      ...(groups.recent.length ? [{ key: 'header:recent', kind: 'header' as const, label: t('list.recent') }] : []),
      ...groups.recent.map((chat) => ({ key: `chat:${chat.id}`, kind: 'chat' as const, chat })),
    ];
  }, [view, archivedChats, groups.pinned, groups.recent, t]);
  // 滚动容器放到 state：Virtuoso 的 customScrollParent 要等它挂上；第一帧先用真实行当种子，不闪空
  const [listEl, setListEl] = useScrollParent<HTMLDivElement>();
  const renderEntry = (_index: number, entry: Entry) => (entry.kind === 'header' ? header(entry.label) : row(entry.chat));

  return (
    <div className="flex h-full min-h-0 flex-col" aria-label={t('list.title')}>
      <div className={cn(LIST_PANE_HEADER, 'gap-2', windowInset && 'pr-36')} style={{ ...WINDOW_DRAG_STYLE, ...LIST_PANE_HEADER_STYLE }}>
        {view === 'archived' ? (
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center gap-1 text-sm font-medium"
            style={WINDOW_NO_DRAG_STYLE}
            onClick={() => setView('history')}
          >
            <ArrowLeft size={14} /> {t('list.archived')} {archivedLoaded && <span className="text-[var(--text-tertiary)]">{archivedChats.length}</span>}
          </button>
        ) : (
          <>
            <span className="min-w-0 truncate text-sm font-medium">{t('list.title')}</span>
            <span className="flex" style={WINDOW_NO_DRAG_STYLE}>
              <NewChatButton employees={employees} loaded={employeesLoaded} onPick={onNew} onCreateEmployee={onCreateEmployee} />
            </span>
          </>
        )}
      </div>
      {view === 'history' && <QuickEmployeeBar employees={employees} onStart={onNew} />}
      <div ref={setListEl} className={cn(LIST_PANE_SCROLL, 'pb-2')}>
        {listEl ? (
          <Virtuoso
            customScrollParent={listEl}
            data={entries}
            computeItemKey={(_index, entry) => entry.key}
            initialItemCount={Math.min(entries.length, VIRTUOSO_SEED_COUNT)}
            defaultItemHeight={56}
            increaseViewportBy={{ top: 400, bottom: 400 }}
            components={EMPTY_VIRTUOSO_COMPONENTS}
            itemContent={renderEntry}
          />
        ) : (
          <VirtuosoSeed data={entries} itemContent={renderEntry} computeItemKey={(_index, entry) => entry.key} estimatedItemHeight={56} />
        )}
        {/* 空着只写一行灰字；没有员工的说明和去创建的入口只在主区和「+」里 */}
        {view === 'history' && chats.length === 0 && (
          <p className="px-2 py-4 text-xs text-[var(--text-tertiary)]" data-chat-list-empty>
            {t('list.empty')}
          </p>
        )}
      </div>
      {view === 'history' && (!archivedLoaded || archivedChats.length > 0) && (
        <button
          type="button"
          className="flex h-9 shrink-0 items-center gap-2 border-t border-[var(--border-default)] px-4 text-xs hover:bg-[var(--surface-hover)]"
          onClick={() => setView('archived')}
        >
          <Archive size={14} />
          <span className="min-w-0 flex-1 truncate text-left font-medium">{t('list.archived')}</span>
          {archivedLoaded && <span className="text-[var(--text-tertiary)]">{archivedChats.length}</span>}
        </button>
      )}
      {menuChat && (
        <ChatActionsMenu
          chat={menuChat}
          ctx={ctx}
          onRename={() => setRenaming(menuChat.id)}
          onDeleted={onDeleted}
          onArchived={onArchived}
          onDelete={() => setConfirmDelete(menuChat.id)}
        />
      )}
    </div>
  );
}
