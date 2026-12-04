/**
 * 项目看板列头的交接（照 Multica column-handoff / handoff-form）：这一列交给谁的小标（头像 + 名字），没设交接时
 * 能改这个工作流（owner/admin）的悬停列头才出「+ 交给…」。点开是这一列的交接表单；交接属于工作流，表单顶上写它属于哪个工作流、
 * 还有哪些项目在用。改了共用的命名工作流时先问「这次修改用在哪？」：用于全部项目，或只用于本项目（服务端复制
 * 一份「工作流 (项目)」给本项目用）。成员只能看。完整流程面板（WorkflowFlowPanel）里每一列也是这张表单。
 *
 *   <ColumnHandoff data={data} workflow={workflow} project={project} status="in_review" canEdit canManageProject />
 */
import { Plus, Workflow as WorkflowIcon } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { TeamTip } from '../components/TeamTip';
import { teamApi } from '../api';
import { ActorAvatar } from '../avatar/ActorAvatar';
import { useStatusLabel } from '../issues/pickers';
import { NEVER_HANDS_OFF, missingHandlerId, stepHandlerActor, type TeamProjectLite, type Workflow, type WorkflowStep } from './model';
import { errorText } from './parts';
import type { WorkflowData } from './useWorkflowData';
import { BriefDialog, type Handoff, HandoffFields, RadioDot, savedHandoff } from './WorkflowEditor';

/** 这个工作流除 `projectId` 外还被哪些项目用，和一句点名（「甲、乙」/「甲、乙、丙 等 5 个项目」）。 */
export function useWorkflowSharing(data: WorkflowData, workflow: Workflow, projectId: string | undefined) {
  const { t } = useTranslation('teamWorkflows');
  return useMemo(() => {
    const others = workflow.project_ids
      .filter((id) => id !== projectId)
      .map((id) => data.projects.find((p) => p.id === id))
      .filter((p): p is TeamProjectLite => !!p);
    const names = others.slice(0, 3).map((p) => p.title).join(t('listSeparator'));
    const label = others.length > 3 ? t('handoff.scopeMore', { names, count: others.length }) : names;
    return { others, label };
  }, [data.projects, workflow.project_ids, projectId, t]);
}

/** 这一步交给谁（写在小标 / 流程行上）；不交接为空。 */
export function useHandlerName(data: WorkflowData, project: TeamProjectLite | null) {
  const { t } = useTranslation('teamWorkflows');
  return (step: WorkflowStep | undefined): string => {
    const actor = stepHandlerActor(step, project);
    if (step?.handler.type === 'project_lead') {
      return actor ? t('handler.projectLeadNamed', { name: data.actorName(actor.type, actor.id) }) : t('handler.projectLead');
    }
    return actor ? data.actorName(actor.type, actor.id) : '';
  };
}

function sameStep(a: Handoff, b: Handoff): boolean {
  return a.handler.type === b.handler.type && (a.handler.id ?? '') === (b.handler.id ?? '') &&
    a.instructions === b.instructions && (a.next_status_key ?? '') === (b.next_status_key ?? '') &&
    (a.back_status_key ?? '') === (b.back_status_key ?? '');
}

