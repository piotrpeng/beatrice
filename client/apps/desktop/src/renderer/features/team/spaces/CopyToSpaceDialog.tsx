/**
 * 把数字员工 / 小队复制到另一个团队空间（Multica #4019）：选一个我也在的空间，确认后服务端新建一份。
 * 带指令、模型、思考强度、Skill（同名的接上目标空间已有的，没有就复制一份）；不带环境变量、MCP 凭据、记忆。
 * 小队连同队长和员工成员一起复制，真人成员只带目标空间里也在的。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { SelectField } from '@/components/ui/select';
import { toast } from '@/lib/toast';

import { decodeTeamError, teamApi } from '../api';
import { DialogHeader } from '../issues/DialogHeader';
import { useTeamSpaces } from '../useTeamSpaces';

export function CopyToSpaceDialog({
  kind,
  sourceId,
  sourceName,
  currentSpaceId,
  open,
  onOpenChange,
}: {
  kind: 'employee' | 'squad';
  sourceId: string;
  sourceName: string;
  currentSpaceId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation('teamSpaces');
  const { spaces } = useTeamSpaces();
  const others = spaces.filter((s) => s.id !== currentSpaceId);
  const [target, setTarget] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) setTarget(others[0]?.id ?? '');
    // 只在打开时取一次默认，列表刷新不覆盖用户已选的
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const submit = async () => {
    if (!target || busy) return;
    setBusy(true);
    try {
      const path = kind === 'employee' ? `/team/v1/employees/${sourceId}/copy` : `/team/v1/squads/${sourceId}/copy`;
      await teamApi.post(path, { target_space_id: target });
      toast.success(t('copyTo.done', { name: sourceName, space: others.find((s) => s.id === target)?.name ?? '' }));
      onOpenChange(false);
    } catch (e) {
      toast.error(decodeTeamError(e).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-fit max-h-[90vh] w-[440px] max-w-[calc(100vw-32px)] flex-col overflow-auto"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          <DialogHeader title={t('copyTo.title', { name: sourceName })} subtitle={t(kind === 'employee' ? 'copyTo.employeeDesc' : 'copyTo.squadDesc')} />
          <div className="flex flex-col gap-4 px-6 pb-5 pt-2">
            {others.length === 0 ? (
              <p className="text-13 text-[var(--text-secondary)]">{t('copyTo.noOtherSpace')}</p>
            ) : (
              <SelectField
                ariaLabel={t('copyTo.target')}
                value={target}
                onValueChange={setTarget}
                options={others.map((s) => ({ value: s.id, label: s.name }))}
              />
            )}
            <div className="flex justify-end gap-2">
              <Dialog.Close asChild>
                <Button variant="secondary" disabled={busy}>{t('common.cancel')}</Button>
              </Dialog.Close>
              <Button variant="cta" disabled={!target} loading={busy} onClick={() => void submit()}>
                {t('copyTo.confirm')}
              </Button>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
