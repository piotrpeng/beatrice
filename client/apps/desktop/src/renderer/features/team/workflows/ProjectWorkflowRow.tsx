import { Check, ChevronDown, ChevronRight, ListTree, Settings, Workflow as WorkflowIcon } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { toast } from '@/lib/toast';

import { teamApi } from '../api';
import { PropertyButton } from '../issues/pickers';
import { teamSettingsPath } from '../nav';
import { PropRow } from '../projects/controls';
import { useSpace } from '../spaces/useSpace';
import { canEditWorkflow, handsOff, projectWorkflow, type MappingPlan, type TeamProjectLite, type Workflow } from './model';
import { errorText } from './parts';
import { useWorkflowData, type WorkflowData } from './useWorkflowData';
import { WorkflowFlowPanel } from './WorkflowFlowPanel';
import { WorkflowMappingDialog } from './WorkflowMappingDialog';

interface PendingSwitch {
  workflowId: string | null;
  name: string;
  plan: MappingPlan;
  targetKeys: string[];
}

/** 切换项目的工作流：`choose(w)` 先预演，要映射时 `dialog` 里弹映射对话框，确认后提交。 */
function useProjectWorkflowSwitch(project: TeamProjectLite, data: WorkflowData) {
  const { t } = useTranslation('teamWorkflows');
  const [pending, setPending] = useState<PendingSwitch | null>(null);
  const [busy, setBusy] = useState(false);
  const url = `/team/v1/projects/${encodeURIComponent(project.id)}/workflow`;

  const choose = async (w: Workflow) => {
    const workflowId = w.is_default ? null : w.id;
    if (workflowId === (project.workflow_id ?? null)) return;
    setBusy(true);
    try {
      const { plan } = await teamApi.post<{ plan: MappingPlan }>(url, { workflow_id: workflowId, dry_run: true });
      setPending({ workflowId, name: w.is_default ? t('defaultName') : w.name, plan,
        targetKeys: w.is_default ? data.statuses.map((s) => s.key) : w.steps.map((s) => s.status_key) });
    } catch (err) {
      toast.error(errorText(t, err));
    } finally {
      setBusy(false);
    }
  };

  const apply = async (mapping: Record<string, string>) => {
    if (!pending) return;
    setBusy(true);
    try {
      const out = await teamApi.post<{ updated_issues: number }>(url, {
        workflow_id: pending.workflowId,
        ...(pending.plan.required.length ? { status_mapping: mapping } : {}),
      });
      toast.success(t('mapping.switched', { project: project.title, workflow: pending.name, count: out.updated_issues }));
      setPending(null);
      data.reload();
    } catch (err) {
      toast.error(errorText(t, err));
    } finally {
      setBusy(false);
    }
  };

  const dialog = (
    <WorkflowMappingDialog
      plan={pending?.plan ?? null}
      variant={{ kind: 'switch', projectName: project.title, workflowName: pending?.name ?? '' }}
      targetKeys={pending?.targetKeys ?? []}
      statusOf={data.statusOf}
      pending={busy}
      onCancel={() => setPending(null)}
      onConfirm={(mapping) => void apply(mapping)}
    />
  );
  return { choose, busy, dialog };
}

/** 下拉里的工作流选项：名称（Default 带「默认」）、几个状态、哪些项目在用，当前的打勾。 */
/** 工作流里交接的步数（照上游 handoffStepCount）；交接数不在触发器里抢宽，写在选项的第二行和悬停提示里（#9387） */
const handoffCount = (w: Workflow) => w.steps.filter(handsOff).length;

