/**
 * 状态库（照 Multica issue-statuses-tab，嵌在设置·工作流下方）：按分类列出状态，内置状态不能改名改色；
 * owner/admin 新建（名称 / 分类 / 颜色 / 描述）、改名改色、归档（有任务在用或命名工作流列着时被拒，原因照服务端），
 * 分类内拖抓手排序（含内置状态；「⋯」里的上移 / 下移是同一件事的键盘路径），顺序同步到看板、列表和菜单。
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
import { Archive, ArrowDown, ArrowUp, GripVertical, MoreHorizontal, Pencil, Plus } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { FormField } from '@/components/ui/form-field';
import { Input, Textarea } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { SETTINGS_CARD_CLASS, SETTINGS_SECTION_TITLE_CLASS } from '@/components/settings/settingsRowClasses';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { teamApi } from '../api';
import { LengthLimit, overLength } from '../components/LengthLimit';
import { CATEGORIES, type StatusCategory, type TeamStatus, type Workflow } from './model';
import { useContextMenu } from '../components/contextMenu';
import { DRAG_LIFTED } from '../components/motion';
import { useStatusLabel } from '../issues/pickers';
import { Modal, StatusDot, errorText } from './parts';
import { STATUS_DEFAULT_COLORS } from '../stateColors';


type Draft = { id?: string; name: string; category: StatusCategory; color: string; description: string };

const STATUS_NAME_MAX = 64;
const STATUS_DESCRIPTION_MAX = 256;

function StatusDialog({
  spaceId,
  draft,
  onClose,
}: {
  spaceId: string;
  draft: Draft;
  onClose: () => void;
}) {
  const { t } = useTranslation('teamWorkflows');
  const [current, setForm] = useState<Draft>(draft);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const editing = !!current.id;
  const set = (patch: Partial<Draft>) => setForm({ ...current, ...patch });
  // 与服务端一致；超了不截断，写明字数并禁用保存
  const nameTooLong = overLength(current.name, STATUS_NAME_MAX);
  const descriptionTooLong = overLength(current.description, STATUS_DESCRIPTION_MAX);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const body = { name: current.name.trim(), color: current.color, description: current.description };
      if (editing) await teamApi.patch(`/team/v1/statuses/${encodeURIComponent(current.id!)}`, body);
      else {
        const created = await teamApi.post<TeamStatus>(`/team/v1/spaces/${encodeURIComponent(spaceId)}/statuses`, {
          ...body,
          category: current.category,
        });
        toast.success(t('statuses.created', { key: created.key }));
      }
      onClose();
    } catch (err) {
      setError(errorText(t, err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onOpenChange={(open) => !open && onClose()}
      title={editing ? t('statuses.editTitle') : t('statuses.createTitle')}
    >
      <form className="flex flex-col gap-4" onSubmit={submit}>
        <FormField label={t('statuses.name')}
          error={nameTooLong ? t('statuses.nameTooLong', { max: STATUS_NAME_MAX }) : undefined}>
          {(control) => (
            <Input {...control} autoFocus value={current.name} placeholder={t('statuses.namePlaceholder')}
              onChange={(name) => set({ name })} />
          )}
        </FormField>
        <LengthLimit value={current.name} max={STATUS_NAME_MAX} />
        <FormField label={t('statuses.category')} hint={editing ? t('statuses.categoryLocked') : undefined}>
          {() => (
            <SegmentedControl
              aria-label={t('statuses.category')}
              value={current.category}
              onValueChange={(category) =>
                !editing && set({ category, color: current.color === STATUS_DEFAULT_COLORS[current.category]
                  ? STATUS_DEFAULT_COLORS[category] : current.color })}
              options={CATEGORIES.map((c) => ({ value: c, label: t(`categories.${c}`), disabled: editing }))}
            />
          )}
        </FormField>
        <FormField label={t('statuses.color')}>
          {(control) => (
            <div className="flex items-center gap-2">
              <input type="color" aria-label={t('statuses.color')} value={current.color}
                onChange={(e) => set({ color: e.target.value })}
                className="h-8 w-10 shrink-0 cursor-pointer rounded border border-[var(--border-default)] bg-transparent" />
              <Input {...control} mono className="w-32" value={current.color} maxLength={7}
                onChange={(color) => set({ color })} />
            </div>
          )}
        </FormField>
        <FormField label={t('statuses.description')}
          error={descriptionTooLong ? t('statuses.descriptionTooLong', { max: STATUS_DESCRIPTION_MAX }) : undefined}>
          {(control) => (
            <Textarea {...control} rows={2} value={current.description}
              placeholder={t('statuses.descriptionPlaceholder')} onChange={(description) => set({ description })} />
          )}
        </FormField>
        <LengthLimit value={current.description} max={STATUS_DESCRIPTION_MAX} />
        {error && <p className="text-13 text-[var(--error-fg)]" role="alert">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" variant="primary" loading={busy}
            disabled={busy || !current.name.trim() || nameTooLong || descriptionTooLong || !/^#[0-9a-fA-F]{6}$/.test(current.color)}>
            {t('common.save')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

/** 一分类里的状态：本地先按新顺序画（拖完立刻到位），保存失败回滚；服务端列表变了就按它重来 */
function CategoryCard({
  category,
  rows,
  canEdit,
  usage,
  spaceId,
  onEdit,
  onArchive,
}: {
  category: StatusCategory;
  rows: TeamStatus[];
  canEdit: boolean;
  usage: (key: string) => number;
  spaceId: string;
  onEdit: (s: TeamStatus) => void;
  onArchive: (s: TeamStatus) => void;
}) {
  const { t } = useTranslation('teamWorkflows');
  const [order, setOrder] = useState(rows);
  useEffect(() => setOrder(rows), [rows]);
  const saving = useRef(false);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const canReorder = canEdit && order.length > 1;

  const move = async (from: number, to: number) => {
    if (!canReorder || saving.current || from < 0 || to < 0 || from === to || !order[from] || !order[to]) return;
    const next = arrayMove(order, from, to);
    saving.current = true;
    setOrder(next);
    try {
      await teamApi.patch(`/team/v1/spaces/${encodeURIComponent(spaceId)}/statuses/reorder`, {
        category,
        ids: next.map((x) => x.id),
        include_system: true,
      });
    } catch (err) {
      setOrder(rows);
      toast.error(errorText(t, err));
    } finally {
      saving.current = false;
    }
  };
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (over) void move(order.findIndex((x) => x.id === active.id), order.findIndex((x) => x.id === over.id));
  };

  return (
    <div className={cn(SETTINGS_CARD_CLASS, 'overflow-hidden')}>
      <div className="border-b border-[var(--settings-theme-card-border)] px-3 py-2">
        <div className="text-13 font-medium">{t(`categories.${category}`)}</div>
        <div className="text-12 text-muted-foreground">{t(`categoryHints.${category}`)}</div>
      </div>
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
        <SortableContext items={order.map((x) => x.id)} strategy={verticalListSortingStrategy}>
          <ul>
            {order.map((s, index) => (
              <StatusRow
                key={s.id}
                status={s}
                used={usage(s.key)}
                canEdit={canEdit}
                canReorder={canReorder}
                onEdit={() => onEdit(s)}
                onArchive={() => onArchive(s)}
                onMoveUp={canReorder && index > 0 ? () => void move(index, index - 1) : undefined}
                onMoveDown={canReorder && index < order.length - 1 ? () => void move(index, index + 1) : undefined}
              />
            ))}
          </ul>
        </SortableContext>
      </DndContext>
    </div>
  );
}

