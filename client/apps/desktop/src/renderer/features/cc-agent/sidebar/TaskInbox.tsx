// Modified by the Kwork project.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  INDEFINITE_SNOOZE_UNTIL,
  taskInboxSection,
  taskInboxSignalsFromRank,
  taskSnoozeUntil,
  type TaskInboxSection,
} from '@cindy/maker-shared/live-task-priority';
import {
  getRemoteSessionActivity,
  useRemoteSessionActivityRevision,
} from '@/features/device-link/remoteSessionActivityStore';
import { toast } from '@/lib/toast';
import type { Session } from '@/lib/ccAgent.types';
import { SessionItem, type SessionItemProps } from './SessionItem';
import { SessionCard } from './SessionCard';
import { useSidebarMainViewMode } from '@/hooks/useSidebarCardMode';
import type { SessionEntryRowsProps } from './SessionEntryList';
import { SectionCollapse } from './SectionCollapse';
import { sessionRowKey } from './sessionRowKey';
import { freezeInboxLayout, snapshotInboxLayout, type FrozenInboxLayout } from './taskInboxPlacement';
import {
  sessionNaturalPriorityRank,
  sessionPriorityRank,
  sortSessionsForMainList,
  type MainListPriorityContext,
} from '../lib/mainListModel';
import { sidebarPriorityContext } from '../lib/sidebarPriorityContext';

export type TaskInboxProps = Pick<SessionEntryRowsProps,
  'activeSessionId' | 'runningSessionIds' | 'attachedSessionIds' | 'notifications'
  | 'selectedSessionIds' | 'onSessionClick' | 'onRename' | 'onTogglePin'> & {
  sessions: readonly Session[];
  owner: string;
  followingIds: ReadonlySet<string>;
  onAction: (
    id: string, action: 'delete' | 'archive' | 'archive-now' | 'complete' | 'unarchive',
  ) => Promise<'marked-read' | void>;
  contentFiltered?: boolean;
  priorityContext: MainListPriorityContext;
};
const SECTIONS: TaskInboxSection[] = ['inbox', 'working', 'snoozed', 'archived'];
type InboxRowAction = Parameters<TaskInboxProps['onAction']>[1];
type InboxSession = Session & { snoozedUntil?: string | null; snoozedAt?: string };
const itemKey = sessionRowKey;

type Snooze = { since: number; until: number };
type Snoozes = Record<string, Snooze>;
function readSnoozes(key: string): Snoozes {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? '{}');
    if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return {};
    return Object.fromEntries(Object.entries(stored).filter(([, value]) =>
      value && Number.isFinite(value.since) && Number.isFinite(new Date(value.since).getTime()) &&
      Number.isFinite(value.until) &&
      (value.until === Number.MAX_SAFE_INTEGER || Number.isFinite(new Date(value.until).getTime()))));
  } catch {
    return {};
  }
}

const EMPTY_KEYS: ReadonlySet<string> = new Set();

