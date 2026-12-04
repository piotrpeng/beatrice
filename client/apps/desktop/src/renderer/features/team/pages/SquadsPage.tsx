/**
 * 小队列表（照 Multica squads-page）：页头照 Solo 自动化页（图标 + 标题 + 共 N 个 + 深色「新建小队」），
 * 「我的 / 全部 / 已归档」切换（页头的「共 N 个」跟着当前切换），表格放在设置卡片同款底上：小队（头像 + 名称 + 描述）| 队长 | 成员（头像叠放 + N 人）|
 * 创建者 | 创建时间；页面窄时收起创建者、创建时间两列。没有小队时是带说明的空状态。行菜单归档（创建者与 owner/admin）。
 * 工具条照 Multica squads-page：按队长 / 创建者筛选，「显示」里排序（名称 / 成员数 / 创建时间）和列开关，表头也能点着排；
 * Multica 小队列表没有多选，这里也没有。
 * 收到 `squad:*` / `reset` 重取。
 */
import { Archive, MoreHorizontal, Plus, Users } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { toast } from '@/lib/toast';

import { teamApi } from '../api';
import { useContextMenu } from '../components/contextMenu';
import { LoadFailed, SkeletonRows } from '../components/LoadStates';
import {
  countBy,
  countTrailing,
  filterRows,
  ListDisplayMenu,
  ListFilterMenu,
  sortRows,
  SortTh,
  useListView,
  type ListView,
} from '../components/ListToolbar';
import { TeamPage } from '../components/TeamPage';
import { teamQueryClient } from '../query/client';
import { squadAllListOptions } from '../query/queries';
import { squadKeys } from '../query/pageQueries';
import { EmptyState, NoMatches } from '../inbox/EmptyState';
import { ActorAvatar, ActorFace } from '../avatar/ActorAvatar';
import { teamPath, useTeamSpaceId } from '../nav';
import { CreateSquadDialog } from '../squads/CreateSquadDialog';
import { AvatarStack } from '@/components/avatar/AvatarStack';
import {
  formatDate,
  squadErrorText,
  squadPath,
  SQUAD_CARD,
  useEmployees,
  useSquadViewer,
  wireable,
  type Squad,
} from '../squads/squadData';

type Scope = 'mine' | 'all' | 'archived';
type SortField = 'name' | 'members' | 'created';
type Column = 'members' | 'creator' | 'created';

/** 照 Multica SQUAD_SORT_DEFAULT_DIRECTION；默认显示的列沿用改版前的表格（Multica 默认藏起创建时间） */
const SORT_DIR = { name: 'asc', members: 'desc', created: 'desc' } as const;
const DEFAULT_VIEW: ListView<SortField, Column> = { sort: 'name', dir: 'asc', hidden: [], filters: {} };
const sortValue = (field: SortField) => (s: Squad): string | number =>
  field === 'members' ? s.member_count : field === 'created' ? Date.parse(s.created_at) : s.name;
const DIMS = { leader: (s: Squad) => s.leader_id, creator: (s: Squad) => s.creator_id };

/** 表格宽度不到这个数时收起「创建者」「创建时间」（900 宽窗口、侧栏展开时） */
const SHOW_META_WIDTH = 720;

export function SquadsPage() {
  const spaceId = useTeamSpaceId();
  return (
    <SquadsList spaceId={spaceId} />
  );
}

