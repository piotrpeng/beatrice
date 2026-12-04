import { useEffect, useRef, type RefObject } from 'react';
import { useBlocker } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import type { FileBodyHandle } from '../FileBodyView';
import { detectRenderable } from '@/lib/textPreview';
import { createLogger } from '@/lib/logger';
const log = createLogger('file-route-leave');

/** Route-level safety net, not a per-button patch. File/search tabs keep their
 * existing explicit prompts; pathname exits (new/settings/back/mode changes)
 * must also ask before destroying a manually saved editor. Markdown keeps its
 * established silent unload flush, without adding a new confirmation.
 */
export function useFileRouteLeaveGuard(handle: RefObject<FileBodyHandle | null>, relPath: string | null) {
  const { t } = useTranslation();
  const { confirmThree } = useConfirmDialog();
  const markdown = Boolean(relPath && detectRenderable(relPath).kind === 'markdown');
  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    !markdown && Boolean(handle.current?.isDirty()) && (
      currentLocation.pathname !== nextLocation.pathname ||
      new URLSearchParams(currentLocation.search).get('file') !== new URLSearchParams(nextLocation.search).get('file')
    ));
  const latest = useRef(blocker);
  latest.current = blocker;
  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    void (async () => {
      const choice = await confirmThree({
        title: t('ccAgent.workdirBrowse.confirmSwitchAway.title'),
        description: t('ccAgent.workdirBrowse.confirmSwitchAway.descriptionSwitchFile', { path: relPath }),
        confirmText: t('ccAgent.workdirBrowse.confirmSwitchAway.saveAndSwitch'),
        tertiaryText: t('ccAgent.workdirBrowse.confirmSwitchAway.tertiary'),
        cancelText: t('ccAgent.workdirBrowse.confirmSwitchAway.cancel'),
      });
      if (latest.current.state !== 'blocked') return;
      const source = handle.current;
      if (choice === 'cancel') { latest.current.reset?.(); return; }
      if (choice === 'tertiary') source?.discard();
      else if (!(await source?.save())) { latest.current.reset?.(); return; }
      if (latest.current.state === 'blocked') latest.current.proceed?.();
    })().catch((error) => {
      log.warn('leave confirmation failed; keeping editor', { error: String(error) });
      if (latest.current.state === 'blocked') latest.current.reset?.();
    });
  }, [blocker.state]); // One dialog per blocked transition; latest retains Router's current transition.
}
