/**
 * Webhook 投递详情弹窗（照 Multica webhook-deliveries-section 的 DeliveryDetailDialog）和运行历史里的
 * payload 预览（照 webhook-payload-preview）。
 *
 * 弹窗：状态 + 事件 + 签名结果，下面两列元信息（收到时间、最近一次收到、收到几次、响应码、去重 Key、
 * Content-Type、重放自），失败原因，然后是原始请求体、保留的请求头、响应体三块代码（打开时才取单条详情，
 * 每块超过 4 KiB 只显示前面、「复制」拿全文），底部是「重放」和不能重放的原因。
 * 这个功能上线前收到的投递没有存请求内容，详情里只有元信息。
 */
import { useQuery } from '@tanstack/react-query';
import { Check, ChevronDown, ChevronRight, Copy, RotateCcw, Webhook } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { useTeamSpaceId } from '../nav';
import { teamQueryClient } from '../query/client';
import { autopilotDeliveryOptions } from '../query/pageQueries';
import { Modal } from '../workflows/parts';
import { canReplay, formatShortDateTime, type AutopilotDelivery, type AutopilotRun } from './autopilotData';

const TRUNCATE_AT = 4096;
const SIGNATURE_TONE: Record<string, string> = {
  valid: 'border-transparent bg-[var(--diff-add-bg)] text-[var(--diff-add-fg)]',
  invalid: 'border-transparent bg-[var(--error-bg)] text-[var(--error-fg)]',
};

function useCopy() {
  const { t } = useTranslation('teamAutopilots');
  const [copied, setCopied] = useState(false);
  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      toast.success(t('delivery.copied'));
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error(t('delivery.copyFailed'));
    }
  };
  return { copied, copy };
}

function CopyButton({ value }: { value: string }) {
  const { t } = useTranslation('teamAutopilots');
  const { copied, copy } = useCopy();
  return (
    <button type="button" onClick={(e) => {
      e.stopPropagation();
      void copy(value);
    }} className="flex items-center gap-1 rounded px-2 py-0.5 hover:bg-[var(--surface-hover)]">
      {copied ? <Check size={12} className="text-[var(--diff-add-fg)]" /> : <Copy size={12} />}
      {copied ? t('delivery.copiedShort') : t('delivery.copy')}
    </button>
  );
}

/** 一块代码：标题 + 复制；超过 4 KiB 只显示前面，复制拿全文 */
function CodeBlock({ label, value }: { label: string; value: string }) {
  const { t } = useTranslation('teamAutopilots');
  const truncated = value.length > TRUNCATE_AT;
  return (
    <section aria-label={label} className="min-w-0 rounded-md border border-[var(--border-default)]">
      <div className="flex items-center justify-between border-b border-[var(--border-default)] px-3 py-1.5 text-11">
        <span className="font-medium text-muted-foreground">{label}</span>
        <CopyButton value={value} />
      </div>
      <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all bg-[var(--surface-hover)] px-3 py-2 font-mono text-12 leading-relaxed">
        {truncated ? value.slice(0, TRUNCATE_AT) : value}
        {truncated && <span className="block pt-2 text-muted-foreground">{t('delivery.truncated')}</span>}
      </pre>
    </section>
  );
}

function Meta({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex min-w-0 flex-col">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className={cn('truncate', mono && 'font-mono')} title={value}>{value}</dd>
    </div>
  );
}