function SquadsList({ spaceId }: { spaceId: string }) {
  const { t, i18n } = useTranslation('teamSquads');
  const tl = useTranslation('team').t;
  const { confirm } = useConfirmDialog();
  const navigate = useNavigate();
  const { myId, isAdmin, members } = useSquadViewer(spaceId);
  const employees = useEmployees(spaceId);
  const query = useQuery(squadAllListOptions(spaceId), teamQueryClient);
  /** 取失败时 squads 保持 null（不冒充「还没有小队」），页面显示失败态和「重试」 */
  const squads: Squad[] | null = query.data ?? null;
  const loadError = squads === null && query.error ? { error: query.error } : null;
  const [scope, setScope] = useState<Scope>('all');
  const [creating, setCreating] = useState(false);

  const load = useCallback(() => void teamQueryClient.invalidateQueries({ queryKey: squadKeys.all(spaceId) }), [spaceId]);

  const lists = useMemo(() => {
    const all = (squads ?? []).filter((s) => !s.archived_at);
    return {
      all,
      mine: all.filter((s) => myId && s.creator_id === myId),
      archived: (squads ?? []).filter((s) => s.archived_at),
    };
  }, [squads, myId]);
  const list = useListView<SortField, Column>(`team.squads.view.${spaceId}`, DEFAULT_VIEW, SORT_DIR);
  const { view } = list;
  const scopeRows = lists[scope];
  const rows = useMemo(
    () => sortRows(filterRows(scopeRows, view.filters, DIMS), view.dir, sortValue(view.sort), (s) => s.name),
    [scopeRows, view.filters, view.sort, view.dir],
  );
  // 筛选选项从当前范围里没筛的那些算（照 Multica）
  const filterDims = useMemo(() => {
    const option = (dim: keyof typeof DIMS, name: (s: Squad) => string, type: string) => {
      const counts = countBy(scopeRows, DIMS[dim]);
      return [...counts].map(([id, n]) => {
        const label = name(scopeRows.find((s) => DIMS[dim](s) === id)!);
        return { value: id, label, icon: <ActorAvatar name={label} type={type} id={id} size="sm" />, trailing: countTrailing(n) };
      });
    };
    return [
      { key: 'leader', label: t('table.leader'), options: option('leader', (s) => s.leader_name, 'employee') },
      { key: 'creator', label: t('table.creator'), options: option('creator', (s) => s.creator_name, 'member') },
    ];
  }, [scopeRows, t]);
  const filtered = Object.values(view.filters).some((v) => v.length > 0);
  const none = squads !== null && lists.all.length === 0 && lists.archived.length === 0;
  const boxRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(Number.POSITIVE_INFINITY);
  useEffect(() => {
    const el = boxRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, [none]);
  const showMeta = width >= SHOW_META_WIDTH;
  const show = (c: Column) => list.visible(c) && (c === 'members' || showMeta);

  // 行上右键弹「…」那份菜单：整张表一份，记住右键的是哪个小队
  const ctx = useContextMenu();
  const [menuId, setMenuId] = useState<string | null>(null);
  // 没归档的：归档、删除；已归档的只剩删除
  const rowItems = (squad: Squad) => (
    <>
      {!squad.archived_at && (
        <DropdownMenuItem className="text-[var(--error-fg)]" onSelect={() => void remove(squad, 'archive')}>
          {t('archive.action')}
        </DropdownMenuItem>
      )}
      <DropdownMenuItem className="text-[var(--error-fg)]" onSelect={() => void remove(squad, 'delete')}>
        {t('delete.action')}
      </DropdownMenuItem>
    </>
  );
  const remove = async (squad: Squad, kind: 'archive' | 'delete') => {
    const ok = await confirm({
      title: t(`${kind}.title`),
      description: t(`${kind}.description`, { name: squad.name }),
      confirmText: t(`${kind}.confirm`),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    try {
      await teamApi.del(`${squadPath(squad.id)}${kind === 'delete' ? '?permanent=true' : ''}`);
      toast.success(t(`${kind}.success`));
      load();
    } catch (error) {
      toast.error(squadErrorText(t, error));
    }
  };

  const newButton = (size: 'sm' | 'md') => (
    <Button variant="cta" size={size} compact onClick={() => setCreating(true)}>
      <Plus className="h-3.5 w-3.5" />
      {t('page.new')}
    </Button>
  );
  const th = 'whitespace-nowrap px-3 py-2 font-normal';
  const sortTh = (field: SortField, className: string) => (
    <SortTh className={className} label={t(`table.${field}`)} active={view.sort === field} dir={view.dir} onSort={() => list.toggleSort(field)} />
  );

  return (
    <TeamPage headerVariant="list"
      title={t('page.title')}
      icon={Users}
      count={squads !== null ? t('page.count', { count: scopeRows.length }) : undefined}
      actions={squads !== null && !none && newButton('md')}
    >
      {none ? (
        <EmptyState icon={Users} title={t('page.empty')} hint={t('page.emptyDescription')} action={newButton('sm')} />
      ) : (
        <div className="flex flex-col gap-3 px-6 py-4">
          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl<Scope>
              aria-label={t('page.scope')}
              value={scope}
              height={28}
              optionHeight={24}
              onValueChange={setScope}
              options={(['mine', 'all', 'archived'] as Scope[]).map((s) => ({
                value: s,
                label: `${t(`scope.${s}`)} ${lists[s].length}`,
              }))}
            />
            {filtered && (
              <span className="text-xs tabular-nums text-[var(--text-secondary)]" title={tl('list.resultTitle')}>
                {tl('list.resultCount', { shown: rows.length, total: scopeRows.length })}
              </span>
            )}
            <div className="ml-auto flex items-center gap-1">
              <ListFilterMenu dims={filterDims} filters={view.filters} onToggle={list.toggleFilter} onClear={list.clearFilters} />
              <ListDisplayMenu<SortField, Column>
                sorts={[
                  { value: 'name', label: t('table.name') },
                  { value: 'members', label: t('table.members') },
                  { value: 'created', label: t('table.created') },
                ]}
                sort={view.sort}
                dir={view.dir}
                onSort={list.setSort}
                onDir={list.setDir}
                columns={(['members', 'creator', 'created'] as Column[]).map((c) => ({ value: c, label: t(`table.${c}`) }))}
                visible={list.visible}
                onToggleColumn={list.toggleColumn}
              />
            </div>
          </div>
          <div ref={boxRef} className={`${SQUAD_CARD} overflow-hidden`}>
            {squads !== null && rows.length === 0 ? (
              filtered && scopeRows.length > 0 ? (
                <NoMatches title={t('page.noMatch')} hasFilters={filtered} onReset={list.clearFilters} />
              ) : scope === 'archived' ? (
                <EmptyState icon={Archive} title={t('page.archivedEmpty')} compact />
              ) : (
                <EmptyState icon={Users} title={t('page.mineEmpty')} compact />
              )
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-13">
                  <thead>
                    <tr className="border-b border-[var(--settings-theme-card-border)] text-left text-12 text-[var(--text-secondary)]">
                      {sortTh('name', `${th} pl-4`)}
                      <th className={th}>{t('table.leader')}</th>
                      {show('members') && sortTh('members', th)}
                      {show('creator') && <th className={th}>{t('table.creator')}</th>}
                      {show('created') && sortTh('created', th)}
                      <th className="w-10" />
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((s) => {
                      const canManage = isAdmin || s.creator_id === myId;
                      return (
                        <tr
                          key={s.id}
                          className="cursor-pointer border-b border-[var(--settings-theme-card-border)] last:border-0 hover:bg-[var(--surface-hover)]"
                          onClick={() => navigate(teamPath(spaceId, `squads/${s.id}`))}
                          onContextMenu={
                            canManage
                              ? (e) => {
                                  setMenuId(s.id);
                                  ctx.onContextMenu(e);
                                }
                              : undefined
                          }
                        >
                          <td className="w-full max-w-0 py-2.5 pl-4 pr-3">
                            <div className="flex min-w-0 items-center gap-2.5">
                              <ActorFace type="squad" id={s.id} name={s.name} avatar={s.avatar} size="lg" />
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5">
                                  <span className="truncate font-medium text-[var(--text-primary)]">{s.name}</span>
                                  {s.archived_at && (
                                    <span className="shrink-0 rounded bg-[var(--surface-chip)] px-1 text-[10px] text-[var(--text-tertiary)]">
                                      {t('detail.archived')}
                                    </span>
                                  )}
                                </div>
                                {s.description && (
                                  <div className="truncate text-12 text-[var(--text-secondary)]">{s.description}</div>
                                )}
                              </div>
                            </div>
                          </td>
                          <td className="whitespace-nowrap px-3">
                            <span className="flex max-w-44 items-center gap-1.5">
                              <ActorAvatar name={s.leader_name} type="employee" id={s.leader_id} hoverCard size="sm" />
                              <span className="truncate">{s.leader_name}</span>
                            </span>
                          </td>
                          {show('members') && (
                            <td className="whitespace-nowrap px-3">
                              <MemberStack squad={s} label={t('table.memberCount', { count: s.member_count })} />
                            </td>
                          )}
                          {show('creator') && (
                            <td className="whitespace-nowrap px-3">
                              <span className="flex max-w-44 items-center gap-1.5">
                                <ActorAvatar name={s.creator_name} type="member" id={s.creator_id} hoverCard size="sm" />
                                <span className="truncate">{s.creator_name}</span>
                              </span>
                            </td>
                          )}
                          {show('created') && (
                            <td className="whitespace-nowrap px-3 text-[var(--text-secondary)]">
                              {formatDate(s.created_at, i18n.language)}
                            </td>
                          )}
                          <td className="pr-2 text-right" onClick={(e) => e.stopPropagation()}>
                            {canManage && (
                              <DropdownMenu>
                                <DropdownMenuTrigger asChild>
                                  <Button size="xs" variant="secondary" tone="quiet" compact
                                    aria-label={t('page.rowMenu', { name: s.name })}>
                                    <MoreHorizontal size={14} />
                                  </Button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent align="end">{rowItems(s)}</DropdownMenuContent>
                              </DropdownMenu>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                {squads === null &&
                  (loadError ? (
                    <LoadFailed
                      title={t('page.loadFailedTitle')}
                      message={squadErrorText(t, loadError.error)}
                      onRetry={() => void query.refetch()}
                    />
                  ) : (
                    <SkeletonRows rows={5} />
                  ))}
              </div>
            )}
          </div>
        </div>
      )}
      {(() => {
        const squad = rows.find((s) => s.id === menuId);
        return squad && ctx.menu(rowItems(squad));
      })()}
      <CreateSquadDialog
        open={creating}
        onOpenChange={setCreating}
        spaceId={spaceId}
        myId={myId}
        leaders={wireable(employees, isAdmin)}
        members={members}
        onCreated={(squad) => {
          toast.success(t('create.created'));
          navigate(teamPath(spaceId, `squads/${squad.id}`));
        }}
      />
    </TeamPage>
  );
}

/** 成员列：前三个头像叠放，人数超过三个再叠一个同形的「+N」标（照 Multica），后面写「N 人」；悬停看全部名字。 */
function MemberStack({ squad, label }: { squad: Squad; label: string }) {
  return (
    <span className="flex items-center gap-2" title={squad.member_preview.map((m) => m.name).join('、')}>
      <AvatarStack size="md" more={squad.member_count - squad.member_preview.length}>
        {squad.member_preview.map((m) => (
          <ActorAvatar key={`${m.member_type}:${m.member_id}`} name={m.name} type={m.member_type} id={m.member_id} hoverCard size="md" />
        ))}
      </AvatarStack>
      <span className="text-12 text-[var(--text-secondary)]">{label}</span>
    </span>
  );
}
