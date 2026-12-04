/**
 * 保存的视图（照 Multica view-bar / save-view-dialog / manage-views-dialog）：
 * 视图下拉里的视图列表（全部任务 + 个人视图 + 团队视图）、保存 / 保存当前视图、管理（拖抓手排序、改名、共享、置顶、删除）。
 * 个人视图只有自己看得见；共享视图成员都看得见，创建者或 owner/admin 能改。收到 `issue_view:*` / `pin:*` 由 realtime 规则失效重取。
 * 改视图带上读到的 `revision`（照 Multica）：别人先改了服务端回 409，提示重新打开再改。
 */
import { closestCenter, DndContext, PointerSensor, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { arrayMove, SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import * as Dialog from '@radix-ui/react-dialog';
import { GripVertical, Pin, PinOff, Trash2, Users } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { DRAG_LIFTED } from '../components/motion';
import { TeamTip } from '../components/TeamTip';
import { decodeTeamError, teamApi } from '../api';
import { teamQueryClient } from '../query/client';
import { ISSUES_VIEW_SCOPE, savedViewKeys, savedViewsOptions } from '../query/pageQueries';
import { usePinList } from '../query/pins';
import { useIssueCatalog } from '../issues/catalog';
import { DialogHeader } from '../issues/DialogHeader';
import { positionAt } from '../issues/issueDnd';
import type { MyIssuesScope } from '../issues/useIssues';
import type { ViewConfig } from './viewConfig';

export interface SavedView {
  id: string;
  space_id: string;
  user_id: string;
  name: string;
  shared: boolean;
  config: Partial<ViewConfig> & { scope?: string; my_scope?: MyIssuesScope };
  position: number;
  revision: number;
}

interface PinRow {
  id: string;
  item_type: string;
  item_id: string;
}

/** 保存的视图所属的页面：任务页的视图 config.scope = 'issues'。 */
export const ISSUES_SCOPE = ISSUES_VIEW_SCOPE;

const EMPTY_VIEWS: SavedView[] = [];

export function useSavedViews(spaceId: string, scope: 'issues' | 'my' = ISSUES_SCOPE) {
  // 置顶在共享缓存里（侧栏、任务菜单也用）；这里只取视图
  const pins = usePinList(spaceId).data;
  const query = useQuery(savedViewsOptions(spaceId, scope), teamQueryClient);
  const views = query.data ?? EMPTY_VIEWS;
  const loaded = !query.isPending || !spaceId;
  // 增删改之后让列表重取；别处改了由 `issue_view:` 事件规则失效
  const refresh = useCallback(() => {
    if (spaceId) void teamQueryClient.invalidateQueries({ queryKey: savedViewKeys.all(spaceId) });
  }, [spaceId]);
  const pinOf = (viewId: string) =>
    pins?.find((p) => p.item_type === 'view' && p.item_id === viewId);
  return { views, loaded, refresh, pinOf };
}

/** 改一个保存的视图（带版本号）；409 换成「已被他人修改」的提示。 */
async function patchView(view: SavedView, body: Record<string, unknown>): Promise<SavedView> {
  return teamApi.patch<SavedView>(`/team/v1/issue-views/${view.id}`, {
    ...body,
    expected_revision: view.revision,
  });
}

function useViewError(): (e: unknown) => string {
  const { t } = useTranslation('teamIssueViews');
  return (e) => {
    const err = decodeTeamError(e);
    return err.status === 409 ? t('conflict') : err.message;
  };
}

export function useCanManageView(): (view: SavedView) => boolean {
  const me = useIssueCatalog().me;
  return (view) =>
    !!me &&
    (view.user_id === me.user_id || (view.shared && (me.role === 'owner' || me.role === 'admin')));
}

// ---------------------------------------------------------------------------
// 视图下拉里的「保存的视图」一组（全部任务 + 个人 + 团队）；「保存」放工具栏右边，保存当前视图 / 管理也在视图下拉里
// ---------------------------------------------------------------------------

/** 「全部任务」在单选组里的值（视图 id 不会是它） */
const ALL = '__all';

export function SavedViewItems({
  views,
  activeId,
  onSelect,
}: {
  views: SavedView[];
  activeId: string | null;
  onSelect: (id: string | null) => void;
}) {
  const { t } = useTranslation('teamIssueViews');
  const me = useIssueCatalog().me;
  // 没有保存的视图时不出：不然「全部任务」和「全部」是一个意思
  if (!views.length) return null;
  const personal = views.filter((v) => !v.shared && v.user_id === me?.user_id);
  const team = views.filter((v) => v.shared);
  const item = (v: SavedView) => (
    <DropdownMenuRadioItem key={v.id} value={v.id} title={v.name}>
      {v.shared && <Users className="mr-2 h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" aria-hidden />}
      <span className="truncate">{v.name}</span>
    </DropdownMenuRadioItem>
  );
  const group = (label: string) => <DropdownMenuLabel className="pb-0.5 pt-1 font-normal">{label}</DropdownMenuLabel>;
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuRadioGroup value={activeId ?? ALL} onValueChange={(v) => onSelect(v === ALL ? null : v)} aria-label={t('bar')}>
        <DropdownMenuRadioItem value={ALL}>{t('all')}</DropdownMenuRadioItem>
        {personal.length > 0 && group(t('personal'))}
        {personal.map(item)}
        {team.length > 0 && group(t('team'))}
        {team.map(item)}
      </DropdownMenuRadioGroup>
    </>
  );
}

/** 选中的视图改过了、自己能改：「保存」写回这个视图。保存当前视图、管理在视图下拉里（任务页 ViewMenu）。 */
export function ViewActions({
  views,
  activeId,
  dirty,
  config,
  onSaved,
}: {
  views: SavedView[];
  activeId: string | null;
  dirty: boolean;
  config: ViewConfig;
  onSaved: (view: SavedView) => void;
}) {
  const { t } = useTranslation('teamIssueViews');
  const canManage = useCanManageView();
  const [error, setError] = useState<string | null>(null);
  const viewError = useViewError();
  const active = views.find((v) => v.id === activeId) ?? null;

  const update = async () => {
    if (!active) return;
    try {
      const { scope = ISSUES_SCOPE, my_scope } = active.config;
      onSaved(await patchView(active, { config: { ...config, scope, ...(my_scope ? { my_scope } : {}) } }));
      setError(null);
    } catch (e) {
      setError(viewError(e));
    }
  };

  return (
    <>
      {error && <span className="shrink-0 text-xs text-[var(--error-fg)]">{error}</span>}
      {active && dirty && canManage(active) && (
        <Button variant="secondary" size="xs" compact onClick={() => void update()}>
          {t('save')}
        </Button>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// 保存
// ---------------------------------------------------------------------------

/** 和新建任务同一套弹窗：大标题 + 一句说明 + 右上角 ×，正文和底部按钮 */
function Modal({
  open,
  onOpenChange,
  title,
  subtitle,
  children,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  title: string;
  subtitle?: string;
  children: React.ReactNode;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-fit max-h-[80vh] w-[520px] max-w-[calc(100vw-32px)] flex-col"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          <DialogHeader title={title} subtitle={subtitle} />
          <div className="flex min-h-0 flex-col gap-3 px-6 pb-5 pt-2">{children}</div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function SaveViewDialog({
  spaceId,
  open,
  onOpenChange,
  config,
  scope = ISSUES_SCOPE,
  myScope,
  onSaved,
}: {
  spaceId: string;
  open: boolean;
  onOpenChange: (v: boolean) => void;
  config: ViewConfig;
  scope?: 'issues' | 'my';
  myScope?: MyIssuesScope;
  onSaved: (view: SavedView) => void;
}) {
  const { t } = useTranslation('teamIssueViews');
  const [name, setName] = useState('');
  const [shared, setShared] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (open) {
      setName('');
      setShared(false);
      setError(null);
    }
  }, [open]);
  const submit = async () => {
    if (!name.trim()) return;
    setBusy(true);
    try {
      const view = await teamApi.post<SavedView>(`/team/v1/spaces/${spaceId}/issue-views`, {
        name: name.trim(),
        shared: scope === ISSUES_SCOPE && shared,
        config: { ...config, scope, ...(scope === 'my' && myScope ? { my_scope: myScope } : {}) },
      });
      onSaved(view);
      onOpenChange(false);
    } catch (e) {
      setError(decodeTeamError(e).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} onOpenChange={onOpenChange} title={t('saveTitle')}>
      <input
        autoFocus
        aria-label={t('name')}
        placeholder={t('namePlaceholder')}
        maxLength={80}
        className="h-10 rounded-full border border-[var(--settings-input-border)] bg-[var(--settings-input-bg)] px-4 text-sm outline-none placeholder:text-[var(--chat-input-placeholder-subtle)]"
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) void submit();
        }}
      />
      {scope === ISSUES_SCOPE && <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={shared} onChange={(e) => setShared(e.target.checked)} />
        {t('shareWithTeam')}
      </label>}
      <div className="mt-2 flex items-center justify-end gap-2">
        {error && <span className="mr-auto text-xs text-[var(--error-fg)]">{error}</span>}
        <Button variant="secondary" size="md" onClick={() => onOpenChange(false)}>
          {t('cancel')}
        </Button>
        {/* 没填名字时主按钮淡到 30%，和能点的黑色一眼分开 */}
        <Button
          variant="cta"
          size="md"
          className="disabled:opacity-30"
          disabled={!name.trim()}
          loading={busy}
          onClick={() => void submit()}
        >
          {t('saveSubmit')}
        </Button>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// 管理
// ---------------------------------------------------------------------------

/** 管理里的一行：抓手拖动排序；自己改不了的视图（别人共享的）不能拖，留一个同宽的空位 */
function ViewRow({ id, sortable, label, children }: { id: string; sortable: boolean; label: string; children: ReactNode }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id, disabled: !sortable });
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      role="listitem"
      data-view-id={id}
      className={cn(
        'flex items-center gap-2 rounded-md bg-[var(--surface)] px-1 py-1 hover:bg-[var(--surface-hover)]',
        isDragging && DRAG_LIFTED,
      )}
    >
      {sortable ? (
        <button
          type="button"
          aria-label={label}
          className="flex h-7 w-4 shrink-0 cursor-grab touch-none items-center justify-center rounded-sm text-[var(--text-tertiary)] hover:text-[var(--text-secondary)] active:cursor-grabbing"
          {...attributes}
          {...listeners}
        >
          <GripVertical className="h-3.5 w-3.5" />
        </button>
      ) : (
        <span className="h-7 w-4 shrink-0" />
      )}
      {children}
    </div>
  );
}

export function ManageViewsDialog({
  spaceId,
  open,
  onOpenChange,
  views,
  pinOf,
  onDeleted,
}: {
  spaceId: string;
  open: boolean;
  onOpenChange: (v: boolean) => void;
  views: SavedView[];
  pinOf: (viewId: string) => PinRow | undefined;
  onDeleted: (id: string) => void;
}) {
  const { t } = useTranslation('teamIssueViews');
  const canManage = useCanManageView();
  const dialog = useOptionalConfirmDialog();
  const [error, setError] = useState<string | null>(null);
  const viewError = useViewError();
  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      setError(null);
    } catch (e) {
      setError(viewError(e));
    }
  };
  // 同一个视图上的修改排队发，每次用上一次返回的版本号：改名（失焦就发）紧接着点「共享」时，
  // 两个请求都拿渲染时的旧版本号，后一个必撞「已被他人修改」
  const revisions = useRef(new Map<string, number>());
  const queues = useRef(new Map<string, Promise<unknown>>());
  const patch = (view: SavedView, body: Record<string, unknown>): Promise<SavedView> => {
    const send = () =>
      patchView({ ...view, revision: Math.max(revisions.current.get(view.id) ?? 0, view.revision) }, body).then((saved) => {
        revisions.current.set(view.id, saved.revision);
        return saved;
      });
    const next = (queues.current.get(view.id) ?? Promise.resolve()).then(send, send);
    queues.current.set(view.id, next.catch(() => undefined));
    return next;
  };
  // 拖完先按新顺序画，保存的是被拖那一个视图的 position（夹在新邻居之间）；服务端列表变了（含失败）就按它重来
  const [order, setOrder] = useState(views);
  useEffect(() => setOrder(views), [views]);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    const from = order.findIndex((v) => v.id === active.id);
    const to = over ? order.findIndex((v) => v.id === over.id) : -1;
    const moved = order[from];
    if (!moved || to < 0 || from === to || !canManage(moved)) return;
    const next = arrayMove(order, from, to);
    setOrder(next);
    const position = positionAt(next.filter((v) => v.id !== moved.id), to);
    void patch(moved, { position }).then(
      () => setError(null),
      (e) => {
        setOrder(views);
        toast.error(viewError(e));
      },
    );
  };
  return (
    <Modal open={open} onOpenChange={onOpenChange} title={t('manageTitle')}>
      <div className="flex max-h-[60vh] flex-col gap-1 overflow-auto" role="list">
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
        <SortableContext items={order.map((v) => v.id)} strategy={verticalListSortingStrategy}>
        {order.map((v) => {
          const editable = canManage(v);
          const pin = pinOf(v.id);
          return (
            <ViewRow key={v.id} id={v.id} sortable={editable} label={t('reorder', { name: v.name })}>
              <input
                aria-label={t('name')}
                defaultValue={v.name}
                disabled={!editable}
                maxLength={80}
                className="h-7 min-w-0 flex-1 rounded-md bg-transparent px-1.5 text-sm outline-none focus:ring-1 focus:ring-[var(--border-default)]"
                onBlur={(e) => {
                  const name = e.target.value.trim();
                  if (name && name !== v.name)
                    void run(() => patch(v, { name }));
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) (e.target as HTMLInputElement).blur();
                }}
              />
              <label
                className={cn(
                  'flex shrink-0 items-center gap-1 text-xs',
                  !editable && 'opacity-50',
                )}
              >
                <input
                  type="checkbox"
                  aria-label={t('shareWithTeam')}
                  checked={v.shared}
                  disabled={!editable}
                  onChange={(e) =>
                    void run(() => patch(v, { shared: e.target.checked }))
                  }
                />
                {t('shared')}
              </label>
              <TeamTip text={pin ? t('unpin') : t('pin')}>
                <button
                  type="button"
                  aria-label={pin ? t('unpin') : t('pin')}
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md hover:bg-[var(--surface-chip)]"
                  onClick={() =>
                    void run(() =>
                      pin
                        ? teamApi.del(`/team/v1/pins/${pin.id}`)
                        : teamApi.post(`/team/v1/spaces/${spaceId}/pins`, {
                            item_type: 'view',
                            item_id: v.id,
                          }),
                    )
                  }
                >
                  {pin ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
                </button>
              </TeamTip>
              <TeamTip text={t('delete')}>
                <span className="inline-flex">
                  <button
                    type="button"
                    aria-label={t('delete')}
                    disabled={!editable}
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--error-fg)] hover:bg-[var(--surface-chip)] disabled:opacity-40"
                    onClick={async () => {
                      const okToDelete = dialog
                        ? await dialog.confirm({
                            title: t('deleteTitle'),
                            // 只有自己看得到的视图不吓人说「对所有人删除」
                            description: t(v.shared ? 'deleteDescription' : 'deletePersonalDescription', { name: v.name }),
                            confirmText: t('delete'),
                            cancelText: t('cancel'),
                            confirmVariant: 'destructive',
                          })
                        : true;
                      if (!okToDelete) return;
                      await run(async () => {
                        await teamApi.del(`/team/v1/issue-views/${v.id}`);
                        onDeleted(v.id);
                      });
                    }}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </span>
              </TeamTip>
            </ViewRow>
          );
        })}
        </SortableContext>
        </DndContext>
        {views.length === 0 && <p className="text-sm text-[var(--text-tertiary)]">{t('empty')}</p>}
      </div>
      {error && <span className="text-xs text-[var(--error-fg)]">{error}</span>}
    </Modal>
  );
}
