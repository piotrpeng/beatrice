import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { toast } from '@/lib/toast';

import { teamApi } from '../api';
import { ActorFace } from '../avatar/ActorAvatar';
import { SettingsSection } from '../pages/settings/SettingsLayout';
import { projectKeys } from '../query/queries';
import { teamQueryClient } from '../query/client';
import { ProjectIcon } from './pickers';

type Overview = { id: string; title: string; icon: string; member_ids: string[]; is_member: boolean };

export function OwnerPrivateProjects({ spaceId }: { spaceId: string }) {
  const { t } = useTranslation('teamProjects');
  const { confirm } = useConfirmDialog();
  const [joining, setJoining] = useState<string | null>(null);
  const url = `/team/v1/spaces/${spaceId}/private-projects`;
  const query = useQuery({ queryKey: projectKeys.recovery(spaceId), queryFn: () => teamApi.get<Overview[]>(url) }, teamQueryClient);

  async function join(project: Overview) {
    if (!await confirm({ title: t('access.joinTitle', { title: project.title }), description: t('access.joinHint') })) return;
    setJoining(project.id);
    try {
      await teamApi.post(`${url}/${project.id}/join`, {});
      await teamQueryClient.invalidateQueries({ queryKey: projectKeys.all(spaceId) });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setJoining(null);
    }
  }

  return (
    <SettingsSection title={t('access.privateProjects')}>
      <div data-settings-anchor="private-projects" className="space-y-2 px-4 py-3 text-sm">
        {query.isError ? (
          <Button variant="secondary" size="xs" onClick={() => void query.refetch()}>{t('access.retry')}</Button>
        ) : query.isPending ? (
          <p role="status">{t('access.loading')}</p>
        ) : !query.data?.length ? (
          <p className="text-[var(--text-secondary)]">{t('access.noPrivateProjects')}</p>
        ) : query.data.map((project) => (
          <div key={project.id} className="flex min-w-0 items-center gap-2 border-b border-[var(--border-default)] py-2 last:border-0">
            <ProjectIcon value={project.icon} />
            <div className="min-w-0 flex-1">
              <p className="truncate" title={project.title}>{project.title}</p>
              <div className="mt-1 flex flex-wrap items-center gap-1">
                {project.member_ids.length ? project.member_ids.map((id) => <ActorFace key={id} id={id} type="member" />)
                  : <span className="text-xs text-[var(--text-secondary)]">{t('access.noMembers')}</span>}
              </div>
            </div>
            <Button variant="secondary" size="xs" className="shrink-0" disabled={project.is_member || joining !== null}
              loading={joining === project.id} onClick={() => void join(project)}>
              {t(project.is_member ? 'access.joined' : 'access.join')}
            </Button>
          </div>
        ))}
      </div>
    </SettingsSection>
  );
}
