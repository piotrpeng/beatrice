import { useQuery } from '@tanstack/react-query';
import { ChevronDown, Globe, Lock, X } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { selectTriggerClass } from '@/components/ui/select';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { teamApi } from '../api';
import { ActorFace } from '../avatar/ActorAvatar';
import { AccessRadioGroup } from '../components/AccessRadioGroup';
import { actorOption } from '../components/ActorField';
import { TeamTip } from '../components/TeamTip';
import { OptionsPicker, PropertyButton } from '../issues/pickers';
import { teamQueryClient } from '../query/client';
import { projectKeys } from '../query/queries';
import { useSpace } from '../spaces/useSpace';
import { type ProjectVisibility, type TeamProject } from './model';

type MemberList = { members: { user_id: string }[]; manager_id: string | null };

export function PrivateProjectLock() {
  const { t } = useTranslation('teamProjects');
  return (
    <TeamTip text={t('access.private')}>
      <span role="img" aria-label={t('access.private')} className="inline-flex shrink-0 text-[var(--text-tertiary)]">
        <Lock size={12} aria-hidden />
      </span>
    </TeamTip>
  );
}

function AccessPopover({ value, align, portalContainer, open, onOpenChange, children }: {
  value: ProjectVisibility;
  align: 'start' | 'end';
  portalContainer?: HTMLElement | null;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  const { t } = useTranslation('teamProjects');
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <PropertyButton aria-label={t('access.label')} icon={value === 'private' ? <Lock size={14} /> : <Globe size={14} />}
          label={t(`access.${value}`)} />
      </PopoverTrigger>
      <PopoverContent align={align} collisionPadding={8} portalContainer={portalContainer}
        className="z-[10001] w-72 max-w-[calc(100vw-1rem)] max-h-[var(--radix-popover-content-available-height)] space-y-1.5 overflow-y-auto rounded-[10px] p-3 text-13 leading-[18px]">
        <p className="font-semibold">{t('access.label')}</p>
        {children}
      </PopoverContent>
    </Popover>
  );
}

