import { ChevronDown, Expand, ExternalLink, MessageCircle, Minus, Plus, Shrink } from 'lucide-react';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';

import { useAuth } from '@/contexts/AuthContext';
import { CCAgentSessionView } from '@/features/cc-agent/CCAgentSessionView';
import { SidebarActionNavigation } from '@/features/right-sidebar/lib/sidebarActionNavigation';
import { NewMakerDraftRoute } from '@/features/cc-agent/NewMakerDraftRoute';
import { useCCSessions } from '@/hooks/useCCSessions';
import { useRunningSessionIds } from '@/hooks/useSessionRunningStatus';
import { resolveAgentIslandVisibleSessionIdFromPath } from '@/lib/agentIslandVisibleSessionRoute';
import { isOrcaWorkerSession, resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import { cn } from '@/lib/utils';
import { clearSessionAttention, useSessionAttentionKinds } from '@/lib/sessionAttentionStore';
import { setVisibleSoloQuickChatSessionId } from '@/lib/soloQuickChatVisibility';
import { setFloatingChatExpanded, setFloatingChatSize, useFloatingChatState } from '@/features/team/chat/floatingChatStore';
import { shortcutLayerOpen } from '@/features/team/useTeamShortcut';
import { SidebarQuotaEntry } from '@/components/sidebar/SidebarQuotaEntry';

import { QuickChatResizeHandles, useQuickChatPanelSize } from './QuickChatPanelSize';
import { QuickChatActions, QuickChatBar, QuickChatHistory, useQuickChatRecents } from './QuickChatBar';

type SoloQuickChatProps = {
  narrow: boolean;
  contentWidth?: number;
  waitForSidebarSession?: (sessionId: string) => Promise<void>;
};

export function SoloQuickChat(props: SoloQuickChatProps) {
  const { dataOwnerId } = useAuth();
  return <SoloQuickChatForOwner key={dataOwnerId ?? 'anonymous'} {...props} owner={dataOwnerId ?? 'anonymous'} />;
}

function SoloQuickChatForOwner({
  narrow, contentWidth, waitForSidebarSession, owner,
}: SoloQuickChatProps & { owner: string }) {
  const { t } = useTranslation();
  const { t: tChat } = useTranslation('teamChat');
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const mainSessionId = resolveAgentIslandVisibleSessionIdFromPath(pathname) ?? undefined;
  const { sessions } = useCCSessions();
  const runningSessionIds = useRunningSessionIds();
  const attention = useSessionAttentionKinds();
  const previousAttention = useRef(attention);
  const { ids: visited, remember, forget } = useQuickChatRecents('solo:' + owner);
  const { ids: readErrors, remember: readError, forget: resetReadError } = useQuickChatRecents('solo-read-error:' + owner, Infinity);
  const { size, expanded } = useFloatingChatState();
  const [panel, setPanel] = useState<HTMLElement | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const draftRequest = useRef(0);
  const draftScope = useId().replace(/[^a-z0-9_-]/gi, '');
  const [hasDraft, setHasDraft] = useState(false);
  const resize = useQuickChatPanelSize(narrow || !open ? null : panel, size, expanded, setFloatingChatSize, setFloatingChatExpanded);
  const floatingSessionId = open && sessionId !== mainSessionId ? sessionId : null;
  useLayoutEffect(() => {
    setVisibleSoloQuickChatSessionId(floatingSessionId);
    return () => setVisibleSoloQuickChatSessionId(null);
  }, [floatingSessionId]);
  const viewingId = floatingSessionId ?? mainSessionId;
  const seenError = viewingId && attention.get(viewingId) === 'error' ? viewingId : undefined;
  useEffect(() => {
    const previous = previousAttention.current;
    previousAttention.current = attention;
    for (const id of readErrors) {
      if (previous.get(id) === 'error' && attention.get(id) !== 'error') resetReadError(id);
    }
    if (seenError && !readErrors.includes(seenError)) readError(seenError);
  }, [attention, readError, readErrors, resetReadError, seenError]);
  const conversations = sessions
    .filter((session) => session.status === 'active' && session.source !== 'side-chat' && !isOrcaWorkerSession(session))
    .map((session) => {
      const kind = attention.get(session.id);
      const unread = kind !== undefined &&
        (kind !== 'error' || (session.id !== seenError && !readErrors.includes(session.id)));
      return {
        id: session.id,
        agentKind: session.agentKind,
        activityAt: session.userSendAt && session.userSendAt > session.updatedAt ? session.userSendAt : session.updatedAt,
        title: session.title || t('quickChat.untitled'),
        running: runningSessionIds.has(session.id),
        unread,
        attention: unread && (kind === 'awaiting' || kind === 'error') ? kind : undefined,
      };
    });

  const close = () => setOpen(false);
  const openFullSession = useCallback(async () => {
    if (!sessionId) return;
    const route = await resolveSessionRoute(sessionId);
    await navigate(route);
    setOpen(false);
  }, [navigate, sessionId]);
  const navigateForSidebar = useCallback(async () => {
    if (!sessionId) return;
    await openFullSession();
    // The detached window accepts commands only for the context published by MainLayout.
    await waitForSidebarSession?.(sessionId);
  }, [openFullSession, sessionId, waitForSidebarSession]);
  const selected = sessionId ? sessions.find((session) => session.id === sessionId) : null;
  const onNew = (toggle = true) => {
    if (open && !sessionId && toggle) {
      close();
      return;
    }
    if (!hasDraft) {
      draftRequest.current += 1;
      setHasDraft(true);
    }
    setSessionId(null);
    setOpen(true);
  };
  const onSelect = (id: string, toggle = true) => {
    if (mainSessionId === id) return;
    if (open && sessionId === id) {
      if (toggle) close();
      return;
    }
    clearSessionAttention(id);
    if (attention.get(id) === 'error') readError(id);
    remember(id);
    setSessionId(id);
    setOpen(true);
  };
  const onForget = (id: string) => {
    forget(id);
    if (open && sessionId === id) close();
  };
  const request = draftRequest.current;
  const onSessionCreated = useCallback((id: string) => {
    if (request !== draftRequest.current) return;
    remember(id);
    setHasDraft(false);
    setSessionId((current) => current ?? id);
  }, [remember, request]);

  useEffect(() => {
    if (!sessionId || sessionId !== mainSessionId) return;
    setOpen(false);
  }, [mainSessionId, sessionId]);

  return (
    <>
      {(hasDraft || floatingSessionId) && (
        <div className={cn('pointer-events-none absolute inset-x-0 top-0', narrow ? 'bottom-0' : 'bottom-[29px] left-auto w-full')}
          style={narrow ? undefined : { width: contentWidth || undefined }}>
        <aside ref={setPanel} data-testid="solo-quick-chat-panel" aria-label={t('quickChat.ask')}
          style={narrow ? undefined : { width: resize.width, height: resize.height }}
          className={cn(
            'absolute right-0 top-[46px] bottom-0 z-40 flex min-h-0 flex-col overflow-hidden pointer-events-auto border-sidebar-border bg-[var(--surface)] shadow-xl',
            narrow ? 'w-[min(420px,calc(100%_-_48px))] border-l'
              : 'bottom-4 right-4 top-auto max-h-[calc(100%-2rem)] max-w-[calc(100%-2rem)] rounded-xl border',
            !open && 'hidden',
          )}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || event.defaultPrevented || shortcutLayerOpen()) return;
            close();
          }}
          tabIndex={-1}
        >
          {!narrow && <QuickChatResizeHandles resize={resize} />}
          <header className="flex h-12 shrink-0 items-center gap-1 border-b border-[var(--border-default)] px-3 text-sm">
            <button type="button" aria-label={tChat('window.newChat')} title={tChat('window.newChat')}
              className="shrink-0 rounded-md p-1.5 hover:bg-sidebar-item-hover" onClick={() => onNew(false)}>
              <Plus size={16} aria-hidden />
            </button>
            <QuickChatHistory label={tChat('dock.history')} side="bottom" activeId={sessionId} unavailableId={mainSessionId} conversations={conversations}
              onSelect={(id) => onSelect(id, false)} className="shrink">
              <span className="min-w-0 truncate" title={selected?.title}>{selected?.title || tChat('window.newChat')}</span>
              <ChevronDown size={13} aria-hidden className="shrink-0" />
            </QuickChatHistory>
            <div className="flex-1" />
            {sessionId && (
              <button type="button" aria-label={t('quickChat.openFull')} title={t('quickChat.openFull')}
                className="rounded-md p-1.5 hover:bg-sidebar-item-hover"
                onClick={() => void openFullSession()}>
                <ExternalLink size={14} aria-hidden />
              </button>
            )}
            {!narrow && (
              <button type="button" aria-label={tChat(resize.expanded ? 'floating.restore' : 'floating.expand')}
                title={tChat(resize.expanded ? 'floating.restore' : 'floating.expand')}
                className="shrink-0 rounded-md p-1.5 hover:bg-sidebar-item-hover" onClick={resize.toggleExpand}>
                {resize.expanded ? <Shrink size={14} aria-hidden /> : <Expand size={14} aria-hidden />}
              </button>
            )}
            <button type="button" aria-label={t('quickChat.minimize')} title={t('quickChat.minimize')}
              className="rounded-md p-1.5 hover:bg-sidebar-item-hover" onClick={close}>
              <Minus size={16} aria-hidden />
            </button>
          </header>
          <div className={cn('min-h-0 flex-1', sessionId && 'chat-rail-compact')}>
            {floatingSessionId && (
              <SidebarActionNavigation.Provider value={navigateForSidebar}>
                <CCAgentSessionView key={floatingSessionId} sessionIdProp={floatingSessionId} routeOwner={false} compact compactToolbar navigationMode="sidebar-embedded" />
              </SidebarActionNavigation.Provider>
            )}
            {hasDraft && (
              <div hidden={Boolean(sessionId)} className="h-full">
                <NewMakerDraftRoute floatingDraftKey={`__quick_chat_draft__${draftScope}_${request}`} onSessionCreated={onSessionCreated} />
              </div>
            )}
          </div>
        </aside>
        </div>
      )}
      {narrow ? (
        !open && <button type="button" aria-label={t('quickChat.ask')} title={t('quickChat.ask')}
          className="absolute bottom-4 right-4 z-40 flex size-10 items-center justify-center rounded-full border border-sidebar-border bg-[var(--surface-elevated)] text-[var(--text-secondary)] shadow-lg hover:bg-sidebar-item-hover"
          onClick={() => {
            if (sessionId && sessionId !== mainSessionId) onSelect(sessionId);
            else onNew();
          }}>
          <MessageCircle size={18} aria-hidden />
        </button>
      ) : (
        <QuickChatBar leading={<SidebarQuotaEntry inFooter />}>
          <QuickChatActions conversations={conversations} visited={visited} unavailableId={mainSessionId} openId={open ? sessionId : null}
            newOpen={open && !sessionId} onNew={() => onNew()} onSelect={onSelect} onForget={onForget} />
        </QuickChatBar>
      )}
    </>
  );
}
