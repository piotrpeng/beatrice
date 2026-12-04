/**
 * 自动化详情的「触发器」区（照 Multica trigger-row / webhook-url-field / webhook-event-filter-section）：
 * 时间表行显示人话（「每年 1 月 1 日 09:00 · 上海」）、小号 cron（✎ 编辑）、下次运行，可启停、删除；「添加 Webhook」先弹配置（事件过滤、
 * 签名密钥），保存后才生成 URL；Webhook 行显示遮挡的 URL（显示 / 复制 / 重新生成）、
 * 事件过滤、签名密钥。控制面只存 token 哈希，完整 URL 在创建 / 重新生成后、本次打开 Kwork 期间能看到。
 * 整条自动化暂停时触发器卡片整体置灰，开关旁写「自动化已暂停」（触发器自己的开关不变）。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { Clock, Copy, Eye, EyeOff, Pencil, Plus, RefreshCw, Trash2, Webhook } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Input } from '@/components/ui/input';
import { SelectField } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { TeamTip } from '../components/TeamTip';
import { teamApi } from '../api';
import { DialogHeader } from '../issues/DialogHeader';
import {
  autopilotErrorText,
  autopilotPath,
  CARD,
  formatDateTime,
  GROUP_TITLE,
  knownToken,
  localTimezone,
  rememberTokens,
  scheduleSummary,
  useControlPlaneUrl,
  WEBHOOK_PATH,
  type Autopilot,
  type AutopilotTrigger,
  type EventFilter,
  type PayloadCondition,
  type PayloadOperator,
} from './autopilotData';
import { ScheduleEditor, type ScheduleValue } from './ScheduleEditor';

const iconBtn = 'rounded p-1 text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-40';

export function WebhookUrlField({ trigger, canWrite, onRotate }: {
  trigger: AutopilotTrigger;
  canWrite: boolean;
  onRotate: () => void;
}) {
  const { t } = useTranslation('teamAutopilots');
  const base = useControlPlaneUrl();
  const [shown, setShown] = useState(false);
  const token = knownToken(trigger.id);
  const full = token ? `${base}${WEBHOOK_PATH}${token}` : '';
  const masked = `${base}${WEBHOOK_PATH}awt_••••${trigger.webhook_token_hint ?? ''}`;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(full);
      toast.success(t('webhook.copied'));
    } catch {
      toast.error(t('webhook.copyFailed'));
    }
  };
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 py-1">
        <button type="button" disabled={!token} onClick={() => setShown((v) => !v)} aria-label={t('webhook.url')}
          className="min-w-0 flex-1 truncate text-left font-mono text-12">
          {shown && token ? full : masked}
        </button>
        <button type="button" className={iconBtn} disabled={!token} onClick={() => setShown((v) => !v)}
          aria-label={shown ? t('webhook.hide') : t('webhook.show')}>
          {shown ? <EyeOff size={14} /> : <Eye size={14} />}
        </button>
        <button type="button" className={iconBtn} disabled={!token} onClick={() => void copy()} aria-label={t('webhook.copy')}>
          <Copy size={14} />
        </button>
        {canWrite && (
          <button type="button" className={iconBtn} onClick={onRotate} aria-label={t('webhook.rotate')}>
            <RefreshCw size={14} />
          </button>
        )}
      </div>
      {!token && <p className="text-11 text-muted-foreground">{t('webhook.onlyOnce')}</p>}
    </div>
  );
}

const payloadOperators: PayloadOperator[] = ['equals', 'not_equals', 'contains', 'in', 'exists'];
type ConditionRow = { path: string; op: PayloadOperator; input: string; ignoreCase: boolean };
type FilterRow = { event: string; actions: string; conditions: ConditionRow[] };
const blankFilter = (): FilterRow => ({ event: '', actions: '', conditions: [] });

const toRows = (v: EventFilter[]): FilterRow[] => v.map((f) => ({
  event: f.event, actions: (f.actions ?? []).join(', '),
  conditions: (f.conditions ?? []).map((c) => ({
    path: c.path, op: c.op, input: c.op === 'contains' ? String(c.value ?? '') : JSON.stringify(c.values ?? c.value) ?? '',
    ignoreCase: c.ignore_case ?? false,
  })),
}));

function parseCondition(c: ConditionRow): PayloadCondition | null {
  const path = c.path.trim();
  if (!path || !path.split('.').every((part) => part.trim())) return null;
  const base = { path, op: c.op, ...(c.ignoreCase ? { ignore_case: true } : {}) };
  if (c.op === 'exists') return base;
  if (!c.input.trim()) return null;
  if (c.op === 'contains') return { ...base, value: c.input };
  let value: unknown;
  try {
    value = JSON.parse(c.input);
  } catch {
    value = c.input;
  }
  const isScalar = (v: unknown): v is string | number | boolean =>
    typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));
  if (c.op === 'in') {
    return Array.isArray(value) && value.length > 0 && value.length <= 100 && value.every(isScalar) ? { ...base, values: value } : null;
  }
  return isScalar(value) ? { ...base, value } : null;
}

const invalidFilters = (rows: FilterRow[]) =>
  rows.some((r) => !r.event.trim() || r.conditions.some((c) => !parseCondition(c)));

const fromRows = (rows: FilterRow[]): EventFilter[] => rows.filter((r) => r.event.trim()).map((r) => {
  const actions = r.actions.split(',').map((a) => a.trim()).filter(Boolean);
  const conditions = r.conditions.map(parseCondition).filter((c): c is PayloadCondition => c !== null);
  return { event: r.event.trim(), ...(actions.length ? { actions } : {}), ...(conditions.length ? { conditions } : {}) };
});

/** 事件过滤的几行输入（详情里的 Webhook 卡片和「添加 Webhook」弹窗共用） */
function FilterRows({ rows, disabled, onChange }: { rows: FilterRow[]; disabled: boolean; onChange: (rows: FilterRow[]) => void }) {
  const { t } = useTranslation('teamAutopilots');
  return (
    <>
      {rows.map((r, i) => {
        const change = (patch: Partial<FilterRow>) => onChange(rows.map((x, j) => j === i ? { ...x, ...patch } : x));
        const changeCondition = (index: number, patch: Partial<ConditionRow>) =>
          change({ conditions: r.conditions.map((c, j) => index === j ? { ...c, ...patch } : c) });
        return (
          <div key={i} className="flex flex-col gap-1.5">
            <div className="flex items-center gap-2">
              <Input size="sm" className="min-w-0 flex-1" value={r.event} disabled={disabled} aria-label={t('webhook.filterEvent')}
                placeholder="workflow_run" onChange={(event) => change({ event })} />
              <Input size="sm" className="min-w-0 flex-1" value={r.actions} disabled={disabled} aria-label={t('webhook.filterActions')}
                placeholder="completed, failed" onChange={(actions) => change({ actions })} />
              {!disabled && (
                <button type="button" className={iconBtn} aria-label={t('webhook.removeFilter')}
                  onClick={() => onChange(rows.filter((_, j) => j !== i))}>
                  <Trash2 size={14} />
                </button>
              )}
            </div>
            {r.conditions.map((c, j) => (
              <div key={j} className="flex flex-wrap items-center gap-1.5 pl-3">
                <Input size="sm" className="min-w-32 flex-1" value={c.path} disabled={disabled} maxLength={256}
                  aria-label={t('webhook.conditionPath')} placeholder="object_attributes.target_branch"
                  onChange={(path) => changeCondition(j, { path })} />
                <SelectField
                  size="sm"
                  disabled={disabled}
                  ariaLabel={t('webhook.conditionOperator')}
                  value={c.op}
                  options={payloadOperators.map((op) => ({ value: op, label: t(`webhook.conditionOperators.${op}`) }))}
                  onValueChange={(op) => changeCondition(j, { op })}
                />
                {c.op !== 'exists' && (
                  <Input size="sm" className="min-w-20 flex-1" value={c.input} disabled={disabled}
                    aria-label={t('webhook.conditionValue')} placeholder={c.op === 'in' ? '["main", "dev"]' : 'main'}
                    error={!!c.input && !parseCondition(c)} onChange={(input) => changeCondition(j, { input })} />
                )}
                {c.op !== 'exists' && (
                  <label className="flex shrink-0 items-center gap-1 text-11">
                    <input type="checkbox" disabled={disabled} checked={c.ignoreCase}
                      onChange={(e) => changeCondition(j, { ignoreCase: e.currentTarget.checked })} />
                    {t('webhook.conditionIgnoreCase')}
                  </label>
                )}
                {!disabled && (
                  <button type="button" className={iconBtn} aria-label={t('webhook.removeCondition')}
                    onClick={() => change({ conditions: r.conditions.filter((_, n) => n !== j) })}>
                    <Trash2 size={12} />
                  </button>
                )}
              </div>
            ))}
            {!disabled && r.event.trim() && r.conditions.length < 20 && (
              <Button size="xs" variant="secondary" className="self-start" onClick={() =>
                change({ conditions: [...r.conditions, { path: '', op: 'equals', input: '', ignoreCase: false }] })}>
                <Plus size={12} className="mr-1" />{t('webhook.addCondition')}
              </Button>
            )}
          </div>
        );
      })}
    </>
  );
}

