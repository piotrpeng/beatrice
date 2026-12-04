import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import type { Schedule } from '@cindy/maker-scheduler';
import type { SoloWebhookStatus } from '../../../../shared/soloWebhook';

const REFRESH_MS = 5_000;

export function SoloWebhookPanel({ schedule }: { schedule: Schedule }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<SoloWebhookStatus | null>();
  const [secret, setSecret] = useState<string>();
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<'rotate' | 'disconnect'>();
  const operation = useRef(0);
  const api = window.electronAPI.maker.schedule;

  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      const version = operation.current;
      try {
        const next = await api.getWebhookStatus(schedule.id);
        if (disposed || operation.current !== version) return;
        setStatus(next);
        setError(false);
        if (next === null) setSecret(undefined);
      } catch {
        if (!disposed && operation.current === version) setError(true);
      } finally {
        if (!disposed) timer = setTimeout(() => void refresh(), REFRESH_MS);
      }
    }
    if (!busy) void refresh();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [api, busy, schedule.id, schedule.updatedAt]);

  async function change(action: 'connect' | 'show' | 'rotate' | 'disconnect') {
    setConfirm(undefined);
    operation.current++;
    setBusy(true);
    setError(false);
    try {
      if (action === 'disconnect') {
        await api.disconnectWebhook(schedule.id);
        setStatus(null);
        setSecret(undefined);
      } else {
        const { secret: key, ...connection } = await api.connectWebhook(schedule.id, action === 'rotate');
        setStatus(connection);
        setSecret(key);
      }
    } catch (err) {
      setError(true);
      toast.error(err instanceof Error ? err.message : t('scheduler.webhook.connectionError'));
    } finally {
      setBusy(false);
    }
  }

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t('scheduler.webhook.copied'));
    } catch {
      toast.error(t('scheduler.webhook.copyError'));
    }
  };

  const source = schedule.webhookTrigger?.source ?? 'github';
  const latest = status?.deliveries[0];
  const latestLabel = error ? t('scheduler.webhook.connectionError')
    : status === undefined ? t('scheduler.webhook.loading')
    : status === null ? t('scheduler.webhook.disconnected')
    : schedule.status !== 'active' ? t('scheduler.webhook.paused')
    : latest ? t(`scheduler.webhook.states.${latest.state}`) : t('scheduler.webhook.waiting');

  const buttonClass = 'rounded-md bg-[var(--surface-hover)] px-2.5 py-1 text-xs disabled:opacity-50';
  return (
    <div className="mx-6 mt-4 min-w-0 rounded-lg border border-[var(--cmd-palette-border)] px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 text-[var(--text-secondary)]">
          {t(`scheduler.webhook.${source}`)} · {latestLabel}
        </div>
        <button type="button" className={buttonClass} aria-expanded={open} disabled={busy} onClick={() => {
          setOpen(!open);
          if (open) {
            setSecret(undefined);
            setConfirm(undefined);
          }
        }}>
          {t('scheduler.webhook.settings')}
        </button>
      </div>
      {open && (
        <div className="mt-3 flex min-w-0 flex-col gap-2">
          {status ? (
            <>
              <label className="grid min-w-0 gap-1">
                {t('scheduler.webhook.address')}
                <input readOnly className="min-w-0 rounded-md border border-[var(--cmd-palette-border)] bg-transparent px-2 py-1"
                  value={status.url} onFocus={event => event.target.select()} />
              </label>
              <div className="flex flex-wrap gap-2">
                <button type="button" className={buttonClass} onClick={() => void copy(status.url)}>
                  {t('scheduler.webhook.copyAddress')}
                </button>
                <button type="button" className={buttonClass} disabled={busy} onClick={() => void change('show')}>
                  {t('scheduler.webhook.showSecret')}
                </button>
                <button type="button" className={buttonClass} disabled={busy} onClick={() => setConfirm('rotate')}>
                  {t('scheduler.webhook.rotate')}
                </button>
                <button type="button" className={buttonClass} disabled={busy} onClick={() => setConfirm('disconnect')}>
                  {t('scheduler.webhook.disconnect')}
                </button>
              </div>
              {confirm && (
                <div className="flex flex-wrap items-center gap-2">
                  <span>{t(`scheduler.webhook.confirm.${confirm}`)}</span>
                  <button type="button" className={buttonClass} disabled={busy} onClick={() => void change(confirm)}>
                    {t('scheduler.webhook.confirmAction')}
                  </button>
                  <button type="button" className={buttonClass} onClick={() => setConfirm(undefined)}>
                    {t('scheduler.webhook.cancel')}
                  </button>
                </div>
              )}
              {secret && (
                <div className="flex min-w-0 flex-wrap items-end gap-2">
                  <label className="grid min-w-0 flex-1 gap-1">
                    {t('scheduler.webhook.secret')}
                    <input readOnly className="min-w-0 rounded-md border border-[var(--cmd-palette-border)] bg-transparent px-2 py-1"
                      value={secret} onFocus={event => event.target.select()} />
                  </label>
                  <button type="button" className={buttonClass} onClick={() => void copy(secret)}>
                    {t('scheduler.webhook.copySecret')}
                  </button>
                </div>
              )}
              {!latest && (
                <p className="break-words text-[var(--text-secondary)]">{t(`scheduler.webhook.guide.${source}`)}</p>
              )}
              {latest && (
                <details>
                  <summary className="cursor-pointer">{t('scheduler.webhook.deliveries')}</summary>
                  <ol className="mt-2 max-h-48 space-y-1 overflow-auto">
                    {status.deliveries.map(delivery => (
                      <li key={delivery.id} className="flex min-w-0 flex-wrap items-center gap-x-2">
                        <time dateTime={new Date(delivery.received_at).toISOString()}>
                          {new Date(delivery.received_at).toLocaleString()}
                        </time>
                        <span className="min-w-0 max-w-full truncate" title={delivery.event}>{delivery.event}</span>
                        <span>{t(`scheduler.webhook.states.${delivery.state}`)}</span>
                      </li>
                    ))}
                  </ol>
                </details>
              )}
            </>
          ) : status === null && !error ? (
            <button type="button" className={`${buttonClass} self-start`} disabled={busy} onClick={() => void change('connect')}>
              {t('scheduler.webhook.connect')}
            </button>
          ) : null}
        </div>
      )}
    </div>
  );
}