function StatusRow({
  status: s,
  used,
  canEdit,
  canReorder,
  onEdit,
  onArchive,
  onMoveUp,
  onMoveDown,
}: {
  status: TeamStatus;
  used: number;
  canEdit: boolean;
  canReorder: boolean;
  onEdit: () => void;
  onArchive: () => void;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
}) {
  const { t } = useTranslation('teamWorkflows');
  // 内置状态显示中文名（同任务页），不露系统 key
  const statusLabel = useStatusLabel();
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: s.id, disabled: !canReorder });
  // 行上右键弹「…」那份菜单
  const ctx = useContextMenu();
  const [menuOpen, setMenuOpen] = useState(false);
  const manageable = canEdit && !s.is_system;
  const hasMenu = manageable || canReorder;
  const rowMenu = (
    <>
      {manageable && (
        <DropdownMenuItem onSelect={onEdit}>
          <Pencil size={14} className="mr-2" />
          {t('statuses.edit')}
        </DropdownMenuItem>
      )}
      {canReorder && (
        <>
          <DropdownMenuItem disabled={!onMoveUp} onSelect={onMoveUp}>
            <ArrowUp size={14} className="mr-2" />
            {t('statuses.moveUp')}
          </DropdownMenuItem>
          <DropdownMenuItem disabled={!onMoveDown} onSelect={onMoveDown}>
            <ArrowDown size={14} className="mr-2" />
            {t('statuses.moveDown')}
          </DropdownMenuItem>
        </>
      )}
      {manageable && (
        <DropdownMenuItem className="text-[var(--error-fg)]" onSelect={onArchive}>
          <Archive size={14} className="mr-2" />
          {t('statuses.archive')}
        </DropdownMenuItem>
      )}
    </>
  );
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      data-status-key={s.key}
      className={cn(
        'flex items-center gap-2.5 border-b border-[var(--settings-theme-card-border)] bg-[var(--surface)] px-3 py-2 last:border-0',
        isDragging && DRAG_LIFTED,
      )}
      onContextMenu={hasMenu ? (e) => { setMenuOpen(true); ctx.onContextMenu(e); } : undefined}
    >
      {canReorder ? (
        <button
          type="button"
          aria-label={t('statuses.reorder', { name: statusLabel(s) })}
          className="-ml-1 flex h-5 w-4 shrink-0 cursor-grab touch-none items-center justify-center rounded-sm text-muted-foreground active:cursor-grabbing"
          {...attributes}
          {...listeners}
        >
          <GripVertical size={14} />
        </button>
      ) : canEdit ? <span className="-ml-1 h-5 w-4 shrink-0" /> : null}
      <StatusDot status={s} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 text-13">
          <span className="truncate">{statusLabel(s)}</span>
          {s.is_system && (
            <span className="rounded bg-[var(--surface-chip)] px-1.5 text-11 text-muted-foreground">
              {t('statuses.builtin')}
            </span>
          )}
        </div>
        <div className="truncate text-12 text-muted-foreground">
          {s.is_system ? t(`builtinDescriptions.${s.key}`, { defaultValue: s.description }) : s.description}
          {!s.is_system && (
            <span className="ml-1">
              {used ? t('statuses.usedBy', { count: used }) : t('statuses.unused')}
            </span>
          )}
        </div>
      </div>
      {hasMenu && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="xs" variant="secondary" tone="quiet" compact aria-label={t('statuses.actions', { name: s.name })}>
              <MoreHorizontal size={14} />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">{rowMenu}</DropdownMenuContent>
        </DropdownMenu>
      )}
      {menuOpen && ctx.menu(rowMenu)}
    </li>
  );
}

