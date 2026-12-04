/**
 * 空间唤醒清单（照 Multica autopilots/components/workspace-wakeups.tsx），自动化页的「唤醒」页签：
 * 范围 进行中 / 已暂停 / 已结束；来源 / 触发 / 唤醒对象筛选 + 搜索（任务编号、标题、数字员工）；
 * 列 规则 / 任务 / 触发 / 目标 / 来源 / 状态 / 运行状态 / 近 7 天运行；
 * 每行悬停出铅笔（原地改指令），行尾直接是开关 / 取消本次执行 / 再次启用 / 重新设置时间，系统规则也能开关；
 * 页头「新建唤醒」先挑任务、再填同一份表单；批量停用失败的规则保留勾选，可重试。清单跟随实时事件更新。
 * 范围是表格上方的筛选 chip（和任务列表同款），表格和「自动化」页签是同一种卡片表格。
 */
import { ChevronDown, ChevronLeft, ListChecks, Pencil, Plus, Search } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate } from 'react-router-dom';

import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { TeamTip } from '../components/TeamTip';
import { teamApi } from '../api';
import { useConditionNames } from './useConditionNames';
import { IssueSearchList } from '../issues/detail/IssueSearchList';
import { ActorFace } from '../avatar/ActorAvatar';
import { OptionsPicker, type PickerOption } from '../issues/pickers';
import type { TeamIssue } from '../issues/types';
import { teamPath, teamSettingsPath, useTeamSpaceId } from '../nav';
import { teamQueryClient } from '../query/client';
import { issueWakeupsOptions, wakeupInventoryOptions, wakeupKeys } from '../query/pageQueries';
import { useSpace } from '../spaces/useSpace';
import {
  CHILD_DONE_ENABLED_SETTING,
  childDonePath,
  describeTrigger,
  wakeupPath,
  wakeupState,
  type InventoryRow,
  type WakeupScope,
} from './model';
import { WakeupCreateForm } from './WakeupCreate';
import { Control, InstructionEditor, useWakeupActions } from './WakeupsSection';

const SCOPES: WakeupScope[] = ['active', 'paused', 'ended'];
const PAGE = 50;

function kindLabel(t: (k: string) => string, row: InventoryRow): string {
  if (row.kind === 'every' || row.kind === 'cron') return t('inventory.recurring');
  return t(row.kind === 'at' ? 'inventory.at' : 'inventory.event');
}

const KINDS = ['all', 'event', 'at', 'recurring'] as const;
const SOURCES = ['', 'member', 'employee', 'system'] as const;

const FILTER_BUTTON =
  'inline-flex h-8 max-w-44 items-center gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 text-12 hover:bg-[var(--surface-hover)]';

/** 一个筛选：点开就是列表，选中即生效（和任务列表的筛选同一个选择器） */
function FilterPick({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: PickerOption[];
  onChange: (value: string) => void;
}) {
  return (
    <OptionsPicker
      ariaLabel={label}
      searchable={options.length > 8}
      options={options}
      selected={[value]}
      onSelect={onChange}
      align="end"
      trigger={
        <button type="button" className={FILTER_BUTTON}>
          <span className="truncate">{options.find((o) => o.value === value)?.label ?? label}</span>
          <ChevronDown size={12} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
        </button>
      }
    />
  );
}