/** 一列的交接表单（照 Multica WorkflowHandoffForm）。保存只改这一列（`PUT /workflows/{id}/handoffs/{status}`）。 */
export function HandoffForm({
  data,
  workflow,
  statusKey,
  project,
  canEdit,
  canManageProject,
  onSaved,
}: {
  data: WorkflowData;
  workflow: Workflow;
  statusKey: string;
  /** 从哪个项目打开（说明预览带上它，「只用于本项目」复制给它） */
  project?: TeamProjectLite | null;
  /** 能改这个工作流（owner / admin） */
  canEdit: boolean;
  /** 能为这个项目单独复制一份（owner/admin 或项目负责人）；不能时只改工作流本身 */
  canManageProject: boolean;
  onSaved?: () => void;
}) {
  const { t } = useTranslation('teamWorkflows');
  const sharing = useWorkflowSharing(data, workflow, project?.id);
  const saved = useMemo<WorkflowStep>(
    () => workflow.steps.find((s) => s.status_key === statusKey) ?? { status_key: statusKey, handler: { type: 'none' }, instructions: '' },
    [workflow.steps, statusKey],
  );
  const [draft, setDraft] = useState<WorkflowStep>(saved);
  useEffect(() => setDraft(saved), [saved]);
  const [scope, setScope] = useState<'all' | 'project'>('all');
  const [preview, setPreview] = useState(false);
  const [pending, setPending] = useState(false);
  const h = draft.handler;
  const needsTarget = missingHandlerId(h);
  const dirty = !sameStep(savedHandoff(draft), savedHandoff(saved));
  const askScope = canEdit && canManageProject && dirty && !!project && !workflow.is_default && sharing.others.length > 0;
  useEffect(() => {
    if (!dirty) setScope('all');
  }, [dirty]);
  const workflowName = workflow.is_default ? t('defaultName') : workflow.name;

  const save = async () => {
    const out = savedHandoff(draft);
    const copyFor = askScope && scope === 'project' ? project : null;
    setPending(true);
    try {
      const result = await teamApi.put<Workflow>(
        `/team/v1/workflows/${encodeURIComponent(workflow.id)}/handoffs/${encodeURIComponent(statusKey)}`,
        {
          handler: out.handler,
          instructions: out.instructions,
          next_status_key: out.next_status_key,
          back_status_key: out.back_status_key,
          ...(copyFor ? { copy_for_project_id: copyFor.id } : {}),
        },
      );
      toast.success(copyFor ? t('handoff.savedCopy', { workflow: result.name, project: copyFor.title }) : t('handoff.saved'));
      data.reload();
      onSaved?.();
    } catch (err) {
      toast.error(errorText(t, err));
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <HandoffFields
        statusKey={statusKey}
        handoff={draft}
        targetKeys={workflow.steps.map((s) => s.status_key)}
        data={data}
        canEdit={canEdit}
        onPatch={(patch) => setDraft((d) => ({ ...d, ...patch }))}
        onPreview={() => setPreview(true)}
      />
      {askScope && project && (
        <div className="rounded-lg border border-[var(--border-default)] bg-[var(--surface-hover-soft)] p-2">
          <p className="px-1.5 pb-1.5 pt-0.5 text-12 font-medium text-muted-foreground">{t('handoff.scopeQuestion')}</p>
          <div role="radiogroup" aria-label={t('handoff.scopeQuestion')} className="flex flex-col gap-1">
            {([
              ['all', t('handoff.scopeAll', { workflow: workflowName, count: sharing.others.length + 1 }),
                t('handoff.scopeAllHint', { projects: [project.title, sharing.label].join(t('listSeparator')) })],
              ['project', t('handoff.scopeProject', { project: project.title }),
                t('handoff.scopeProjectHint', { copy: `${workflowName} (${project.title})`, project: project.title })],
            ] as const).map(([value, title, hint]) => (
              <button key={value} type="button" role="radio" aria-checked={scope === value} onClick={() => setScope(value)}
                className={cn('flex w-full items-start gap-2.5 rounded-md px-2 py-1.5 text-left',
                  scope === value ? 'bg-[var(--surface-elevated)] ring-1 ring-[var(--border-default)]' : 'hover:bg-[var(--surface-hover)]')}>
                <RadioDot on={scope === value} />
                <span className="min-w-0">
                  <span className="block text-13 font-medium">{title}</span>
                  <span className="block text-12 text-muted-foreground">{hint}</span>
                </span>
              </button>
            ))}
          </div>
        </div>
      )}
      {canEdit ? (
        <div className="flex items-center justify-end gap-2">
          {dirty && (
            <Button size="sm" variant="secondary" tone="quiet" onClick={() => setDraft(saved)}>{t('common.cancel')}</Button>
          )}
          <Button size="sm" variant="primary" loading={pending} disabled={!dirty || needsTarget || pending} onClick={() => void save()}>
            {t('common.save')}
          </Button>
        </div>
      ) : (
        <p className="text-12 text-muted-foreground">{t('handoff.readOnly')}</p>
      )}
      {preview && (
        <BriefDialog workflowId={workflow.id} projectId={project?.id} step={draft} statusOf={data.statusOf}
          onClose={() => setPreview(false)} />
      )}
    </div>
  );
}

/** 看板列头：交给谁的小标，或（owner/admin 悬停列头时）「+ 交给…」。不交接的列（搁置、完成、取消）什么都不放。 */
export function ColumnHandoff({
  data,
  workflow,
  project,
  status,
  canEdit,
  canManageProject,
}: {
  data: WorkflowData;
  workflow: Workflow;
  project: TeamProjectLite;
  status: string;
  canEdit: boolean;
  canManageProject: boolean;
}) {
  const { t } = useTranslation('teamWorkflows');
  const statusLabel = useStatusLabel();
  const handlerName = useHandlerName(data, project);
  const sharing = useWorkflowSharing(data, workflow, project.id);
  const [open, setOpen] = useState(false);
  const step = workflow.steps.find((s) => s.status_key === status);
  if (!step || NEVER_HANDS_OFF.includes(status)) return null;
  const label = handlerName(step);
  if (!label && !canEdit) return null;
  const actor = stepHandlerActor(step, project);
  const workflowName = workflow.is_default ? t('defaultName') : workflow.name;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        {label ? (
          <TeamTip text={t('handsOffTo', { name: label })}>
            <button
              type="button"
              aria-label={t('handsOffTo', { name: label })}
              className="inline-flex min-w-0 max-w-32 items-center gap-1 rounded-full border border-[var(--border-default)] py-0.5 pl-0.5 pr-2 text-11 font-normal text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
            >
              {actor && <ActorAvatar name={data.actorName(actor.type, actor.id)} type={actor.type} id={actor.id} size="xs" />}
              <span className="truncate">{actor ? data.actorName(actor.type, actor.id) : label}</span>
            </button>
          </TeamTip>
        ) : (
          <button
            type="button"
            className="inline-flex min-w-0 items-center gap-0.5 rounded-full px-1.5 py-0.5 text-11 font-normal text-[var(--text-tertiary)] opacity-0 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:opacity-100 group-hover/col:opacity-100 data-[state=open]:opacity-100"
          >
            <Plus aria-hidden className="h-3 w-3 shrink-0" />
            <span className="truncate">{t('handoff.add')}</span>
          </button>
        )}
      </PopoverTrigger>
      <PopoverContent align="end" collisionPadding={8} className="z-[10001] max-h-[min(36rem,80vh)] w-[26rem] max-w-[calc(100vw-2rem)] overflow-y-auto p-4">
        <div className="mb-3 flex flex-col gap-0.5">
          <p className="text-13 font-medium">{t('handoff.title', { status: statusLabel(data.statusOf.get(status), status) })}</p>
          <p className="flex items-start gap-1.5 text-12 text-muted-foreground">
            <WorkflowIcon aria-hidden size={12} className="mt-0.5 shrink-0" />
            <span>
              {sharing.others.length > 0
                ? t('handoff.scopeLineShared', { workflow: workflowName, projects: sharing.label })
                : t('handoff.scopeLine', { workflow: workflowName })}
            </span>
          </p>
        </div>
        <HandoffForm data={data} workflow={workflow} statusKey={status} project={project} canEdit={canEdit}
          canManageProject={canManageProject} onSaved={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  );
}
