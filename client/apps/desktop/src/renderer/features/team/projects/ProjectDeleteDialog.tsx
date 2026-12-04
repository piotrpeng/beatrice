import { Archive } from 'lucide-react';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ConfirmDialog } from '@/components/ui/confirm-dialog';

import { decodeTeamError, teamApi } from '../api';
import { refreshTeamQueries, teamQueryClient } from '../query/client';
import { projectDetailKeys } from '../query/pageQueries';
import { issueKeys, projectListOptions } from '../query/queries';
import { forgetRecent } from '../search/recent';
import type { TeamProject } from './model';

export function ProjectDeleteDialog({
  spaceId,
  projects,
  batch,
  onClose,
  onDeleted,
  onArchiveInstead,
}: {
  spaceId: string;
  projects: TeamProject[];
  batch?: boolean;
  onClose: () => void;
  onDeleted: () => void;
  onArchiveInstead: (projects: TeamProject[]) => void;
}) {
  const { t } = useTranslation('teamProjects');
  const [remaining, setRemaining] = useState(projects);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const deleting = useRef(false);

  const remove = async () => {
    if (deleting.current) return;
    // Radix requests a close from the confirm click itself. Lock synchronously.
    deleting.current = true;
    if (!navigator.onLine) {
      setError(t('action.deleteOffline'));
      queueMicrotask(() => { deleting.current = false; });
      return;
    }
    setBusy(true);
    setError('');
    const deleted = new Set<string>();
    try {
      for (const project of remaining) {
        await teamApi.del(`/team/v1/projects/${encodeURIComponent(project.id)}`);
        deleted.add(project.id);
      }
    } catch (cause) {
      const message = decodeTeamError(cause).message;
      setError(navigator.onLine ? message : t('action.deleteOffline'));
    } finally {
      if (deleted.size) {
        forgetRecent(spaceId, 'project', deleted);
        for (const id of deleted) {
          for (const queryKey of projectDetailKeys.allOf(spaceId, id)) {
            teamQueryClient.removeQueries({ queryKey, exact: true });
          }
        }
        void refreshTeamQueries({ queryKey: issueKeys.all(spaceId) });
        for (const archived of [false, true]) {
          const { queryKey } = projectListOptions(spaceId, archived);
          await teamQueryClient.cancelQueries({ queryKey, exact: true });
          teamQueryClient.setQueryData<TeamProject[]>(queryKey, (list) => list?.filter((p) => !deleted.has(p.id)));
        }
      }
      deleting.current = false;
      setBusy(false);
    }
    if (deleted.size === remaining.length) {
      onClose();
      onDeleted();
    } else {
      setRemaining(remaining.filter((p) => !deleted.has(p.id)));
    }
  };

  const completedCount = projects.length - remaining.length;
  const canArchiveInstead = remaining.some((project) => !project.archived_at);
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => { if (!open && !deleting.current) onClose(); }}
      loading={busy}
      title={batch ? t('batch.deleteTitle', { count: remaining.length }) : t('action.deleteTitle', { name: projects[0]?.title })}
      description={[
        t('action.deleteHint'),
        remaining.some((project) => project.visibility === 'private') && t('action.deletePrivateHint'),
      ].filter(Boolean).join(' ')}
      confirmText={t('action.delete')}
      cancelText={t('action.cancel')}
      tertiaryText={canArchiveInstead ? t('archive.instead') : undefined}
      onTertiary={() => {
        onClose();
        onArchiveInstead(remaining);
      }}
      confirmVariant="destructive"
      content={
        (canArchiveInstead || error || busy) && (
          <div className="space-y-2">
            {canArchiveInstead && (
              <div className="flex items-start gap-2 rounded-md border border-[var(--border-default)] px-2.5 py-2 text-sm text-[var(--text-secondary)]">
                <Archive className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                {t('archive.insteadHint')}
              </div>
            )}
            {error ? (
              <div role="alert" className="space-y-1 break-words text-sm text-[var(--error-fg)]">
                {completedCount > 0 && <p>{t('batch.deletePartial', { count: completedCount, remaining: remaining.length })}</p>}
                <p>{error}</p>
              </div>
            ) : busy && <p role="status" className="text-sm text-[var(--text-secondary)]">{t('action.deletingProject')}</p>}
          </div>
        )
      }
      onConfirm={() => void remove()}
    />
  );
}
