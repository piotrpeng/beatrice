import { Archive } from 'lucide-react';
import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { toast } from '@/lib/toast';

import { decodeTeamError, teamApi } from '../api';
import { TOAST_ACTION_MS } from '../components/motion';
import { teamQueryClient } from '../query/client';
import { autopilotKeys, autopilotListOptions, projectDetailKeys } from '../query/pageQueries';
import { projectListOptions } from '../query/queries';
import type { TeamProject } from './model';

type ArchiveOptions = {
  confirmed?: boolean;
  onChanged?: () => void;
};

type ArchivePrompt = {
  projects: TeamProject[];
  openIssues: number;
  automations: number | null;
  onChanged?: () => void;
};

type ArchiveResult = TeamProject & { paused_autopilot_ids: string[] };

function updateProjectCaches(spaceId: string, project: TeamProject) {
  for (const archived of [false, true]) {
    const { queryKey } = projectListOptions(spaceId, archived);
    teamQueryClient.setQueryData<TeamProject[]>(queryKey, (list) => {
      if (!list) return list;
      const others = list.filter((p) => p.id !== project.id);
      return !!project.archived_at === archived ? [project, ...others] : others;
    });
  }
  teamQueryClient.setQueryData<TeamProject>(
    projectDetailKeys.detail(spaceId, project.id),
    (before) => before && { ...before, archived_at: project.archived_at },
  );
}

export function useProjectArchive(spaceId: string) {
  const { t } = useTranslation('teamProjects');
  const [pending, setPending] = useState<ArchivePrompt | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);

  const write = useCallback(async (projects: TeamProject[], archived: boolean) => {
    const changed: TeamProject[] = [];
    let paused = 0;
    try {
      for (const row of projects) {
        const { paused_autopilot_ids, ...project } = await teamApi.put<ArchiveResult>(
          `/team/v1/projects/${encodeURIComponent(row.id)}/archive`,
          { archived },
        );
        changed.push(project);
        paused += paused_autopilot_ids.length;
        updateProjectCaches(spaceId, project);
      }
    } catch (cause) {
      toast.error(decodeTeamError(cause).message);
    } finally {
      if (paused) void teamQueryClient.invalidateQueries({ queryKey: autopilotKeys.all(spaceId) });
    }
    return { changed, paused };
  }, [spaceId]);

  const restore = useCallback(async (projects: TeamProject[], onChanged?: () => void) => {
    const rows = projects.filter((p) => p.archived_at);
    if (busyRef.current || !rows.length) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const { changed } = await write(rows, false);
      if (!changed.length) return;
      onChanged?.();
      toast.success(changed.length === 1
        ? t('archive.restored', { name: changed[0].title })
        : t('archive.restoredCount', { count: changed.length }));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [t, write]);

  const archive = useCallback(async (projects: TeamProject[], options?: ArchiveOptions) => {
    const rows = projects.filter((p) => !p.archived_at);
    if (busyRef.current || !rows.length) return;
    busyRef.current = true;
    setBusy(true);
    try {
      if (!options?.confirmed) {
        const targetIds = new Set(rows.map((p) => p.id));
        const openIssues = rows.reduce((sum, p) => sum + Math.max(0, p.issue_count - p.cancelled_count - p.done_count), 0);
        const automations = await teamQueryClient.fetchQuery({ ...autopilotListOptions(spaceId), staleTime: 0, retry: false })
          .then((result) => result.filter((ap) =>
            ap.status === 'active' && ap.execution_mode === 'create_issue' && ap.project_id && targetIds.has(ap.project_id)).length,
          () => null);
        if (openIssues > 0 || automations !== 0) {
          setPending({ projects: rows, openIssues, automations, onChanged: options?.onChanged });
          return;
        }
      }
      const { changed, paused } = await write(rows, true);
      setPending(null);
      if (!changed.length) return;
      options?.onChanged?.();
      const message = changed.length === 1
        ? t('archive.archived', { name: changed[0].title })
        : t('archive.archivedCount', { count: changed.length });
      toast.success(paused ? `${message}\n${t('archive.paused', { count: paused })}` : message, {
        duration: TOAST_ACTION_MS,
        action: { label: t('archive.undo'), onClick: () => void restore(changed) },
      });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [spaceId, t, write, restore]);

  const offerAfterCompletion = useCallback((project: TeamProject) => {
    if (project.archived_at || project.status === 'completed') return;
    toast.success(t('archive.completed', { name: project.title }), {
      duration: TOAST_ACTION_MS,
      action: { label: t('archive.confirm'), onClick: () => void archive([project], { confirmed: true }) },
    });
  }, [archive, t]);

  const dialog = pending && (
    <ConfirmDialog
      open
      onOpenChange={(open) => { if (!open && !busyRef.current) setPending(null); }}
      loading={busy}
      title={pending.projects.length === 1
        ? t('archive.title', { name: pending.projects[0].title })
        : t('archive.titleCount', { count: pending.projects.length })}
      description={t('archive.description')}
      content={
        <ul className="list-disc space-y-1 pl-5 text-sm text-[var(--text-secondary)]">
          {pending.openIssues > 0 && <li>{t('archive.openIssues', { count: pending.openIssues })}</li>}
          {pending.automations === null ? <li>{t('archive.automationsUnknown')}</li> : pending.automations > 0 && (
            <li>{t('archive.automations', { count: pending.automations })}</li>
          )}
          <li>{t('archive.restoreHint')}</li>
        </ul>
      }
      confirmText={t('archive.confirm')}
      confirmIcon={<Archive size={14} />}
      cancelText={t('action.cancel')}
      onConfirm={() => void archive(pending.projects, { confirmed: true, onChanged: pending.onChanged })}
    />
  );

  return { archive, restore, busy, offerAfterCompletion, dialog };
}

export function ArchivedProjectNotice({ onRestore, restoring }: { onRestore: () => void; restoring: boolean }) {
  const { t } = useTranslation('teamProjects');
  return (
    <div className="mx-5 mb-2 flex shrink-0 flex-wrap items-center gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 py-2 text-sm text-[var(--text-secondary)]">
      <Archive className="size-4 shrink-0" aria-hidden />
      <span role="status" className="min-w-[12em] flex-1">{t('archive.notice')}</span>
      <Button variant="secondary" size="sm" compact loading={restoring} onClick={onRestore}>
        {t('action.restoreProject')}
      </Button>
    </div>
  );
}