export function DeliveryDetailDialog({ delivery, onOpenChange, canWrite, active, onReplay }: {
  delivery: AutopilotRun | null;
  onOpenChange: (open: boolean) => void;
  canWrite: boolean;
  /** 自动化在启用状态才能重放 */
  active: boolean;
  onReplay: (d: AutopilotRun) => Promise<boolean>;
}) {
  const { t, i18n } = useTranslation('teamAutopilots');
  const spaceId = useTeamSpaceId();
  const detail = useQuery(autopilotDeliveryOptions(spaceId, delivery?.autopilot_id ?? '', delivery?.id ?? ''), teamQueryClient).data ?? null;
  const [replaying, setReplaying] = useState(false);
  if (!delivery) return null;
  const full: AutopilotRun & Partial<AutopilotDelivery> = detail ?? delivery;
  const contentType = (full.trigger_payload as { request?: { contentType?: string } } | null)?.request?.contentType;
  const headers = full.selected_headers && Object.keys(full.selected_headers).length > 0 ? full.selected_headers : null;
  const blocked = full.status === 'rejected' ? 'rejected' : !canReplay(full) ? 'queued' : null;
  const replay = async () => {
    setReplaying(true);
    if (await onReplay(full)) onOpenChange(false);
    setReplaying(false);
  };
  return (
    <Modal open onOpenChange={onOpenChange} width={640} title={(
      <span className="flex items-center gap-2"><Webhook size={15} className="text-muted-foreground" />{t('delivery.title')}</span>
    )}>
      <div className="flex min-w-0 flex-col gap-4 text-12">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-13 font-medium">{t(`runStatus.${full.status}`)}</span>
          <code className="rounded bg-[var(--surface-hover)] px-2 py-0.5 font-mono">{full.event || 'webhook.received'}</code>
          {full.signature_status && (
            <span data-signature={full.signature_status}
              className={cn('rounded-full border border-[var(--border-default)] px-2 py-0.5 text-11', SIGNATURE_TONE[full.signature_status])}>
              {t(`delivery.signature.${full.signature_status}`, { defaultValue: full.signature_status })}
            </span>
          )}
        </div>
        <dl className="grid grid-cols-2 gap-x-4 gap-y-2">
          <Meta label={t('delivery.receivedAt')} value={formatShortDateTime(full.triggered_at, i18n.language)} />
          <Meta label={t('delivery.lastReceivedAt')}
            value={formatShortDateTime(full.last_received_at ?? full.triggered_at, i18n.language)} />
          <Meta label={t('delivery.attemptCount')} value={String(full.attempt_count ?? 1)} />
          <Meta label={t('delivery.responseStatus')} value={full.response_status != null ? String(full.response_status) : '—'} />
          <Meta label={t('delivery.dedupeKey')} value={full.dedupe_key ?? '—'} mono />
          {contentType && <Meta label="Content-Type" value={contentType} mono />}
          {full.replayed_from && <Meta label={t('delivery.replayedFrom')} value={full.replayed_from} mono />}
        </dl>
        {detail?.payload_condition_failure && <div className="flex min-w-0 flex-col gap-2">
          <CodeBlock label={t('delivery.payloadCondition')} value={JSON.stringify(detail.payload_condition_failure.condition, null, 2)} />
          <CodeBlock label={t('delivery.payloadActual')} value={detail.payload_condition_failure.missing
            ? t('delivery.payloadMissing')
            : [...detail.payload_condition_failure.actual_values,
                ...(detail.payload_condition_failure.truncated ? ['…'] : [])].join('\n') || '—'} />
        </div>}
        {full.failure_reason && !detail?.payload_condition_failure && (
          <div className="rounded-md border border-[var(--error-fg)] bg-[var(--error-bg)] px-3 py-2 text-[var(--error-fg)]">
            <div className="font-medium">{t('delivery.error')}</div>
            <div className="mt-0.5 break-all font-mono">{full.failure_reason}</div>
          </div>
        )}
        {!detail ? <div className="flex justify-center py-4"><Spinner size={16} /></div> : (
          <div className="flex min-w-0 flex-col gap-3">
            {detail.raw_body && <CodeBlock label={t('delivery.rawBody')} value={detail.raw_body} />}
            {headers && <CodeBlock label={t('delivery.headers')} value={JSON.stringify(headers, null, 2)} />}
            {detail.response_body && <CodeBlock label={t('delivery.responseBody')} value={detail.response_body} />}
            {!detail.raw_body && <p className="text-muted-foreground">{t('delivery.noBody')}</p>}
          </div>
        )}
        {canWrite && (
          <div className="flex items-center justify-between gap-3">
            <span className="text-muted-foreground">{blocked ? t(`delivery.replayBlocked.${blocked}`) : ''}</span>
            <Button size="sm" variant="secondary" disabled={Boolean(blocked) || !active || replaying} onClick={() => void replay()}>
              <Spinner icon={RotateCcw} size={13} spinning={replaying} />{t('detail.replay')}
            </Button>
          </div>
        )}
      </div>
    </Modal>
  );
}

/** 运行历史展开行里的 Webhook 事件预览：默认收起，展开是 eventPayload 的 JSON（不是信封就整个显示） */
export function WebhookPayloadPreview({ payload }: { payload: unknown }) {
  const { t } = useTranslation('teamAutopilots');
  const [open, setOpen] = useState(false);
  const { event, receivedAt, contentType, json } = useMemo(() => {
    const obj = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : null;
    const req = (obj?.request ?? null) as { receivedAt?: string; contentType?: string } | null;
    const inner = obj && 'eventPayload' in obj ? obj.eventPayload : payload;
    return {
      event: typeof obj?.event === 'string' ? obj.event : null,
      receivedAt: req?.receivedAt ?? null,
      contentType: req?.contentType ?? null,
      json: JSON.stringify(inner, null, 2) ?? '',
    };
  }, [payload]);
  const truncated = json.length > TRUNCATE_AT;
  return (
    <div className="mt-2 rounded-md border border-[var(--border-default)]" onClick={(e) => e.stopPropagation()}>
      <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-12 hover:bg-[var(--surface-hover)]">
        <Webhook size={13} className="shrink-0 text-muted-foreground" />
        <span className="font-medium">{t('delivery.payload')}</span>
        <code className="truncate font-mono text-muted-foreground">{event ?? 'webhook.received'}</code>
        {receivedAt && <span className="ml-auto shrink-0 text-muted-foreground">{receivedAt}</span>}
        {open ? <ChevronDown size={13} className="shrink-0" /> : <ChevronRight size={13} className={cn('shrink-0', !receivedAt && 'ml-auto')} />}
      </button>
      {open && (
        <div className="border-t border-[var(--border-default)]">
          <div className="flex items-center justify-between px-3 py-1.5 text-11 text-muted-foreground">
            <span>{contentType ? `Content-Type: ${contentType}` : 'Payload'}</span>
            <CopyButton value={json} />
          </div>
          <pre className="max-h-64 overflow-auto bg-[var(--surface-hover)] px-3 py-2 font-mono text-12 leading-relaxed">
            {truncated ? json.slice(0, TRUNCATE_AT) : json}
            {truncated && <span className="block pt-2 text-muted-foreground">{t('delivery.truncated')}</span>}
          </pre>
        </div>
      )}
    </div>
  );
}
