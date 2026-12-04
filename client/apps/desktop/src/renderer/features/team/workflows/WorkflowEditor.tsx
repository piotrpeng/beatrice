/**
 * 工作流编辑器（照 Multica workflow-editor-page + handoff-form）：名称、描述；左边步骤列表——todo、done、cancelled
 * 固定，backlog、blocked 可关，中间列拖拽排序、可加库里的状态或新建状态（保存时建）；右边选中列的交接：
 * 不交接 / 交给数字员工或小队（步骤说明、完成后进入、打回时退回到、预览说明）/ 交给成员（含项目负责人）。
 * 保存时去掉了在用的状态，服务端给出映射计划，弹映射对话框。
 */
import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { ChevronRight, CircleUser, Copy, CornerDownRight, GripVertical, Plus, Trash2, UserRound } from 'lucide-react';
import { useEffect, useMemo, useState, type HTMLAttributes, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input, Textarea } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { ActorField, actorOption } from '../components/ActorField';
import { DRAG_LIFTED } from '../components/motion';
import { TeamTip } from '../components/TeamTip';
import { decodeTeamError, teamApi } from '../api';
import { isAgentAssignee } from '../issues/catalog';
import {
  NEVER_HANDS_OFF,
  WORKFLOW_TEMPLATES,
  handsOff,
  isFixed,
  missingHandlerId,
  nextStatus,
  type MappingPlan,
  type StepHandler,
  type TemplateId,
  type Workflow,
  type WorkflowStep,
} from './model';
import { teamQueryClient } from '../query/client';
import { issueWorkflowKeys } from '../query/queries';
import { Modal, Picker, PICKER_TRIGGER_CLASS, StatusDot, StatusLabel, errorText } from './parts';
import { useStatusLabel } from '../issues/pickers';
import type { WorkflowData } from './useWorkflowData';
import { WorkflowMappingDialog } from './WorkflowMappingDialog';

type Column = { id: string; status_key: string } | { id: string; new_name: string; category?: 'unstarted' | 'started' };
export type Handoff = Pick<WorkflowStep, 'handler' | 'instructions' | 'next_status_key' | 'back_status_key'>;

const NO_HANDOFF: Handoff = { handler: { type: 'none' }, instructions: '' };
const NEW_WORKFLOW_MIDDLE = ['in_progress', 'in_review'];

interface Draft {
  name: string;
  description: string;
  backlog: boolean;
  blocked: boolean;
  middle: Column[];
  handoffs: Record<string, Handoff>;
}

function hasHandoff(h: Handoff | undefined): h is Handoff {
  return !!h && (h.handler.type !== 'none' || !!h.next_status_key || !!h.back_status_key);
}

/** 交给数字员工或小队时才保存步骤说明和下一步 / 退回。 */
export function savedHandoff(h: Handoff): Handoff {
  if (isAgentAssignee(h.handler.type)) return h;
  return { handler: h.handler, instructions: '', next_status_key: undefined, back_status_key: undefined };
}

export function draftFrom(workflow: Pick<Workflow, 'name' | 'description' | 'steps'>): Draft {
  const keys = workflow.steps.map((s) => s.status_key);
  const handoffs: Record<string, Handoff> = {};
  for (const s of workflow.steps) {
    const h = { handler: s.handler, instructions: s.instructions, next_status_key: s.next_status_key,
      back_status_key: s.back_status_key };
    if (hasHandoff(h)) handoffs[s.status_key] = h;
  }
  return {
    name: workflow.name,
    description: workflow.description,
    backlog: keys.includes('backlog'),
    blocked: keys.includes('blocked'),
    middle: keys.filter((k) => !isFixed(k)).map((k) => ({ id: k, status_key: k })),
    handoffs,
  };
}

function columnsOf(d: Draft): Column[] {
  const fixed = (k: string): Column => ({ id: k, status_key: k });
  return [
    ...(d.backlog ? [fixed('backlog')] : []), fixed('todo'), ...d.middle,
    ...(d.blocked ? [fixed('blocked')] : []), fixed('done'), fixed('cancelled'),
  ];
}

