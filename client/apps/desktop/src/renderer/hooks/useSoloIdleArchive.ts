import { useEffect, useLayoutEffect, useRef } from 'react';
import { useAuth } from '@/contexts/AuthContext';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, rendererDataOwnerStamp } from '@/contexts/dataOwnerGeneration';
import { getDraftSessionIds } from '@/lib/composerDraftStore';
import { createLogger } from '@/lib/logger';
import { isAwbProductModeEnabled } from '../../shared/awbProductMode';
import { useSoloTaskPreferences } from './useSoloTaskPreferences';

const log = createLogger('solo-idle-archive');
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

export function useSoloIdleArchive(viewedSessionIds: readonly string[]) {
  const { dataOwnerId } = useAuth();
  const { idleArchiveDays } = useSoloTaskPreferences(dataOwnerId);
  const owner = getDataOwnerGeneration();
  const ownerRef = useRef(owner);
  ownerRef.current = owner;
  const viewed = useRef(viewedSessionIds);
  viewed.current = viewedSessionIds;
  const viewedKey = viewedSessionIds.join('\n');
  useLayoutEffect(() => {
    const api = window.electronAPI?.localDb?.sessions;
    const stamp = rendererDataOwnerStamp(owner);
    api?.reportSoloArchiveProtection?.(stamp, 'draft', getDraftSessionIds());
    api?.reportSoloArchiveProtection?.(stamp, 'viewed', [...viewed.current]);
  }, [viewedKey, owner]);
  useLayoutEffect(() => () => {
    window.electronAPI?.localDb?.sessions?.reportSoloArchiveProtection?.(
      rendererDataOwnerStamp(ownerRef.current), 'viewed', [],
    );
  }, []);
  useEffect(() => {
    if (!dataOwnerId || !idleArchiveDays || !isAwbProductModeEnabled()) return;
    let busy = false;
    const run = () => {
      if (busy || !isDataOwnerGenerationCurrent(owner)) return;
      busy = true;
      const protectedIds = [...new Set([...viewed.current, ...getDraftSessionIds()])];
      void window.electronAPI.localDb.sessions.archiveIdleSolo(rendererDataOwnerStamp(owner), idleArchiveDays, protectedIds)
        .catch((error: unknown) => log.warn('could not archive idle tasks', error))
        .finally(() => { busy = false; });
    };
    run();
    window.addEventListener('focus', run);
    const timer = window.setInterval(run, SWEEP_INTERVAL_MS);
    return () => {
      window.removeEventListener('focus', run);
      window.clearInterval(timer);
    };
  }, [dataOwnerId, idleArchiveDays, owner]);
}
