/**
 * 任务详情属性栏「工作流」一行（照 Multica issue-flow-card）：任务跟随项目的工作流，点开是只读的流程卡，
 * 每一列交给谁、任务当前在哪一列。卡片里不改；能编辑这份工作流的人底部有「管理工作流…」，直接打开它的编辑器（照 Multica #9352），
 * 任务独立窗口里不出（那里只能看任务）。没有项目的任务不显示。
 *
 *   <IssueFlowCard spaceId={spaceId} projectId={issue.project_id} currentStatus={issue.status} wrap={(card) => <Row>{card}</Row>} />
 */
import { Settings, Workflow as WorkflowIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { isTeamIssueWindow } from '@/lib/secondaryWindow';
import { cn } from '@/lib/utils';

import { ActorAvatar } from '../avatar/ActorAvatar';
import { PropertyButton } from '../issues/pickers';
import { teamSettingsPath } from '../nav';
import { useSpace } from '../spaces/useSpace';
import { useHandlerName } from './ColumnHandoff';
import { canEditWorkflow, stepHandlerActor } from './model';
import { StatusLabel } from './parts';
import { useIssueStatuses } from './useIssueStatuses';

export function IssueFlowCard({
  spaceId,
  projectId,
  currentStatus,
  wrap = (card) => card,
}: {
  spaceId: string;
  projectId: string | null;
  currentStatus: string;
  /** 套在外面的属性行（工作流还没取到时整行不出） */
  wrap?: (card: ReactNode) => ReactNode;
}) {
  const { t } = useTranslation('teamWorkflows');
  const flow = useIssueStatuses(projectId ? spaceId : '', projectId);
  const { workflow, project, data } = flow;
  const handlerName = useHandlerName(data, project);
  const navigate = useNavigate();
  const { space, myId } = useSpace(spaceId);
  if (!workflow || !project) return null;
  const name = workflow.is_default ? t('defaultName') : workflow.name;
  const manageable = !isTeamIssueWindow() && canEditWorkflow(workflow, space?.role, myId);

  return <>{wrap(
    <Popover>
      <PopoverTrigger asChild>
        <PropertyButton
          title={name}
          icon={<WorkflowIcon aria-hidden className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" />}
          label={name}
          className="data-[state=open]:bg-[var(--surface-hover)]"
        />
      </PopoverTrigger>
      <PopoverContent align="start" className="z-[10001] w-72 max-w-[calc(100vw-16px)] p-3" aria-label={name}>
        <p className="mb-2 break-words text-12 text-muted-foreground">{t('detail.cardTitle', { workflow: name, project: project.title })}</p>
        <ol className="flex flex-col gap-0.5">
          {workflow.steps.map((step) => {
            const label = handlerName(step);
            const actor = stepHandlerActor(step, project);
            const current = step.status_key === currentStatus;
            return (
              <li key={step.status_key} aria-current={current ? 'step' : undefined}
                className={cn('flex items-center gap-2 rounded-md px-2 py-1.5 text-13', current && 'bg-[var(--surface-hover)] font-medium')}>
                <span className="min-w-0 flex-1"><StatusLabel statusKey={step.status_key} statusOf={data.statusOf} /></span>
                {label && (
                  <span className="flex min-w-0 items-center gap-1 text-12 font-normal text-muted-foreground">
                    {actor && <ActorAvatar name={data.actorName(actor.type, actor.id)} type={actor.type} id={actor.id} size="xs" />}
                    <span className="truncate" title={label}>{label}</span>
                  </span>
                )}
              </li>
            );
          })}
        </ol>
        {manageable && (
          <button
            type="button"
            className="mt-2 flex w-full items-center gap-2 rounded-md border-t border-[var(--border-default)] px-2 pt-2 text-12 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            onClick={() => navigate(teamSettingsPath(spaceId, 'workflows', { workflow: workflow.id }))}
          >
            <Settings size={13} aria-hidden />
            {t('project.manage')}
          </button>
        )}
      </PopoverContent>
    </Popover>,
  )}</>;
}
