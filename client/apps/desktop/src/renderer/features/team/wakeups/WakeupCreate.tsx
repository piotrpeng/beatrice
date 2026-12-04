/**
 * 新建唤醒（照 Multica wakeup-create）：当 [条件] 唤醒 [数字员工]、指令、触发次数、最多等待 N 天、超时后怎么办。
 * 选择映射成与数字员工登记时同样的配置（model.ts buildWakeupInput）。
 * 任务侧栏里是挂在「+」旁边的侧边浮层（Ctrl/⌘+Enter 创建），不盖住任务；表单本体 WakeupCreateForm 也给空间清单的新建用。
 */
import { Plus } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { DateField, DateTimeField } from '@/components/ui/date-picker';
import { Textarea } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { SelectField } from '@/components/ui/select';
import { toast } from '@/lib/toast';

import { ActorField, actorOption } from '../components/ActorField';
import { TeamTip } from '../components/TeamTip';
import { decodeTeamError, teamApi } from '../api';
import { useIssueCatalog } from '../issues/catalog';
import { teamTimezone } from '../timezone';
import {
  buildWakeupInput,
  emptyDraft,
  EVENT_TYPES,
  eventLabel,
  isEventCondition,
  MAX_FIRES,
  WAIT_DAYS,
  wakeupsPath,
  wakesAssigneeOnComments,
  type DraftCondition,
  type WakeupDraft,
} from './model';
import { ConditionParams, Row } from './ConditionParams';