export function StatusLibrary({
  spaceId,
  statuses,
  workflows,
  canEdit,
}: {
  spaceId: string;
  statuses: TeamStatus[];
  workflows: Workflow[];
  canEdit: boolean;
}) {
  const { t } = useTranslation('teamWorkflows');
  const { confirm } = useConfirmDialog();
  const [draft, setDraft] = useState<Draft | null>(null);
  // 每个分类的 rows 引用只随 statuses 变：CategoryCard 靠它判断「服务端列表变了」，
  // 每次渲染都换新数组会在保存途中把刚拖好的顺序重置回去
  const rowsByCategory = useMemo(
    () => new Map(CATEGORIES.map((c) => [c, statuses.filter((s) => s.category === c)])),
    [statuses],
  );
  const usage = (key: string) => workflows.filter((w) => !w.is_default && w.steps.some((s) => s.status_key === key)).length;

  const archive = async (s: TeamStatus) => {
    const okay = await confirm({
      title: t('statuses.archiveTitle', { name: s.name }),
      description: t('statuses.archiveDesc', { name: s.name }),
      confirmText: t('statuses.archive'),
      confirmVariant: 'destructive',
    });
    if (!okay) return;
    try {
      await teamApi.del(`/team/v1/statuses/${encodeURIComponent(s.id)}`);
      toast.success(t('statuses.archived'));
    } catch (err) {
      toast.error(errorText(t, err));
    }
  };

  return (
    <section id="status-library" className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <h3 className={cn(SETTINGS_SECTION_TITLE_CLASS, 'flex-1')}>{t('statuses.title')}</h3>
        {canEdit && (
          <Button size="sm" variant="cta"
            onClick={() => setDraft({ name: '', category: 'started', color: STATUS_DEFAULT_COLORS.started, description: '' })}>
            <Plus size={14} className="mr-1" />
            {t('statuses.add')}
          </Button>
        )}
      </div>
      {CATEGORIES.map((category) => {
        const rows = rowsByCategory.get(category)!;
        if (!rows.length) return null;
        return (
          <CategoryCard
            key={category}
            category={category}
            rows={rows}
            canEdit={canEdit}
            usage={usage}
            spaceId={spaceId}
            onEdit={(s) => setDraft({ ...s, description: s.description })}
            onArchive={(s) => void archive(s)}
          />
        );
      })}
      {canEdit && <p className="text-12 text-muted-foreground">{t('statuses.builtinLocked')}</p>}
      {draft && <StatusDialog key={draft.id ?? 'new'} spaceId={spaceId} draft={draft} onClose={() => setDraft(null)} />}
    </section>
  );
}
