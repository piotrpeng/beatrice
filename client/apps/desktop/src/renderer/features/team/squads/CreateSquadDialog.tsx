/**
 * 新建小队（照 Multica create-squad）：头像、名称、描述、队长（数字员工，自绘可搜索选择器）、成员（可多选，可选）。
 * 普通成员的队长 / 成员候选只有自己能调用的数字员工，owner/admin 可选全部。
 * 服务端建小队只收队长，选了的成员在建好后逐个加进去，个别失败会提示，小队照样建好。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { ChevronDown, UserPlus } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input, Textarea } from '@/components/ui/input';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { teamApi } from '../api';
import { DialogHeader } from '../issues/DialogHeader';
import { ActorAvatar, ActorFace, SquadMemberCollage } from '../avatar/ActorAvatar';
import { OptionsPicker, type PickerOption } from '../issues/pickers';
import type { SpaceMember } from '../spaces/useSpace';
import { AvatarControl } from '@/components/avatar/AvatarControl';
import { squadErrorText, squadPath, squadsPath, type Squad, type SquadMemberType, type TeamEmployeeLite } from './squadData';

/** 队长 / 成员选择器的触发框，和名称输入框（Input lg + ivory 底，Solo 弹窗里的输入框）同高、同底、同胶囊圆角 */
const FIELD_BOX =
  'flex min-h-[var(--size-input-lg)] w-full min-w-0 items-center gap-2 rounded-[20px] border border-[var(--border-default)] bg-[var(--settings-input-bg)] px-[var(--space-input-lg)] py-1.5 text-left text-14 hover:border-[var(--text-tertiary-stone)]';

function memberRef(value: string) {
  const [type, ...id] = value.split(':');
  return { member_type: type as SquadMemberType, member_id: id.join(':') };
}