export function WakeupCreateForm({
  issueId,
  defaultEmployeeId = '',
  onCreated,
  onClose,
}: {
  issueId: string;
  /** 默认唤醒谁：任务的数字员工负责人 */
  defaultEmployeeId?: string;
  onCreated?: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation('teamWakeups');
  const catalog = useIssueCatalog();
  const timezone = teamTimezone();
  const [draft, setDraft] = useState<WakeupDraft>(() => emptyDraft(defaultEmployeeId, timezone));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [instructionError, setInstructionError] = useState('');
  const set = (patch: Partial<WakeupDraft>) => setDraft((d) => ({ ...d, ...patch }));
  const employees = catalog.employees.filter((e) => !e.archived_at && e.can_invoke !== false);
  const agentName = employees.find((e) => e.id === draft.employeeId)?.name || t('create.the_agent');

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setError('');
    setInstructionError('');
    // 默认员工可能已归档 / 不能被唤醒，选项里没有它：按没选处理
    if (!employees.some((e) => e.id === draft.employeeId)) {
      setError(t('create.missing_agent'));
      return;
    }
    const propertyType =
      draft.field === 'property' ? catalog.properties.find((p) => p.id === draft.fieldTarget)?.type : undefined;
    const built = buildWakeupInput(draft, new Date(), propertyType);
    if ('error' in built) {
      const message = t(`create.${built.error}`);
      if (built.error === 'instruction_invalid' || built.error === 'instruction_too_long') {
        setInstructionError(message);
      } else {
        setError(message);
      }
      return;
    }
    setBusy(true);
    try {
      await teamApi.post(wakeupsPath(issueId), built.input);
      onClose();
      onCreated?.();
    } catch (e) {
      const err = decodeTeamError(e);
      setError(err.code === 'wakeup_capacity_exceeded' ? t('create.capacity_error') : err.message || t('create.error'));
    } finally {
      setBusy(false);
    }
  };

  const replyValue = draft.replyActor ? `${draft.replyActor.type}:${draft.replyActor.id}` : '';

  return (
    <div className="flex flex-col gap-3">
      <p className="text-13 font-medium">{t('create.title')}</p>
      <form
        className="flex flex-col gap-3"
        onSubmit={submit}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
            e.preventDefault();
            e.currentTarget.requestSubmit();
          }
        }}
      >
        <Row label={t('create.when')}>
          <SelectField
            ariaLabel={t('create.when')}
            className="w-full"
            value={draft.condition ?? ''}
            onValueChange={(v) => set({ condition: (v || null) as DraftCondition | null })}
            options={[
              { value: '', label: t('create.choose_condition') },
              { value: 'at', label: t('create.cond_at'), group: t('create.group_time') },
              { value: 'recurring', label: t('create.cond_recurring'), group: t('create.group_time') },
              { value: 'reply', label: t('create.cond_reply'), group: t('create.group_collaboration') },
              { value: 'field', label: t('create.cond_field'), group: t('create.group_collaboration') },
              { value: 'run_end', label: t('create.cond_run_end'), group: t('create.group_runs') },
              { value: 'children', label: t('create.cond_children'), group: t('create.group_runs') },
              { value: 'pull_request', label: t('create.cond_pr'), group: t('create.group_linked') },
              { value: 'other_issue', label: t('create.cond_issue'), group: t('create.group_linked') },
              { value: 'custom', label: t('create.cond_custom') },
            ]}
          />
        </Row>

        <ConditionParams issueId={issueId} draft={draft} set={set} />

        {draft.condition === 'at' && (
          <Row label={t('create.time')}>
            <SelectField
              ariaLabel={t('create.time')}
              className="w-full"
              value={draft.atPreset}
              onValueChange={(v) => set({ atPreset: v as WakeupDraft['atPreset'] })}
              options={[
                { value: '10m', label: t('create.at_10m') },
                { value: '1h', label: t('create.at_1h') },
                { value: 'tomorrow', label: t('create.at_tomorrow') },
                { value: 'custom', label: t('create.at_custom') },
              ]}
            />
            {draft.atPreset === 'custom' && (
              <DateTimeField
                ariaLabel={t('create.at_custom')}
                className="w-full"
                value={draft.atCustom}
                onChange={(v) => set({ atCustom: v })}
              />
            )}
          </Row>
        )}

        {draft.condition === 'recurring' && (
          <>
            <Row label={t('create.frequency')}>
              <SelectField
                ariaLabel={t('create.frequency')}
                className="w-full"
                value={draft.recurrence}
                onValueChange={(v) => set({ recurrence: v as WakeupDraft['recurrence'] })}
                options={[
                  { value: 'hourly', label: t('create.hourly') },
                  { value: 'daily', label: t('create.daily') },
                  { value: 'weekdays', label: t('create.weekdays') },
                ]}
              />
            </Row>
            <Row label={t('create.until')}>
              <DateField
                ariaLabel={t('create.until')}
                className="w-full"
                value={draft.until || null}
                onChange={(v) => set({ until: v ?? '' })}
              />
            </Row>
            <p className="-mt-2 text-12 text-[var(--text-tertiary)]">{t('create.untilHint')}</p>
          </>
        )}

        {draft.condition === 'reply' && (
          <Row label={t('create.from')}>
            <ActorField
              ariaLabel={t('create.from')}
              value={replyValue}
              onChange={(v) => {
                const [type, id] = v.split(':');
                set({ replyActor: id ? { type: type as 'member' | 'employee', id } : null });
              }}
              options={[
                { value: '', label: t('create.anyone'), empty: true },
                ...catalog.members.map((m) =>
                  actorOption('member', m.user_id, m.display_name || m.username, `member:${m.user_id}`, { group: t('create.members') })),
                ...catalog.employees
                  .filter((e) => !e.archived_at)
                  .map((e) => actorOption('employee', e.id, e.name, `employee:${e.id}`, { group: t('create.agents') })),
              ]}
            />
          </Row>
        )}

        {draft.condition === 'run_end' && (
          <Row label={t('create.whose_run')}>
            <ActorField
              ariaLabel={t('create.whose_run')}
              value={draft.runEmployeeId}
              onChange={(v) => set({ runEmployeeId: v })}
              options={[
                { value: '', label: t('create.any_agent'), empty: true },
                ...catalog.employees.filter((e) => !e.archived_at).map((e) => actorOption('employee', e.id, e.name, e.id)),
              ]}
            />
          </Row>
        )}

        {draft.condition === 'custom' && (
          <fieldset className="grid max-h-40 grid-cols-2 gap-1 overflow-y-auto rounded-lg border border-[var(--border-default)] p-2 text-12">
            <legend className="px-1 text-[var(--text-secondary)]">
              {t('create.events_selected', { count: draft.events.length })}
            </legend>
            {EVENT_TYPES.map((ev) => (
              <label
                key={ev}
                className="flex cursor-pointer items-center gap-1.5 rounded px-1 py-0.5 hover:bg-[var(--surface-hover)]"
                title={eventLabel(t, ev)}
              >
                <input
                  type="checkbox"
                  checked={draft.events.includes(ev)}
                  onChange={(e) =>
                    set({
                      events: e.target.checked
                        ? [...draft.events, ev]
                        : draft.events.filter((x) => x !== ev),
                    })
                  }
                />
                <span className="truncate">{eventLabel(t, ev)}</span>
              </label>
            ))}
          </fieldset>
        )}

        <Row label={t('create.wake')}>
          <ActorField
            ariaLabel={t('create.wake')}
            placeholder={t('create.choose_agent')}
            value={draft.employeeId}
            onChange={(v) => set({ employeeId: v })}
            options={employees.map((e) => actorOption('employee', e.id, e.name, e.id))}
          />
        </Row>

        {wakesAssigneeOnComments(draft, defaultEmployeeId) && (
          <p className="rounded-lg bg-[var(--surface-hover)] px-2.5 py-2 text-12 text-[var(--text-secondary)]">
            {t('create.assignee_comment_hint', { name: agentName })}
          </p>
        )}

        <Textarea
          aria-label={t('instruction_title')}
          rows={4}
          value={draft.instruction}
          placeholder={t('create.instruction_placeholder')}
          error={!!instructionError}
          onChange={(value) => { set({ instruction: value }); setInstructionError(''); }}
        />
        {instructionError && <p role="alert" className="text-12 text-[var(--error-fg)]">{instructionError}</p>}

        {isEventCondition(draft.condition) && (
          <>
            <Row label={t('create.trigger_count')}>
              <SelectField
                ariaLabel={t('create.trigger_count')}
                className="w-full"
                value={draft.mode}
                onValueChange={(v) => set({ mode: v as WakeupDraft['mode'] })}
                options={[
                  { value: 'once', label: t('once') },
                  { value: 'continuous', label: t('continuous') },
                ]}
              />
              {draft.mode === 'continuous' && (
                <SelectField
                  ariaLabel={t('create.max_fires')}
                  className="w-full"
                  value={String(draft.maxFires)}
                  onValueChange={(v) => set({ maxFires: Number(v) })}
                  options={MAX_FIRES.map((n) => ({ value: String(n), label: t('create.max_fires_times', { count: n }) }))}
                />
              )}
            </Row>
            <Row label={t('create.max_wait')}>
              <SelectField
                ariaLabel={t('create.max_wait')}
                className="w-full"
                value={String(draft.waitDays)}
                onValueChange={(v) => set({ waitDays: Number(v) })}
                options={WAIT_DAYS.map((n) => ({ value: String(n), label: t('create.wait_days', { count: n }) }))}
              />
            </Row>
            <Row label={t('create.on_timeout')}>
              <SelectField
                ariaLabel={t('create.on_timeout')}
                className="w-full"
                value={draft.onTimeout}
                onValueChange={(v) => set({ onTimeout: v as WakeupDraft['onTimeout'] })}
                options={[
                  { value: 'wake', label: t('create.timeout_wake', { agent: agentName }) },
                  { value: 'end', label: t('create.timeout_end') },
                ]}
              />
            </Row>
          </>
        )}

        <p className="text-12 text-[var(--text-tertiary)]">{t('create.on_behalf')}</p>
        {error && (
          <p className="text-13 text-[var(--error-fg)]" role="alert">
            {error}
          </p>
        )}
        <div className="flex items-center justify-end gap-2">
          <span className="mr-auto text-11 text-[var(--text-tertiary)]">
            {t('create.shortcut')}
          </span>
          <Button type="button" variant="secondary" onClick={onClose}>
            {t('create.cancel')}
          </Button>
          <Button type="submit" variant="primary" loading={busy} disabled={busy}>
            {t('create.submit')}
          </Button>
        </div>
      </form>
    </div>
  );
}