function AccessFields({ spaceId, value, setValue, memberIds, changeMembers, immutable, managerId, canManage, busy, draft, portalContainer }: {
  spaceId: string;
  value: ProjectVisibility;
  setValue: (value: ProjectVisibility) => void;
  memberIds: string[];
  changeMembers: (ids: string[]) => void;
  immutable: string[];
  managerId?: string | null;
  canManage: boolean;
  busy?: boolean;
  draft?: boolean;
  portalContainer?: HTMLElement | null;
}) {
  const { t } = useTranslation('teamProjects');
  const { members } = useSpace(spaceId);
  const known = new Map(members.map((member) => [member.user_id, member]));
  const listed = [...new Set(memberIds)];
  const candidates = members.filter((member) => member.kind !== 'ai').map((member) => member.user_id);
  const optionIds = draft ? [...new Set([...candidates, ...listed])] : candidates.filter((id) => !listed.includes(id));
  const nameFor = (id: string) => known.get(id)?.display_name || known.get(id)?.username || id;
  const remove = (id: string) => changeMembers(listed.filter((memberId) => memberId !== id));
  return (
    <>
      <AccessRadioGroup
        compact
        label={t('access.label')}
        options={[
          { value: 'workspace', label: t('access.workspace'), icon: Globe },
          { value: 'private', label: t('access.private'), icon: Lock },
        ]}
        value={value}
        onChange={setValue}
        disabled={!canManage || busy}
      />
      {value === 'private' && (
        <>
          {canManage && (
            draft && !optionIds.length ? (
              <p className="text-xs text-[var(--text-secondary)]">{t('access.noMembers')}</p>
            ) : (
              <OptionsPicker
                portalContainer={portalContainer}
                ariaLabel={t('access.addMember')}
                options={optionIds.map((id) => actorOption('member', id, nameFor(id), id, { disabled: immutable.includes(id) }))}
                selected={draft ? listed : []}
                multiple={draft}
                width="w-[var(--radix-popover-trigger-width)]"
                onSelect={(id) => (listed.includes(id) ? remove(id) : changeMembers([...listed, id]))}
                trigger={(
                  <button type="button" disabled={busy} data-placeholder=""
                    className={cn(selectTriggerClass('sm'), 'h-[30px] w-full rounded-[7px] px-2 text-xs')}>
                    <span className="min-w-0 flex-1 truncate text-left">{t('access.addMember')}</span>
                    <ChevronDown size={13} className="shrink-0" aria-hidden />
                  </button>
                )}
              />
            )
          )}
          {listed.length > 0 && (
            <ul className="max-h-40 overflow-y-auto">
              {listed.map((id) => {
                const name = nameFor(id);
                const required = immutable.includes(id);
                return (
                  <li key={id} className="flex min-h-[26px] min-w-0 items-center gap-2 rounded px-1.5 py-px">
                    <ActorFace type="member" id={id} name={name} />
                    <span title={name} className="min-w-0 flex-1 truncate">{name}</span>
                    {(managerId === id || required) && (
                      <span className="shrink-0 text-xs text-[var(--text-tertiary)]">
                        {t(managerId === id ? 'access.manager' : 'access.requiredMember')}
                      </span>
                    )}
                    {canManage && !required && (
                      <button type="button" disabled={busy} aria-label={t('access.removeMember', { name })}
                        className="shrink-0 rounded p-1 hover:bg-[var(--surface-hover)]"
                        onClick={() => remove(id)}><X size={12} /></button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          <p className="text-xs text-[var(--text-secondary)]">{t('access.employeeNotice')}</p>
        </>
      )}
    </>
  );
}

export function ProjectAccessDraft({ spaceId, value, onChange, memberIds, onMembersChange, requiredIds, portalContainer }: {
  spaceId: string;
  value: ProjectVisibility;
  onChange: (value: ProjectVisibility) => void;
  memberIds: string[];
  onMembersChange: (ids: string[]) => void;
  requiredIds: string[];
  portalContainer: HTMLElement | null;
}) {
  return (
    <AccessPopover value={value} align="start" portalContainer={portalContainer}>
      <AccessFields draft spaceId={spaceId} value={value} setValue={onChange} memberIds={[...requiredIds, ...memberIds]}
        immutable={requiredIds} canManage portalContainer={portalContainer}
        changeMembers={(ids) => onMembersChange(ids.filter((id) => !requiredIds.includes(id) || memberIds.includes(id)))} />
    </AccessPopover>
  );
}

export function ProjectAccess({ spaceId, project, onSaved }: {
  spaceId: string;
  project: TeamProject;
  onSaved: (project: TeamProject) => void;
}) {
  const { t } = useTranslation('teamProjects');
  const confirmation = useOptionalConfirmDialog();
  const { space, myId } = useSpace(spaceId);
  const current = project.visibility ?? 'workspace';
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState<ProjectVisibility>(current);
  const [selected, setSelected] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const key = projectKeys.members(spaceId, project.id);
  const path = `/team/v1/projects/${project.id}`;
  const members = useQuery({ queryKey: key, enabled: open && current === 'private',
    queryFn: () => teamApi.get<MemberList>(`${path}/members`) }, teamQueryClient);
  useEffect(() => {
    if (!open) {
      setValue(current);
      setSelected(null);
    }
  }, [open, current]);

  const persisted = members.data?.members.map((member) => member.user_id) ?? [];
  const manager = members.data?.manager_id;
  const canManage = space?.role === 'owner' || space?.role === 'admin' || (manager != null && manager === myId);
  const lead = project.lead_type === 'member' ? project.lead_id : null;
  const required = [lead, current === 'workspace' ? myId : null].filter((id): id is string => Boolean(id));
  const memberIds = selected ?? [...new Set([...persisted, ...required])];

  async function save() {
    if (busy) return;
    setBusy(true);
    try {
      if (current === 'private' && value === 'workspace') {
        const title = t('access.makePublic');
        const description = t('access.makePublicHint');
        if (!await (confirmation?.confirm({ title, description }) ?? window.confirm(description))) return;
      }
      const additions = value === 'private' ? memberIds.filter((id) => !persisted.includes(id)) : [];
      if (value !== current || additions.length) {
        const result = await teamApi.patch<TeamProject>(path, { visibility: value, member_ids: additions });
        onSaved(result);
      }
      if (value === 'private' && current === 'private') {
        // 自己移出后不能发下一次请求，所以最后处理。
        const removed = persisted.filter((id) => !memberIds.includes(id)).sort((a, b) => Number(a === myId) - Number(b === myId));
        for (const id of removed) await teamApi.del(`${path}/members/${id}`);
      }
      await teamQueryClient.invalidateQueries({ queryKey: key });
      setOpen(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
      void members.refetch();
    } finally {
      setBusy(false);
    }
  }

  return (
    <AccessPopover value={current} align="end" open={open} onOpenChange={setOpen}>
      {members.isError ? (
        <Button variant="secondary" size="xs" onClick={() => void members.refetch()}>{t('access.retry')}</Button>
      ) : current === 'private' && members.isPending ? (
        <p role="status" className="text-[var(--text-secondary)]">{t('access.loading')}</p>
      ) : (
        <>
          <AccessFields spaceId={spaceId} value={value} setValue={setValue} memberIds={memberIds} canManage={canManage}
            changeMembers={setSelected} immutable={required} managerId={manager} busy={busy} />
          {canManage && (
            <div className="flex justify-end">
              <Button variant="cta" size="xs" className="h-[26px] px-3" loading={busy}
                disabled={value === current && selected === null} onClick={() => void save()}>{t('access.save')}</Button>
            </div>
          )}
        </>
      )}
    </AccessPopover>
  );
}
