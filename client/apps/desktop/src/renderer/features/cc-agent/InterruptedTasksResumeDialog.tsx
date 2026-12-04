// Modified by the Kwork project.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { VendorIcon, agentKindToVendor } from '@/components/sidebar/VendorIcon';
import { useAppShellCover } from '@/contexts/AppShellCoverContext';
import { useAuth } from '@/contexts/AuthContext';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { useLoginHandoff } from '@/contexts/LoginHandoffContext';
import { createLogger } from '@/lib/logger';
import { makerChatStore } from '@/lib/makerChatStore';
import { toast } from '@/lib/toast';
import {
  CONTINUE_AFTER_APP_EXIT_PROMPT,
  type InterruptedResumeCandidate,
} from '../../../shared/interruptedTurn';
import { formatSidebarTime } from './lib/formatSidebarTime';
import { getSessionDisplayTitle } from './lib/sessionDisplayTitle';
import { buildSessionSourceLabelMap } from './lib/sessionSourceLabel';

const log = createLogger('interrupted-tasks-resume');
const handledOwners = new Set<string | null>();

function SelectAllCheckbox({ total, selected, onChange }: {
  total: number;
  selected: number;
  onChange: (checked: boolean) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = selected > 0 && selected < total;
  }, [selected, total]);
  return (
    <input
      ref={ref}
      type="checkbox"
      checked={selected === total}
      onChange={(event) => onChange(event.target.checked)}
      className="size-3.5 shrink-0 cursor-pointer accent-[var(--confirm-btn-primary-bg)]"
    />
  );
}