function WorkflowChoiceItems({
  data,
  currentId,
  onChoose,
}: {
  data: WorkflowData;
  currentId: string | undefined;
  onChoose: (w: Workflow) => void;
}) {
  const { t } = useTranslation('teamWorkflows');
  return (
    <>
      {data.workflows.map((w) => {
        const usedBy = data.projects.filter((p) => w.project_ids.includes(p.id)).map((p) => p.title).join(t('listSeparator'));
        return (
          <DropdownMenuItem key={w.id} onSelect={() => onChoose(w)}>
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-2">
                <span className="truncate font-medium">{w.is_default ? t('defaultName') : w.name}</span>
                {w.is_default && (
                  <span className="rounded bg-[var(--surface-chip)] px-1.5 text-11 text-muted-foreground">
                    {t('project.defaultBadge')}
                  </span>
                )}
              </span>
              <span className="block text-12 text-muted-foreground">
                {t('settings.statuses', { count: w.steps.length })}
                {handoffCount(w) > 0 && ` · ${t('settings.handoffs', { count: handoffCount(w) })}`}
              </span>
              <span className="block truncate text-12 text-muted-foreground">
                {usedBy ? t('project.usedByShort', { names: usedBy }) : t('project.usedByNobody')}
              </span>
            </span>
            {w.id === currentId && <Check aria-hidden size={14} className="shrink-0" />}
          </DropdownMenuItem>
        );
      })}
    </>
  );
}

export function ProjectWorkflowRow({ spaceId, project }: { spaceId: string; project: TeamProjectLite }) {
  const { t } = useTranslation('teamWorkflows');
  const navigate = useNavigate();
  const data = useWorkflowData(spaceId);
  const { space, myId } = useSpace(spaceId);
  const { choose, busy, dialog } = useProjectWorkflowSwitch(project, data);
  const [flowOpen, setFlowOpen] = useState(false);

  const isAdmin = space?.role === 'owner' || space?.role === 'admin';
  const canManage = isAdmin || (project.lead_type === 'member' && !!myId && project.lead_id === myId);
  const current = projectWorkflow(data.workflows, project);
  const name = current ? (current.is_default ? t('defaultName') : current.name) : t('defaultName');
  const handoffs = current ? handoffCount(current) : 0;
  // 触发器只留名字：名字窄了先截，「· N 步自动交接」和它抢宽不值；交接数放进悬停提示（照上游 #9387）
  const fullName = handoffs > 0 ? `${name} · ${t('settings.handoffs', { count: handoffs })}` : name;

  const icon = <WorkflowIcon aria-hidden size={14} className="shrink-0 text-muted-foreground" />;

  return (
    <PropRow label={t('project.label')}>
      {!current && !canManage ? (
        <span title={fullName} className="flex min-w-0 max-w-full items-center gap-1.5 px-1.5 text-sm">
          {icon}
          <span className="min-w-0 truncate">{name}</span>
        </span>
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild disabled={busy}>
            <PropertyButton
              aria-label={`${t('project.label')}：${name}`}
              title={fullName}
              icon={icon}
              label={name}
              trailing={<ChevronDown aria-hidden size={12} className="shrink-0 text-muted-foreground" />}
            />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="z-[10001] w-64">
            {current && (
              <DropdownMenuItem onSelect={() => setFlowOpen(true)}>
                <ListTree aria-hidden size={14} className="mr-2" />
                {t('menu.viewFlow')}
              </DropdownMenuItem>
            )}
            {canManage && (
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <WorkflowIcon aria-hidden size={14} className="mr-2" />
                  {t('menu.switch')}
                  <ChevronRight aria-hidden size={14} className="ml-auto" />
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="z-[10001] w-80">
                  <DropdownMenuLabel>{t('project.pickerTitle')}</DropdownMenuLabel>
                  <WorkflowChoiceItems data={data} currentId={current?.id} onChoose={(w) => void choose(w)} />
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            )}
            {isAdmin && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => navigate(teamSettingsPath(spaceId, 'workflows'))}>
                  <Settings size={14} className="mr-2" />
                  {t('project.manage')}
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {dialog}
      {current && (
        <WorkflowFlowPanel open={flowOpen} onOpenChange={setFlowOpen} data={data} workflow={current} project={project}
          canEdit={canEditWorkflow(current, space?.role, myId)} canManageProject={canManage} />
      )}
    </PropRow>
  );
}
