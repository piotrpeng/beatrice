/**
 * 添加小队成员（照 Multica add-member dialog）：搜索团队空间成员与数字员工，选一个，角色可选。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

import { ActorField, actorOption } from '../components/ActorField';
import { DialogHeader } from '../issues/DialogHeader';
import type { SpaceMember } from '../spaces/useSpace';
import type { SquadMemberType, TeamEmployeeLite } from './squadData';

export function AddSquadMemberDialog({
  open,
  onOpenChange,
  members,
  employees,
  existing,
  onAdd,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  members: SpaceMember[];
  employees: TeamEmployeeLite[];
  /** 已在小队里的 `类型:id` */
  existing: Set<string>;
  onAdd: (type: SquadMemberType, id: string, role: string) => Promise<boolean>;
}) {
  const { t } = useTranslation('teamSquads');
  const [portalContainer, setPortalContainer] = useState<HTMLDivElement | null>(null);
  const [picked, setPicked] = useState('');
  const [role, setRole] = useState('');
  const [busy, setBusy] = useState(false);

  const reset = () => {
    setPicked('');
    setRole('');
  };
  const options = [
    ...members.filter((m) => m.kind !== 'ai').map((m) =>
      actorOption('member', m.user_id, m.display_name || m.username, `member:${m.user_id}`, { group: t('addMember.members') })),
    ...employees.map((e) =>
      actorOption('employee', e.id, e.name, `employee:${e.id}`, { group: t('addMember.employees') })),
  ].filter((option) => !existing.has(option.value));
  const selected = options.some((option) => option.value === picked) ? picked : '';

  const submit = async () => {
    if (!selected || busy) return;
    const type = selected.startsWith('employee:') ? 'employee' : 'member';
    setBusy(true);
    const ok = await onAdd(type, selected.slice(type.length + 1), role.trim());
    setBusy(false);
    if (ok) {
      reset();
      onOpenChange(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={(next) => {
      if (!next) reset();
      onOpenChange(next);
    }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          ref={setPortalContainer}
          className="modal-panel fixed inset-0 z-[10000] m-auto h-fit w-[440px] max-w-[calc(100vw-32px)]"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          <DialogHeader title={t('addMember.title')} />
          <div className="flex flex-col gap-3 px-6 pb-5 pt-2">
            <ActorField
              portalContainer={portalContainer}
              ariaLabel={t('create.membersPlaceholder')}
              placeholder={t('create.membersPlaceholder')}
              searchPlaceholder={t('addMember.search')}
              options={options}
              value={selected}
              onChange={setPicked}
              disabled={busy}
            />
            <Input value={role} onChange={setRole} placeholder={t('addMember.rolePlaceholder')}
              ariaLabel={t('addMember.role')} maxLength={256} />
            <div className="flex justify-end gap-2">
              <Button type="button" variant="secondary" size="md" onClick={() => { reset(); onOpenChange(false); }}>{t('common.cancel')}</Button>
              <Button type="button" variant="cta" size="md" disabled={!selected || busy} loading={busy} onClick={() => void submit()}>
                {t('addMember.add')}
              </Button>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
