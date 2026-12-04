/**
 * TaskTagMenuSection — 会话右键菜单里的「标签」区。
 * ---------------------------------------------------------------------------
 * 一组标签快捷按钮(点一下就打/摘,不需要打开编辑器) + 「更多标签」打开的编辑器
 * (新建 / 改名 / 删除标签目录)。标签只存本机 profile 数据库,不同步 Server,
 * 任何来源(desktop / IM / 自动化)的会话都能打。
 */
import { useState } from 'react';
import { Check, MoreHorizontal, Plus, Trash2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import type { TaskTag } from '@cindy/maker-shared/task-tags';
import { useTaskTagCatalog } from './useTaskTagCatalog';
import { taskTagDisplayName } from './taskTagDisplay';
import { toast } from '@/lib/toast';

// 标签区不是 DropdownMenuItem / Separator，拿不到共享菜单的默认外观，行和分隔线在这里自带。
const TAG_MENU_ROW_CLASS =
  'flex h-8 cursor-pointer select-none items-center gap-2 rounded-lg px-2 text-sm outline-none text-[var(--cmd-palette-item-text)] transition-colors hover:bg-[var(--cmd-palette-item-hover)] focus-visible:bg-[var(--cmd-palette-item-hover)]';
const TAG_MENU_SEPARATOR_CLASS = 'my-1 h-px bg-[var(--cmd-palette-border)]';

/** 标签色点(纯装饰,读屏只念旁边的标签名)。 */
export function TagSwatch({ tag, className }: { tag: TaskTag; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        'size-[10px] shrink-0 rounded-full',
        tag.color === 'white' && 'shadow-[inset_0_0_0_1px_var(--task-tag-white-check)]',
        className,
      )}
      style={{ backgroundColor: `var(--task-tag-${tag.color})` }}
    />
  );
}

/** 菜单里直接显示的色点上限(与上游一致),其余标签走「更多标签」编辑器。 */
const MENU_TAG_LIMIT = 7;

/**
 * 右键菜单里的标签区:顶部一行提示(悬停色点时变成「添加 / 移除 X」),下面一排
 * 色点 toggle(aria-pressed),最多 MENU_TAG_LIMIT 个,末尾「…」打开编辑器。
 * 色点和「…」都是普通按钮(与上游一致):点色点菜单不关,可连续打多个。
 * 点色点调 attach/detach(写库后主进程经 sessions:patched 广播,sessionsStore 就地
 * 更新行上的标签,这里不另做乐观更新)。「…」由调用方关掉菜单并在原位打开编辑器
 * (编辑器不能挂在菜单里:菜单一关它就跟着卸载)。
 */
export function TaskTagMenuSection({
  sessionId,
  sessionTags,
  onOpenEditor,
}: {
  sessionId: string;
  sessionTags: readonly TaskTag[] | undefined;
  onOpenEditor: () => void;
}) {
  const { t } = useTranslation();
  const { tags: catalog } = useTaskTagCatalog();
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const attachedIds = new Set((sessionTags ?? []).map((tag) => tag.id));

  const toggle = async (tag: TaskTag) => {
    const execute = window.electronAPI?.localDb?.taskTags?.execute;
    if (!execute) return;
    try {
      await execute({
        action: attachedIds.has(tag.id) ? 'detach' : 'attach',
        tagIds: [tag.id],
        sessionIds: [sessionId],
      });
    } catch {
      toast.error(t('taskTags.failed'));
    }
  };

  const highlighted = catalog.find((tag) => tag.id === highlightedId);
  const clearHighlight = (id: string) => setHighlightedId((current) => (current === id ? null : current));
  const dotClass =
    'group/tag flex h-7 w-6 shrink-0 items-center justify-center rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]';
  const dotInnerClass =
    'flex size-4 items-center justify-center rounded-full border-[0.5px] border-[var(--cmd-palette-border)] transition-transform duration-100 motion-reduce:transition-none group-hover/tag:scale-150 group-focus-visible/tag:scale-150';

  return (
    <div className="px-2 py-1">
      <div className="mb-0.5 max-w-60 truncate text-xs text-[var(--sidebar-list-muted)]">
        {highlighted
          ? t(attachedIds.has(highlighted.id) ? 'taskTags.removeLabel' : 'taskTags.addLabel', {
              name: taskTagDisplayName(highlighted, t),
            })
          : t('taskTags.title')}
      </div>
      <div role="group" aria-label={t('taskTags.title')} className="flex items-center">
        {catalog.slice(0, MENU_TAG_LIMIT).map((tag) => {
          const attached = attachedIds.has(tag.id);
          const light = tag.color === 'white';
          return (
            <button
              key={tag.id}
              type="button"
              aria-label={taskTagDisplayName(tag, t)}
              aria-pressed={attached}
              onClick={() => void toggle(tag)}
              onPointerEnter={() => setHighlightedId(tag.id)}
              onPointerLeave={() => clearHighlight(tag.id)}
              onFocus={() => setHighlightedId(tag.id)}
              onBlur={() => clearHighlight(tag.id)}
              className={dotClass}
            >
              <span
                className={cn(dotInnerClass, light ? 'text-[var(--task-tag-white-check)]' : 'text-white')}
                style={{ backgroundColor: `var(--task-tag-${tag.color})` }}
              >
                {attached ? (
                  highlightedId === tag.id ? (
                    <X size={12} strokeWidth={2.5} aria-hidden />
                  ) : (
                    <Check size={12} strokeWidth={2.5} aria-hidden />
                  )
                ) : (
                  <Plus
                    size={12}
                    strokeWidth={2.5}
                    aria-hidden
                    className="opacity-0 group-hover/tag:opacity-100 group-focus-visible/tag:opacity-100"
                  />
                )}
              </span>
            </button>
          );
        })}
        <button
          type="button"
          aria-label={t('taskTags.more')}
          title={t('taskTags.more')}
          onClick={onOpenEditor}
          className={dotClass}
        >
          <span className={cn(dotInnerClass, 'text-[var(--sidebar-list-muted)]')}>
            <MoreHorizontal size={12} aria-hidden />
          </span>
        </button>
      </div>
    </div>
  );
}