interface WebhookChanges {
  event_filters?: EventFilter[];
  signing_secret?: string;
  label?: string;
  enabled?: boolean;
}

function WebhookDialog({ onOpenChange, onSubmit, trigger }: {
  onOpenChange: (open: boolean) => void;
  onSubmit: (body: WebhookChanges) => Promise<boolean>;
  trigger?: AutopilotTrigger;
}) {
  const { t } = useTranslation('teamAutopilots');
  const [rows, setRows] = useState(() => toRows(trigger?.event_filters ?? []));
  const [label, setLabel] = useState(trigger?.label ?? '');
  const [enabled, setEnabled] = useState(trigger?.enabled ?? true);
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const secretBad = secret.length > 0 && secret.length < 16;
  const invalid = invalidFilters(rows);

  const submit = async () => {
    if (busy) return;
    setSubmitted(true);
    if (secretBad || invalid) return;
    const eventFilters = fromRows(rows);
    const change: WebhookChanges = {};
    if (!trigger || JSON.stringify(eventFilters) !== JSON.stringify(fromRows(toRows(trigger.event_filters)))) {
      change.event_filters = eventFilters;
    }
    if (trigger && label.trim() !== trigger.label) change.label = label.trim();
    if (trigger && enabled !== trigger.enabled) change.enabled = enabled;
    if (!trigger && secret) change.signing_secret = secret;

    if (trigger && !Object.keys(change).length) {
      onOpenChange(false);
      return;
    }
    setBusy(true);
    try {
      if (await onSubmit(change)) onOpenChange(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog.Root open onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content aria-describedby={undefined}
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-fit max-h-[calc(100vh-48px)] w-[560px] max-w-[calc(100vw-32px)] flex-col overflow-hidden"
          style={WINDOW_NO_DRAG_STYLE}>
          <DialogHeader title={t(trigger ? 'triggers.editWebhook' : 'triggers.addWebhook')} />
          <div className="flex min-h-0 flex-col gap-4 overflow-y-auto px-6 pb-2 pt-2">
            <div className="flex flex-col gap-1.5">
              <div className="text-12 font-medium text-muted-foreground">{t('webhook.filters')}</div>
              <p className="text-11 text-muted-foreground">{t('webhook.filtersHint')}</p>
              <FilterRows rows={rows} disabled={busy} onChange={setRows} />
              {submitted && invalid && (
                <p role="alert" className="text-12 text-[var(--error-fg)]">{t('webhook.invalidFilter')}</p>
              )}
              <Button size="xs" variant="secondary" className="self-start" disabled={busy}
                onClick={() => setRows((previous) => [...previous, blankFilter()])}>
                <Plus size={12} className="mr-1" />{t('webhook.addFilter')}
              </Button>
            </div>
            {trigger ? (
              <div className="flex flex-col gap-3">
                <Input size="sm" value={label} onChange={setLabel} maxLength={128} disabled={busy}
                  aria-label={t('webhook.triggerLabel')} placeholder={t('webhook.triggerLabel')} />
                <div className="flex items-center justify-between text-12">
                  {t('triggers.enabled')}
                  <Switch checked={enabled} onCheckedChange={setEnabled} disabled={busy} aria-label={t('triggers.enabled')} />
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-1.5">
                <div className="text-12 font-medium text-muted-foreground">{t('webhook.secret')}</div>
                <p className="text-11 text-muted-foreground">{t('webhook.secretOptional')}</p>
                <Input size="sm" secret value={secret} aria-label={t('webhook.secret')} error={secretBad} maxLength={256}
                  placeholder={t('webhook.secretPlaceholder')} onChange={setSecret} secretTipContentClassName="z-[10001]" />
              </div>
            )}
          </div>
          <div className="flex justify-end gap-2 px-6 pb-5 pt-3">
            <Button variant="secondary" size="md" onClick={() => onOpenChange(false)}>{t('common.cancel')}</Button>
            <Button variant="cta" size="md" loading={busy} disabled={secretBad} onClick={() => void submit()}>
              {t('common.save')}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function SigningSecret({ trigger, disabled, onSave }: {
  trigger: AutopilotTrigger;
  disabled: boolean;
  onSave: (secret: string) => Promise<boolean>;
}) {
  const { t } = useTranslation('teamAutopilots');
  const [draft, setDraft] = useState('');
  return (
    <div className="flex flex-col gap-1.5">
      <div className="text-12 font-medium text-muted-foreground">{t('webhook.secret')}</div>
      <p className="text-11 text-muted-foreground">
        {trigger.has_signing_secret ? t('webhook.secretSet', { hint: trigger.signing_secret_hint }) : t('webhook.secretNone')}
      </p>
      {!disabled && (
        <div className="flex items-center gap-2">
          <Input size="sm" secret className="min-w-0 flex-1" value={draft} aria-label={t('webhook.secret')}
            placeholder={t('webhook.secretPlaceholder')} onChange={setDraft} />
          <Button size="xs" variant="primary" disabled={draft.length < 16}
            onClick={() => void onSave(draft).then((ok) => ok && setDraft(''))}>{t('common.save')}</Button>
          {trigger.has_signing_secret && (
            <Button size="xs" variant="secondary" onClick={() => void onSave('')}>{t('webhook.secretClear')}</Button>
          )}
        </div>
      )}
    </div>
  );
}

function ScheduleDialog({ open, onOpenChange, spaceId, initial, onSubmit }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spaceId: string;
  initial: ScheduleValue;
  onSubmit: (value: ScheduleValue) => Promise<boolean>;
}) {
  const { t } = useTranslation('teamAutopilots');
  const [value, setValue] = useState(initial);
  const [busy, setBusy] = useState(false);
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content aria-describedby={undefined}
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-fit max-h-[calc(100vh-48px)] w-[480px] max-w-[calc(100vw-32px)] flex-col overflow-hidden"
          style={WINDOW_NO_DRAG_STYLE}>
          <DialogHeader title={t('triggers.scheduleDialog')} />
          <div className="min-h-0 overflow-y-auto px-6 pb-2 pt-2">
            <ScheduleEditor spaceId={spaceId} value={value} onChange={setValue} />
          </div>
          <div className="flex justify-end gap-2 px-6 pb-5 pt-3">
            <Button variant="secondary" size="md" onClick={() => onOpenChange(false)}>{t('common.cancel')}</Button>
            <Button variant="cta" size="md" loading={busy} disabled={!value.cron.trim()} onClick={() => {
              setBusy(true);
              void onSubmit(value).then((ok) => ok && onOpenChange(false)).finally(() => setBusy(false));
            }}>{t('common.save')}</Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function TriggersSection({ autopilot, spaceId, onChanged }: {
  autopilot: Autopilot;
  spaceId: string;
  onChanged: () => void;
}) {
  const { t, i18n } = useTranslation('teamAutopilots');
  const { confirm } = useConfirmDialog();
  const [scheduleFor, setScheduleFor] = useState<AutopilotTrigger | 'new' | null>(null);
  const [webhookFor, setWebhookFor] = useState<AutopilotTrigger | 'new' | null>(null);
  const canWrite = Boolean(autopilot.can_write) && autopilot.status !== 'archived';
  const paused = autopilot.status === 'paused';
  const base = `${autopilotPath(autopilot.id)}/triggers`;

  const act = async (fn: () => Promise<unknown>, success?: string) => {
    try {
      const out = await fn();
      if (out && typeof out === 'object' && 'webhook_token' in out) rememberTokens([out as AutopilotTrigger]);
      if (success) toast.success(success);
      onChanged();
      return true;
    } catch (error) {
      toast.error(autopilotErrorText(t, error));
      return false;
    }
  };

  const rotate = async (tr: AutopilotTrigger) => {
    if (!(await confirm({
      title: t('webhook.rotateTitle'), description: t('webhook.rotateDescription'),
      confirmText: t('webhook.rotateConfirm'), confirmVariant: 'destructive',
    }))) return;
    await act(() => teamApi.post(`${base}/${tr.id}/rotate-webhook-token`), t('webhook.rotated'));
  };
  const remove = async (tr: AutopilotTrigger) => {
    if (!(await confirm({
      title: t('triggers.deleteTitle'), description: t('triggers.deleteDescription'),
      confirmText: t('triggers.deleteConfirm'), confirmVariant: 'destructive',
    }))) return;
    await act(() => teamApi.del(`${base}/${tr.id}`), t('triggers.deleted'));
  };

  const editing = scheduleFor && scheduleFor !== 'new' ? scheduleFor : null;
  return (
    <section aria-label={t('detail.triggers')} className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <h2 className={cn('flex-1', GROUP_TITLE)}>{t('detail.triggers')}</h2>
        {canWrite && (
          <>
            <Button size="xs" variant="secondary" onClick={() => setScheduleFor('new')}>
              <Plus size={12} className="mr-1" />{t('triggers.addSchedule')}
            </Button>
            <Button size="xs" variant="secondary" onClick={() => setWebhookFor('new')}>
              <Plus size={12} className="mr-1" />{t('triggers.addWebhook')}
            </Button>
          </>
        )}
      </div>
      {autopilot.triggers.length === 0 && (
        <p className={cn(CARD, 'px-4 py-5 text-center text-13 text-muted-foreground')}>{t('triggers.empty')}</p>
      )}
      {autopilot.triggers.map((tr) => {
        const Icon = tr.kind === 'schedule' ? Clock : Webhook;
        return (
          <div key={tr.id} role="group" aria-label={t(`triggerKind.${tr.kind}`)}
            className={cn(CARD, 'flex gap-3 p-3', paused && 'opacity-60')}>
            <Icon size={15} className="mt-0.5 shrink-0 text-[var(--text-secondary)]" />
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <div className="flex items-center gap-2 text-13">
                <span className="min-w-0 flex-1 truncate font-medium">{tr.label || t(`triggerKind.${tr.kind}`)}</span>
                {paused
                  ? <span className="text-12 text-[var(--warning-fg)]">{t('triggers.autopilotPaused')}</span>
                  : !tr.enabled && <span className="text-12 text-muted-foreground">{t('triggers.disabled')}</span>}
                <Switch checked={tr.enabled} disabled={!canWrite} aria-label={t('triggers.enabled')}
                  onCheckedChange={(enabled: boolean) => void act(() => teamApi.patch(`${base}/${tr.id}`, { enabled }))} />
                {canWrite && tr.kind === 'webhook' && (
                  <TeamTip text={t('triggers.editWebhook')}>
                    <button type="button" className={iconBtn} aria-label={t('triggers.editWebhook')} onClick={() => setWebhookFor(tr)}>
                      <Pencil size={14} />
                    </button>
                  </TeamTip>
                )}
                {canWrite && (
                  <button type="button" className={iconBtn} aria-label={t('triggers.delete')} onClick={() => void remove(tr)}>
                    <Trash2 size={14} />
                  </button>
                )}
              </div>
              {tr.kind === 'schedule' && (
                <div className="-mt-1 flex flex-col gap-0.5 text-12 text-muted-foreground">
                  <span className="text-14 text-[var(--text-primary)]">{scheduleSummary(t, tr.cron_expression, tr.timezone)}</span>
                  {canWrite ? (
                    <TeamTip text={t('triggers.editSchedule')}>
                      <button type="button" aria-label={t('triggers.editSchedule')} onClick={() => setScheduleFor(tr)}
                        className="group flex w-fit items-center gap-1.5 font-mono text-12 tracking-normal hover:text-[var(--text-primary)]">
                        {tr.cron_expression}
                        <Pencil size={11} className="opacity-60 group-hover:opacity-100" />
                      </button>
                    </TeamTip>
                  ) : <span className="font-mono text-12 tracking-normal">{tr.cron_expression}</span>}
                  {tr.next_run_at && !paused && <span>{t('triggers.next', { date: formatDateTime(tr.next_run_at, i18n.language) })}</span>}
                </div>
              )}
              {tr.kind === 'webhook' && (
                <>
                  <WebhookUrlField trigger={tr} canWrite={canWrite} onRotate={() => void rotate(tr)} />
                  {(tr.event_filters?.length ?? 0) > 0 && (
                    <ul className="space-y-1 text-11 text-muted-foreground">
                      {tr.event_filters?.map((filter, index) => (
                        <li key={index} className="break-words">
                          <span className="font-medium">{filter.event}</span>
                          {filter.actions?.length ? ` · ${filter.actions.join(', ')}` : ''}
                          {filter.conditions?.map(({ path, op, value, values }, position) => (
                            <code key={position} className="ml-1.5 break-all">
                              {path} {t(`webhook.conditionOperators.${op}`)} {JSON.stringify(values ?? value)}
                            </code>
                          ))}
                        </li>
                      ))}
                    </ul>
                  )}
                  <SigningSecret trigger={tr} disabled={!canWrite}
                    onSave={(signing_secret) => act(() => teamApi.put(`${base}/${tr.id}/signing-secret`, { signing_secret }),
                      t('webhook.secretSaved'))} />
                </>
              )}
            </div>
          </div>
        );
      })}
      {scheduleFor && (
        <ScheduleDialog open onOpenChange={(open) => !open && setScheduleFor(null)} spaceId={spaceId}
          initial={{ cron: editing?.cron_expression ?? '0 9 * * *', timezone: editing?.timezone ?? localTimezone() }}
          onSubmit={(v) => act(() => (editing
            ? teamApi.patch(`${base}/${editing.id}`, { cron_expression: v.cron.trim(), timezone: v.timezone.trim() })
            : teamApi.post(base, { kind: 'schedule', cron_expression: v.cron.trim(), timezone: v.timezone.trim() })),
          t('triggers.saved'))} />
      )}
      {webhookFor && (
        <WebhookDialog onOpenChange={(open) => !open && setWebhookFor(null)}
          trigger={webhookFor === 'new' ? undefined : webhookFor}
          onSubmit={(body) => webhookFor === 'new'
            ? act(() => teamApi.post(base, { kind: 'webhook', ...body }), t('triggers.webhookAdded'))
            : act(() => teamApi.patch(`${base}/${webhookFor.id}`, body), t('triggers.saved'))}
        />
      )}
    </section>
  );
}
