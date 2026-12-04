/**
 * 设置·快捷操作（照 Multica quick-actions-tab）：表格（名称、执行者、可见范围、使用次数、更新时间）+
 * 新建 / 编辑对话框；行菜单编辑、归档 / 恢复、删除。归档的排在后面、变灰。
 * 团队操作只有 owner/admin 能建和管；成员管自己的私有操作。
 */
import {
  Archive,
  ArchiveRestore,
  Globe,
  Lock,
  MoreHorizontal,
  Pencil,
  Plus,
  Search,
  Trash2,
  TriangleAlert,
  Zap,
} from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { toast } from '@/lib/toast';
import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { cn } from '@/lib/utils';

import { teamApi } from '../../api';
import { useContextMenu } from '../../components/contextMenu';
import { matchesPinyin } from '../../employees/activity';
import { useTeamSpaceId } from '../../nav';
import { teamQueryClient } from '../../query/client';
import { employeeListOptions, squadListOptions } from '../../query/queries';
import {
  QuickActionDialog,
  type QuickActionForm,
  type TargetEmployee,
  type TargetSquad,
} from '../../quick-actions/QuickActionDialog';
import {
  quickActionErrorText,
  quickActionPath,
  quickActionsPath,
  useQuickActions,
  type QuickAction,
} from '../../quick-actions/model';
import { useSquadViewer } from '../../squads/squadData';
import { SettingsTab } from './SettingsLayout';
import './quick-actions.css';

/** 执行者目录：数字员工（含 access、can_invoke）与小队，和别处共用同一份缓存。 */
function useTargets(spaceId: string) {
  const employees = useQuery(employeeListOptions(spaceId), teamQueryClient).data;
  const squads = useQuery(squadListOptions(spaceId), teamQueryClient).data;
  return {
    employees: useMemo(() => (employees ?? []).filter((e) => !e.archived_at) as unknown as TargetEmployee[], [employees]),
    squads: useMemo(() => (squads ?? []).filter((q) => !q.archived_at) as unknown as TargetSquad[], [squads]),
  };
}

function TargetLine({ action }: { action: QuickAction }) {
  const { t } = useTranslation('teamQuickActions');
  if (!action.target_type) return <span>{t('executor.none')}</span>;
  if (action.target_missing) {
    return (
      <span className="inline-flex items-center gap-1 text-[var(--error-fg)]">
        <TriangleAlert size={12} />
        {t('table.targetMissing')}
      </span>
    );
  }
  // 团队操作的目标后来变成私有：照常显示，但标黄，点了会被拒
  const mismatched = action.visibility === 'public' && !action.target_public;
  return (
    <span className={cn('inline-flex min-w-0 items-center gap-1', mismatched && 'text-[var(--warning-fg)]')}>
      {mismatched && <TriangleAlert size={12} />}
      <span className="truncate">{action.target_name}</span>
      {!action.target_public && <span className="shrink-0">· {t('table.targetPrivate')}</span>}
    </span>
  );
}

