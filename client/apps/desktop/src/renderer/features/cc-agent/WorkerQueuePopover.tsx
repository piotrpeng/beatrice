import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Edit3, ListOrdered, Trash2, Zap } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { orcaWorkflowsFor } from '@/lib/makerTransport';

type QueueMessage = {
  queuedMessageId: string;
  position: number;
  source: string;
  content: string;
  consuming: boolean;
  steering: boolean;
};

export function WorkerQueuePopover({
  leadSessionId,
  workerRef,
  onChanged,
}: {
  leadSessionId: string;
  workerRef?: string;
  onChanged?: () => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState<QueueMessage[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);

  // 切换 Worker 后晚到的旧响应不能覆盖新列表:只认最后一次请求。
  const requestSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = ++requestSeq.current;
    const result = await orcaWorkflowsFor(leadSessionId).listWorkerQueuedMessages({
      leadSessionId,
      ...(workerRef ? { workerRef } : {}),
    }) as { ok?: boolean; messages?: QueueMessage[]; message?: string };
    if (seq !== requestSeq.current) return;
    if (!result?.ok) throw new Error(result?.message ?? '读取排队消息失败');
    setMessages(result.messages ?? []);
  }, [leadSessionId, workerRef]);
  const reload = useCallback(() => {
    void load().catch((error) => toast.error(error instanceof Error ? error.message : String(error)));
  }, [load]);

  useEffect(() => {
    setMessages([]);
    setEditing(null);
  }, [leadSessionId, workerRef]);

  useEffect(() => {
    if (open) reload();
  }, [reload, open]);

  const run = useCallback(async (action: () => Promise<unknown>) => {
    if (busy) return false;
    setBusy(true);
    try {
      const result = await action() as { ok?: boolean; message?: string };
      if (result && result.ok === false) throw new Error(result.message ?? '排队消息操作失败');
      await load();
      onChanged?.();
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setBusy(false);
    }
  }, [busy, load, onChanged]);

  const saveEdit = (id: string) => {
    const item = messages.find((message) => message.queuedMessageId === id);
    if (!workerRef || !item || item.source !== 'lead' || item.consuming || item.steering) return;
    void run(() => orcaWorkflowsFor(leadSessionId).updateWorkerQueuedMessage({
      leadSessionId,
      workerRef,
      queuedMessageId: id,
      message: draft,
    })).then((saved) => { if (saved) setEditing(null); });
  };

  return (
    <div className="relative">
      <button
        type="button"
        aria-label={t('orca.queue.title')}
        title={t('orca.queue.title', { defaultValue: '排队消息' })}
        className="inline-flex h-6 w-6 items-center justify-center rounded text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
        onClick={() => setOpen((value) => !value)}
      >
        <ListOrdered size={14} />
      </button>
      {open && (
        <div className="absolute right-0 top-7 z-50 w-[min(420px,calc(100vw-32px))] rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-2 shadow-[var(--shadow-menu)]">
          <div className="mb-1 flex items-center justify-between px-2 py-1 text-12 font-medium text-[var(--text-primary)]">
            <span>{t('orca.queue.title', { defaultValue: '排队消息' })}</span>
            <button type="button" className="text-11 text-[var(--text-tertiary)]" onClick={reload}>
              {t('common.refresh')}
            </button>
          </div>
          {messages.length === 0 ? (
            <div className="px-2 py-5 text-center text-12 text-[var(--text-tertiary)]">
              {t('orca.queue.empty')}
            </div>
          ) : (
            <div className="max-h-[320px] space-y-1 overflow-y-auto">
              {messages.map((item) => {
                const canEdit = item.source === 'lead' && !item.consuming && !item.steering && !!workerRef;
                return (
                  <div key={item.queuedMessageId} className="rounded-lg border border-[var(--border-default)] p-2">
                    {editing === item.queuedMessageId && canEdit ? (
                      <textarea value={draft} onChange={(event) => setDraft(event.target.value)} className="min-h-16 w-full rounded border border-[var(--border-default)] bg-transparent p-1 text-12" />
                    ) : (
                      <div className="whitespace-pre-wrap break-words text-12 text-[var(--text-primary)]">{item.content}</div>
                    )}
                    <div className="mt-1 flex items-center justify-between gap-2 text-10 text-[var(--text-tertiary)]">
                      <span>#{item.position + 1} · {item.source}</span>
                      <span className="flex items-center gap-0.5">
                        {editing === item.queuedMessageId && canEdit ? (
                          <button type="button" disabled={busy || !draft.trim()} onClick={() => saveEdit(item.queuedMessageId)} className="rounded px-1.5 py-1 hover:bg-[var(--surface-hover)]">{t('common.save')}</button>
                        ) : canEdit ? (
                          <button type="button" disabled={busy} onClick={() => { setEditing(item.queuedMessageId); setDraft(item.content); }} aria-label={t('orca.queue.edit')}><Edit3 size={12} /></button>
                        ) : null}
                        {canEdit && (
                          <button type="button" disabled={busy} onClick={() => void run(() => orcaWorkflowsFor(leadSessionId).steerWorkerQueuedMessage({ leadSessionId, workerRef, queuedMessageId: item.queuedMessageId }))} aria-label={t('orca.queue.steer')}><Zap size={12} /></button>
                        )}
                        {canEdit && (
                          <button type="button" disabled={busy} onClick={() => void run(() => orcaWorkflowsFor(leadSessionId).cancelWorkerQueuedMessage({ leadSessionId, workerRef, queuedMessageId: item.queuedMessageId }))} aria-label={t('orca.queue.withdraw')}><Trash2 size={12} /></button>
                        )}
                        {canEdit && item.position > 0 && (
                          <button type="button" disabled={busy} onClick={() => void run(() => orcaWorkflowsFor(leadSessionId).moveWorkerQueuedMessage({ leadSessionId, workerRef, queuedMessageId: item.queuedMessageId, position: item.position - 1 }))} aria-label={t('orca.queue.moveUp')}><ArrowUp size={12} /></button>
                        )}
                        {canEdit && item.position < messages.length - 1 && (
                          <button type="button" disabled={busy} onClick={() => void run(() => orcaWorkflowsFor(leadSessionId).moveWorkerQueuedMessage({ leadSessionId, workerRef, queuedMessageId: item.queuedMessageId, position: item.position + 1 }))} aria-label={t('orca.queue.moveDown')}><ArrowDown size={12} /></button>
                        )}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