export function CreateSquadDialog({
  open,
  onOpenChange,
  spaceId,
  myId,
  leaders,
  members,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spaceId: string;
  myId: string;
  /** 可选的队长 / 数字员工成员（已按权限过滤） */
  leaders: TeamEmployeeLite[];
  /** 团队空间成员（真人可以作为小队成员） */
  members: SpaceMember[];
  onCreated: (squad: Squad) => void;
}) {
  const { t } = useTranslation('teamSquads');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [leaderId, setLeaderId] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [avatar, setAvatar] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const reset = () => {
    setName('');
    setDescription('');
    setLeaderId('');
    setPicked([]);
    setAvatar('');
    setError('');
  };

  const leader = leaders.find((e) => e.id === leaderId);
  const employeeOption = (e: TeamEmployeeLite, group: string): PickerOption => ({
    value: `employee:${e.id}`,
    label: e.name,
    group,
    icon: <ActorAvatar name={e.name} type="employee" id={e.id} size="sm" />,
  });
  const leaderOptions = [
    ...leaders.filter((e) => e.owner_id === myId).map((e) => employeeOption(e, t('create.myEmployees'))),
    ...leaders.filter((e) => e.owner_id !== myId).map((e) => employeeOption(e, t('create.spaceEmployees'))),
  ];
  const memberOptions: PickerOption[] = [
    ...members
      .filter((m) => m.kind !== 'ai')
      .map((m) => {
        const label = m.display_name || m.username;
        return {
          value: `member:${m.user_id}`,
          label,
          group: t('addMember.members'),
          icon: <ActorFace name={label} type="member" id={m.user_id} size="sm" />,
        };
      }),
    ...leaders.filter((e) => e.id !== leaderId).map((e) => employeeOption(e, t('addMember.employees'))),
  ];
  const labelOf = (value: string) => memberOptions.find((o) => o.value === value);
  const avatarMembers = picked.slice(0, leader ? 2 : 3).map((value) => ({
    ...memberRef(value),
    name: labelOf(value)?.label ?? '',
  }));
  if (leader) avatarMembers.unshift({ member_type: 'employee', member_id: leader.id, name: leader.name });
  const canSubmit = !busy && name.trim() !== '' && leaderId !== '';

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    setError('');
    try {
      const squad = await teamApi.post<Squad>(squadsPath(spaceId), {
        name: name.trim(), description, leader_id: leaderId, avatar,
      });
      for (const value of picked) {
        try {
          await teamApi.post(`${squadPath(squad.id)}/members`, { ...memberRef(value), role: '' });
        } catch (e) {
          toast.error(t('create.memberFailed', { name: labelOf(value)?.label ?? value, error: squadErrorText(t, e) }));
        }
      }
      reset();
      onOpenChange(false);
      onCreated(squad);
    } catch (e) {
      setError(squadErrorText(t, e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={(next) => {
      // 提交中不能关：关掉会清空表单，而小队还在建
      if (!next && busy) return;
      if (!next) reset();
      onOpenChange(next);
    }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-fit max-h-[85vh] w-[520px] max-w-[calc(100vw-32px)] flex-col"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          <DialogHeader title={t('create.title')} />
          <form className="flex min-h-0 flex-col" onSubmit={submit}>
            <div className="flex min-h-0 flex-col gap-4 overflow-y-auto px-6 pb-2 pt-2">
              <FormField label={t('create.name')}>
                {(control) => (
                  <div className="flex items-center gap-3">
                    <AvatarControl kind="squad" size="xl" value={avatar} name={name} onChange={setAvatar}
                      onReset={() => setAvatar('')} ariaLabel={t('create.avatar')}
                      renderDefault={(px) => avatarMembers.length > 0 ? <SquadMemberCollage members={avatarMembers} px={px} /> : null} />
                    <Input {...control} autoFocus surface="ivory" className="min-w-0 flex-1" value={name} maxLength={128}
                      placeholder={t('create.namePlaceholder')} onChange={setName} />
                  </div>
                )}
              </FormField>
              <FormField label={t('create.descriptionLabel')}>
                {(control) => (
                  <Textarea {...control} rows={2} surface="ivory" value={description}
                    placeholder={t('create.descriptionPlaceholder')} onChange={setDescription} />
                )}
              </FormField>
              <FormField label={t('create.leader')}>
                {(control) => leaders.length === 0 ? (
                  <p id={control.id} className="rounded-lg border border-dashed border-[var(--border-default)] px-3 py-2 text-13 text-[var(--text-secondary)]">
                    {t('create.noEmployees')}
                  </p>
                ) : (
                  <OptionsPicker
                    ariaLabel={t('create.leader')}
                    options={leaderOptions}
                    selected={[`employee:${leaderId}`]}
                    onSelect={(value) => {
                      const id = value.slice('employee:'.length);
                      setLeaderId(id);
                      setPicked((list) => list.filter((v) => v !== value));
                    }}
                    trigger={(
                      <button type="button" id={control.id} aria-describedby={control['aria-describedby']} className={FIELD_BOX}>
                        {leader
                          ? <ActorAvatar name={leader.name} type="employee" id={leader.id} size="sm" />
                          : <UserPlus size={15} className="shrink-0 text-[var(--text-tertiary)]" />}
                        <span className={cn('min-w-0 flex-1 truncate', !leader && 'text-[var(--text-tertiary)]')}>
                          {leader?.name ?? t('create.leaderPlaceholder')}
                        </span>
                        <ChevronDown size={14} className="shrink-0 text-[var(--text-tertiary)]" />
                      </button>
                    )}
                  />
                )}
              </FormField>
              <FormField label={t('create.members')}>
                {(control) => (
                  <OptionsPicker
                    multiple
                    ariaLabel={t('create.members')}
                    options={memberOptions}
                    selected={picked}
                    onSelect={(value) =>
                      setPicked((list) => (list.includes(value) ? list.filter((v) => v !== value) : [...list, value]))}
                    trigger={(
                      <button type="button" id={control.id} aria-describedby={control['aria-describedby']} className={FIELD_BOX}>
                        {picked.length === 0 ? (
                          <>
                            <UserPlus size={15} className="shrink-0 text-[var(--text-tertiary)]" />
                            <span className="min-w-0 flex-1 truncate text-[var(--text-tertiary)]">{t('create.membersPlaceholder')}</span>
                          </>
                        ) : (
                          <span className="flex min-w-0 flex-1 flex-wrap gap-1">
                            {picked.map((value) => {
                              const option = labelOf(value);
                              return (
                                <span key={value} className="inline-flex max-w-40 items-center gap-1 rounded-full bg-[var(--surface-chip)] py-0.5 pl-0.5 pr-2 text-12">
                                  {option?.icon}
                                  <span className="truncate">{option?.label ?? value}</span>
                                </span>
                              );
                            })}
                          </span>
                        )}
                        <ChevronDown size={14} className="shrink-0 text-[var(--text-tertiary)]" />
                      </button>
                    )}
                  />
                )}
              </FormField>
              {error && <p className="text-13 text-[var(--error-fg)]" role="alert">{error}</p>}
            </div>
            <div className="flex shrink-0 justify-end gap-2 px-6 pb-5 pt-3">
              <Button type="button" variant="secondary" size="md" disabled={busy} onClick={() => { reset(); onOpenChange(false); }}>{t('common.cancel')}</Button>
              <Button type="submit" variant="cta" size="md" disabled={!canSubmit} loading={busy}>{t('create.submit')}</Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
