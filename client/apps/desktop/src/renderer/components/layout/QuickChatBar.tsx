import { Sparkles, X } from 'lucide-react';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { AttentionDot, type DotTone } from '@/components/sidebar/AttentionDot';
import { Spinner } from '@/components/ui/spinner';
import { agentKindToVendor, VendorIcon } from '@/components/sidebar/VendorIcon';
import { formatChatTime } from '@/features/team/chat/model';
import { LIST_ROW_BASE, LIST_ROW_ONE_LINE, LIST_ROW_TIME, LIST_ROW_TITLE, listRowState, listRowTitleWeight } from '@/features/team/components/listRow';
import type { AgentKind } from '@/lib/ccAgent.types';
import { cn } from '@/lib/utils';

export interface QuickChatItem {
  id: string;
  title: string;
  running?: boolean;
  unread?: boolean;
  attention?: Exclude<DotTone, 'done'>;
  agentKind?: AgentKind;
  activityAt?: string;
}

const triggerClass = 'inline-flex h-6 min-w-0 shrink-0 items-center gap-1.5 rounded-md px-2 hover:bg-sidebar-item-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]';

export function QuickChatBar({ children, leading }: { children?: ReactNode; leading?: ReactNode }) {
  return (
    <footer data-testid="quick-chat-bar" className="relative z-40 flex h-[29px] shrink-0 items-center justify-between gap-3 border-t border-sidebar-border bg-transparent px-3 text-xs text-[var(--text-secondary)]">
      <div className="min-w-0">{leading}</div>
      {children}
    </footer>
  );
}

