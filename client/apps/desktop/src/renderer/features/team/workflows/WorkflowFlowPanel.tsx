import * as Dialog from '@radix-ui/react-dialog';
import { ChevronRight, X } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { cn } from '@/lib/utils';

import { ActorAvatar } from '../avatar/ActorAvatar';
import { HandoffForm, useHandlerName } from './ColumnHandoff';
import { NEVER_HANDS_OFF, stepHandlerActor, type TeamProjectLite, type Workflow } from './model';
import { StatusLabel } from './parts';
import type { WorkflowData } from './useWorkflowData';

/** 整条流程（照 Multica WorkflowFlowSheet）：右侧面板，每一列一行，交给谁；能交接的列点开就是交接表单。 */
export function WorkflowFlowPanel({
  open,
  onOpenChange,
  data,
  workflow,
  project,
  canEdit,
  canManageProject,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  data: WorkflowData;
  workflow: Workflow;
  project: TeamProjectLite;
  canEdit: boolean;
  canManageProject: boolean;
}) {
  const { t } = useTranslation('teamWorkflows');
  const handlerName = useHandlerName(data, project);
  const [expanded, setExpanded] = useState<string | null>(null);
  const usedBy = workflow.project_ids.length;
  const name = workflow.is_default ? t('defaultName') : workflow.name;

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-y-0 right-0 z-[10000] flex w-[440px] max-w-[calc(100vw-32px)] flex-col gap-4 overflow-y-auto p-5"
          style={WINDOW_NO_DRAG_STYLE}
        >
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <Dialog.Title className="text-base font-medium">{t('flow.title', { workflow: name })}</Dialog.Title>
              <Dialog.Description className="mt-1 text-13 text-muted-foreground">
                {usedBy > 1 ? t('flow.scopeShared', { count: usedBy }) : t('flow.scopeOwn')}
              </Dialog.Description>
            </div>
            <Dialog.Close aria-label={t('common.close')}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)]">
              <X aria-hidden size={15} />
            </Dialog.Close>
          </div>
          <ol className="flex flex-col gap-1.5">
            {workflow.steps.map((step) => {
              const key = step.status_key;
              const accepts = !NEVER_HANDS_OFF.includes(key);
              const label = handlerName(step);
              const actor = stepHandlerActor(step, project);
              const isOpen = expanded === key && accepts;
              return (
                <li key={key} data-flow-step={key}
                  className={cn('rounded-lg border border-[var(--border-default)]', isOpen && 'bg-[var(--surface-elevated)]')}>
                  <button type="button" disabled={!accepts} aria-expanded={isOpen}
                    onClick={() => setExpanded((cur) => (cur === key ? null : key))}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-13 disabled:cursor-default">
                    <span className="min-w-0 flex-1 font-medium"><StatusLabel statusKey={key} statusOf={data.statusOf} /></span>
                    {label ? (
                      <span className="flex min-w-0 items-center gap-1 text-12 text-muted-foreground">
                        {actor && <ActorAvatar name={data.actorName(actor.type, actor.id)} type={actor.type} id={actor.id} size="xs" />}
                        <span className="truncate">{label}</span>
                      </span>
                    ) : (
                      <span className="text-12 text-muted-foreground">{accepts ? t('handler.none') : t('flow.noHandoffHere')}</span>
                    )}
                    {accepts && (
                      <ChevronRight aria-hidden size={14}
                        className={cn('shrink-0 text-muted-foreground transition-transform', isOpen && 'rotate-90')} />
                    )}
                  </button>
                  {isOpen && (
                    <div className="border-t border-[var(--border-default)] px-3 py-3">
                      <HandoffForm data={data} workflow={workflow} statusKey={key} project={project} canEdit={canEdit}
                        canManageProject={canManageProject} />
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
