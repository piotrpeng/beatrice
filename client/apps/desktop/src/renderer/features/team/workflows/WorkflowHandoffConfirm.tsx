/**
 * 改状态会触发工作流交接时的确认窗（照 Multica handoff-confirm-dialog）：负责人从谁改成谁、上一位的运行还在跑
 * （默认勾选「停止」）、新处理人收到的说明。事实来自服务端预览；预览说不交接就直接按普通改状态确认。
 *
 *   <WorkflowHandoffConfirm spaceId={spaceId} issue={pendingMove?.issue ?? null} toStatus={pendingMove?.status ?? ''}
 *     onCancel={() => setPendingMove(null)}
 *     onConfirm={({ stopPreviousRuns }) => patchIssue({ status, stop_previous_assignee_runs: stopPreviousRuns })} />
 */
import { AlertTriangle, ArrowRight, ChevronDown, ChevronRight } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';

import { teamApi } from '../api';
import { useStatusLabel } from '../issues/pickers';
import { Modal, StatusLabel } from './parts';
import { useWorkflowData } from './useWorkflowData';
import { BriefBlock } from './WorkflowEditor';

export interface HandoffPreview {
  handoff: boolean;
  workflow_name?: string;
  from_status: string;
  to_status: string;
  handler_type?: string;
  handler_id?: string;
  previous_assignee_type: string | null;
  previous_assignee_id: string | null;
  previous_runs: { run_id: string; employee_id: string; status: string; started_at: string | null }[];
  brief?: string;
}

function useDuration() {
  const { t } = useTranslation('teamWorkflows');
  return (since: string | null) => {
    const minutes = since ? Math.floor((Date.now() - new Date(since).getTime()) / 60_000) : 0;
    if (minutes < 1) return t('confirm.underMinute');
    if (minutes < 60) return t('confirm.minutes', { count: minutes });
    return t('confirm.hours', { count: Math.floor(minutes / 60) });
  };
}

export function WorkflowHandoffConfirm({
  spaceId,
  issue,
  toStatus,
  onCancel,
  onConfirm,
}: {
  spaceId: string;
  /** null 时关闭 */
  issue: { id: string; identifier: string } | null;
  toStatus: string;
  onCancel: () => void;
  onConfirm: (options: { stopPreviousRuns: boolean }) => void;
}) {
  const { t } = useTranslation('teamWorkflows');
  const { statusOf, actorName } = useWorkflowData(spaceId);
  const statusLabel = useStatusLabel();
  // 系统状态按界面语言显示（接口建的工作流里状态名可能是英文原名）
  const toName = statusLabel(statusOf.get(toStatus), toStatus);
  const duration = useDuration();
  const [preview, setPreview] = useState<HandoffPreview | null>(null);
  const [failed, setFailed] = useState(false);
  const [stop, setStop] = useState(true);
  const [briefOpen, setBriefOpen] = useState(false);
  const issueId = issue?.id ?? '';

  useEffect(() => {
    setPreview(null);
    setFailed(false);
    setStop(true);
    setBriefOpen(false);
    if (!issueId) return;
    let live = true;
    teamApi
      .get<HandoffPreview>(`/team/v1/issues/${encodeURIComponent(issueId)}/workflow-handoff?status=${encodeURIComponent(toStatus)}`)
      .then((p) => {
        if (!live) return;
        if (!p.handoff) onConfirm({ stopPreviousRuns: false });  // 不交接：按普通改状态
        else setPreview(p);
      })
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
    // onConfirm 是调用方的闭包，只在目标变了时重新预览
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [issueId, toStatus]);

  if (!issue || (!preview && !failed)) {
    return issue ? (
      <Modal open onOpenChange={(open) => !open && onCancel()} title={t('confirm.title', { issue: issue.identifier,
        status: toName })}>
        <div className="flex justify-center py-6"><Spinner /></div>
      </Modal>
    ) : null;
  }

  const handlerName = preview?.handler_type ? actorName(preview.handler_type, preview.handler_id) : '';
  const prevName = actorName(preview?.previous_assignee_type, preview?.previous_assignee_id);
  const same = !!preview && preview.previous_assignee_id === preview.handler_id && preview.previous_assignee_type === preview.handler_type;
  const runs = preview?.previous_runs ?? [];
  const started = runs.some((r) => r.status === 'running' || r.status === 'dispatched');
  const oldest = runs.reduce<string | null>((o, r) => (!o || (r.started_at && r.started_at < o) ? r.started_at : o), null);
  const sentence = !preview ? '' : same
    ? t('confirm.sameHandlerRun', { to: handlerName })
    : t(preview.handler_type === 'member' ? 'confirm.reassign' : 'confirm.reassignRun',
      { from: prevName || t('confirm.unassigned'), to: handlerName });

  return (
    <Modal
      open
      width={560}
      onOpenChange={(open) => !open && onCancel()}
      title={t('confirm.title', { issue: issue.identifier, status: toName })}
      description={preview && (
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <StatusLabel statusKey={preview.from_status} statusOf={statusOf} />
          <ArrowRight aria-hidden size={12} />
          <StatusLabel statusKey={preview.to_status} statusOf={statusOf} />
          {preview.workflow_name && <span>· {preview.workflow_name}</span>}
        </span>
      )}
    >
      {failed ? (
        <p className="text-13 text-[var(--error-fg)]">{t('confirm.error')}</p>
      ) : (
        <div className="flex flex-col gap-4">
          <p className="text-13 leading-6">{sentence}</p>
          {runs.length > 0 && !same && (
            <div className="rounded-lg bg-[var(--warning-bg-soft)] px-3.5 py-3">
              <p className="flex items-center gap-2 text-13 font-medium">
                <AlertTriangle aria-hidden size={14} className="shrink-0 text-[var(--warning-fg)]" />
                {started ? t('confirm.runningTitle', { name: prevName, duration: duration(oldest) })
                  : t('confirm.queuedTitle', { name: prevName })}
              </p>
              <label className="mt-2 flex cursor-pointer items-center gap-2 text-13">
                <input type="checkbox" checked={stop} onChange={(e) => setStop(e.target.checked)} />
                {started ? t('confirm.stopLabel', { name: prevName }) : t('confirm.cancelQueuedLabel', { name: prevName })}
              </label>
              <p className="ml-6 mt-1 text-12 text-muted-foreground">
                {started ? t('confirm.stopHint') : t('confirm.queuedHint', { name: prevName })}
              </p>
            </div>
          )}
          {preview?.brief && (
            <div>
              <button type="button" aria-expanded={briefOpen} onClick={() => setBriefOpen((v) => !v)}
                className="flex items-center gap-1 text-12 font-medium hover:underline">
                {briefOpen ? <ChevronDown aria-hidden size={14} /> : <ChevronRight aria-hidden size={14} />}
                {t('confirm.briefToggle', { name: handlerName })}
              </button>
              {briefOpen && <div className="mt-2"><BriefBlock brief={preview.brief} /></div>}
            </div>
          )}
        </div>
      )}
      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={onCancel}>{t('common.cancel')}</Button>
        <Button variant="primary" disabled={failed}
          onClick={() => onConfirm({ stopPreviousRuns: stop && runs.length > 0 && !same })}>
          {t('confirm.confirm', { status: toName })}
        </Button>
      </div>
    </Modal>
  );
}
