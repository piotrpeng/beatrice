/**
 * 浮动 / 停靠对话头部的「标题 ▾」历史对话下拉（照 Multica chat-window SessionDropdown）：
 * - 触发器是当前对话标题，当前对话在跑时标题后跟扫光的「正在回复…」；触发器右边汇总别的对话：几个在回复、几个有新回复
 * - 列表分「置顶」「最近」两组（不含归档），紧凑单行：24px 员工头像、标题（从任务发起的带任务小图标），右边「正在回复… / 状态点 / 时间」；
 *   标题常规字重、未读加粗
 * - 悬停或键盘聚焦（只认 focus-visible：弹层打开时会自动聚焦第一行，鼠标点开不该亮出按钮）：在跑的行只有「停止」（行内确认），其余行「重命名」「归档」；不给删除，删除只在对话页（照 Multica：浮窗不提供硬删）
 */
import { Archive, ChevronDown, ListTodo, Pencil, Square } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { AttentionDot } from '@/components/sidebar/AttentionDot';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError } from '../api';
import { ActorFace } from '../avatar/ActorAvatar';
import { ShimmerText } from '../components/motion';
import { RenameInput } from './ChatMenu';
import { ConfirmRow, RowIcon } from './ChatThreadList';
import { chatApi, formatChatTime, groupChats, type TeamChat } from './model';
import { LIST_ROW_BASE, LIST_ROW_ONE_LINE, LIST_ROW_TITLE, listRowState } from '../components/listRow';

