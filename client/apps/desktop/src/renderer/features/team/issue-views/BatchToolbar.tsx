/**
 * 多选后的批量操作条：常用字段直接操作，其余字段和删除放在更多菜单。
 * `POST /issues/batch` 和 `/issues/batch-delete` 返回逐条结果。跳过的任务可单独选中重试。
 * 结果用 Solo 同一套提示条（lib/toast，和「已创建 UX-n · 查看」同一个位置和样子）；Esc 清除选择由 IssuesView 处理。
 * 派给数字员工 / 小队、且选中项可能开跑时，先问「确认指派 / 暂不开始」。
 * 选中的任务在状态 / 优先级 / 负责人上取值一致时，对应下拉里把这个值预先打勾（照 Multica commonIssueFields）；
 * 不一致、或有选中的任务不在 `issues` 里（别处加载的）就不打勾。
 */
import { MoreHorizontal, X } from 'lucide-react';
import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubTrigger, DropdownMenuSubContent } from '@/components/ui/dropdown-menu';
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../api';
import { leaveToNative, PointAnchor, type MenuPoint } from '../components/contextMenu';
import { removeDeletedIssuesFromInbox } from '../inbox/useInboxList';
import { refreshTeamQueries } from '../query/client';
import { issueKeys, projectKeys } from '../query/queries';
import { TOAST_READ_MS, usePresence } from '../components/motion';
import { isAgentAssignee, useIssueCatalog } from '../issues/catalog';
import { canDeleteIssue } from '../issues/deletePermission';
import { AssigneePicker, DateChip, matches, PriorityPicker, ProjectPicker, PropertyEditor, StatusPicker } from '../issues/pickers';
import { IssuePickDialog } from '../issues/detail/DuplicatesSection';
import { useRunConfirm } from '../issues/runConfirm';
import { localDate } from '../wakeups/model';
import type { ActorType, IssuePriority, TeamIssue, TriggerOutcome } from '../issues/types';

const BTN =
  'flex h-7 items-center gap-1 rounded-md px-2 text-xs hover:bg-[var(--surface-hover)] disabled:opacity-50';

export interface CommonIssueFields {
  status: string | null;
  priority: IssuePriority | null;
  /** `none` = 全都没人负责；null = 不一致 */
  assignee: { type: ActorType; id: string } | 'none' | null;
  projectId: string | null;
}

/** 选中的任务里取值都一样的字段（照 Multica commonIssueFields）；有选中项不在 issues 里就当作不一致 */
export function commonIssueFields(selected: string[], issues: TeamIssue[]): CommonIssueFields {
  const byId = new Map(issues.map((i) => [i.id, i]));
  const rows = selected.map((id) => byId.get(id));
  const out: CommonIssueFields = { status: null, priority: null, assignee: null, projectId: null };
  if (!rows.length || rows.some((r) => !r)) return out;
  const all = rows as TeamIssue[];
  const same = <T,>(pick: (i: TeamIssue) => T): T | null => (all.every((i) => pick(i) === pick(all[0])) ? pick(all[0]) : null);
  const who = (i: TeamIssue) => (i.assignee_type && i.assignee_id ? `${i.assignee_type}:${i.assignee_id}` : '');
  const a = same(who);
  return {
    status: same((i) => i.status),
    priority: same((i) => i.priority),
    assignee: a === null ? null : a === '' ? 'none' : { type: all[0].assignee_type as ActorType, id: all[0].assignee_id as string },
    projectId: same((i) => i.project_id ?? ''),
  };
}

/** 没有一致值时传给下拉的占位：不等于任何选项，所以一项都不打勾 */
const NO_PICK = '__mixed__';

interface BatchRowDetail {
  issue_id: string;
  identifier: string;
  skipped: boolean;
  message?: string;
  runNotes?: TriggerOutcome[];
}

interface BatchResult {
  selectionKey: string;
  summary: string;
  rows: BatchRowDetail[];
}

interface BatchContextMenu {
  point: MenuPoint;
  close: () => void;
}

export function useBatchContextMenu(selected: readonly string[]) {
  const selectionKey = JSON.stringify(selected);
  const [point, setPoint] = useState<(MenuPoint & { selectionKey: string }) | null>(null);
  useEffect(() => setPoint(null), [selectionKey]);

  const onContextMenuCapture = (event: MouseEvent) => {
    if (selected.length < 2 || leaveToNative(event)) return;
    const row = (event.target as Element | null)?.closest?.<HTMLElement>('[data-issue-id]');
    if (!row || !event.currentTarget.contains(row) || !selected.includes(row.dataset.issueId ?? '')) return;
    event.preventDefault();
    event.stopPropagation();
    setPoint({ x: event.clientX, y: event.clientY, selectionKey });
  };
  const contextMenu: BatchContextMenu | null = point?.selectionKey === selectionKey
    ? { point, close: () => setPoint(null) }
    : null;
  return { onContextMenuCapture, contextMenu };
}