/** 提交给服务端的步骤（新状态用 new_status，保存时建）。 */
export function stepsBody(d: Draft): Record<string, unknown>[] {
  const cols = columnsOf(d);
  const listed = new Set(cols.flatMap((c) => ('status_key' in c ? [c.status_key] : [])));
  return cols.map((c) => {
    const raw = d.handoffs[c.id];
    const h = raw ? savedHandoff(raw) : undefined;
    const handoff = hasHandoff(h) ? {
      ...(h.handler.type !== 'none' ? { handler: h.handler, instructions: h.instructions } : {}),
      ...(h.next_status_key && listed.has(h.next_status_key) ? { next_status_key: h.next_status_key } : {}),
      ...(h.back_status_key && listed.has(h.back_status_key) ? { back_status_key: h.back_status_key } : {}),
    } : {};
    return 'status_key' in c
      ? { status_key: c.status_key, ...handoff }
      : { new_status: { name: c.new_name, ...(c.category ? { category: c.category } : {}) }, ...handoff };
  });
}

export function WorkflowEditor({
  spaceId,
  data,
  workflowId,
  seed,
  template,
  canEdit,
  canCreateStatus,
  onBack,
  onOpen,
}: {
  spaceId: string;
  data: WorkflowData;
  /** null = 新建 */
  workflowId: string | null;
  /** 复制时的来源 */
  seed: Workflow | null;
  template: TemplateId | null;
  /** 能改这份工作流（owner/admin 或它的 owner） */
  canEdit: boolean;
  /** 能在编辑器里新建状态（只有空间 owner/admin；服务端对成员的新状态直接 403） */
  canCreateStatus: boolean;
  onBack: () => void;
  onOpen: (target: { id: string } | { duplicateOf: string }) => void;
}) {
  const { t } = useTranslation('teamWorkflows');
  const { statusOf, statuses, workflows, projects } = data;
  const nameOf = useNameOf(statusOf);
  const saved = workflowId ? workflows.find((w) => w.id === workflowId) ?? null : null;
  const isDefault = !!saved?.is_default;

  const baseline = useMemo<Draft>(() => {
    if (saved) return draftFrom(saved);
    if (seed) return { ...draftFrom(seed), name: t('editor.copyName', { name: seed.name }) };
    const tpl = template ? WORKFLOW_TEMPLATES.find((x) => x.id === template) : undefined;
    if (tpl) {
      return {
        name: t(`templates.${tpl.id}.name`),
        description: t(`templates.${tpl.id}.summary`),
        backlog: true,
        blocked: true,
        handoffs: {},
        middle: tpl.columns.map((col): Column => {
          if ('status' in col) return { id: col.status, status_key: col.status };
          const name = t(`templates.${tpl.id}.statuses.${col.name}`);
          const existing = statuses.find((s) => s.name.toLowerCase() === name.toLowerCase());
          return existing ? { id: existing.key, status_key: existing.key } : { id: `new:${name}`, new_name: name, category: col.category };
        }),
      };
    }
    return { name: '', description: '', backlog: true, blocked: true, handoffs: {},
      middle: NEW_WORKFLOW_MIDDLE.map((k) => ({ id: k, status_key: k })) };
    // 只在目标变了或保存的行刷新时重置草稿
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saved?.updated_at, workflowId, seed?.id, template, statuses.length]);

  const [draft, setDraft] = useState<Draft>(baseline);
  const [baseKey, setBaseKey] = useState(baseline);
  if (baseKey !== baseline) {
    setBaseKey(baseline);
    setDraft(baseline);
  }
  const [selected, setSelected] = useState('todo');
  /** 保存时选中的是新建状态：保存后草稿里它换成了真 key，按名字找回来接着选中 */
  const [reselect, setReselect] = useState<string | null>(null);
  if (reselect) {
    const hit = draft.middle.find((c) => 'status_key' in c && statusOf.get(c.status_key)?.name.toLowerCase() === reselect.toLowerCase());
    if (hit) {
      setReselect(null);
      setSelected(hit.id);
    }
  }
  const [newName, setNewName] = useState<string | null>(null);
  const [plan, setPlan] = useState<MappingPlan | null>(null);
  const [pending, setPending] = useState(false);
  const [preview, setPreview] = useState<WorkflowStep | null>(null);

  const dirty = !workflowId || JSON.stringify(draft) !== JSON.stringify(baseline);
  // 引用稳定：WorkflowMappingDialog 靠它重算映射，每次渲染换新数组会把用户刚选的映射重置
  const targetKeys = useMemo(
    () => columnsOf(draft).flatMap((c) => ('status_key' in c ? [c.status_key] : [])),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- columnsOf 只读这三项
    [draft.backlog, draft.blocked, draft.middle],
  );
  const middleKeys = draft.middle.flatMap((c) => ('status_key' in c ? [c.status_key] : []));
  const addable = statuses.map((s) => s.key).filter((k) => !isFixed(k) && !middleKeys.includes(k));
  const usedBy = saved ? projects.filter((p) => saved.project_ids.includes(p.id)) : [];
  // 模板要的状态空间里还没有、这个人又不能新建：存不了，列出来让人去掉或请管理员先加（照 Multica #9388）
  const missingStatuses = canCreateStatus ? [] : draft.middle.flatMap((c) => ('new_name' in c ? [c.new_name] : []));
  const listed: Column[] = [
    { id: 'backlog', status_key: 'backlog' }, { id: 'todo', status_key: 'todo' }, ...draft.middle,
    { id: 'blocked', status_key: 'blocked' }, { id: 'done', status_key: 'done' }, { id: 'cancelled', status_key: 'cancelled' },
  ];
  const current = listed.find((c) => c.id === selected) ?? listed[1]!;
  const isOff = (c: Column) => 'status_key' in c && ((c.status_key === 'backlog' && !draft.backlog) ||
    (c.status_key === 'blocked' && !draft.blocked));
  const labelOf = (c: Column) => ('status_key' in c ? nameOf(c.status_key) : c.new_name);
  const incompleteHandoff = columnsOf(draft).some((c) => missingHandlerId((draft.handoffs[c.id] ?? NO_HANDOFF).handler));
  /** 不指定「完成后进入」时的下一列：按整个草稿的顺序（含还没保存的新状态，和保存后服务端算的一致），跳过 blocked */
  const defaultNextOf = (id: string) => {
    const cols = columnsOf(draft);
    const next = cols.slice(cols.findIndex((c) => c.id === id) + 1).find((c) => !('status_key' in c) || c.status_key !== 'blocked');
    return next ? labelOf(next) : '';
  };
  const patchHandoff = (id: string, patch: Partial<Handoff>) =>
    setDraft((d) => ({ ...d, handoffs: { ...d.handoffs, [id]: { ...(d.handoffs[id] ?? NO_HANDOFF), ...patch } } }));

  const save = async (mapping?: Record<string, string>) => {
    const picked = draft.middle.find((c) => c.id === selected);
    if (picked && 'new_name' in picked) setReselect(picked.new_name);
    const body = {
      ...(isDefault ? {} : { name: draft.name.trim() }),
      description: draft.description.trim(),
      steps: stepsBody(draft),
      ...(mapping ? { status_mapping: mapping } : {}),
    };
    setPending(true);
    try {
      if (workflowId) {
        await teamApi.patch(`/team/v1/workflows/${encodeURIComponent(workflowId)}`, body);
        toast.success(t('editor.saved'));
        data.reload();
      } else {
        const created = await teamApi.post<Workflow>(`/team/v1/spaces/${encodeURIComponent(spaceId)}/workflows`, body);
        toast.success(t('editor.created'));
        // 先把新建的写进列表缓存再跳转：编辑器按 id 在缓存里找，等重取回来之前会闪「未找到」
        teamQueryClient.setQueryData<Workflow[]>(issueWorkflowKeys.list(spaceId),
          (old) => [...(old ?? []).filter((w) => w.id !== created.id), created]);
        data.reload();
        onOpen({ id: created.id });
      }
      setPlan(null);
    } catch (err) {
      const e = decodeTeamError(err);
      const needed = e.code === 'workflow_status_mapping_required' ? (e.data as { plan?: MappingPlan })?.plan : null;
      if (needed) setPlan(needed);
      else toast.error(errorText(t, err));
    } finally {
      setPending(false);
    }
  };

  const [removing, setRemoving] = useState(false);
  const remove = async () => {
    if (!workflowId || removing) return;
    setRemoving(true);
    try {
      await teamApi.del(`/team/v1/workflows/${encodeURIComponent(workflowId)}`);
      toast.success(t('settings.deleted'));
      onBack();
    } catch (err) {
      toast.error(errorText(t, err));
      setRemoving(false);
    }
  };

  // 照 Multica：抓手拖动，卡片跟手走，别的卡让位；键盘聚焦抓手后空格 + 方向键也能排
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    setDraft((d) => {
      const ids = d.middle.map((c) => c.id);
      return { ...d, middle: arrayMove(d.middle, ids.indexOf(String(active.id)), ids.indexOf(String(over.id))) };
    });
  };

  const addNew = () => {
    const name = newName?.trim();
    if (!name) return;
    const id = `new:${name}:${Date.now()}`;
    setDraft((d) => ({ ...d, middle: [...d.middle, { id, new_name: name }] }));
    setNewName(null);
    setSelected(id);
  };

  if (workflowId && data.loaded && !saved) {
    return <p className="p-6 text-13 text-muted-foreground">{t('editor.notFound')}</p>;
  }

  const middleIds = new Set(draft.middle.map((c) => c.id));
  const card = (c: Column) => {
    const key = 'status_key' in c ? c.status_key : null;
    const off = isOff(c);
    const h = off ? undefined : draft.handoffs[c.id];
    const step = h ? { status_key: key ?? c.id, ...h } : undefined;
    const draggable = canEdit && middleIds.has(c.id);
    const who = step && handsOff(step)
      ? (step.handler.type === 'project_lead' ? t('handler.projectLead') : data.actorName(step.handler.type, step.handler.id))
      : '';
    const next = off ? '' : h?.next_status_key ? nameOf(h.next_status_key) : defaultNextOf(c.id);
    return (
      <StepRow
        key={c.id}
        id={c.id}
        sortable={draggable}
        className={cn(
          'flex items-start gap-1 rounded-lg border bg-[var(--surface)] px-2 py-2.5 transition-colors',
          current.id === c.id ? 'border-[var(--text-secondary)] bg-[var(--surface-hover)]' : 'border-[var(--border-default)] hover:bg-[var(--surface-hover)]',
          off && current.id !== c.id && 'border-dashed',
        )}
      >
        {(handle) => (<>
        {handle ? (
          <button
            type="button"
            aria-label={t('editor.reorder', { name: labelOf(c) })}
            className="flex h-5 w-4 shrink-0 cursor-grab touch-none items-center justify-center rounded-sm text-muted-foreground active:cursor-grabbing"
            {...handle}
          >
            <GripVertical size={14} />
          </button>
        ) : <span className="h-5 w-4 shrink-0" />}
        <button type="button" onClick={() => setSelected(c.id)} aria-pressed={current.id === c.id}
          className={cn('min-w-0 flex-1 text-left', off && 'opacity-60')}>
          <span className="flex h-5 items-center gap-2">
            {key ? <StatusDot status={statusOf.get(key)} /> : <Plus aria-hidden size={14} className="text-muted-foreground" />}
            <span className="min-w-0 truncate text-13 font-medium">{labelOf(c)}</span>
            {key === 'todo' && <Badge>{t('editor.start')}</Badge>}
            {!key && <Badge>{t('editor.newBadge')}</Badge>}
          </span>
          <span className="mt-1 flex min-w-0 items-center gap-1 text-12 text-muted-foreground">
            {off ? t('editor.stepOffShort') : who ? (
              <>
                <CornerDownRight aria-hidden size={12} className="shrink-0" />
                <span className="shrink-0">{t('editor.cardHandTo')}</span>
                <span className="min-w-0 truncate text-[var(--text-primary)]" title={who}>{who}</span>
                {isAgentAssignee(step?.handler.type) && next && (
                  <span className="min-w-0 truncate" title={next}>· {t('editor.cardThen', { status: next })}</span>
                )}
              </>
            ) : (
              <>
                <UserRound aria-hidden size={12} className="shrink-0" />
                {t('handler.none')}
              </>
            )}
          </span>
        </button>
        {(key === 'backlog' || key === 'blocked') && (
          <Switch checked={!off} disabled={!canEdit} aria-label={t('editor.includeStatus', { status: labelOf(c) })}
            onCheckedChange={(on) => setDraft((d) => ({ ...d, [key]: on }))} />
        )}
        </>)}
      </StepRow>
    );
  };

  return (
    <div className="flex flex-col gap-6 p-6">
      <nav className="flex items-center gap-1.5 text-12 text-muted-foreground">
        <button type="button" onClick={onBack} className="transition-colors hover:text-[var(--text-primary)]">
          {t('settings.title')}
        </button>
        <ChevronRight aria-hidden size={12} />
        <span className="truncate text-[var(--text-primary)]">{draft.name.trim() || t('editor.createTitle')}</span>
      </nav>
      <div className="flex flex-wrap items-start gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <Input ariaLabel={t('editor.name')} value={draft.name} maxLength={64} disabled={!canEdit || isDefault}
            placeholder={t('editor.namePlaceholder')} onChange={(name) => setDraft((d) => ({ ...d, name }))} />
          <Input ariaLabel={t('editor.description')} value={draft.description} maxLength={256} disabled={!canEdit}
            size="md" placeholder={canEdit ? t('editor.descriptionPlaceholder') : ''}
            onChange={(description) => setDraft((d) => ({ ...d, description }))} />
          {!isDefault && (
            <p className="text-12 text-muted-foreground">
              {usedBy.length
                ? t('editor.usedByNote', { count: usedBy.length, names: usedBy.map((p) => p.title).join(t('listSeparator')) })
                : t('editor.unusedNote')}
            </p>
          )}
          {canEdit && missingStatuses.length > 0 && (
            <p role="alert" className="text-12 text-[var(--error-fg)]">
              {t('editor.statusNeedsAdmin', { names: missingStatuses.join(t('listSeparator')) })}
            </p>
          )}
        </div>
        {canEdit && (
          <div className="flex shrink-0 items-center gap-2">
            {dirty && workflowId && <span className="text-12 text-muted-foreground">{t('editor.unsaved')}</span>}
            {workflowId && (
              <Button variant="secondary" size="sm" onClick={() => onOpen({ duplicateOf: workflowId })}>
                <Copy size={14} className="mr-1" />
                {t('editor.duplicate')}
              </Button>
            )}
            {workflowId && !isDefault && (
              <TeamTip text={usedBy.length > 0 ? t('settings.deleteInUse') : null}>
                <span className="inline-flex">
                  <Button variant="secondary" size="sm" tone="danger" disabled={usedBy.length > 0 || removing}
                    onClick={() => void remove()}>
                    <Trash2 size={14} className="mr-1" />
                    {t('settings.delete')}
                  </Button>
                </span>
              </TeamTip>
            )}
            <Button variant="primary" size="sm" loading={pending} onClick={() => void save()}
              disabled={!dirty || pending || (!isDefault && !draft.name.trim()) || missingStatuses.length > 0 || incompleteHandoff}>
              {workflowId ? t('common.save') : t('editor.create')}
            </Button>
          </div>
        )}
      </div>

      <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,20rem)_minmax(0,1fr)]">
        <div className="min-w-0">
          <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
            <SortableContext items={draft.middle.map((c) => c.id)} strategy={verticalListSortingStrategy}>
              <ol className="flex flex-col gap-2">{listed.map(card)}</ol>
            </SortableContext>
          </DndContext>
          {canEdit && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="secondary" size="sm">
                    <Plus size={14} className="mr-1" />
                    {t('editor.addStep')}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="max-h-80 overflow-y-auto">
                  {addable.map((k) => (
                    <DropdownMenuItem key={k} onSelect={() => {
                      setDraft((d) => ({ ...d, middle: [...d.middle, { id: k, status_key: k }] }));
                      setSelected(k);
                    }}>
                      <StatusLabel statusKey={k} statusOf={statusOf} />
                    </DropdownMenuItem>
                  ))}
                  {canCreateStatus && addable.length > 0 && <DropdownMenuSeparator />}
                  {canCreateStatus && (
                    <DropdownMenuItem onSelect={() => setNewName('')}>
                      <Plus size={14} className="mr-2" />
                      {t('editor.newStatus')}
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
              {canCreateStatus && newName !== null && (
                <div className="flex items-center gap-1.5">
                  <Input autoFocus size="sm" className="w-44" maxLength={64} value={newName}
                    ariaLabel={t('editor.newStatusPlaceholder')} placeholder={t('editor.newStatusPlaceholder')}
                    onChange={setNewName}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') addNew();
                      if (e.key === 'Escape') setNewName(null);
                    }} />
                  <Button size="sm" variant="secondary" disabled={!newName.trim()} onClick={addNew}>{t('editor.add')}</Button>
                </div>
              )}
            </div>
          )}
        </div>

        <StepDetail
          key={current.id}
          column={current}
          off={isOff(current)}
          handoff={draft.handoffs[current.id]}
          targetKeys={targetKeys}
          defaultNext={defaultNextOf(current.id)}
          data={data}
          canEdit={canEdit}
          onRemove={canEdit && middleIds.has(current.id) ? () => {
            setDraft((d) => ({ ...d, middle: d.middle.filter((c) => c.id !== current.id) }));
            setSelected('todo');
          } : undefined}
          onPatch={(patch) => patchHandoff(current.id, patch)}
          onPreview={saved && 'status_key' in current && saved.steps.some((s) => s.status_key === current.status_key)
            ? () => setPreview({ status_key: (current as { status_key: string }).status_key,
              ...(draft.handoffs[current.id] ?? NO_HANDOFF) })
            : undefined}
        />
      </div>

      {saved && preview && <BriefDialog workflowId={saved.id} step={preview} statusOf={statusOf} onClose={() => setPreview(null)} />}
      <WorkflowMappingDialog
        plan={plan}
        variant={{ kind: 'edit', workflowName: draft.name.trim() }}
        targetKeys={targetKeys}
        statusOf={statusOf}
        pending={pending}
        onCancel={() => setPlan(null)}
        onConfirm={(mapping) => void save(mapping)}
      />
    </div>
  );
}