export function ChatHistoryMenu({
  chats,
  running,
  awaiting,
  activeId,
  title,
  onSelect,
  onArchived,
}: {
  chats: TeamChat[];
  /** 有一轮还没结束的对话 → 它头部那一轮的运行 id */
  running: ReadonlyMap<string, string>;
  awaiting: ReadonlySet<string>;
  activeId: string | null;
  /** 触发器上的标题（新对话时是「新对话」） */
  title: string;
  onSelect: (chat: TeamChat) => void;
  onArchived: (chat: TeamChat) => void;
}) {
  const { t, i18n } = useTranslation('teamChat');
  const [open, setOpen] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [confirmStop, setConfirmStop] = useState<string | null>(null);
  const { pinned, recent } = groupChats(chats);
  const list = [...pinned, ...recent];
  const header = (label: string) => <div className="px-2 pb-1 pt-1.5 text-xs text-[var(--text-tertiary)]">{label}</div>;
  const othersRunning = list.filter((c) => c.id !== activeId && running.has(c.id)).length;
  const othersUnread = list.filter((c) => c.id !== activeId && c.has_unread).length;

  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      toast.error(decodeTeamError(e).message);
    }
  };

  const row = (chat: TeamChat) => {
    const rowTitle = chat.title || t('untitled');
    const typing = running.has(chat.id);
    const waiting = awaiting.has(chat.id);
    const unread = chat.has_unread && chat.id !== activeId;
    const failed = Boolean(chat.last_message?.failure_reason);
    const stopping = typing && confirmStop === chat.id;
    const current = chat.id === activeId;
    return (
      <div
        key={chat.id}
        role="button"
        tabIndex={0}
        data-chat-history-row={chat.id}
        aria-current={current ? 'true' : undefined}
        className={cn('group relative cursor-pointer', LIST_ROW_TITLE, LIST_ROW_BASE, LIST_ROW_ONE_LINE, listRowState(current))}
        onClick={() => {
          setOpen(false);
          onSelect(chat);
        }}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget || e.key !== 'Enter') return;
          setOpen(false);
          onSelect(chat);
        }}
      >
        <span className="relative flex size-6 shrink-0 items-center justify-center">
          <ActorFace type="employee" id={chat.employee_id} name={chat.employee_name} size="md" />
        </span>
        {stopping ? (
          <ConfirmRow
            data-chat-stop-confirm
            label={t('list.stopTitle')}
            cancelText={t('list.stopKeep')}
            confirmText={t('list.stopConfirm')}
            onCancel={() => setConfirmStop(null)}
            onConfirm={() => {
              const runId = running.get(chat.id);
              setConfirmStop(null);
              if (runId) void run(() => chatApi.stop(runId));
            }}
          />
        ) : renaming === chat.id ? (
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
          <>
            {chat.issue_id && <ListTodo size={13} className="shrink-0 text-[var(--text-tertiary)]" aria-label={t('list.issueChat')} />}
            <span className={cn('min-w-0 flex-1 truncate', unread ? 'font-semibold' : 'font-normal')} title={rowTitle}>
              {rowTitle}
            </span>
            <span className="flex shrink-0 items-center gap-1 text-11 group-hover:invisible group-focus-visible:invisible group-has-[:focus-visible]:invisible">
              {typing && !waiting && (
                <Spinner size={12} role="img" aria-label={t('list.typing')} data-chat-typing className="size-4 text-[var(--status-bar-accent)]" />
              )}
              {waiting ? (
                <span className="inline-flex size-4 items-center justify-center" role="img" aria-label={t('list.awaiting')} data-chat-history-awaiting>
                  <AttentionDot tone="awaiting" size={8} />
                </span>
              ) : failed ? (
                <span className="inline-flex size-4 items-center justify-center" role="img" aria-label={t('list.failed')} data-chat-history-failed>
                  <AttentionDot tone="error" size={8} />
                </span>
              ) : unread ? (
                <span className="inline-flex size-4 items-center justify-center" role="img" aria-label={t('list.unread')} data-chat-history-unread>
                  <AttentionDot tone="done" size={8} />
                </span>
              ) : typing ? null : (
                <span className="text-[var(--text-tertiary)]">{formatChatTime(chat.last_message?.created_at ?? chat.updated_at, i18n.language)}</span>
              )}
            </span>
            <span className="invisible absolute right-1 flex items-center group-hover:visible group-focus-visible:visible group-has-[:focus-visible]:visible">
              {typing ? (
                <RowIcon label={t('list.stopAria')} data-chat-stop onClick={() => setConfirmStop(chat.id)}>
                  <Square size={11} fill="currentColor" />
                </RowIcon>
              ) : (
                <>
                  <RowIcon label={t('menu.rename')} data-chat-history-rename onClick={() => setRenaming(chat.id)}>
                    <Pencil size={12} />
                  </RowIcon>
                  <RowIcon
                    label={t('menu.archive')}
                    data-chat-history-archive
                    onClick={() =>
                      void run(async () => {
                        await chatApi.archive(chat.id, true);
                        onArchived(chat);
                      })
                    }
                  >
                    <Archive size={12} />
                  </RowIcon>
                </>
              )}
            </span>
          </>
        )}
      </div>
    );
  };

  return (
    <div className="flex min-w-0 flex-1 items-center gap-1.5">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={t('dock.history')}
            className="flex min-w-0 items-center gap-1 rounded-md px-1.5 py-1 text-sm font-medium hover:bg-[var(--surface-hover)] aria-expanded:bg-[var(--surface-hover)]"
            data-chat-history
          >
            <span className="min-w-0 truncate" title={title} data-chat-title>
              {title}
            </span>
            {activeId && running.has(activeId) && (
              <ShimmerText className="shrink-0 text-11 font-normal text-[var(--text-secondary)]" data-chat-title-typing>
                {t('list.typing')}
              </ShimmerText>
            )}
            <ChevronDown size={13} className="shrink-0 text-[var(--text-tertiary)]" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" className="z-[10001] max-h-[360px] w-80 overflow-y-auto p-1" data-chat-history-list>
          {list.length ? (
            <>
              {pinned.length > 0 && header(t('list.pinnedGroup'))}
              {pinned.map(row)}
              {recent.length > 0 && header(t('list.recent'))}
              {recent.map(row)}
            </>
          ) : (
            <p className="px-2 py-3 text-xs text-[var(--text-tertiary)]">{t('list.empty')}</p>
          )}
        </PopoverContent>
      </Popover>
      {othersRunning > 0 && (
        <span
          className="shrink-0 text-11 text-[var(--text-secondary)]"
          title={t('dock.othersRunning', { count: othersRunning })}
          data-chat-history-others-running={othersRunning}
        >
          <ShimmerText>{t('dock.othersRunningShort', { count: othersRunning })}</ShimmerText>
        </span>
      )}
      {othersUnread > 0 && (
        <span
          className="flex h-[16px] min-w-[16px] shrink-0 items-center justify-center rounded-full bg-[var(--accent-cta-bg)] px-1 text-11 font-semibold text-[var(--accent-pure-cta-fg)]"
          title={t('dock.othersUnread', { count: othersUnread })}
          data-chat-history-others-unread
        >
          {othersUnread}
        </span>
      )}
    </div>
  );
}