/** 任务侧栏「唤醒」标题旁的「+」：浮层从侧边弹出，表单每次打开都是空白。 */
export function WakeupCreate({
  issueId,
  defaultEmployeeId,
  onCreated,
}: {
  issueId: string;
  defaultEmployeeId?: string;
  onCreated?: () => void;
}) {
  const { t } = useTranslation('teamWakeups');
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <TeamTip text={t('create.open')}>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={t('create.open')}
            className="rounded p-1 text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)]"
          >
            <Plus size={14} />
          </button>
        </PopoverTrigger>
      </TeamTip>
      <PopoverContent
        side="left"
        align="start"
        collisionPadding={8}
        aria-label={t('create.title')}
        className="z-[10001] max-h-[var(--radix-popover-content-available-height)] w-[420px] max-w-[calc(100vw-32px)] overflow-y-auto p-4"
      >
        <WakeupCreateForm
          issueId={issueId}
          defaultEmployeeId={defaultEmployeeId}
          onCreated={onCreated}
          onClose={() => setOpen(false)}
        />
      </PopoverContent>
    </Popover>
  );
}

/** 失败时统一的 toast 文案：权限 / 冲突给明确提示。 */
export function wakeupErrorText(t: (k: string) => string, error: unknown, fallback: string): string {
  const err = decodeTeamError(error);
  if (err.status === 403) return t('permission_error');
  if (err.status === 409) return t('conflict_error');
  return err.message || fallback;
}

export function toastWakeupError(t: (k: string) => string, error: unknown, fallback: string): void {
  toast.error(wakeupErrorText(t, error, fallback));
}