export function TaskInbox({ sessions: sourceSessions, owner, followingIds, contentFiltered, priorityContext, ...rows }: TaskInboxProps) {
  const { t, i18n } = useTranslation();
  const { mode: rowMode } = useSidebarMainViewMode();
  const key = `cc-agent.solo-inbox.snoozes:${owner}`;
  const [snoozes, setSnoozes] = useState(() => readSnoozes(key));
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === key) setSnoozes(readSnoozes(key));
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [key]);
  const sessions = useMemo(() => sourceSessions.map((session): InboxSession => {
    const snooze = snoozes[session.id];
    if (!snooze) return session;
    return {
      ...session,
      snoozedAt: new Date(snooze.since).toISOString(),
      snoozedUntil: snooze.until === Number.MAX_SAFE_INTEGER
        ? INDEFINITE_SNOOZE_UNTIL : new Date(snooze.until).toISOString(),
    };
  }), [sourceSessions, snoozes]);
  const saveSnooze = useCallback((id: string, until: string | null) => {
    const next = readSnoozes(key);
    const since = Date.now();
    if (until === null) delete next[id];
    else next[id] = { since, until: until === INDEFINITE_SNOOZE_UNTIL
      ? Number.MAX_SAFE_INTEGER : Date.parse(until) };
    try {
      localStorage.setItem(key, JSON.stringify(next));
      setNow(since);
      setSnoozes(next);
      return true;
    } catch {
      toast.error(t('ccAgent.sidebar.inbox.snoozeFailed'));
      return false;
    }
  }, [key, t]);
  useEffect(() => {
    const refresh = () => setNow(Date.now());
    const next = sessions.reduce((earliest, session) => {
      const until = taskSnoozeUntil(session);
      return until > now ? Math.min(earliest, until) : earliest;
    }, Infinity);
    const timer = Number.isFinite(next)
      ? setTimeout(refresh, Math.min(2_147_483_647, Math.max(1, next - Date.now())))
      : undefined;
    window.addEventListener('focus', refresh);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('focus', refresh);
    };
  }, [sessions, now]);
  // The inbox spans more tasks than the regular list (e.g. outside its status filter), so remote
  // running / unread / waiting phases are read for every inbox task, not only the list's scope.
  const remoteActivityRevision = useRemoteSessionActivityRevision();
  const inboxContext = useMemo(
    () => sidebarPriorityContext(priorityContext, sessions,
      (session) => getRemoteSessionActivity(session.id)?.phase),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- remoteActivityRevision 代表整表远程活动
    [priorityContext, sessions, remoteActivityRevision],
  );
  const [settlement, setSettlement] = useState<{ viewedId?: string; keys: ReadonlySet<string> }>(
    () => ({ viewedId: rows.activeSessionId, keys: EMPTY_KEYS }),
  );
  const settledWhileOpen = settlement.viewedId === rows.activeSessionId ? settlement.keys : EMPTY_KEYS;
  useEffect(() => {
    if (settlement.viewedId !== rows.activeSessionId) {
      setSettlement({ viewedId: rows.activeSessionId, keys: EMPTY_KEYS });
    }
  }, [rows.activeSessionId, settlement.viewedId]);
  const [explicitMoves, setExplicitMoves] = useState<ReadonlySet<string>>(EMPTY_KEYS);
  const [completing, setCompleting] = useState<ReadonlySet<string>>(EMPTY_KEYS);
  const actionInputs = useRef({ onAction: rows.onAction, viewedId: rows.activeSessionId });
  actionInputs.current = { onAction: rows.onAction, viewedId: rows.activeSessionId };
  const handleAction = useCallback(async (session: Session, action: InboxRowAction) => {
    const input = actionInputs.current;
    const id = session.id;
    if (action !== 'complete') {
      await input.onAction(id, action);
      if (action === 'unarchive') saveSnooze(id, null);
      return;
    }
    const key = sessionRowKey(session);
    setCompleting(previous => new Set(previous).add(key));
    try {
      const result = await input.onAction(id, action);
      if (result === 'marked-read') {
        if (actionInputs.current.viewedId === input.viewedId) {
          setSettlement(previous => ({
            viewedId: input.viewedId,
            keys: new Set([...(previous.viewedId === input.viewedId ? previous.keys : EMPTY_KEYS), key]),
          }));
        }
        setExplicitMoves(previous => new Set(previous).add(key));
      }
      return result;
    } finally {
      setCompleting(previous => {
        const next = new Set(previous);
        next.delete(key);
        return next;
      });
    }
  }, [saveSnooze]);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(
    () => new Set(['working', 'snoozed', 'archived']),
  );
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const groups = useMemo(() => {
    const result = new Map<TaskInboxSection, InboxSession[]>(SECTIONS.map((key) => [key, []]));
    for (const session of sortSessionsForMainList([...sessions], 'priority', inboxContext)) {
      if (session.status === 'deleted') continue;
      const section = taskInboxSection(
        session,
        {
          ...taskInboxSignalsFromRank(
            settledWhileOpen.has(sessionRowKey(session))
              ? sessionNaturalPriorityRank(session, inboxContext)
              : sessionPriorityRank(session, inboxContext),
            sessionNaturalPriorityRank(session, inboxContext),
          ),
          following: followingIds.has(session.id),
        },
        now,
      );
      if (section) result.get(section)!.push(session);
    }
    result.get('snoozed')!.sort((a, b) => taskSnoozeUntil(a) - taskSnoozeUntil(b));
    // The open task moves like any other (a reply sends it to Working at once); its row does not
    // scroll the sidebar after it (useScrollActiveRowIntoView).
    return result;
  }, [sessions, inboxContext, now, followingIds, settledWhileOpen]);
  const rootRef = useRef<HTMLDivElement>(null);
  const hoveredDone = useRef<Element | null>(null);
  const [frozen, setFrozen] = useState<FrozenInboxLayout | null>(null);
  const shown = useMemo(
    () => (frozen ? freezeInboxLayout(groups, itemKey, frozen, explicitMoves) : groups),
    [groups, frozen, explicitMoves],
  );
  useEffect(() => {
    if (!frozen) {
      if (explicitMoves.size) setExplicitMoves(EMPTY_KEYS);
      return;
    }
    const next = snapshotInboxLayout(shown, itemKey);
    if (JSON.stringify([...next]) !== JSON.stringify([...frozen])) setFrozen(next);
    // Consume once it has moved (or disappeared), never turn a past completion
    // into permission for future background reordering during the same hover.
    if (explicitMoves.size) {
      const pending = new Set([...explicitMoves].filter(key => next.get('inbox')?.includes(key)));
      if (pending.size !== explicitMoves.size) setExplicitMoves(pending);
    }
  }, [shown, frozen, explicitMoves]);
  // Removing the hovered button (e.g. completing or archiving its task) can skip mouseout.
  useEffect(() => {
    const button = hoveredDone.current;
    const root = rootRef.current;
    if (!frozen || !button || !root) return;
    const releaseIfRemoved = () => {
      if (hoveredDone.current === button && !button.isConnected) {
        hoveredDone.current = null;
        setFrozen(null);
      }
    };
    releaseIfRemoved();
    const observer = new MutationObserver(releaseIfRemoved);
    observer.observe(root, { subtree: true, childList: true });
    return () => observer.disconnect();
  }, [frozen]);
  return (
    <div
      data-testid="solo-task-inbox"
      ref={rootRef}
      className="flex flex-col gap-2 pt-1 pl-3"
      onMouseOver={(event) => {
        const button = event.target instanceof Element && event.target.closest('button[data-inbox-complete]');
        if (button && button !== hoveredDone.current) {
          hoveredDone.current = button;
          setFrozen(snapshotInboxLayout(shown, itemKey));
        }
      }}
      onMouseOut={(event) => {
        if (hoveredDone.current && !(event.relatedTarget instanceof Node && hoveredDone.current.contains(event.relatedTarget))) {
          hoveredDone.current = null;
          setFrozen(null);
        }
      }}
    >
      {SECTIONS.map((section) => {
        // Counts stay live; only the rows hold still while hovering Done.
        const live = groups.get(section)!;
        const placed = shown.get(section)!;
        const isVisible = (item: InboxSession) => !completing.has(itemKey(item));
        const count = completing.size ? live.filter(isVisible).length : live.length;
        const items = completing.size ? placed.filter(isVisible) : placed;
        const closed = collapsed.has(section);
        const visible = expanded.has(section) ? items : items.slice(0, 20);
        return (
          <section key={section} data-task-inbox-section={section}>
            <button
              type="button"
              aria-expanded={!closed}
              className="flex h-8 w-full items-center gap-1.5 rounded-full px-2 text-xs text-[var(--sidebar-list-muted)] hover:bg-sidebar-item-hover"
              onClick={() =>
                setCollapsed((previous) => {
                  const next = new Set(previous);
                  if (next.has(section)) next.delete(section);
                  else next.add(section);
                  return next;
                })
              }
            >
              {closed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
              <span>{t(`ccAgent.sidebar.inbox.${section}`)}</span>
              <span className="ml-auto tabular-nums">{count}</span>
            </button>
            <SectionCollapse collapsed={closed}>
              {section === 'inbox' && items.length === 0 && (
                <p className="px-3 py-3 text-xs text-[var(--sidebar-list-muted)]">
                  {t(contentFiltered ? 'ccAgent.search.noResults' : 'ccAgent.sidebar.inbox.empty')}
                </p>
              )}
              {visible.map((item) => (
                <div key={itemKey(item)} className="w-full">
                  <div className="min-w-0 flex-1">
                    <InboxSessionRow
                      session={item}
                      rows={rows}
                      wide={rowMode === 'list'}
                      onAction={handleAction}
                      saveSnooze={saveSnooze}
                    />
                    {section === 'snoozed' && (
                      <div className="px-3 pb-1 text-11 text-[var(--sidebar-list-muted)]">
                        {item.snoozedUntil === INDEFINITE_SNOOZE_UNTIL
                          ? t('ccAgent.sidebar.inbox.indefinite')
                          : new Date(taskSnoozeUntil(item)).toLocaleString(i18n.language)}
                      </div>
                    )}
                  </div>
                </div>
              ))}
              {visible.length < items.length && (
                <button
                  type="button"
                  className="h-7 w-full rounded-full text-xs text-[var(--sidebar-list-muted)] hover:bg-sidebar-item-hover"
                  onClick={() => setExpanded((previous) => new Set(previous).add(section))}
                >
                  {t('ccAgent.sidebar.showAllSessions', { count: items.length })}
                </button>
              )}
            </SectionCollapse>
          </section>
        );
      })}
    </div>
  );
}