/** 状态显示名：内置状态用中文名（同任务页的 useStatusLabel），自建状态照原名；系统 key 另用等宽小字写在旁边。 */
/** 步骤列表里的一行：中间列可拖（`handle` 是抓手的属性），固定列没有 */
function StepRow({
  id,
  sortable,
  className,
  children,
}: {
  id: string;
  sortable: boolean;
  className: string;
  children: (handle: HTMLAttributes<HTMLButtonElement> | undefined) => ReactNode;
}) {
  if (!sortable) return <li className={className}>{children(undefined)}</li>;
  return <SortableLi id={id} className={className}>{children}</SortableLi>;
}

function SortableLi({ id, className, children }: { id: string; className: string; children: (handle: HTMLAttributes<HTMLButtonElement>) => ReactNode }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id });
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={cn(className, isDragging && DRAG_LIFTED)}
    >
      {children({ ...attributes, ...listeners })}
    </li>
  );
}

function useNameOf(statusOf: WorkflowData['statusOf']): (key: string) => string {
  const label = useStatusLabel();
  return (key) => label(statusOf.get(key), key);
}

function Badge({ children }: { children: ReactNode }) {
  return <span className="shrink-0 rounded bg-[var(--surface-chip)] px-1.5 text-11 text-muted-foreground">{children}</span>;
}