function readRecents(key: string): string[] {
  try {
    const items: unknown = JSON.parse(sessionStorage.getItem(key) ?? '[]');
    return Array.isArray(items) ? items.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

export function useQuickChatRecents(scope: string, limit = 12) {
  const key = 'kwork.quickChat.recent:' + scope;
  const [snapshot, setSnapshot] = useState(() => ({ key, ids: readRecents(key) }));
  const ids = snapshot.key === key ? snapshot.ids : readRecents(key);
  const updateRecents = useCallback((update: (items: string[]) => string[]) => {
    setSnapshot((current) => {
      const previous = current.key === key ? current.ids : readRecents(key);
      const next = update(previous);
      if (next === previous) return current;
      return { key, ids: next };
    });
  }, [key]);
  useEffect(() => {
    if (snapshot.key !== key) return;
    try {
      sessionStorage.setItem(key, JSON.stringify(snapshot.ids));
    } catch {
      // Keep recent tabs available in this window.
    }
  }, [key, snapshot]);
  const remember = useCallback((id: string) => updateRecents((items) =>
    items[0] === id ? items : [id, ...items.filter((item) => item !== id)].slice(0, limit),
  ), [limit, updateRecents]);
  const forget = useCallback((id: string) => updateRecents((items) => items.filter((item) => item !== id)), [updateRecents]);
  return { ids, remember, forget };
}

function getChatActivity(chat: QuickChatItem): DotTone | 'running' | undefined {
  return chat.attention ?? (chat.running ? 'running' : chat.unread ? 'done' : undefined);
}

function useQuickChatLabels() {
  const { t, i18n } = useTranslation();
  const { t: tChat } = useTranslation('teamChat');
  const labels = {
    running: t('quickChat.running'),
    done: t('quickChat.unread'),
    awaiting: tChat('list.awaiting'),
    error: tChat('list.failed'),
  };
  return { t, i18n, tChat, labels };
}

function ChatActivity({ activity, dotSize }: { activity: DotTone | 'running'; dotSize: number }) {
  return activity === 'running'
    ? <Spinner aria-hidden size={12} className="text-[var(--status-bar-accent)]" />
    : <AttentionDot tone={activity} size={dotSize} />;
}

export function QuickChatHistory({ label, children, conversations, onSelect, className, activeId, unavailableId, side = 'top' }: {
  label: string;
  children: ReactNode;
  conversations: QuickChatItem[];
  onSelect: (id: string) => void;
  className?: string;
  side?: 'top' | 'bottom';
  activeId?: string | null;
  unavailableId?: string;
}) {
  const { t, i18n, tChat, labels } = useQuickChatLabels();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" aria-label={label} title={label} className={cn(triggerClass, className)}>{children}</button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side={side} align={side === 'top' ? 'end' : 'start'}
        className="max-h-[min(360px,var(--radix-dropdown-menu-content-available-height))] w-80 max-w-[calc(100vw-16px)] overflow-y-auto p-1">
        {conversations.length > 0 && side === 'bottom' && (
          <DropdownMenuLabel className="px-2 pb-1 pt-1.5 text-xs font-normal text-[var(--text-tertiary)]">
            {tChat('list.recent')}
          </DropdownMenuLabel>
        )}
        {conversations.length ? conversations.map((chat) => {
          const activity = getChatActivity(chat);
          return (
            <DropdownMenuItem key={chat.id} disabled={chat.id === unavailableId} data-quick-chat-id={chat.id} onSelect={() => onSelect(chat.id)}
              aria-current={chat.id === activeId ? 'true' : undefined}
              className={cn(LIST_ROW_BASE, LIST_ROW_ONE_LINE, LIST_ROW_TITLE, listRowState(chat.id === activeId))}>
              {chat.agentKind && (
                <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-[var(--surface-chip)]">
                  <VendorIcon vendor={agentKindToVendor(chat.agentKind)} size={14} />
                </span>
              )}
              <span className={cn('min-w-0 flex-1 truncate', listRowTitleWeight(Boolean(chat.unread)))} title={chat.title}>{chat.title}</span>
              {chat.id === unavailableId ? (
                <span className={LIST_ROW_TIME}>{t('quickChat.currentPage')}</span>
              ) : activity ? (
                <span className="flex w-7 shrink-0 justify-center" role="img" aria-label={labels[activity]} data-quick-chat-status={activity}>
                  <ChatActivity activity={activity} dotSize={8} />
                </span>
              ) : chat.activityAt && (
                <time dateTime={chat.activityAt} className={LIST_ROW_TIME}>{formatChatTime(chat.activityAt, i18n?.language ?? 'en')}</time>
              )}
            </DropdownMenuItem>
          );
        }) : <DropdownMenuItem disabled>{t('quickChat.empty')}</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function QuickChatActions({
  conversations, visited, openId, unavailableId, newOpen, onNew, onSelect, onForget,
}: {
  conversations: QuickChatItem[];
  visited: readonly string[];
  openId?: string | null;
  unavailableId?: string;
  newOpen: boolean;
  onForget: (id: string) => void;
  onNew: () => void;
  onSelect: (id: string) => void;
}) {
  const { t, labels } = useQuickChatLabels();
  const byId = new Map(conversations.map((chat) => [chat.id, chat]));
  const eligible = [
    ...conversations.filter((chat) => chat.running || chat.unread).map((chat) => chat.id),
    ...visited,
  ];
  const tabs = [...new Set(eligible)].flatMap((id) => {
    const chat = byId.get(id);
    return chat ? [chat] : [];
  });

  return (
    <div className="flex min-w-0 items-center justify-end gap-1">
      {tabs.slice(0, 3).map((chat) => {
        const activity = getChatActivity(chat);
        return (
          <div key={chat.id} className="group flex min-w-0 max-w-40 items-center rounded-md">
            <button type="button" disabled={chat.id === unavailableId} aria-pressed={chat.id === openId}
              data-quick-chat-status={activity}
              title={activity ? labels[activity] + ' · ' + chat.title : chat.title}
              className={cn(triggerClass, 'shrink aria-pressed:text-[var(--text-primary)]')}
              onClick={() => onSelect(chat.id)}>
              {activity && <ChatActivity activity={activity} dotSize={6} />}
              <span className="truncate">{chat.title}</span>
            </button>
            {visited.includes(chat.id) && !chat.running && !chat.unread && (
              <button type="button" title={t('quickChat.closeTab', { title: chat.title })}
                aria-label={t('quickChat.closeTab', { title: chat.title })}
                className="flex size-5 shrink-0 items-center justify-center rounded-md opacity-0 hover:bg-sidebar-item-hover focus-visible:opacity-100 group-hover:opacity-100"
                onClick={() => onForget(chat.id)}>
                <X size={12} aria-hidden />
              </button>
            )}
          </div>
        );
      })}
      {tabs.length > 3 && (
        <QuickChatHistory label={t('quickChat.more', { count: tabs.length - 3 })} conversations={tabs.slice(3)} unavailableId={unavailableId} onSelect={onSelect}>
          {'+' + (tabs.length - 3)}
        </QuickChatHistory>
      )}
      <button type="button" className={cn(triggerClass, 'whitespace-nowrap aria-pressed:text-[var(--text-primary)]')} aria-pressed={newOpen} onClick={onNew}>
        <Sparkles aria-hidden size={14} />{t('quickChat.ask')}
      </button>
    </div>
  );
}
