/**
 * 子任务列表：按阶段分组（阶段 1、2…，未分阶段的最后），显示每组完成数，可新建子任务。
 * 还没有子任务时照 Multica 只在描述下放一个「＋ 添加子任务」文字按钮。
 * 照 Multica：标题旁有数字员工正在跑子任务时出「头像 N 个数字员工在工作」胶囊（sub-issues-agent-working-chip），行上带「工作中」；
 * 右边「显示」开关子任务行上的优先级、标签、子任务进度、截止日期、负责人和自定义属性（sub-issue-display-store），
 * 是个人阅读偏好：所有任务共用一份，存本机，默认全开。
 * 照 Multica：标题可折叠（折叠状态本次运行内按任务记住），旁边是圆环进度；行上直接改状态 / 负责人（SubIssueRow）；
 * 行首优先级图标悬停时换成勾选框，标题旁的勾选框一键全选，选了就在标题下露出批量操作条（改状态 / 优先级 / 负责人、删除）。
 */
import { ChevronDown, Plus, SlidersHorizontal } from 'lucide-react';
import { Fragment, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { AvatarStack } from '@/components/avatar/AvatarStack';
import { Collapse } from '@/components/ui/collapse';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { STATE } from '../../stateColors';
import { TeamTip } from '../../components/TeamTip';
import { decodeTeamError } from '../../api';
import { CHEVRON_MOTION, ShimmerText } from '../../components/motion';
import { BatchToolbar, useBatchContextMenu } from '../../issue-views/BatchToolbar';
import { Check } from '../../issue-views/DisplayMenu';
import { ProgressRing } from '../../issue-views/display';
import { teamPath } from '../../nav';
import { useIssueCatalog } from '../catalog';
import { CreateIssueDialog } from '../CreateIssueDialog';
import type { CardDisplay } from '../IssueViews';
import { ActorFace } from '../../avatar/ActorAvatar';
import { type HandoffChoice } from '../pickers';
import { useIssueWriter } from '../runConfirm';
import type { ChildrenResult, TeamIssue } from '../types';
import { useWorkingRuns } from '../useIssues';
import { SubIssueRow } from './SubIssueRow';

/** 折叠了子任务区的任务（本次运行内记住，重开应用恢复展开，照 Multica 的组件内状态） */
const collapsedIssues = new Set<string>();
/** 挂着的子任务区按父任务登记「展开」：快捷跳转点「子任务」时先展开再滚过去 */
const expanders = new Map<string, () => void>();

/** 展开这个任务的子任务区（收起着的话）；返回子任务区元素是否挂着 */
export function expandSubIssues(issueId: string): boolean {
  const open = expanders.get(issueId);
  open?.();
  return Boolean(open);
}

const DISPLAY_KEY = 'team.subIssueDisplay';
export const SUB_ISSUE_PROPS = ['priority', 'labels', 'childProgress', 'dueDate', 'assignee'] as const;
const DEFAULT_CARD = Object.fromEntries(SUB_ISSUE_PROPS.map((k) => [k, true])) as CardDisplay['card'];

/** 读本机存的子任务行显示设置；以后加的属性默认显示（逐项合并默认值） */
export function loadSubIssueDisplay(): Required<CardDisplay> {
  try {
    const raw = JSON.parse(localStorage.getItem(DISPLAY_KEY) || '{}') as Partial<CardDisplay>;
    return {
      card: { ...DEFAULT_CARD, ...raw.card },
      propertyIds: Array.isArray(raw.propertyIds) ? raw.propertyIds.filter((id) => typeof id === 'string') : [],
    };
  } catch {
    return { card: { ...DEFAULT_CARD }, propertyIds: [] };
  }
}

function useSubIssueDisplay() {
  const [display, setDisplay] = useState(loadSubIssueDisplay);
  const update = (next: Required<CardDisplay>) => {
    setDisplay(next);
    try {
      localStorage.setItem(DISPLAY_KEY, JSON.stringify(next));
    } catch {
      // 存不下就只留在这次
    }
  };
  return [display, update] as const;
}

function DisplayPopover({ display, onChange }: { display: Required<CardDisplay>; onChange: (d: Required<CardDisplay>) => void }) {
  const { t } = useTranslation('teamIssues');
  const { t: tv } = useTranslation('teamIssueViews');
  const catalog = useIssueCatalog();
  return (
    <Popover>
      <PopoverTrigger asChild>
        <TeamTip text={t('detail.subIssueDisplay')}>
          <button
            type="button"
            aria-label={t('detail.subIssueDisplay')}
            className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
          </button>
        </TeamTip>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-56 p-1">
        {SUB_ISSUE_PROPS.map((k) => (
          <Check key={k} checked={!!display.card[k]} onChange={() => onChange({ ...display, card: { ...display.card, [k]: !display.card[k] } })}>
            {tv(`card.${k}`)}
          </Check>
        ))}
        {catalog.properties.map((p) => (
          <Check
            key={p.id}
            checked={display.propertyIds.includes(p.id)}
            onChange={() =>
              onChange({
                ...display,
                propertyIds: display.propertyIds.includes(p.id)
                  ? display.propertyIds.filter((id) => id !== p.id)
                  : [...display.propertyIds, p.id],
              })
            }
          >
            {p.name}
          </Check>
        ))}
      </PopoverContent>
    </Popover>
  );
}

/** 「头像 N 个数字员工在工作」：只算这个任务的直接子任务上正在跑的员工，悬停列出名字 */
function WorkingChip({ employees }: { employees: { id: string; name: string }[] }) {
  const { t } = useTranslation('teamIssueViews');
  if (!employees.length) return null;
  return (
    <span
      className={cn('inline-flex h-5 shrink-0 items-center gap-1 rounded-full pl-0.5 pr-2 text-xs font-medium', STATE.orange.tint)}
      title={employees.map((e) => e.name).join('、')}
      data-testid="sub-issues-working"
    >
      <span className="flex" aria-hidden>
        <AvatarStack size="xs">
          {employees.slice(0, 3).map((e) => (
            <ActorFace key={e.id} name={e.name} type="employee" id={e.id} />
          ))}
        </AvatarStack>
      </span>
      <ShimmerText>{t('filter.workingCount', { count: employees.length })}</ShimmerText>
    </span>
  );
}

export function SubIssues({ issue, data, onChanged }: { issue: TeamIssue; data: ChildrenResult; onChanged?: () => void }) {
  const { t } = useTranslation('teamIssues');
  const navigate = useNavigate();
  const write = useIssueWriter();
  const [creating, setCreating] = useState(false);
  const [display, setDisplay] = useSubIssueDisplay();
  const [collapsed, setCollapsed] = useState(() => collapsedIssues.has(issue.id));
  const [selected, setSelected] = useState<Set<string>>(new Set());
  /** 刚在行上改的字段先显示出来，服务端的新数据回来（data 变了）就以它为准 */
  const [local, setLocal] = useState<Map<string, Partial<TeamIssue>>>(new Map());
  const working = useWorkingRuns(issue.space_id);
  useEffect(() => setLocal(new Map()), [data]);
  useEffect(() => setCollapsed(collapsedIssues.has(issue.id)), [issue.id]);
  useEffect(() => {
    const open = () => {
      collapsedIssues.delete(issue.id);
      setCollapsed(false);
    };
    expanders.set(issue.id, open);
    return () => {
      if (expanders.get(issue.id) === open) expanders.delete(issue.id);
    };
  }, [issue.id]);
  const issues = data.issues.map((i) => (local.has(i.id) ? { ...i, ...local.get(i.id) } : i));
  const byId = new Map(issues.map((i) => [i.id, i]));
  const picked = [...selected].filter((id) => byId.has(id));
  const batchContext = useBatchContextMenu(picked);
  const allPicked = picked.length > 0 && picked.length === issues.length;
  const selectAll = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (selectAll.current) selectAll.current.indeterminate = picked.length > 0 && !allPicked;
  });
  const toggleCollapsed = () => {
    const next = !collapsed;
    if (next) collapsedIssues.add(issue.id);
    else collapsedIssues.delete(issue.id);
    setCollapsed(next);
  };
  /** 只回退这一行这次改的字段，别的行还在保存的乐观值不动 */
  const undo = (childId: string, patch: Record<string, unknown>) =>
    setLocal((m) => {
      const cur = { ...m.get(childId) } as Record<string, unknown>;
      for (const key of Object.keys(patch)) delete cur[key];
      const next = new Map(m);
      if (Object.keys(cur).length) next.set(childId, cur as Partial<TeamIssue>);
      else next.delete(childId);
      return next;
    });
  const edit = async (child: TeamIssue, patch: Record<string, unknown>, handoff?: HandoffChoice) => {
    setLocal((m) => new Map(m).set(child.id, { ...m.get(child.id), ...(patch as Partial<TeamIssue>) }));
    try {
      const saved = await write(child, patch, handoff);
      if (!saved) undo(child.id, patch);
    } catch (e) {
      toast.error(decodeTeamError(e).message);
      undo(child.id, patch);
    }
    onChanged?.();
  };
  const employees = new Map<string, string>();
  for (const child of data.issues) for (const r of working.runsByIssue.get(child.id) ?? []) employees.set(r.employee_id, r.employee_name);
  const total = data.groups.reduce((n, g) => n + g.total, 0);
  const closed = data.groups.reduce((n, g) => n + g.closed, 0);
  const progress = t('detail.progress', { closed, total });
  const lastStage = [...data.groups].reverse().find((g) => g.stage !== null)?.stage ?? null;
  const dialog = (
    <CreateIssueDialog
      spaceId={issue.space_id}
      open={creating}
      onOpenChange={setCreating}
      copyFromParent={issue}
      defaults={{ parent_id: issue.id, project_id: issue.project_id, stage: lastStage }}
    />
  );
  if (total === 0) {
    return (
      <div className="mt-2">
        <button
          type="button"
          className="flex h-7 items-center gap-1 rounded-md px-1 text-13 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          onClick={() => setCreating(true)}
        >
          <Plus className="h-3.5 w-3.5" />
          {t('detail.addSubIssueInline')}
        </button>
        {dialog}
      </div>
    );
  }
  return (
    <section aria-label={t('detail.subIssues')} className="mt-6" data-outline="sub-issues">
      <header className="group/header flex items-center gap-2 pb-1">
        <h2 className="text-sm font-medium">
          <button
            type="button"
            aria-expanded={!collapsed}
            onClick={toggleCollapsed}
            className="flex items-center gap-1.5 hover:opacity-80"
          >
            <ChevronDown className={cn('h-3.5 w-3.5 text-[var(--text-tertiary)]', CHEVRON_MOTION, collapsed && '-rotate-90')} />
            {t('detail.subIssues')}
          </button>
        </h2>
        <span
          className="inline-flex items-center gap-1.5 rounded-full bg-[var(--surface-hover)] px-2 py-0.5 text-xs tabular-nums text-[var(--text-tertiary)]"
          title={progress}
        >
          <ProgressRing done={closed} total={total} size={11} />
          {progress}
        </span>
        <WorkingChip employees={[...employees].map(([id, name]) => ({ id, name }))} />
        <input
          ref={selectAll}
          type="checkbox"
          checked={allPicked}
          onChange={() => setSelected(allPicked ? new Set() : new Set(issues.map((i) => i.id)))}
          aria-label={t('detail.selectAllSubIssues')}
          className={cn(
            'ml-1 cursor-pointer transition-opacity',
            picked.length ? 'opacity-100' : 'opacity-0 focus-visible:opacity-100 group-hover/header:opacity-100',
          )}
        />
        <span className="flex-1" />
        <DisplayPopover display={display} onChange={setDisplay} />
        <button
          type="button"
          className="flex h-7 items-center gap-1 rounded-md px-2 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
          onClick={() => setCreating(true)}
        >
          <Plus className="h-3.5 w-3.5" />
          {t('detail.addSubIssue')}
        </button>
      </header>
      {picked.length > 0 && (
        <BatchToolbar
          spaceId={issue.space_id}
          selected={picked}
          contextMenu={batchContext.contextMenu}
          issues={issues}
          placement="inline"
          clearSelectionOnApply
          className="mb-2"
          onClear={() => setSelected(new Set())}
          onSelectSkipped={(ids) => setSelected(new Set(ids))}
          onDone={() => onChanged?.()}
          onLocal={(ids, p) => setLocal((m) => new Map([...m, ...ids.map((id) => [id, { ...m.get(id), ...p }] as const)]))}
        />
      )}
      {/* 照 Multica 子任务区：所有分组放在同一张卡片里，阶段名是卡片里的一行小标题；行之间分隔线、悬停整条变色 */}
      {data.groups.length > 0 && (
        <Collapse open={!collapsed}>
          <div onContextMenuCapture={batchContext.onContextMenuCapture}
            className="divide-y divide-[var(--border-default)] overflow-hidden rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]">
            {data.groups.map((g) => (
              <Fragment key={g.stage ?? 'none'}>
                {(data.groups.length > 1 || g.stage !== null) && (
                  <div className="flex items-center gap-2 bg-[var(--surface-hover-soft)] px-3 py-1 text-xs text-[var(--text-tertiary)]">
                    {g.stage === null ? t('stage.unstaged') : t('stage.label', { n: g.stage })}
                    <span>
                      {g.closed}/{g.total}
                    </span>
                  </div>
                )}
                {g.issue_ids.map((id) => {
                  const child = byId.get(id);
                  return child ? (
                    <SubIssueRow
                      key={id}
                      issue={child}
                      display={display}
                      working={working.byIssue.get(id)}
                      selected={selected.has(id)}
                      onSelect={(on) =>
                        setSelected((prev) => {
                          const next = new Set(prev);
                          if (on) next.add(id);
                          else next.delete(id);
                          return next;
                        })
                      }
                      onEdit={edit}
                      onOpen={(c) => navigate(teamPath(issue.space_id, `issues/${c.id}`))}
                    />
                  ) : null;
                })}
              </Fragment>
            ))}
          </div>
        </Collapse>
      )}
      {dialog}
    </section>
  );
}