type Mode = 'none' | 'employee' | 'member';

function modeOf(h: StepHandler): Mode {
  if (isAgentAssignee(h.type)) return 'employee';
  if (h.type === 'member' || h.type === 'project_lead') return 'member';
  return 'none';
}

const NOT_SET = '__not_set__';

/** 选中列：状态与它的交接。 */
function StepDetail({
  column,
  off,
  handoff,
  targetKeys,
  defaultNext,
  data,
  canEdit,
  onRemove,
  onPatch,
  onPreview,
}: {
  column: Column;
  off: boolean;
  handoff: Handoff | undefined;
  targetKeys: string[];
  /** 不指定「完成后进入」时会进的列名（按整个草稿算） */
  defaultNext: string;
  data: WorkflowData;
  canEdit: boolean;
  onRemove?: () => void;
  onPatch: (patch: Partial<Handoff>) => void;
  onPreview?: () => void;
}) {
  const { t } = useTranslation('teamWorkflows');
  const { statusOf } = data;
  const nameOf = useNameOf(statusOf);
  const key = 'status_key' in column ? column.status_key : null;
  const label = key ? nameOf(key) : 'new_name' in column ? column.new_name : '';

  return (
    <section className="min-w-0 rounded-xl border border-[var(--border-default)]">
      <header className="flex items-center gap-2 border-b border-[var(--border-default)] px-5 py-3.5">
        {key ? <StatusDot status={statusOf.get(key)} /> : <Plus aria-hidden size={14} className="text-muted-foreground" />}
        <h3 className="min-w-0 truncate text-13 font-medium">{label}</h3>
        {!key && <Badge>{t('editor.newBadge')}</Badge>}
        {onRemove && (
          <Button size="xs" variant="secondary" tone="quiet" compact className="ml-auto" aria-label={t('editor.remove')}
            onClick={onRemove}>
            <Trash2 size={14} />
          </Button>
        )}
      </header>
      <div className="flex flex-col gap-5 p-5">
        <div className="flex flex-col gap-2">
          <p className="text-12 font-medium">{t('editor.onEnter')}</p>
          {off ? (
            <p className="text-12 text-muted-foreground">{t('editor.stepOff')}</p>
          ) : key && NEVER_HANDS_OFF.includes(key) ? (
            <p className="text-12 text-muted-foreground">{t('editor.noHandoffStep')}</p>
          ) : (
            // 新建状态（还没保存）也能设交接，保存时随 new_status 一起提交；去向只能选已有的状态
            <HandoffFields statusKey={key ?? column.id} handoff={handoff} targetKeys={targetKeys} defaultNext={defaultNext}
              data={data} canEdit={canEdit} onPatch={onPatch} onPreview={onPreview} />
          )}
        </div>
      </div>
    </section>
  );
}