function RecoveryDialog({ ownerId, ready }: { ownerId: string | null; ready: boolean }) {
  const { t } = useTranslation();
  const [tasks, setTasks] = useState<InterruptedResumeCandidate[]>([]);
  const [excluded, setExcluded] = useState<Set<string>>(() => new Set());
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);

  useEffect(() => {
    if (!ready || handledOwners.has(ownerId)) return;
    let active = true;
    const owner = getDataOwnerGeneration();
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const load = async (attempt: number) => {
      try {
        const rows = await window.electronAPI.maker.interruptedResumeCandidates();
        if (!active || !isDataOwnerGenerationCurrent(owner) || handledOwners.has(ownerId)) return;
        if (rows.length === 0) handledOwners.add(ownerId);
        setTasks(rows);
      } catch (error) {
        if (!active || !isDataOwnerGenerationCurrent(owner)) return;
        if (attempt < 5) {
          retryTimer = setTimeout(() => { void load(attempt + 1); }, attempt * 2_000);
        } else log.warn('could not read interrupted tasks', error);
      }
    };
    void load(1);
    return () => {
      active = false;
      if (retryTimer !== undefined) clearTimeout(retryTimer);
    };
  }, [ownerId, ready]);

  const labels = useMemo(
    () => buildSessionSourceLabelMap(tasks.map(({ session }) => session), []),
    [tasks],
  );
  const selected = tasks.filter(({ session }) => !excluded.has(session.id));

  const close = () => {
    handledOwners.add(ownerId);
    setTasks([]);
  };

  const continueSelected = async () => {
    if (submittingRef.current || selected.length === 0) return;
    const owner = getDataOwnerGeneration();
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const latest = await window.electronAPI.maker.interruptedResumeCandidates();
      if (!isDataOwnerGenerationCurrent(owner)) return;
      const stillInterrupted = new Map(latest.map(({ session, startedAt }) => [session.id, startedAt]));
      const results = await Promise.allSettled(
        selected
          .filter(({ session, startedAt }) => stillInterrupted.get(session.id) === startedAt)
          .map(({ session, startedAt }) => makerChatStore.sendUiTrigger(
            session.id, CONTINUE_AFTER_APP_EXIT_PROMPT, startedAt,
          )),
      );
      if (!isDataOwnerGenerationCurrent(owner)) return;
      const failed = results.filter((result) => result.status === 'rejected').length;
      if (failed) toast.error(t('chat.interruptedResumeDialog.continueFailed', { count: failed }));
      close();
    } catch (error) {
      if (isDataOwnerGenerationCurrent(owner)) {
        log.warn('could not recheck interrupted tasks', error);
        toast.error(t('chat.interruptedResumeDialog.continueFailed', { count: selected.length }));
      }
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  if (tasks.length === 0) return null;
  return (
    <ConfirmDialog
      autoFocusConfirm
      open={ready}
      onOpenChange={(open) => { if (!open && !submittingRef.current) close(); }}
      loading={submitting}
      maxWidth={460}
      title={t('chat.interruptedResumeDialog.title')}
      description={t('chat.interruptedResumeDialog.description', { count: tasks.length })}
      content={(
        <fieldset disabled={submitting}>
          <div className="flex flex-wrap items-center justify-between gap-x-2 px-2 pb-2 text-13">
            <label className="flex cursor-pointer items-center gap-2.5 font-medium text-[var(--confirm-title)]">
              <SelectAllCheckbox
                total={tasks.length}
                selected={selected.length}
                onChange={(checked) => setExcluded(new Set(checked ? [] : tasks.map(({ session }) => session.id)))}
              />
              {t('chat.interruptedResumeDialog.selectAll')}
            </label>
            <span className="text-12 text-[var(--confirm-desc)]">
              {t('chat.interruptedResumeDialog.selectedCount', { selected: selected.length, total: tasks.length })}
            </span>
          </div>
          <ul className="border-y border-[var(--border-default)] py-1">
            {tasks.map(({ session, interruptedAt, activity }) => {
              const title = getSessionDisplayTitle(session, t('ccAgent.common.unnamedSession'));
              const recent = Date.now() - interruptedAt < 60_000
                ? t('chat.interruptedResumeDialog.interruptedJustNow')
                : t('chat.interruptedResumeDialog.interruptedAgo', {
                    time: formatSidebarTime(new Date(interruptedAt).toISOString(), t),
                  });
              const source = labels.get(session.id);
              const detail = [source, activity, recent].filter(Boolean).join(' · ');
              const completeDetail = [source ? session.workingDir : null, activity, recent].filter(Boolean).join(' · ');
              const checked = !excluded.has(session.id);
              return (
                <li key={session.id}>
                  <label className="flex cursor-pointer items-center gap-2.5 rounded-lg p-2 hover:bg-[var(--surface-hover)]">
                    <input
                      type="checkbox"
                      checked={checked}
                      aria-label={title}
                      onChange={(event) => {
                        const nextChecked = event.target.checked;
                        setExcluded((current) => {
                          const next = new Set(current);
                          if (nextChecked) next.delete(session.id);
                          else next.add(session.id);
                          return next;
                        });
                      }}
                      className="size-3.5 shrink-0 cursor-pointer accent-[var(--confirm-btn-primary-bg)]"
                    />
                    <VendorIcon vendor={agentKindToVendor(session.agentKind)} size={14} />
                    <span className={checked ? 'min-w-0 flex-1' : 'min-w-0 flex-1 opacity-50'}>
                      <span className="block truncate text-13 text-[var(--confirm-title)]" title={title}>{title}</span>
                      <span className="block truncate text-12 text-[var(--confirm-desc)]" title={completeDetail}>{detail}</span>
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
        </fieldset>
      )}
      confirmText={selected.length
        ? t('chat.interruptedResumeDialog.continueSelected', { count: selected.length })
        : t('chat.interruptedBanner.continueAction')}
      cancelText={t('chat.interruptedResumeDialog.later')}
      confirmDisabled={selected.length === 0}
      onConfirm={() => { void continueSelected(); }}
    />
  );
}

export function InterruptedTasksResumeDialog({ suspended = false }: { suspended?: boolean }) {
  const { dataOwnerId } = useAuth();
  const { coverHeld, localDbGateStatus } = useAppShellCover();
  const { brandStageMounted } = useLoginHandoff();
  const ready = !suspended && !coverHeld && !brandStageMounted && localDbGateStatus === 'ready';
  return <RecoveryDialog key={dataOwnerId} ownerId={dataOwnerId} ready={ready} />;
}
