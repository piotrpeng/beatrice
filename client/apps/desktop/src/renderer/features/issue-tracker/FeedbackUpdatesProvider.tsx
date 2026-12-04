import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { isAwbProductModeEnabled } from '@/../shared/awbProductMode';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { teamApi } from '@/features/team/api';
import { subscribeAwbUsageChanges } from '@/hooks/awbUsageEvents';

export interface FeedbackUpdate {
  id: string;
  number: number;
  kind: 'reply' | 'closed' | 'reopened';
  noteId: number | null;
  occurredAt: string;
}

interface FeedbackUpdates {
  projectUrl: string;
  events: FeedbackUpdate[];
}

const EMPTY_UPDATES: FeedbackUpdates = { projectUrl: '', events: [] };
const UPDATES_PATH = '/team/v1/feedback-updates';
const UPDATE_EVENTS = ['feedback_updates:changed'] as const;

const UpdatesContext = createContext({
  ...EMPTY_UPDATES,
  refresh: () => {},
  markRead: async (_ids: string[]) => {},
});

export function useFeedbackUpdates() {
  return useContext(UpdatesContext);
}

export function FeedbackUpdatesProvider({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const [updates, setUpdates] = useState(EMPTY_UPDATES);
  const request = useRef<AbortController | null>(null);
  const active = enabled && isAwbProductModeEnabled();
  const refresh = useCallback(() => {
    if (!active) return;
    const owner = getDataOwnerGeneration();
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    void teamApi.get<FeedbackUpdates>(UPDATES_PATH, controller.signal).then((result) => {
      if (!controller.signal.aborted && isDataOwnerGenerationCurrent(owner)) setUpdates(result);
    }).catch(() => {
      // Keep the last known unread list until the next update or reconnect.
    });
  }, [active]);

  useEffect(() => {
    if (!active) {
      setUpdates(EMPTY_UPDATES);
      return;
    }
    refresh();
    const off = subscribeAwbUsageChanges(UPDATE_EVENTS, refresh);
    return () => {
      off();
      request.current?.abort();
    };
  }, [active, refresh]);

  const markRead = useCallback(async (ids: string[]) => {
    const owner = getDataOwnerGeneration();
    for (let offset = 0; active && isDataOwnerGenerationCurrent(owner) && offset < ids.length; offset += 100) {
      await teamApi.post(`${UPDATES_PATH}/read`, { ids: ids.slice(offset, offset + 100) });
    }
    if (isDataOwnerGenerationCurrent(owner)) refresh();
  }, [active, refresh]);

  const value = useMemo(() => ({ ...updates, refresh, markRead }), [updates, refresh, markRead]);
  return <UpdatesContext.Provider value={value}>{children}</UpdatesContext.Provider>;
}
