/**
 * 会搬动任务的工作流变更确认（照 Multica workflow-mapping-dialog）：项目切换工作流，或保存去掉了在用状态的工作流。
 * 只给新工作流里没有的状态选目标，其余列为不变；这样移动不交接、不起运行。
 */
import { ArrowRight, Check } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';

import type { MappingPlan, TeamStatus } from './model';
import { useStatusLabel } from '../issues/pickers';
import { Modal, Picker, StatusLabel } from './parts';

export type MappingVariant = { kind: 'switch'; projectName: string; workflowName: string } | { kind: 'edit'; workflowName: string };

export function WorkflowMappingDialog({
  plan,
  variant,
  targetKeys,
  statusOf,
  pending,
  onCancel,
  onConfirm,
}: {
  /** null 时关闭 */
  plan: MappingPlan | null;
  variant: MappingVariant;
  /** 可选的目标状态（目标工作流的列，按看板顺序） */
  targetKeys: string[];
  statusOf: Map<string, TeamStatus>;
  pending: boolean;
  onCancel: () => void;
  onConfirm: (mapping: Record<string, string>) => void;
}) {
  const { t } = useTranslation('teamWorkflows');
  const [mapping, setMapping] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!plan) return;
    setMapping(Object.fromEntries(plan.required.map((r) => [
      r.status_key, targetKeys.includes(r.suggested_status_key) ? r.suggested_status_key : (targetKeys[0] ?? ''),
    ])));
  }, [plan, targetKeys]);

  const required = plan?.required ?? [];
  const unchanged = plan?.unchanged ?? [];
  const moving = required.reduce((n, r) => n + r.issue_count, 0);
  const staying = unchanged.reduce((n, r) => n + r.issue_count, 0);
  const complete = required.every((r) => !!mapping[r.status_key]);
  const label = useStatusLabel();
  const name = (key: string) => label(statusOf.get(key), key);

  return (
    <Modal
      open={plan !== null}
      onOpenChange={(open) => !open && !pending && onCancel()}
      width={560}
      title={variant.kind === 'switch'
        ? t('mapping.switchTitle', { project: variant.projectName, workflow: variant.workflowName })
        : t('mapping.editTitle', { workflow: variant.workflowName })}
      description={variant.kind === 'switch'
        ? t('mapping.switchDescription', { project: variant.projectName, workflow: variant.workflowName,
          count: plan?.total_issues ?? 0 })
        : t('mapping.editDescription')}
    >
      {required.length > 0 && (
        <div className="flex flex-col gap-2">
          <p className="text-12 font-medium text-muted-foreground">{t('mapping.needsMapping', { count: moving })}</p>
          {required.map((req) => (
            <div key={req.status_key} className="flex items-center gap-3">
              <div className="flex w-44 min-w-0 shrink-0 items-center gap-2 text-13">
                <StatusLabel statusKey={req.status_key} statusOf={statusOf} />
                <span className="shrink-0 text-12 text-muted-foreground">{t('mapping.issues', { count: req.issue_count })}</span>
              </div>
              <ArrowRight aria-hidden size={14} className="shrink-0 text-muted-foreground" />
              <Picker
                ariaLabel={name(req.status_key)}
                value={mapping[req.status_key] ?? ''}
                options={targetKeys.map((k) => ({ value: k, label: <StatusLabel statusKey={k} statusOf={statusOf} /> }))}
                onChange={(v) => setMapping((m) => ({ ...m, [req.status_key]: v }))}
              />
            </div>
          ))}
        </div>
      )}
      {(staying > 0 || required.length === 0) && (
        <div className="flex items-start gap-2 rounded-lg bg-[var(--surface-chip)] px-3 py-2.5 text-13">
          <Check aria-hidden size={14} className="mt-0.5 shrink-0" />
          <span>
            {staying > 0
              ? t('mapping.unchanged', { count: staying, statuses: unchanged.map((u) => name(u.status_key)).join(t('listSeparator')) })
              : t('mapping.nothingMoves')}
          </span>
        </div>
      )}
      <p className="text-12 text-muted-foreground">
        {variant.kind === 'switch' ? t('mapping.switchNote') : t('mapping.noHandoff')}
      </p>
      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={onCancel} disabled={pending}>{t('common.cancel')}</Button>
        <Button variant="primary" loading={pending} disabled={!complete || pending} onClick={() => onConfirm(mapping)}>
          {variant.kind === 'switch'
            ? (moving > 0 ? t('mapping.confirmCount', { count: moving }) : t('mapping.confirmPlain'))
            : t('mapping.confirmSaveCount', { count: moving })}
        </Button>
      </div>
    </Modal>
  );
}