/** 铅笔：原地改这条规则的指令。清单不带指令，打开时现取这条任务的规则拿到最新指令与修订。 */
function InstructionPencil({
  row,
  disabled,
  onSaved,
}: {
  row: InventoryRow;
  disabled: boolean;
  onSaved: () => void;
}) {
  const { t } = useTranslation('teamWakeups');
  const [open, setOpen] = useState(false);
  const spaceId = useTeamSpaceId();
  // 改指令要带着最新修订：每次打开都重取这条任务的规则
  const query = useQuery({ ...issueWakeupsOptions(spaceId, row.issue_id, open), staleTime: 0 }, teamQueryClient);
  const rule = query.data?.find((w) => w.id === row.id) ?? null;
  const failed = query.isError || (query.isSuccess && !query.isFetching && !rule);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <TeamTip text={t('edit_instruction')}>
        <PopoverTrigger asChild>
          <button
            type="button"
            disabled={disabled}
            aria-label={t('edit_instruction')}
            className="rounded p-1 text-[var(--text-tertiary)] opacity-0 hover:bg-[var(--surface-hover)] focus-visible:opacity-100 disabled:hidden group-hover/wk:opacity-100 data-[state=open]:opacity-100"
          >
            <Pencil size={14} />
          </button>
        </PopoverTrigger>
      </TeamTip>
      <PopoverContent
        align="end"
        collisionPadding={8}
        aria-label={t('edit_instruction')}
        className="z-[10001] w-80 space-y-2 p-3"
      >
        {failed ? (
          <p className="text-12 text-[var(--error-fg)]">{t('inventory.load_error')}</p>
        ) : rule ? (
          <InstructionEditor
            wakeup={rule}
            startEditing
            onSaved={() => {
              setOpen(false);
              onSaved();
            }}
          />
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

/** 行尾：普通规则是开关 / 取消本次执行 / 再次启用 / 重新设置时间；系统规则（子任务结束时唤醒）是开关 */
function RowControl({ row, onChanged }: { row: InventoryRow; onChanged: () => void }) {
  const { t } = useTranslation('teamWakeups');
  const { busy, disable, enable } = useWakeupActions(row, onChanged);
  const [systemBusy, setSystemBusy] = useState(false);
  if (row.system_rule) {
    return (
      <Switch
        checked={row.enabled}
        disabled={systemBusy || !row.issue_open}
        aria-label={`${row.issue_identifier} · ${t('system.toggle')}`}
        onCheckedChange={(enabled) => {
          setSystemBusy(true);
          teamApi
            .put(childDonePath(row.issue_id), { enabled })
            .then(onChanged)
            .catch(() => toast.error(t('system.save_error')))
            .finally(() => setSystemBusy(false));
        }}
      />
    );
  }
  return (
    <Control
      wakeup={row}
      closed={!row.issue_open}
      busy={busy}
      onDisable={disable}
      onEnable={enable}
    />
  );
}

/** 空间清单的新建：唤醒属于某个任务，先挑任务（搜编号 / 标题），再填和任务侧栏同一份表单 */
function WorkspaceWakeupCreate({ spaceId, onCreated }: { spaceId: string; onCreated: () => void }) {
  const { t } = useTranslation('teamWakeups');
  const [open, setOpen] = useState(false);
  const [issue, setIssue] = useState<TeamIssue | null>(null);
  const close = () => {
    setOpen(false);
    setIssue(null);
  };
  return (
    <Popover open={open} onOpenChange={(next) => (next ? setOpen(true) : close())}>
      <PopoverTrigger asChild>
        <Button size="xs" variant="primary">
          <Plus size={12} /> {t('create.open')}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        collisionPadding={8}
        aria-label={t('create.title')}
        className="z-[10001] w-[420px] max-w-[calc(100vw-32px)] p-4"
      >
        <>
          {issue ? (
            <div className="flex flex-col gap-2">
              <button
                type="button"
                className="flex items-center gap-1 self-start text-12 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                onClick={() => setIssue(null)}
              >
                <ChevronLeft size={12} aria-hidden />
                <span className="text-[var(--text-tertiary)]">{issue.identifier}</span>{' '}
                {issue.title}
              </button>
              <WakeupCreateForm
                issueId={issue.id}
                defaultEmployeeId={
                  issue.assignee_type === 'employee' ? (issue.assignee_id ?? '') : ''
                }
                onCreated={onCreated}
                onClose={close}
              />
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              <p className="text-13 font-medium">{t('create.pick_issue')}</p>
              <IssueSearchList spaceId={spaceId} excludeIds={[]} onPick={setIssue} />
            </div>
          )}
        </>
      </PopoverContent>
    </Popover>
  );
}

/** onTotal：当前范围共几条（自动化页页头「共 N 条」跟着它走） */
export function WorkspaceWakeups(props: { onTotal?: (total: number) => void } = {}) {
  return <WorkspaceWakeupsList {...props} />;
}

function WorkspaceWakeupsList({ onTotal }: { onTotal?: (total: number) => void }) {
  const { t } = useTranslation('teamWakeups');
  const spaceId = useTeamSpaceId();
  const { space } = useSpace(spaceId);
  const navigate = useNavigate();
  const { confirm } = useConfirmDialog();
  const names = useConditionNames();
  const [scope, setScope] = useState<WakeupScope>('active');
  const [offset, setOffset] = useState(0);
  const [kind, setKind] = useState<(typeof KINDS)[number]>('all');
  const [source, setSource] = useState<(typeof SOURCES)[number]>('');
  const [employeeId, setEmployeeId] = useState('');
  const [searchText, setSearchText] = useState('');
  /** 停止打字 300ms 后才带进请求 */
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);

  const inventory = useQuery(
    wakeupInventoryOptions(spaceId, { scope, offset, limit: PAGE, kind, source, employeeId, search }),
    teamQueryClient,
  );
  const data = inventory.data ?? null;
  const failed = inventory.isError;
  // 写操作之后：清单、卡片小标、任务上的规则一起刷（事件也会刷，这里让自己的操作立刻见效）
  const load = useCallback(() => {
    void teamQueryClient.invalidateQueries({ queryKey: wakeupKeys.all(spaceId) });
  }, [spaceId]);
  useEffect(() => {
    if (searchText.trim() === search) return;
    const timer = window.setTimeout(() => {
      setSearch(searchText.trim());
      setOffset(0);
      setSelected(new Set());
    }, 300);
    return () => window.clearTimeout(timer);
  }, [searchText, search]);
  const filtered = kind !== 'all' || !!source || !!employeeId || !!search;
  const narrow =
    <T,>(set: (value: T) => void) =>
    (value: T) => {
      set(value);
      setOffset(0);
      setSelected(new Set());
    };
  useEffect(() => {
    if (data) onTotal?.(data.total);
  }, [data, onTotal]);
  // 总数变少（别处删了 / 结束了）后当前页可能已经越界：回到最后一页；已不在这页列表里的勾选清掉
  useEffect(() => {
    if (!data) return;
    if (offset > 0 && offset >= data.total) {
      setOffset(Math.max(0, Math.floor((data.total - 1) / PAGE) * PAGE));
      return;
    }
    const ids = new Set(data.wakeups.map((r) => r.id));
    setSelected((prev) => (prev.size === 0 || [...prev].every((id) => ids.has(id)) ? prev : new Set([...prev].filter((id) => ids.has(id)))));
  }, [data, offset]);

  const rows = data?.wakeups ?? [];
  const selectable = rows.filter((r) => r.enabled && !r.system_rule);
  const allSelected = selectable.length > 0 && selectable.every((r) => selected.has(r.id));

  const toggle = (id: string, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  const disableSelected = async () => {
    const targets = rows.filter((r) => selected.has(r.id));
    const ok = await confirm({
      title: t('inventory.confirm_title', { count: targets.length }),
      description: t('inventory.confirm_body'),
      confirmText: t('inventory.confirm'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    setBusy(true);
    const failedIds = new Set<string>();
    for (const row of targets) {
      try {
        await teamApi.post(`${wakeupPath(row.issue_id, row.id)}/disable`);
      } catch {
        failedIds.add(row.id);
      }
    }
    setBusy(false);
    setSelected(failedIds);
    if (failedIds.size) toast.error(t('inventory.batch_partial', { succeeded: targets.length - failedIds.size, failed: failedIds.size }));
    else toast.success(t('inventory.batch_success', { count: targets.length }));
    load();
  };

  return (
    <div className="flex flex-col gap-3" data-testid="workspace-wakeups">
      {space && (
        <section
          aria-label={t('settings.child_done')}
          className={cn(SETTINGS_CARD_CLASS, 'flex-row flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5')}
        >
          <div className="flex min-w-0 flex-auto items-start gap-2">
            <ListChecks size={16} className="mt-0.5 shrink-0 text-[var(--text-tertiary)]" aria-hidden />
            <div className="min-w-0">
              <h2 className="text-13 font-medium">{t('settings.child_done')}</h2>
              <p className="text-12 text-[var(--text-secondary)]">
                {t(space.settings[CHILD_DONE_ENABLED_SETTING] === false ? 'system.default_off' : 'system.default_on')}
              </p>
            </div>
          </div>
          {(space.role === 'owner' || space.role === 'admin') && (
            <Link
              to={teamSettingsPath(spaceId, 'wakeups')}
              className="shrink-0 rounded-sm text-12 text-[var(--text-primary)] hover:underline focus-visible:outline-2"
            >
              {t('settings.open')}
            </Link>
          )}
        </section>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1" role="tablist">
          {SCOPES.map((s) => (
            <button
              key={s}
              type="button"
              role="tab"
              aria-selected={scope === s}
              onClick={() => {
                setScope(s);
                setOffset(0);
                setSelected(new Set());
              }}
              className={cn('h-7 rounded-md px-2 text-xs transition-colors',
                scope === s ? 'bg-[var(--surface-chip)] font-medium' : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]')}
            >
              {t(`inventory.scopes.${s}`)} <span className="tabular-nums text-[var(--text-tertiary)]">{data?.counts[s] ?? 0}</span>
            </button>
          ))}
        </div>
        <span className="flex-1" />
        <FilterPick
          label={t('inventory.source')}
          value={source}
          onChange={narrow((v) => setSource(v as (typeof SOURCES)[number]))}
          options={[
            { value: '', label: t('inventory.source_all') },
            ...(['member', 'employee', 'system'] as const).map((s) => ({
              value: s,
              label: t(`inventory.sources.${s}`),
            })),
          ]}
        />
        <FilterPick
          label={t('inventory.trigger')}
          value={kind}
          onChange={narrow((v) => setKind(v as (typeof KINDS)[number]))}
          options={[
            { value: 'all', label: t('inventory.all_triggers') },
            { value: 'event', label: t('inventory.event') },
            { value: 'at', label: t('inventory.at') },
            { value: 'recurring', label: t('inventory.recurring') },
          ]}
        />
        <FilterPick
          label={t('inventory.target')}
          value={employeeId}
          onChange={narrow(setEmployeeId)}
          options={[
            { value: '', label: t('inventory.all_agents') },
            ...(data?.employees ?? []).map((e) => ({ value: e.id, label: e.name, icon: <ActorFace name={e.name} type="employee" id={e.id} /> })),
          ]}
        />
        <div className="relative">
          <Search
            size={13}
            className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-tertiary)]"
            aria-hidden
          />
          <input
            type="search"
            maxLength={256}
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            aria-label={t('inventory.search')}
            placeholder={t('inventory.search')}
            className="h-8 w-48 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] pl-8 pr-2 text-12 outline-none"
          />
        </div>
        <WorkspaceWakeupCreate spaceId={spaceId} onCreated={load} />
      </div>
      {selected.size > 0 && (
        <div className="flex items-center gap-2">
          <span className="flex-1" />
          <span className="text-12 text-[var(--text-secondary)]">
            {t('inventory.selected', { count: selected.size })}
          </span>
          <Button size="xs" variant="secondary" onClick={() => setSelected(new Set())}>
            {t('inventory.clear')}
          </Button>
          <Button
            size="xs"
            variant="secondary"
            tone="danger"
            loading={busy}
            onClick={() => void disableSelected()}
          >
            {t('inventory.disable_selected')}
          </Button>
        </div>
      )}
      {failed && <p className="text-13 text-[var(--error-fg)]">{t('inventory.load_error')}</p>}
      {data && rows.length === 0 && !failed && (
        <div
          className={cn(
            SETTINGS_CARD_CLASS,
            'flex flex-col items-center gap-2 py-8 text-center text-13 text-[var(--text-tertiary)]',
          )}
        >
          <p>{filtered ? t('inventory.empty_filtered') : t('inventory.empty')}</p>
          {filtered && (
            <Button
              size="xs"
              variant="secondary"
              onClick={() => {
                setKind('all');
                setSource('');
                setEmployeeId('');
                setSearchText('');
                setSearch('');
                setOffset(0);
              }}
            >
              {t('inventory.clear_filters')}
            </Button>
          )}
        </div>
      )}
      {rows.length > 0 && (
        <div className={cn(SETTINGS_CARD_CLASS, 'overflow-x-auto')}>
          <table className="w-full text-13">
            <thead className="text-left text-12 text-muted-foreground">
              <tr className="border-b border-[var(--settings-theme-card-border)]">
                <th className="w-8 px-3 py-2">
                  <input
                    type="checkbox"
                    aria-label={t('inventory.select_page')}
                    checked={allSelected}
                    disabled={selectable.length === 0}
                    onChange={(e) => setSelected(new Set(e.target.checked ? selectable.map((r) => r.id) : []))}
                  />
                </th>
                <th className="whitespace-nowrap px-3 py-2 font-normal">{t('inventory.rule')}</th>
                <th className="whitespace-nowrap px-3 py-2 font-normal">{t('inventory.issue')}</th>
                <th className="whitespace-nowrap px-3 py-2 font-normal">{t('inventory.trigger')}</th>
                <th className="whitespace-nowrap px-3 py-2 font-normal">{t('inventory.target')}</th>
                <th className="whitespace-nowrap px-3 py-2 font-normal">{t('inventory.source')}</th>
                <th className="whitespace-nowrap px-3 py-2 font-normal">{t('inventory.state')}</th>
                <th className="whitespace-nowrap px-3 py-2 font-normal">
                  {t('inventory.run_state')}
                </th>
                <th className="whitespace-nowrap px-3 py-2 text-right font-normal">
                  {t('inventory.runs_7d')}
                </th>
                <th className="w-px px-3 py-2" aria-label={t('inventory.actions')} />
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr
                  key={row.id}
                  className="group/wk border-b border-[var(--settings-theme-card-border)] last:border-0 hover:bg-[var(--surface-hover)]"
                  data-testid="wakeup-inventory-row"
                >
                  <td className="px-3 py-2.5">
                    <input
                      type="checkbox"
                      aria-label={t('inventory.select_row', { issue: row.issue_identifier, agent: row.employee_name })}
                      checked={selected.has(row.id)}
                      disabled={!row.enabled || !!row.system_rule}
                      onChange={(e) => toggle(row.id, e.target.checked)}
                    />
                  </td>
                  <td className="max-w-[240px] px-3 py-2.5">
                    <span className="line-clamp-2">
                      {row.system_rule ? t('system.title_all') : describeTrigger(t, row, names)}
                    </span>
                  </td>
                  <td className="max-w-[220px] px-3 py-2.5">
                    <button
                      type="button"
                      className="block max-w-[220px] truncate text-left hover:underline"
                      title={`${row.issue_identifier} ${row.issue_title}`}
                      onClick={() => navigate(teamPath(spaceId, `issues/${row.issue_id}`))}
                    >
                      <span className="text-[var(--text-tertiary)]">{row.issue_identifier}</span> {row.issue_title}
                    </button>
                  </td>
                  <td className="whitespace-nowrap px-3 py-2.5">{kindLabel(t, row)}</td>
                  <td className="whitespace-nowrap px-3 py-2.5">
                    {row.system_rule
                      ? row.employee_name
                        ? t('inventory.assignee_target', { name: row.employee_name })
                        : t('inventory.no_target')
                      : row.employee_name && (
                          <span className="inline-flex items-center gap-1.5">
                            <ActorFace type="employee" id={row.employee_id} name={row.employee_name} />
                            {row.employee_name}
                          </span>
                        )}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2.5">{t(`inventory.sources.${row.source}`)}</td>
                  <td className="whitespace-nowrap px-3 py-2.5">{t(`rule_states.${wakeupState(row, !row.issue_open)}`)}</td>
                  <td className="whitespace-nowrap px-3 py-2.5">{row.run_status ? t(`run_states.${row.run_status}`) : t('no_run')}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums">{row.runs_7d}</td>
                  <td className="px-3 py-1.5">
                    <div className="flex items-center justify-end gap-1">
                      {!row.system_rule && (
                        <InstructionPencil row={row} disabled={!row.issue_open} onSaved={load} />
                      )}
                      <RowControl row={row} onChanged={load} />
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {data && data.total > PAGE && (
        <div className="flex items-center justify-end gap-2 text-12 text-[var(--text-secondary)]">
          <span>{t('inventory.results', { page: Math.floor(offset / PAGE) + 1, count: data.total })}</span>
          <Button size="xs" variant="secondary" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
            {t('inventory.previous')}
          </Button>
          <Button size="xs" variant="secondary" disabled={offset + PAGE >= data.total} onClick={() => setOffset(offset + PAGE)}>
            {t('inventory.next_page')}
          </Button>
        </div>
      )}
    </div>
  );
}
