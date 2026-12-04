// Modified by the Kwork project.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowLeft } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';
import { findLinkedSideChatTab, reopenLinkedSideChat } from '@/features/right-sidebar/lib/openSideChatTab';
import { ensureHydrated, getBucket, subscribe } from '@/features/right-sidebar/store';
import type { Session } from '@/lib/ccAgent.types';
import * as sessionService from '@/lib/sessionService';
import { toast } from '@/lib/toast';
import { getSessionDisplayTitle } from './lib/sessionDisplayTitle';

interface LinkedSideChatOriginProps {
  childId: string;
  parentId: string | null;
  parentAccessAvailable: boolean;
  archived?: boolean;
}

export function LinkedSideChatOrigin({ childId, parentId, parentAccessAvailable, archived = false }: LinkedSideChatOriginProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [parent, setParent] = useState<Session | null>();
  const [opening, setOpening] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const parentUnavailable = !parentId || !parentAccessAvailable || parent === null
    || parent?.status === 'deleted' || Boolean(parent?.hiddenAt);
  const accessibleParent = parentUnavailable ? null : parent;
  const subscribeParentTabs = useCallback((change: () => void) => subscribe(id => {
    if (id === parentId) change();
  }), [parentId]);
  const readParentTabState = useCallback(() => {
    if (!parentId || !getBucket(parentId).hydrated) return null;
    return Boolean(findLinkedSideChatTab(parentId, childId));
  }, [childId, parentId]);
  const tabOpen = useSyncExternalStore(subscribeParentTabs, readParentTabState);

  useEffect(() => {
    if (!parentId || !parentAccessAvailable) return;
    const owner = getDataOwnerGeneration();
    let disposed = false;
    let bufferedPatch: Partial<Session> = {};
    const current = () => !disposed && isDataOwnerGenerationCurrent(owner);
    const applyPatch = (payload: { sessionId?: string; patch?: Partial<Session> } | null) => {
      const patch = payload?.patch;
      if (!current() || payload?.sessionId !== parentId || !patch) return;
      const { title, status, hiddenAt } = patch;
      if (title === undefined && status === undefined && hiddenAt === undefined) return;
      const update = {
        ...(title !== undefined && { title }),
        ...(status !== undefined && { status }),
        ...(hiddenAt !== undefined && { hiddenAt }),
      };
      bufferedPatch = { ...bufferedPatch, ...update };
      setParent(previous => previous ? { ...previous, ...update } : previous);
    };
    const off = window.electronAPI.localDb.sessionsPush.onPatched((payload, stamp) => {
      if (isDataOwnerPushCurrent(stamp)) applyPatch(payload);
    });
    void sessionService.get(parentId).then((parent) => {
      if (!current()) return;
      setParent(parent?.id === parentId ? { ...parent, ...bufferedPatch } : null);
    }).catch(() => { if (current()) setParent(null); });
    return () => { disposed = true; off(); };
  }, [parentAccessAvailable, parentId]);

  const canReadTab = Boolean(accessibleParent);
  useEffect(() => {
    if (!canReadTab || !parentId) return;
    void ensureHydrated(parentId).catch(() => undefined);
  }, [canReadTab, parentId]);

  const displayTitle = accessibleParent && getSessionDisplayTitle(accessibleParent, t('ccAgent.common.unnamedSession'));
  const description = displayTitle
    ? t('rightSidebar.tabs.sideChat.originNamed', { title: displayTitle })
    : t(parentUnavailable ? 'rightSidebar.tabs.sideChat.originUnavailable' : 'rightSidebar.tabs.sideChat.origin');
  return (
    <div className="mx-4 flex min-w-0 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-default)] py-2" data-testid="linked-side-chat-origin">
      <p className="min-w-0 truncate text-13 leading-[1.54] text-[var(--text-primary)]" title={description}>{description}</p>
      {!archived && parentId && accessibleParent && tabOpen !== null && (
        <Button variant="secondary" tone="quiet" size="sm" className="shrink-0" disabled={opening} onClick={() => {
          setOpening(true);
          void reopenLinkedSideChat(parentId, childId, navigate, () => mounted.current)
            .catch(() => { if (mounted.current) toast.error(t('rightSidebar.tabs.sideChat.reopenFailed')); })
            .finally(() => { if (mounted.current) setOpening(false); });
        }}>
          <ArrowLeft aria-hidden="true" size={14} />
          {t(tabOpen ? 'rightSidebar.tabs.sideChat.returnToSideChat' : 'rightSidebar.tabs.sideChat.reopenSideChat')}
        </Button>
      )}
    </div>
  );
}