export function QuickActionsSettings() {
  const { t, i18n } = useTranslation('teamQuickActions');
  const { confirm } = useConfirmDialog();
  const spaceId = useTeamSpaceId();
  const { myId, isAdmin } = useSquadViewer(spaceId);
  const { actions, loaded, refresh } = useQuickActions(spaceId, true);
  const { employees, squads } = useTargets(spaceId);
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<QuickAction | null>(null);
  const [creating, setCreating] = useState(false);
  // 行上右键弹「…」那份菜单，记住右键的是哪一行
  const ctx = useContextMenu();
  const [menuId, setMenuId] = useState<string | null>(null);
  const rowMenu = (a: QuickAction) => (
    <>
      <DropdownMenuItem onSelect={() => setEditing(a)}>
        <Pencil size={14} className="mr-2" />
        {t('table.edit')}
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => void toggleArchive(a)}>
        {a.status === 'active' ? <Archive size={14} className="mr-2" /> : <ArchiveRestore size={14} className="mr-2" />}
        {a.status === 'active' ? t('table.archive') : t('table.restore')}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem className="text-[var(--error-fg)]" onSelect={() => void remove(a)}>
        <Trash2 size={14} className="mr-2" />
        {t('table.delete')}
      </DropdownMenuItem>
    </>
  );

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return [...actions]
      .sort((a, b) => (a.status === b.status ? 0 : a.status === 'active' ? -1 : 1))
      .filter((a) => !q || a.name.toLowerCase().includes(q) || matchesPinyin(a.name, q) || a.target_name.toLowerCase().includes(q));
  }, [actions, query]);

  const canManage = (a: QuickAction) => (a.visibility === 'public' ? isAdmin : a.created_by === myId);

  const save = async (form: QuickActionForm) => {
    if (editing) await teamApi.patch(quickActionPath(editing.id), form);
    else await teamApi.post(quickActionsPath(spaceId), form);
    toast.success(editing ? t('toast.saved') : t('toast.created'));
    refresh();
  };

  const toggleArchive = async (a: QuickAction) => {
    try {
      await teamApi.patch(quickActionPath(a.id), { status: a.status === 'active' ? 'archived' : 'active' });
      refresh();
    } catch (error) {
      toast.error(quickActionErrorText(t, error));
    }
  };

  const remove = async (a: QuickAction) => {
    const ok = await confirm({
      title: t('delete.title', { name: a.name }),
      description: t('delete.description'),
      confirmText: t('delete.confirm'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    try {
      await teamApi.del(quickActionPath(a.id));
      toast.success(t('toast.deleted'));
      refresh();
    } catch (error) {
      toast.error(quickActionErrorText(t, error));
    }
  };

  return (
    <SettingsTab>
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Search size={14} className="pointer-events-none absolute left-3 top-1/2 z-[1] -translate-y-1/2 text-[var(--text-tertiary)]" />
          <Input className="w-full max-w-sm" inputClassName="pl-8" value={query} onChange={setQuery}
            placeholder={t('page.search')} ariaLabel={t('page.search')} />
        </div>
        <Button size="sm" variant="cta" onClick={() => setCreating(true)}>
          <Plus size={14} className="mr-1" />
          {t('page.new')}
        </Button>
      </div>
      <div className={cn(SETTINGS_CARD_CLASS, 'team-quick-action-card overflow-hidden')}>
        <div role="table">
          <div role="row" className="team-quick-action-head border-b border-[var(--border-default)] px-3 py-2 text-12 text-muted-foreground">
            <span role="columnheader">{t('table.name')}</span>
            <span role="columnheader">{t('table.target')}</span>
            <span role="columnheader">{t('table.visibility')}</span>
            <span role="columnheader">{t('table.usage')}</span>
            <span role="columnheader">{t('table.updated')}</span>
            <span role="columnheader" />
          </div>
          {rows.map((a) => (
            <div
              key={a.id}
              role="row"
              className={cn('team-quick-action-row items-center border-b border-[var(--border-default)] px-3 py-2.5 last:border-0',
                a.status !== 'active' && 'opacity-60')}
              onContextMenu={canManage(a) ? (event) => { setMenuId(a.id); ctx.onContextMenu(event); } : undefined}
            >
              <div role="cell" className="min-w-0">
                <div className="flex min-w-0 items-center gap-2 text-13">
                  <Zap size={14} className="shrink-0 text-muted-foreground" />
                  <span className="min-w-0 truncate font-medium" title={a.name}>{a.name}</span>
                  {a.status !== 'active' && (
                    <span className="shrink-0 rounded border border-[var(--border-default)] px-1 text-11 text-muted-foreground">
                      {t('table.archived')}
                    </span>
                  )}
                </div>
                {a.description && <div className="truncate pl-[22px] text-12 text-muted-foreground">{a.description}</div>}
              </div>
              <div className="team-quick-action-details min-w-0 text-12 text-muted-foreground">
                <div role="cell" className="min-w-0 max-w-full truncate"><TargetLine action={a} /></div>
                <span role="cell" className="inline-flex items-center gap-1">
                  {a.visibility === 'public' ? <Globe size={12} /> : <Lock size={12} />}
                  {t(`visibility.${a.visibility}`)}
                </span>
                <span role="cell" className="tabular-nums">
                  {a.use_count === 0 ? t('table.neverUsed') : t('table.usedCount', { count: a.use_count })}
                </span>
                <span role="cell">{new Date(a.updated_at).toLocaleDateString(i18n.language)}</span>
              </div>
              <div role="cell" className="team-quick-action-menu text-right">
                {canManage(a) && (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button size="xs" variant="secondary" tone="quiet" compact aria-label={t('table.actions', { name: a.name })}>
                        <MoreHorizontal size={14} />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">{rowMenu(a)}</DropdownMenuContent>
                  </DropdownMenu>
                )}
                {menuId === a.id && ctx.menu(rowMenu(a))}
              </div>
            </div>
          ))}
        </div>
        {loaded && rows.length === 0 && (
          <div className="px-4 py-10 text-center">
            <Zap size={20} className="mx-auto text-muted-foreground" />
            <p className="mt-2 text-13 font-medium">{query ? t('page.noResults') : t('page.emptyTitle')}</p>
          </div>
        )}
      </div>
      <QuickActionDialog
        open={creating || editing !== null}
        onOpenChange={(open) => {
          if (!open) {
            setCreating(false);
            setEditing(null);
          }
        }}
        action={editing}
        isAdmin={isAdmin}
        employees={employees}
        squads={squads}
        onSubmit={save}
      />
    </SettingsTab>
  );
}
