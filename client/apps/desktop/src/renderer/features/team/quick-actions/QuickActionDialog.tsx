/**
 * 新建 / 编辑快捷操作（照 Multica quick-actions-tab 的 QuickActionDialog）：名称、描述、
 * 仅自己 / 团队、执行者（数字员工 / 小队 / 无目标）、提示词。
 * 团队操作只能选人人可调用的数字员工（access=space，小队看 leader）；仅自己的只列自己能调用的。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input, Textarea } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';

import {
  findTemplateToken,
  MAX_DESCRIPTION,
  MAX_NAME,
  MAX_PROMPT,
  quickActionErrorText,
  type QuickAction,
  type QuickActionTargetType,
  type QuickActionVisibility,
} from './model';
import { ActorField, actorOption } from '../components/ActorField';

export interface TargetEmployee {
  id: string;
  name: string;
  access: string;
  can_invoke?: boolean;
  archived_at: string | null;
}

export interface TargetSquad {
  id: string;
  name: string;
  leader_id: string;
  archived_at: string | null;
}

export interface QuickActionForm {
  name: string;
  description: string;
  visibility: QuickActionVisibility;
  target_type: QuickActionTargetType;
  target_id: string;
  prompt: string;
}

type Executor = 'employee' | 'squad' | 'none';

export function QuickActionDialog({
  open,
  onOpenChange,
  action,
  isAdmin,
  employees,
  squads,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 编辑时给出；新建为 null */
  action: QuickAction | null;
  isAdmin: boolean;
  employees: TargetEmployee[];
  squads: TargetSquad[];
  onSubmit: (form: QuickActionForm) => Promise<void>;
}) {
  const { t } = useTranslation('teamQuickActions');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [visibility, setVisibility] = useState<QuickActionVisibility>('private');
  const [executor, setExecutor] = useState<Executor>('employee');
  const [targetId, setTargetId] = useState('');
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setName(action?.name ?? '');
    setDescription(action?.description ?? '');
    setVisibility(action?.visibility ?? (isAdmin ? 'public' : 'private'));
    setExecutor(action ? (action.target_type || 'none') : 'employee');
    setTargetId(action?.target_id ?? '');
    setPrompt(action?.prompt ?? '');
    setError('');
  }, [open, action, isAdmin]);

  const live = employees.filter((e) => !e.archived_at);
  const usable = (e: TargetEmployee | undefined) =>
    !!e && (visibility === 'public' ? e.access === 'space' : e.can_invoke !== false);
  const empOptions = live.filter(usable);
  const squadOptions = squads.filter((s) => !s.archived_at && usable(live.find((e) => e.id === s.leader_id)));
  const options = executor === 'employee' ? empOptions : executor === 'squad' ? squadOptions : [];
  const templateToken = findTemplateToken(prompt);
  const canSubmit =
    !busy && name.trim() !== '' && prompt.trim() !== '' && !templateToken && (executor === 'none' || targetId !== '');

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    setError('');
    try {
      await onSubmit({
        name: name.trim(),
        description: description.trim(),
        visibility,
        target_type: executor === 'none' ? '' : executor,
        target_id: executor === 'none' ? '' : targetId,
        prompt: prompt.trim(),
      });
      onOpenChange(false);
    } catch (e) {
      setError(quickActionErrorText(t, e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto h-fit max-h-[90vh] w-[520px] max-w-[calc(100vw-32px)] overflow-auto p-5"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          <Dialog.Title className="text-lg font-medium">{action ? t('dialog.editTitle') : t('dialog.createTitle')}</Dialog.Title>
          <form className="mt-4 flex flex-col gap-4" onSubmit={submit}>
            <FormField label={t('dialog.name')}>
              {(control) => (
                <Input {...control} autoFocus value={name} maxLength={MAX_NAME} placeholder={t('dialog.namePlaceholder')}
                  onChange={setName} />
              )}
            </FormField>
            <FormField label={t('dialog.descriptionLabel')}>
              {(control) => (
                <Input {...control} value={description} maxLength={MAX_DESCRIPTION}
                  placeholder={t('dialog.descriptionPlaceholder')} onChange={setDescription} />
              )}
            </FormField>
            <FormField label={t('dialog.visibility')} hint={isAdmin ? undefined : t('dialog.visibilityMemberHint')}>
              {() => (
                <SegmentedControl
                  aria-label={t('dialog.visibility')}
                  value={visibility}
                  onValueChange={(v) => {
                    setVisibility(v);
                    setTargetId('');
                  }}
                  options={[
                    { value: 'private', label: t('visibility.private') },
                    { value: 'public', label: t('visibility.public'), disabled: !isAdmin },
                  ]}
                />
              )}
            </FormField>
            <FormField label={t('dialog.executor')} hint={visibility === 'public' ? t('dialog.executorPublicHint') : undefined}>
              {(control) => (
                <div className="flex flex-col gap-2">
                  <SegmentedControl
                    aria-label={t('dialog.executor')}
                    value={executor}
                    onValueChange={(v) => {
                      setExecutor(v);
                      setTargetId('');
                    }}
                    options={[
                      { value: 'employee', label: t('executor.employee') },
                      { value: 'squad', label: t('executor.squad') },
                      { value: 'none', label: t('executor.none') },
                    ]}
                  />
                  {executor !== 'none' && (
                    <ActorField
                      id={control.id}
                      ariaLabel={t('dialog.target')}
                      value={targetId}
                      onChange={setTargetId}
                      placeholder={options.length ? t('dialog.targetPlaceholder') : t('dialog.noTargets')}
                      options={options.map((o) => actorOption(executor, o.id, o.name, o.id))}
                    />
                  )}
                </div>
              )}
            </FormField>
            <FormField label={t('dialog.prompt')} hint={t('dialog.promptHint')}>
              {(control) => (
                <Textarea {...control} rows={6} value={prompt} maxLength={MAX_PROMPT}
                  placeholder={t('dialog.promptPlaceholder')} onChange={setPrompt} />
              )}
            </FormField>
            <div className="-mt-3 flex justify-between text-12 text-muted-foreground">
              <span className="text-[var(--error-fg)]">{templateToken ? t('dialog.templateToken', { token: templateToken }) : ''}</span>
              <span>{prompt.length}/{MAX_PROMPT}</span>
            </div>
            {error && <p className="text-13 text-[var(--error-fg)]" role="alert">{error}</p>}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>{t('common.cancel')}</Button>
              <Button type="submit" variant="primary" disabled={!canSubmit} loading={busy}>
                {action ? t('common.save') : t('dialog.create')}
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