/**
 * 一列的交接（照 Multica HandoffFields）：不交接 / 交给数字员工或小队（步骤说明、完成后进入、打回时退回到、预览说明）/
 * 交给成员（含项目负责人）。编辑器右栏、看板列头、完整流程面板共用；保存归调用方。
 */
export function HandoffFields({
  statusKey: key,
  handoff,
  targetKeys,
  defaultNext,
  data,
  canEdit,
  onPatch,
  onPreview,
}: {
  statusKey: string;
  handoff: Handoff | undefined;
  /** 工作流里所有列（完成后进入 / 退回从中选） */
  targetKeys: string[];
  /** 不指定「完成后进入」时的下一列名；不给就按 targetKeys 的顺序算 */
  defaultNext?: string;
  data: WorkflowData;
  canEdit: boolean;
  onPatch: (patch: Partial<Handoff>) => void;
  onPreview?: () => void;
}) {
  const { t } = useTranslation('teamWorkflows');
  const { t: ti } = useTranslation('teamIssues');
  const { statusOf } = data;
  const nameOf = useNameOf(statusOf);
  const h = handoff ?? NO_HANDOFF;
  const mode = modeOf(h.handler);
  const others = targetKeys.filter((k) => k !== key);
  const nextKey = nextStatus(targetKeys.map((k) => ({ status_key: k })), key);
  const nextDefault = defaultNext ?? (nextKey ? nameOf(nextKey) : '');
  const choose = (m: Mode) => m !== mode && onPatch({ handler: m === 'none' ? { type: 'none' } : { type: m } });
  const statusOption = (k: string) => ({ value: k, label: <StatusLabel statusKey={k} statusOf={statusOf} /> });

  const handlerOptions = mode === 'employee'
    ? [
      ...data.employees.map((e) => actorOption('employee', e.id, e.name, `employee:${e.id}`, { group: ti('assignee.employees') })),
      ...data.squads.map((s) => actorOption('squad', s.id, s.name, `squad:${s.id}`, { group: ti('assignee.squads') })),
    ]
    : [{ value: 'project_lead:', label: t('handler.projectLead'), icon: <CircleUser className="h-4 w-4 text-[var(--text-tertiary)]" /> },
      ...data.members.map((m) => actorOption('member', m.user_id, m.display_name || m.username, `member:${m.user_id}`))];
  const handlerValue = h.handler.type === 'project_lead' ? 'project_lead:' : h.handler.id ? `${h.handler.type}:${h.handler.id}` : '';

  return (
    <>
      <div role="radiogroup" aria-label={t('handoff.to')} className="flex flex-col gap-1.5">
        {(['none', 'employee', 'member'] as Mode[]).map((m) => (
          <div key={m} className={cn('rounded-lg border', m === mode ? 'border-[var(--text-secondary)]' : 'border-[var(--border-default)]')}>
            <button type="button" role="radio" aria-checked={m === mode} disabled={!canEdit} onClick={() => choose(m)}
              className="flex w-full items-start gap-2.5 px-3 py-2.5 text-left disabled:cursor-default">
              <RadioDot on={m === mode} />
              <span className="min-w-0">
                <span className="block text-13 font-medium">{t(`handoff.mode.${m}`)}</span>
                <span className="block text-12 text-muted-foreground">{t(`handoff.modeHint.${m}`)}</span>
              </span>
            </button>
            {m === mode && m !== 'none' && (
              <div className="px-3 pb-3 pl-9">
                <ActorField
                  ariaLabel={m === 'employee' ? t('handoff.pickEmployee') : t('handoff.pickMember')}
                  placeholder={m === 'employee' ? t('handoff.pickEmployee') : t('handoff.pickMember')}
                  value={handlerValue}
                  disabled={!canEdit}
                  triggerClassName={cn(PICKER_TRIGGER_CLASS, 'data-[placeholder]:text-muted-foreground')}
                  options={handlerOptions}
                  onChange={(v) => {
                    const [type, id] = v.split(':');
                    onPatch({ handler: id ? { type: type as StepHandler['type'], id } : { type: type as StepHandler['type'] } });
                  }}
                />
              </div>
            )}
          </div>
        ))}
      </div>
      {mode === 'employee' && (
        <>
          <label className="flex flex-col gap-1.5">
            <span className="text-12 font-medium">{t('handoff.instructions')}</span>
            <Textarea rows={4} maxLength={8000} disabled={!canEdit} value={h.instructions}
              placeholder={t('handoff.instructionsPlaceholder')} onChange={(instructions) => onPatch({ instructions })} />
          </label>
          <div className="grid gap-3 sm:grid-cols-2">
            {(['next', 'back'] as const).map((kind) => {
              const field = kind === 'next' ? 'next_status_key' : 'back_status_key';
              const unset = kind === 'next' && nextDefault
                ? t('handoff.nextDefault', { status: nextDefault })
                : t('handoff.notSet');
              return (
                <div key={kind} className="flex min-w-0 flex-col gap-1.5">
                  <span className="text-12 font-medium">{t(`handoff.${kind}`)}</span>
                  <Picker ariaLabel={t(`handoff.${kind}`)} disabled={!canEdit} value={h[field] ?? NOT_SET}
                    options={[{ value: NOT_SET, label: unset }, ...others.map(statusOption)]}
                    onChange={(v) => onPatch({ [field]: v === NOT_SET ? undefined : v })} />
                </div>
              );
            })}
          </div>
          {onPreview && (
            <p className="text-12 text-muted-foreground">
              <button type="button" onClick={onPreview} className="underline-offset-2 hover:underline">
                {t('handoff.previewBrief')}
              </button>
            </p>
          )}
        </>
      )}
    </>
  );
}