export function BatchToolbar({
  spaceId,
  selected,
  issues,
  contextMenu,
  placement = 'floating',
  clearSelectionOnApply = false,
  onClear,
  onSelectSkipped,
  onDone,
  onLocal,
  className,
}: {
  spaceId: string;
  selected: string[];
  /** 选中项所在的任务列表，用来算「共同的」状态 / 优先级 / 负责人；不给就都不预选 */
  issues?: TeamIssue[];
  contextMenu?: BatchContextMenu | null;
  /** floating：浮在页面底部（列表 / 看板）；inline：嵌在所属区块里（子任务头部） */
  placement?: 'floating' | 'inline';
  /** 状态 / 优先级 / 负责人整批都改成了就清掉选中（子任务区用：批量是一次性的，留着选中像没做完）；部分失败或失败则保留，方便重试（照上游 #9449） */
  clearSelectionOnApply?: boolean;
  onClear: () => void;
  onSelectSkipped?: (ids: string[]) => void;
  /** 写完（成功、部分成功或失败）后：重取列表，失败时借此退回先显示的新值 */
  onDone: () => void;
  /** 确认后、发请求前：先把新值显示在选中的任务上（照 Multica 批量改立刻变），不给就等服务端返回 */
  onLocal?: (ids: string[], patch: Partial<TeamIssue>) => void;
  /** 页面底部有提示栏时往上让（IssuesView 给 bottom-11），不压住「取消隐藏」 */
  className?: string;
}) {
  const { t } = useTranslation('teamIssueViews');
  const { t: ti } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const ask = useRunConfirm();
  const dialog = useOptionalConfirmDialog();
  const [busy, setBusy] = useState(false);
  const deleting = useRef(false);
  const [pickingParent, setPickingParent] = useState(false);
  const [labelPicks, setLabelPicks] = useState<{
    selectionKey: string;
    issues: TeamIssue[] | undefined;
    values: Record<string, boolean>;
  } | null>(null);
  const labelWrite = useRef(false);
  const [labelsPending, setLabelsPending] = useState(false);
  const propertyWrite = useRef(false);
  const [propertiesPending, setPropertiesPending] = useState(false);
  const [propertyPicks, setPropertyPicks] = useState<{
    selectionKey: string;
    issues: TeamIssue[] | undefined;
    values: Record<string, unknown>;
  } | null>(null);
  const [labelQuery, setLabelQuery] = useState('');
  const [labelsOpen, setLabelsOpen] = useState(false);
  const [lastResult, setLastResult] = useState<BatchResult | null>(null);
  const selectionKey = JSON.stringify(selected);
  const currentSelection = useRef(selectionKey);
  currentSelection.current = selectionKey;
  // 取消选择后条先播完退场动画再卸，退场期间「已选 N 条」停在最后一次的数（照 Multica AnimatePresence）
  const presence = usePresence(selected.length || null);
  if (!presence.value) return null;
  const count = presence.value;
  const common = commonIssueFields(selected, issues ?? []);
  const selectedIds = new Set(selected);
  const rows = (issues ?? []).filter((issue) => selectedIds.has(issue.id));
  const identifierFor = (id: string) => rows.find((issue) => issue.id === id)?.identifier ?? id;
  // 子任务区刷新后，删掉或移走的任务会从选中集合消失，仍显示剩余失败项的回执。
  const result = lastResult && (lastResult.selectionKey === selectionKey
    || (selected.length > 0 && selected.every((id) => lastResult.rows.some((row) => row.skipped && row.issue_id === id))))
    ? lastResult : null;
  const skippedIds = result?.rows.filter((row) => row.skipped).map((row) => row.issue_id) ?? [];
  // 一轮写成功后，在新列表到达前保留该次选择。
  const pickedLabels = labelPicks?.selectionKey === selectionKey && labelPicks.issues === issues ? labelPicks.values : {};
  const hasLabels = Object.values(pickedLabels).some(Boolean)
    || rows.some((issue) => issue.labels.some((label) => pickedLabels[label.id] !== false));
  const labelSearch = labelQuery.trim().toLowerCase();
  const visibleLabels = catalog.labels.filter((label) => matches(label.name, labelSearch));
  const pickedProperties = propertyPicks?.selectionKey === selectionKey && propertyPicks.issues === issues
    ? propertyPicks.values : {};
  const sharedPropertyValue = (id: string) => {
    if (Object.hasOwn(pickedProperties, id)) return pickedProperties[id];
    if (rows.length !== selected.length) return null;
    const value = rows[0]?.properties?.[id] ?? null;
    const serialized = JSON.stringify(value);
    return rows.every((row) => JSON.stringify(row.properties?.[id] ?? null) === serialized) ? value : null;
  };
  const properties = catalog.properties.filter((property) => !property.archived_at);
  const allChildren = rows.length > 0 && rows.length === selected.length && rows.every((issue) => !!issue.parent_id);
  const existingStages = rows.flatMap((issue) => issue.stage == null ? [] : [issue.stage]);
  const lastStage = Math.max(2, ...existingStages);
  const stages = [...new Set([
    ...Array.from({ length: Math.min(lastStage + 1, 20) }, (_, index) => index + 1),
    ...existingStages, lastStage + 1,
  ])].sort((a, b) => a - b);
  const sharedDate = (field: 'start_date' | 'due_date') =>
    rows.length === selected.length && rows.every((issue) => issue[field] === rows[0]?.[field]) ? rows[0]?.[field] ?? null : null;
  const copyLinks = () => {
    contextMenu?.close();
    const links = selected.map((id) => `kwork://team/${encodeURIComponent(spaceId)}/issues/${encodeURIComponent(id)}`);
    void navigator.clipboard.writeText(links.join('\n')).then(
      () => toast.success(ti('image.linkCopied')), () => toast.error(ti('image.copyLinkFailed')),
    );
  };

  const update = async (fields: Record<string, unknown>, quiet = false) => {
    if (busy || !selected.length) return false;
    if (!quiet && !('properties' in fields)) contextMenu?.close();
    let suppress = false;
    const allWaiting = rows.length === selected.length && rows.every((issue) =>
      issue.status === 'backlog' || (issue.status === 'blocked' && issue.unblock?.issues?.length));
    if (!allWaiting && isAgentAssignee(fields.assignee_type as string) && fields.assignee_id) {
      const choice = await ask(
        catalog.actorName(fields.assignee_type as string, fields.assignee_id as string),
        'assign',
        count,
      );
      if (!choice || currentSelection.current !== selectionKey) return false;
      suppress = choice === 'suppress';
    }
    if (!quiet) setLastResult(null);
    const local = { ...fields } as Partial<TeamIssue>;
    if (typeof fields.status === 'string') {
      const st = catalog.status(fields.status);
      if (st) Object.assign(local, { status_category: st.category, status_name: st.name });
    }
    if (!('properties' in fields) && !('label_ids' in fields)
      && !('add_label_ids' in fields) && !('remove_label_ids' in fields)) onLocal?.(selected, local);
    try {
      const { updated, unchanged, results } = await teamApi.post<{
        updated: number; unchanged: number;
        results: { issue_id: string; outcome: 'updated' | 'unchanged' | 'skipped'; message?: string; trigger_outcomes?: TriggerOutcome[] }[];
      }>(
        `/team/v1/spaces/${spaceId}/issues/batch`,
        { issue_ids: selected, fields, ...(suppress ? { suppress_run: true } : {}) },
      );
      if (updated > 0 && 'project_id' in fields) {
        void refreshTeamQueries({ queryKey: issueKeys.all(spaceId) });
        void refreshTeamQueries({ queryKey: projectKeys.all(spaceId) });
      }
      const details = results.flatMap((row) => {
        const runNotes = row.trigger_outcomes?.filter((outcome) => outcome.status !== 'queued'
          && outcome.status !== 'steered' && outcome.reason_code !== 'run_suppressed') ?? [];
        const skipped = row.outcome === 'skipped';
        return skipped || runNotes.length ? [{
          issue_id: row.issue_id, identifier: identifierFor(row.issue_id), skipped, message: row.message, runNotes,
        }] : [];
      });
      const skipped = details.filter((row) => row.skipped).length;
      if (details.length) {
        setLastResult({ selectionKey, summary: t('batch.outcomeSummary', { updated, unchanged, skipped }), rows: details });
      }
      if (skipped) toast.warning(t('batch.outcomeSummary', { updated, unchanged, skipped }));
      else {
        if (clearSelectionOnApply && !quiet && details.length === 0 && currentSelection.current === selectionKey) onClear();
        if (!quiet) toast.success(t('batch.updated', { count: updated }), { duration: TOAST_READ_MS });
      }
      return skipped === 0;
    } catch (e) {
      toast.error(decodeTeamError(e).message);
      return false;
    } finally {
      onDone();
    }
  };

  const writeLabels = async (label: { id: string; checked: boolean } | null) => {
    if (labelWrite.current) return;
    labelWrite.current = true;
    setLabelsPending(true);
    try {
      if (!label) {
        setLabelsOpen(false);
        if (await update({ label_ids: [] })) {
          setLabelPicks({ selectionKey, issues, values: Object.fromEntries(catalog.labels.map(({ id }) => [id, false])) });
        }
        return;
      }
      const key = label.checked ? 'add_label_ids' : 'remove_label_ids';
      if (await update({ [key]: [label.id] }, true)) {
        setLabelPicks({ selectionKey, issues, values: { ...pickedLabels, [label.id]: label.checked } });
      }
    } finally {
      labelWrite.current = false;
      setLabelsPending(false);
    }
  };

  const writeProperty = async (id: string, value: unknown) => {
    if (propertyWrite.current || busy) return;
    propertyWrite.current = true;
    setPropertiesPending(true);
    const next = value ?? null;
    setPropertyPicks({ selectionKey, issues, values: { ...pickedProperties, [id]: next } });
    try {
      if (!await update({ properties: { [id]: next } })) {
        setPropertyPicks({ selectionKey, issues, values: pickedProperties });
      }
    } finally {
      propertyWrite.current = false;
      setPropertiesPending(false);
    }
  };

  // 选中的每一条（已加载的）都得能删；服务端整批验，有一条不行就整批 403
  const canDeleteSelection = rows.every((row) => canDeleteIssue(row, catalog.me, catalog.employees));
  const remove = async () => {
    if (!canDeleteSelection || deleting.current || !selected.length || !dialog) return;
    deleting.current = true;
    contextMenu?.close();
    try {
      const ok = await dialog.confirm({
        title: t('batch.deleteTitle', { count }),
        description: t('batch.deleteDescription', { count }),
        confirmText: t('batch.delete'),
        cancelText: t('cancel'),
        confirmVariant: 'destructive',
      });
      if (!ok || currentSelection.current !== selectionKey) return;
      setLastResult(null);
      setBusy(true);
      const { deleted, results } = await teamApi.post<{
        deleted: number;
        results: { issue_id: string; outcome: 'deleted' | 'skipped'; message?: string }[];
      }>(
        `/team/v1/spaces/${spaceId}/issues/batch-delete`,
        { issue_ids: selected },
      );
      const deletedIds = results.filter((row) => row.outcome === 'deleted').map((row) => row.issue_id);
      if (deletedIds.length) void removeDeletedIssuesFromInbox(spaceId, deletedIds);
      const skipped = results.filter((row) => row.outcome === 'skipped');
      if (skipped.length) {
        const summary = t('batch.deletePartial', { deleted, skipped: skipped.length });
        setLastResult({ selectionKey, summary, rows: skipped.map((row) => ({
          issue_id: row.issue_id, identifier: identifierFor(row.issue_id), skipped: true, message: row.message,
        })) });
        toast.warning(summary);
      } else {
        setLastResult(null);
        toast.success(t('batch.deleted', { count: deleted }), { duration: TOAST_READ_MS });
        if (currentSelection.current === selectionKey) onClear();
      }
      onDone();
    } catch (e) {
      toast.error(decodeTeamError(e).message);
    } finally {
      deleting.current = false;
      setBusy(false);
    }
  };

  const bar = (
    <div
      role="toolbar"
      aria-label={t('batch.label')}
      ref={contextMenu ? undefined : presence.ref}
      data-state={contextMenu ? undefined : presence.state}
      onAnimationEnd={contextMenu ? undefined : presence.onAnimationEnd}
      className={cn(
        'flex gap-1 whitespace-nowrap',
        contextMenu
          ? 'flex-col items-stretch'
          : cn('team-rise items-center', placement === 'floating'
            ? 'rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 py-1 shadow-lg'
            : cn('flex-wrap', className)),
      )}
    >
      <div className="flex items-center justify-between gap-1">
        <span className="px-1 text-xs font-medium">{t('batch.selected', { count })}</span>
        <button type="button" aria-label={t('batch.clear')} className={BTN} onClick={onClear}>
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      <span className={cn('bg-[var(--border-default)]', contextMenu ? 'h-px' : 'mx-1 h-4 w-px')} />
      <StatusPicker
        value={common.status ?? ''}
        projectId={common.projectId || undefined}
        onChange={(status) => void update({ status })}
        trigger={
          <button type="button" className={BTN} disabled={busy}>
            {t('batch.status')}
          </button>
        }
      />
      <PriorityPicker
        value={common.priority ?? (NO_PICK as IssuePriority)}
        onChange={(priority) => void update({ priority })}
        trigger={
          <button type="button" className={BTN} disabled={busy}>
            {t('batch.priority')}
          </button>
        }
      />
      <AssigneePicker
        type={common.assignee === 'none' ? null : common.assignee ? common.assignee.type : 'member'}
        id={common.assignee === 'none' ? null : common.assignee ? common.assignee.id : NO_PICK}
        onChange={(type, id) => void update({ assignee_type: type, assignee_id: id })}
        trigger={
          <button type="button" className={BTN} disabled={busy}>
            {t('batch.assignee')}
          </button>
        }
      />
      <Popover open={labelsOpen} onOpenChange={(open) => {
        setLabelsOpen(open);
        if (open) setLabelQuery('');
      }}>
        <PopoverTrigger asChild>
          <button type="button" className={BTN} disabled={busy}>{ti('field.labels')}</button>
        </PopoverTrigger>
        <PopoverContent side="top" className="w-64 max-w-[calc(100vw-24px)] space-y-2">
          <input type="search" aria-label={ti('field.labels')} value={labelQuery}
            onChange={(event) => setLabelQuery(event.target.value)}
            className="w-full rounded border border-[var(--border-default)] bg-transparent px-2 py-1 text-xs" />
          <div className="max-h-52 overflow-y-auto">
            {visibleLabels.map((label) => {
              const occurrences = pickedLabels[label.id] === undefined
                ? rows.filter((issue) => issue.labels.some((item) => item.id === label.id)).length
                : pickedLabels[label.id] ? selected.length : 0;
              const checked = occurrences > 0 && occurrences === selected.length;
              const mixed = occurrences > 0 && !checked;
              return (
                <label key={label.id} className="flex min-w-0 items-center gap-2 rounded px-2 py-1 text-xs hover:bg-[var(--surface-hover)]">
                  <input type="checkbox" checked={checked} disabled={labelsPending || busy}
                    ref={(input) => { if (input) input.indeterminate = mixed; }}
                    onChange={(event) => void writeLabels({ id: label.id, checked: event.target.checked })} />
                  <span className="truncate" title={label.name}>{label.name}</span>
                  {occurrences > 0 && <span className="ml-auto tabular-nums text-[var(--text-tertiary)]" aria-hidden>{occurrences}/{selected.length}</span>}
                </label>
              );
            })}
            {!visibleLabels.length && <p className="px-2 py-1.5 text-xs text-[var(--text-tertiary)]">{ti('picker.empty')}</p>}
          </div>
          {hasLabels && (
            <button type="button" className={BTN} disabled={labelsPending || busy} onClick={() => void writeLabels(null)}>
              <X className="size-3.5" />
              {t('batch.clearLabels')}
            </button>
          )}
        </PopoverContent>
      </Popover>
      <ProjectPicker value={common.projectId} showCurrentArchived onChange={(project_id) => void update({ project_id })}
        trigger={<button type="button" className={BTN} disabled={busy}>{ti('field.project')}</button>} />
      <DateChip value={sharedDate('due_date')} label={ti('field.dueDate')} onChange={(due_date) => void update({ due_date })} />
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <button type="button" className={BTN} disabled={busy} aria-label={ti('detail.more')}>
            <MoreHorizontal size={15} />{contextMenu && ti('detail.more')}
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align="end" className="min-w-44">
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>{ti('field.startDate')}</DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="p-1">
              {([['today', 0], ['tomorrow', 1], ['nextWeek', 7]] as const).map(([key, days]) => (
                <DropdownMenuItem key={key} onSelect={() => {
                  const date = new Date();
                  date.setDate(date.getDate() + days);
                  void update({ start_date: localDate(date) });
                }}>{ti(`menu.${key}`)}</DropdownMenuItem>
              ))}
              {rows.some((issue) => issue.start_date) && (
                <DropdownMenuItem onSelect={() => void update({ start_date: null })}>{ti('menu.clearDate')}</DropdownMenuItem>
              )}
              <DateChip value={sharedDate('start_date')} label={ti('field.startDate')} start onChange={(start_date) => void update({ start_date })} />
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuItem onSelect={() => {
            contextMenu?.close();
            setPickingParent(true);
          }}>{ti('menu.setParent')}</DropdownMenuItem>
          {rows.some((issue) => issue.parent_id) && (
            <DropdownMenuItem onSelect={() => void update({ parent_id: null })}>{ti('menu.removeParent')}</DropdownMenuItem>
          )}
          {allChildren && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>{ti('field.stage')}</DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                {rows.some((issue) => issue.stage != null) && (
                  <DropdownMenuItem onSelect={() => void update({ stage: null })}>{ti('stage.unstaged')}</DropdownMenuItem>
                )}
                {stages.map((stage) => (
                    <DropdownMenuItem key={stage} onSelect={() => void update({ stage })}>
                      {ti('stage.label', { n: stage })}
                    </DropdownMenuItem>
                  ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )}
          {properties.length > 0 && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>{t('batch.customProperties')}</DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="max-h-[60vh] w-64 overflow-y-auto p-2" onKeyDown={(event) => {
                if (event.target instanceof HTMLInputElement && event.key !== 'Escape') event.stopPropagation();
              }}>
                {properties.map((property) => (
                  <fieldset key={property.id} disabled={busy || propertiesPending} className="grid min-w-0 grid-cols-2 items-center gap-2">
                    <span className="truncate px-1 text-xs" title={property.name}>{property.name}</span>
                    <PropertyEditor property={property} value={sharedPropertyValue(property.id)}
                      onChange={(value) => void writeProperty(property.id, value)} />
                  </fieldset>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={copyLinks}>{ti('image.copyLink')}</DropdownMenuItem>
          <DropdownMenuItem disabled={!canDeleteSelection} title={canDeleteSelection ? undefined : t('batch.deleteRestricted')}
            className="text-[var(--error-fg)]" onSelect={() => void remove()}>
            {t('batch.delete')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {result && (
        <Popover>
          <PopoverTrigger asChild>
            <button type="button" className={BTN} aria-label={t('batch.results')}>
              {t('batch.results')}
            </button>
          </PopoverTrigger>
          <PopoverContent className="max-h-[50vh] w-80 overflow-y-auto whitespace-normal">
            <p className="mb-2 text-xs text-[var(--text-secondary)]">{result.summary}</p>
            <ul className="space-y-2 text-xs">
              {result.rows.map((row) => (
                <li key={row.issue_id}>
                  <strong>{row.identifier}</strong>
                  {row.skipped && <p className="break-words">{row.message || t('batch.writeFailed')}</p>}
                  {row.runNotes?.map((outcome, index) => (
                    <p key={index} className="break-words">{ti(`outcome.reason.${outcome.reason_code}`, {
                      defaultValue: ti(`outcome.status.${outcome.status}`),
                    })}</p>
                  ))}
                </li>
              ))}
            </ul>
            {skippedIds.length > 0 && onSelectSkipped && (
              <button type="button" className={cn(BTN, 'mt-2')} onClick={() => {
                setLastResult(null);
                onSelectSkipped(skippedIds);
              }}>{t('batch.selectSkipped')}</button>
            )}
          </PopoverContent>
        </Popover>
      )}
    </div>
  );
  // 浮动条的居中位移放在外层：动画的 transform 会盖掉元素自己的 translate
  return (
    <>
      {contextMenu ? (
        <Popover open onOpenChange={(open) => !open && contextMenu.close()}>
          <PopoverAnchor asChild><PointAnchor at={contextMenu.point} /></PopoverAnchor>
          <PopoverContent align="start" aria-label={t('batch.label')} className="w-48 p-1"
            onCloseAutoFocus={(event) => event.preventDefault()}
            onContextMenu={(event) => event.preventDefault()}>
            {bar}
          </PopoverContent>
        </Popover>
      ) : placement === 'floating' ? (
        <div className={cn('absolute bottom-4 left-1/2 z-[5] -translate-x-1/2 max-[899px]:bottom-[calc(1rem+var(--chat-launcher-clearance,0px))]', className)}>{bar}</div>
      ) : bar}
      <IssuePickDialog spaceId={spaceId} open={pickingParent} onOpenChange={setPickingParent}
        excludeIds={selected} title={ti('field.parent')} onPick={(issue) => void update({ parent_id: issue.id })} />
    </>
  );
}
