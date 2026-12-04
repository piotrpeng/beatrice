/**
 * 设置·工作流（照 Multica workflows-tab）：工作流列表（Default 在最前，每行是步骤链 + 用在哪些项目，一行截断、悬停看全部），下面是状态库。
 * `?workflow=<id>|new`（`&from=<id>` 复制、`&template=<模板>`）在原地打开编辑器。新建 / 编辑只有 owner/admin。
 */
import { ChevronDown, ChevronRight, LayoutTemplate, Plus } from 'lucide-react';
import { Fragment } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { cn } from '@/lib/utils';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

import { useStatusLabel } from '../../issues/pickers';
import { useTeamSpaceId } from '../../nav';
import { useSpace } from '../../spaces/useSpace';
import { canEditWorkflow, WORKFLOW_TEMPLATES, handsOff, type TemplateId, type Workflow } from '../../workflows/model';
import { StatusDot } from '../../workflows/parts';
import { StatusLibrary } from '../../workflows/StatusLibrary';
import { useWorkflowData, type WorkflowData } from '../../workflows/useWorkflowData';
import { WorkflowEditor } from '../../workflows/WorkflowEditor';
import { SettingsSection, SettingsTab } from './SettingsLayout';

const NEW = 'new';

function StepChain({ workflow, data }: { workflow: Workflow; data: WorkflowData }) {
  const { t } = useTranslation('teamWorkflows');
  const statusLabel = useStatusLabel();
  // 侧路（blocked、closed 类）不画，链条读起来就是任务走的路
  const path = workflow.steps.filter((s) => s.status_key !== 'blocked' && data.statusOf.get(s.status_key)?.category !== 'closed');
  return (
    <div className="flex flex-wrap items-center gap-x-1 gap-y-1.5">
      {path.map((step, i) => {
        const s = data.statusOf.get(step.status_key);
        const who = !handsOff(step) ? '' : step.handler.type === 'project_lead'
          ? t('handler.projectLead') : data.actorName(step.handler.type, step.handler.id);
        return (
          <Fragment key={step.status_key}>
            {i > 0 && <ChevronRight aria-hidden size={12} className="text-muted-foreground" />}
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-default)] px-2 py-0.5 text-12">
              <StatusDot status={s} />
              {statusLabel(s, step.status_key)}
              {who && <span className="text-muted-foreground">· {who}</span>}
            </span>
          </Fragment>
        );
      })}
    </div>
  );
}

export function WorkflowsSettings() {
  const { t } = useTranslation('teamWorkflows');
  const spaceId = useTeamSpaceId();
  const { space, myId } = useSpace(spaceId);
  const data = useWorkflowData(spaceId);
  const [params, setParams] = useSearchParams();
  // 状态库、新建状态只限空间 owner/admin；工作流本身 owner/admin 或它的 owner 能改（Default 只限 owner/admin）
  const canEdit = space?.role === 'owner' || space?.role === 'admin';

  const go = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) {
      if (v === null) next.delete(k);
      else next.set(k, v);
    }
    setParams(next);
  };
  const open = params.get('workflow');
  const from = params.get('from');
  const templateParam = params.get('template');
  const template = (WORKFLOW_TEMPLATES.find((x) => x.id === templateParam)?.id ?? null) as TemplateId | null;
  const openWorkflow = open && open !== NEW ? data.workflows.find((w) => w.id === open) ?? null : null;
  const canEditOpen = open === NEW || (!!openWorkflow && canEditWorkflow(openWorkflow, space?.role, myId));

  if (open) {
    // 数据到齐前不开编辑器，免得先编辑的草稿被随后到的数据覆盖
    if (!data.loaded) return null;
    const seed = open === NEW && from ? data.workflows.find((w) => w.id === from) ?? null : null;
    return (
      <WorkflowEditor
        key={`${open}:${from ?? ''}:${template ?? ''}`}
        spaceId={spaceId}
        data={data}
        workflowId={open === NEW ? null : open}
        seed={seed}
        template={open === NEW && !from ? template : null}
        canEdit={canEditOpen}
        canCreateStatus={canEdit}
        onBack={() => go({ workflow: null, from: null, template: null })}
        onOpen={(target) => go('id' in target
          ? { workflow: target.id, from: null, template: null }
          : { workflow: NEW, from: target.duplicateOf, template: null })}
      />
    );
  }

  const separator = t('listSeparator');
  const rows = [...data.workflows].sort((a, b) => Number(b.is_default) - Number(a.is_default));
  return (
    <SettingsTab>
      <SettingsSection
        title={t('settings.title')}
        action={(
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="cta">
                <Plus size={14} className="mr-1" />
                {t('settings.new')}
                <ChevronDown size={12} className="ml-1" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-72">
              <DropdownMenuItem onSelect={() => go({ workflow: NEW, from: null, template: null })}>
                <Plus size={14} className="mr-2" />
                {t('settings.newBlank')}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuLabel>{t('settings.fromTemplate')}</DropdownMenuLabel>
              {WORKFLOW_TEMPLATES.map((tpl) => (
                <DropdownMenuItem key={tpl.id} onSelect={() => go({ workflow: NEW, from: null, template: tpl.id })}>
                  <LayoutTemplate size={14} className="mr-2 mt-0.5 self-start" />
                  <span className="min-w-0">
                    <span className="block font-medium">{t(`templates.${tpl.id}.name`)}</span>
                    <span className="block text-12 text-muted-foreground">{t(`templates.${tpl.id}.summary`)}</span>
                  </span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      >
        <div className={cn(SETTINGS_CARD_CLASS, 'overflow-hidden')}>
          {rows.map((w) => {
            const used = data.projects.filter((p) => w.project_ids.includes(p.id));
            const names = used.map((p) => p.title).join(separator);
            const usedText = w.is_default
              ? (used.length ? t('settings.usedByDefault', { count: used.length, names }) : t('settings.usedByDefaultNone'))
              : (used.length ? t('settings.usedBy', { count: used.length, names }) : t('settings.noProjects'));
            return (
              <button key={w.id} type="button" onClick={() => go({ workflow: w.id, from: null, template: null })}
                className="flex w-full items-center gap-4 border-b border-[var(--border-default)] px-4 py-3.5 text-left transition-colors last:border-0 hover:bg-[var(--surface-hover)]">
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-13 font-medium">{w.is_default ? t('defaultName') : w.name}</span>
                    {w.description && <span className="truncate text-12 text-muted-foreground">{w.description}</span>}
                  </div>
                  <StepChain workflow={w} data={data} />
                  {/* 「用于 3 个项目：…」一行截断，长项目名不把卡片撑高；悬停看全部 */}
                  <p className="truncate text-12 text-muted-foreground" title={usedText}>{usedText}</p>
                </div>
                <ChevronRight aria-hidden size={16} className="shrink-0 text-muted-foreground" />
              </button>
            );
          })}
        </div>
      </SettingsSection>

      <StatusLibrary spaceId={spaceId} statuses={data.statuses} workflows={data.workflows} canEdit={canEdit} />
    </SettingsTab>
  );
}
