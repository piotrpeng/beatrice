import { useMutation, useQuery } from '@tanstack/react-query';
import { ChevronRight, Clock } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { decodeTeamError } from '../api';
import { chatDetailKeys } from '../query/chatKeys';
import { teamQueryClient } from '../query/client';
import { chatApi, type ChatWakeup } from './model';

const ACTIVE_RUNS = new Set(['queued', 'deferred', 'dispatched', 'running', 'waiting_local_directory']);

export function ChatWakeupsPanel({ chatId, archived }: { chatId: string; archived: boolean }) {
  const { t, i18n } = useTranslation('teamChat');
  const [expanded, setExpanded] = useState(false);
  const queryKey = chatDetailKeys.wakeups(chatId);
  const { data } = useQuery({
    queryKey,
    queryFn: () => chatApi.wakeups(chatId),
  }, teamQueryClient);
  const action = useMutation({
    mutationFn: ({ row, retry }: { row: ChatWakeup; retry: boolean }) =>
      retry ? chatApi.retryWakeup(chatId, row.id) : chatApi.cancelWakeup(chatId, row.id),
    onSuccess: () => teamQueryClient.invalidateQueries({ queryKey }),
  }, teamQueryClient);
  if (!Array.isArray(data) || !data.length) return null;
  const active = data.filter((row) => row.status === 'active');
  const rows = [...active, ...data.filter((row) => row.status !== 'active')];
  return (
    <section className="mb-2 rounded-md border border-[var(--border-default)] text-xs">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
      >
        <Clock size={14} />
        <span className="flex-1">{t('wakeups.heading', { count: active.length })}</span>
        <ChevronRight size={14} className={expanded ? 'rotate-90' : ''} />
      </button>
      {expanded && (
        <div className="max-h-44 overflow-auto border-t border-[var(--border-default)] px-3">
          {rows.map((row) => {
            const retry = row.last_run_status === 'failed' && ['fired', 'expired', 'active'].includes(row.status);
            const awaiting = row.last_run_status && ACTIVE_RUNS.has(row.last_run_status);
            const status = retry ? 'reportFailed' : awaiting ? 'reportPending' : row.status;
            const until = row.kind === 'time' ? row.next_eval_at : row.expires_at;
            return (
              <div className="flex items-center gap-2 border-b border-[var(--border-default)] py-2 last:border-b-0" key={row.id}>
                <div className="min-w-0 flex-1">
                  <p title={row.title} className="truncate text-[var(--text-primary)]">{row.title}</p>
                  <p className="text-[var(--text-secondary)]">
                    {t(`wakeups.${status}`)}
                    {row.status === 'active' && <> · <time dateTime={until}>{new Date(until).toLocaleString(i18n.resolvedLanguage, {
                      month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
                    })}</time></>}
                  </p>
                </div>
                {!archived && (row.status === 'active' || retry) && (
                  <div className="flex shrink-0 flex-wrap justify-end gap-2">
                    {retry && (
                      <button type="button" className="hover:underline" disabled={action.isPending}
                        onClick={() => action.mutate({ row, retry: true })}>{t('wakeups.retry')}</button>
                    )}
                    {row.status === 'active' && (
                      <button type="button" className="hover:underline" disabled={action.isPending}
                        onClick={() => action.mutate({ row, retry: false })}>{t('wakeups.cancel')}</button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
          {action.error && <p role="alert" className="py-2 text-[var(--error-fg)]">{decodeTeamError(action.error).message}</p>}
        </div>
      )}
    </section>
  );
}
