import { useCallback, useLayoutEffect, useRef } from 'react';

import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';

import { teamQueryClient } from '../query/client';
import { issueDetailKeys, issueDetailOptions, issueTimelineThreadOptions, type TimelineData } from '../query/issueDetail';

const PREFETCH_DELAY_MS = 120;

export type InboxPrefetchIntent = 'pointer' | 'focus';

interface InboxPrefetchTarget {
  issueId: string;
  commentId?: string;
}

export function useInboxIssuePrefetch(scope: string, viewerId: string | null) {
  const pending = useRef<{ anchor: HTMLElement; intent: InboxPrefetchIntent; timer: number } | undefined>(undefined);
  const cancel = useCallback((anchor?: HTMLElement, intent?: InboxPrefetchIntent) => {
    const request = pending.current;
    if (!request || (anchor && request.anchor !== anchor) || (intent && request.intent !== intent)) return;
    window.clearTimeout(request.timer);
    pending.current = undefined;
  }, []);
  useLayoutEffect(() => () => cancel(), [scope, viewerId, cancel]);

  const schedule = useCallback((anchor: HTMLElement, intent: InboxPrefetchIntent,
    readTarget: () => InboxPrefetchTarget | undefined) => {
    cancel();
    if (!viewerId) return;
    const owner = getDataOwnerGeneration();
    pending.current = { anchor, intent, timer: window.setTimeout(() => {
      pending.current = undefined;
      if (!anchor.isConnected || !isDataOwnerGenerationCurrent(owner)
          || (intent === 'focus' && document.activeElement !== anchor)) return;
      const target = readTarget();
      if (!target) return;
      const { issueId, commentId } = target;
      void teamQueryClient.prefetchQuery(issueDetailOptions(issueId));
      if (!commentId) return;
      const timeline = teamQueryClient.getQueryData<TimelineData>(issueDetailKeys.timeline(issueId));
      if (!timeline?.pages.some((page) => page.entries.some((entry) => entry.id === commentId))) {
        void teamQueryClient.prefetchQuery(issueTimelineThreadOptions(issueId, commentId));
      }
    }, PREFETCH_DELAY_MS) };
  }, [viewerId, cancel]);

  return { schedule, cancel };
}