export function RadioDot({ on }: { on: boolean }) {
  return (
    <span aria-hidden className={cn('mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border',
      on ? 'border-[var(--text-primary)]' : 'border-[var(--border-default)]')}>
      {on && <span className="size-2 rounded-full bg-[var(--text-primary)]" />}
    </span>
  );
}

/** 某一步处理人收到的说明（服务端按未保存的交接拼出）。 */
export function BriefDialog({
  workflowId,
  projectId,
  step,
  statusOf,
  onClose,
}: {
  workflowId: string;
  /** 从项目看板打开时：说明里带上这个项目 */
  projectId?: string;
  step: WorkflowStep;
  statusOf: WorkflowData['statusOf'];
  onClose: () => void;
}) {
  const { t } = useTranslation('teamWorkflows');
  const nameOf = useNameOf(statusOf);
  const [brief, setBrief] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    teamApi
      .post<{ brief: string }>(`/team/v1/workflows/${encodeURIComponent(workflowId)}/brief`,
        projectId ? { ...step, project_id: projectId } : step)
      .then((r) => live && setBrief(r.brief))
      .catch((err) => live && setBrief(errorText(t, err)));
    return () => {
      live = false;
    };
  }, [workflowId, projectId, step, t]);
  return (
    <Modal open onOpenChange={(open) => !open && onClose()} width={640}
      title={t('handoff.previewTitle', { status: nameOf(step.status_key) })}>
      <BriefBlock brief={brief} />
      <div className="flex justify-end">
        <Button variant="secondary" onClick={onClose}>{t('common.close')}</Button>
      </div>
    </Modal>
  );
}

export function BriefBlock({ brief }: { brief: string | null | undefined }) {
  return (
    <div className="max-h-[50vh] overflow-auto rounded-lg border border-[var(--border-default)] bg-[var(--surface-chip)] p-4">
      {brief == null ? <Spinner /> : (
        <pre className="whitespace-pre-wrap break-words font-mono text-12 leading-5">{brief}</pre>
      )}
    </div>
  );
}