const TASK_TAG_COLOR_ORDER = [
  'red', 'orange', 'yellow', 'green', 'blue', 'purple', 'gray',
  'pink', 'coral', 'teal', 'indigo', 'white',
] as const;

/**
 * 编辑器弹层:锚在右键菜单原来的位置(fixed 坐标),内容是 TaskTagEditor,
 * 新建的标签自动打到当前会话。
 */
export function TaskTagEditorPopover({
  sessionId,
  anchor,
  onClose,
}: {
  sessionId: string;
  anchor: { x: number; y: number } | null;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Popover
      open={anchor !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <PopoverAnchor asChild>
        <span
          aria-hidden
          style={{
            position: 'fixed',
            left: anchor?.x ?? 0,
            top: anchor?.y ?? 0,
            width: 0,
            height: 0,
            pointerEvents: 'none',
          }}
        />
      </PopoverAnchor>
      <PopoverContent
        side="right"
        align="start"
        sideOffset={4}
        className="w-[260px] p-2"
        // 右键菜单关闭时会把焦点还给它的隐形 trigger,不能因此把刚打开的编辑器关掉;
        // 点弹层外面照常关闭。
        onFocusOutside={(e) => e.preventDefault()}
        // 弹层挂在会话行的 React 子树里:点击 / 按键不能冒泡成行点击(切换任务)。
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
        onContextMenu={(e) => e.stopPropagation()}
      >
        <div className="px-1.5 pb-1 text-xs font-medium text-[var(--sidebar-list-muted)]">
          {t('taskTags.settings')}
        </div>
        <TaskTagEditor autoAttachSessionId={sessionId} onDone={onClose} />
      </PopoverContent>
    </Popover>
  );
}

/** 标签目录编辑器:列出全部标签,支持改名与删除;底部「添加标签」新建。 */
export function TaskTagEditor({
  onDone,
  initialCreate = false,
  autoAttachSessionId,
}: {
  onDone: () => void;
  initialCreate?: boolean;
  /** 从会话右键菜单打开编辑器时传入:新建的标签自动打到这个会话上。 */
  autoAttachSessionId?: string;
}) {
  const { t } = useTranslation();
  const { tags: catalog, refresh } = useTaskTagCatalog();
  const { confirm } = useConfirmDialog();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');
  const [creating, setCreating] = useState(initialCreate);
  const [newName, setNewName] = useState('');
  const [newColor, setNewColor] = useState<(typeof TASK_TAG_COLOR_ORDER)[number]>('red');

  const execute = () => window.electronAPI?.localDb?.taskTags?.execute;

  const startEdit = (tag: TaskTag) => {
    setEditingId(tag.id);
    setEditingName(taskTagDisplayName(tag, t));
  };
  /** 失败统一 toast;已有同名、版本冲突给专门提示。 */
  const report = (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('[ALREADY_EXISTS]')) toast.error(t('taskTags.alreadyExists'));
    else if (message.includes('[CONFLICT]')) toast.error(t('taskTags.conflict'));
    else toast.error(t('taskTags.failed'));
  };

  const saveEdit = async (tag: TaskTag) => {
    const name = editingName.trim();
    setEditingId(null);
    if (!name || name === taskTagDisplayName(tag, t)) return;
    const run = execute();
    if (!run) return;
    try {
      await run({ action: 'update', tagId: tag.id, revision: tag.revision, name, nameCustomized: true });
    } catch (error) {
      report(error);
    }
    await refresh();
  };

  const deleteTag = async (tag: TaskTag) => {
    const run = execute();
    if (!run) return;
    setEditingId(null);
    try {
      const preview = await run({ action: 'previewDelete', tagId: tag.id });
      if (!preview.deletion) return;
      const ok = await confirm({
        title: t('taskTags.delete'),
        description: t('taskTags.deleteConfirm', {
          count: preview.deletion.count,
          name: taskTagDisplayName(tag, t),
        }),
        confirmText: t('taskTags.delete'),
        cancelText: t('taskTags.cancel'),
      });
      if (!ok) return;
      await run({
        action: 'delete',
        tagId: tag.id,
        revision: preview.deletion.revision,
        expectedCount: preview.deletion.count,
      });
    } catch (error) {
      report(error);
    }
    await refresh();
  };

  const createTag = async () => {
    const name = newName.trim();
    if (!name) return;
    const run = execute();
    if (!run) return;
    try {
      const before = new Set(catalog.map((tag) => tag.id));
      const created = await run({ action: 'create', name, color: newColor });
      const newTag = created.tags.find((tag) => !before.has(tag.id) && tag.name === name);
      if (newTag && autoAttachSessionId) {
        await run({ action: 'attach', tagIds: [newTag.id], sessionIds: [autoAttachSessionId] });
      }
    } catch (error) {
      report(error);
      return;
    }
    setNewName('');
    setCreating(false);
    await refresh();
  };

  return (
    <div className="flex flex-col gap-1">
      <div className="max-h-[280px] overflow-y-auto">
        {catalog.map((tag) => (
          <div key={tag.id} className="flex items-center gap-1.5 rounded-md px-1.5 py-1 hover:bg-sidebar-item-hover">
            <TagSwatch tag={tag} />
            {editingId === tag.id ? (
              <>
                <input
                  autoFocus
                  aria-label={t('taskTags.name')}
                  value={editingName}
                  onChange={(e) => setEditingName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void saveEdit(tag);
                    if (e.key === 'Escape') setEditingId(null);
                  }}
                  onBlur={() => void saveEdit(tag)}
                  maxLength={80}
                  className="min-w-0 flex-1 rounded border border-[var(--cmd-palette-border)] bg-transparent px-1 text-xs outline-none"
                />
                <button
                  type="button"
                  aria-label={t('taskTags.delete')}
                  title={t('taskTags.delete')}
                  // 先于输入框 blur 拦下,否则 blur 收起编辑态会把按钮卸载、点击落空。
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => void deleteTag(tag)}
                  className="flex size-5 shrink-0 items-center justify-center rounded text-[var(--sidebar-list-muted)] hover:text-foreground"
                >
                  <Trash2 size={12} />
                </button>
              </>
            ) : (
              <button
                type="button"
                aria-label={t('taskTags.editLabel', { name: taskTagDisplayName(tag, t) })}
                onClick={() => startEdit(tag)}
                className="min-w-0 flex-1 truncate text-left text-xs"
              >
                {taskTagDisplayName(tag, t)}
              </button>
            )}
          </div>
        ))}
      </div>
      <div className={TAG_MENU_SEPARATOR_CLASS} />
      {creating ? (
        <div className="flex flex-col gap-1.5 px-1 py-1">
          <input
            autoFocus
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void createTag();
              if (e.key === 'Escape') setCreating(false);
            }}
            aria-label={t('taskTags.name')}
            placeholder={t('taskTags.name')}
            maxLength={80}
            className="rounded border border-[var(--cmd-palette-border)] bg-transparent px-1.5 py-1 text-xs outline-none"
          />
          <div className="flex flex-wrap gap-1">
            {TASK_TAG_COLOR_ORDER.map((color) => (
              <button
                key={color}
                type="button"
                aria-label={t(`taskTags.${color}`)}
                aria-pressed={newColor === color}
                onClick={() => setNewColor(color)}
                className={cn(
                  'size-5 shrink-0 rounded-full',
                  newColor === color && 'shadow-[0_0_0_2px_var(--focus-ring)]',
                  color === 'white' && 'shadow-[inset_0_0_0_1px_var(--task-tag-white-check)]',
                )}
                style={{ backgroundColor: `var(--task-tag-${color})` }}
              />
            ))}
          </div>
          <button
            type="button"
            onClick={() => void createTag()}
            disabled={!newName.trim()}
            className="rounded-md bg-[var(--accent-cta-bg)] px-2 py-1 text-xs text-[var(--accent-pure-cta-fg)] disabled:opacity-40"
          >
            {t('taskTags.create')}
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setCreating(true)}
          className={cn(TAG_MENU_ROW_CLASS, 'w-full')}
        >
          <Plus size={14} className="shrink-0" />
          <span className="truncate">{t('taskTags.add')}</span>
        </button>
      )}
      <button
        type="button"
        onClick={onDone}
        className="mt-1 rounded-md border border-[var(--cmd-palette-border)] px-2 py-1 text-xs"
      >
        {t('taskTags.done')}
      </button>
    </div>
  );
}