function InboxSessionRow({ session, rows, wide, onAction, saveSnooze }: {
  session: InboxSession;
  wide: boolean;
  rows: Omit<TaskInboxProps, 'owner' | 'sessions' | 'followingIds' | 'priorityContext' | 'contentFiltered' | 'onAction'>;
  onAction: (session: Session, action: InboxRowAction) => Promise<'marked-read' | void>;
  saveSnooze: (id: string, until: string | null) => boolean;
}) {
  const perform = useCallback((_id: string, action: Exclude<InboxRowAction, 'complete'>) => {
    void onAction(session, action);
  }, [session, onAction]);
  const complete = useCallback(() => { void onAction(session, 'complete'); }, [session, onAction]);
  const snooze = useCallback(async (until: string | null) => saveSnooze(session.id, until), [session.id, saveSnooze]);
  const rowProps: SessionItemProps = {
    session,
    isActive: session.id === rows.activeSessionId,
    isRunning: rows.runningSessionIds.has(session.id),
    isAttached: rows.attachedSessionIds.has(session.id),
    hasAttentionNotification: rows.notifications.has(session.id),
    isSelected: rows.selectedSessionIds?.has(session.id),
    onClick: rows.onSessionClick,
    onAction: perform,
    onRename: rows.onRename,
    onTogglePin: rows.onTogglePin,
    inbox: { complete, snooze, snoozedUntil: session.snoozedUntil, snoozedAt: session.snoozedAt },
  };
  return wide ? <SessionCard {...rowProps} variant="list" /> : <SessionItem {...rowProps} />;
}
