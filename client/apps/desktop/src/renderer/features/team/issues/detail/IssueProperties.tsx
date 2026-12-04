/**
 * 任务详情右侧「属性」区：核心行常显（状态、负责人、项目、工作流、所属目标），可选行（优先级、阶段、开始 / 截止日期、标签、自定义属性）
 * 有值或刚从「添加字段」点出来才显示，其余收进「添加字段」菜单（照 Multica）。父任务是右栏独立分区（ParentSection）。
 * 属性栏收起（窄窗口）时，标题下方改放一条紧凑属性条（PropertyStrip）：状态、优先级、负责人，最右是最近一次运行。
 * 侧边预览里（`full`）照 Multica IssuePropertyPills 再多项目、开始日期（有才出）、截止日期、标签。
 */
import {
  CalendarClock,
  CalendarDays,
  Milestone,
  Plus,
  SlidersHorizontal,
  Tag,
  Unlink,
} from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useMenuExitSelection } from '@/components/ui/useMenuExitSelection';
import { cn } from '@/lib/utils';

import { PropertyGrid, PropertyRow as Row } from '../../components/PropertyRow';
import { TeamTip } from '../../components/TeamTip';
import { GoalPicker } from '../../goals/GoalBits';
import { teamPath } from '../../nav';
import { IssueFlowCard } from '../../workflows/IssueFlowCard';
import { useIssueCatalog } from '../catalog';
import { isOverdue } from '@/components/ui/date-picker';
import { PriorityIcon, StatusIcon } from '../icons';
import { ActorAvatar } from '../../avatar/ActorAvatar';
import { AssigneePicker, type HandoffChoice, DateChip, DateField, LabelChips, LabelPicker, PriorityPicker, ProjectPicker, PropertyButton, PropertyEditor, StageField, StatusPicker } from '../pickers';
import type { TeamIssue, TeamRun } from '../types';
import { isBlocked } from '../unblock';
import { BlockedOnField } from './BlockedOn';
import { MarkDuplicateDialog } from './DuplicatesSection';
import { LatestRunChip } from './ExecutionLog';
import { SidebarSectionHeader } from './SidebarSectionHeader';

/** 可选属性（自定义属性的 key 是 `prop:<id>`） */
const OPTIONAL_KEYS = ['priority', 'stage', 'start_date', 'due_date', 'labels'] as const;
type OptionalKey = (typeof OPTIONAL_KEYS)[number];

function isSet(issue: TeamIssue, key: string): boolean {
  switch (key) {
    case 'priority':
      return issue.priority !== 'none';
    case 'stage':
      return issue.stage != null;
    case 'start_date':
      return !!issue.start_date;
    case 'due_date':
      return !!issue.due_date;
    case 'labels':
      return issue.labels.length > 0;
    default: {
      const v = issue.properties[key.slice(5)];
      return v != null && !(Array.isArray(v) && v.length === 0);
    }
  }
}

const NO_KEYS: ReadonlySet<string> = new Set();

/** 负责人：头像 + 名字 */
export function AssigneeField({
  issue,
  onChange,
  className,
}: {
  issue: TeamIssue;
  onChange: (patch: Record<string, unknown>) => void;
  className?: string;
}) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const { assignee_type: type, assignee_id: id } = issue;
  return (
    <AssigneePicker
      type={type}
      id={id}
      onChange={(assignee_type, assignee_id) => onChange({ assignee_type, assignee_id })}
      trigger={
        <PropertyButton
          className={className}
          icon={
            type ? (
              <ActorAvatar
                name={catalog.actorName(type, id)}
                type={type}
                id={id}
                hoverCard
              />
            ) : undefined
          }
          label={type ? catalog.actorName(type, id) : undefined}
          placeholder={t('assignee.none')}
        />
      }
    />
  );
}

/** 标签：横向换行，最多两行，放不下的折成「+N」（点了展开全部）；点标签区打开标签选择 */
function LabelsField({
  issue,
  onChange,
  defaultOpen,
}: {
  issue: TeamIssue;
  onChange: (patch: Record<string, unknown>) => void;
  defaultOpen?: boolean;
}) {
  const { t } = useTranslation('teamIssues');
  const boxRef = useRef<HTMLSpanElement>(null);
  /** 超过两行时：两行的高度、第三行起藏了几个 */
  const [clip, setClip] = useState<{ height: number; hidden: number } | null>(null);
  const [all, setAll] = useState(false);
  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const measure = () => {
      const chips = [...(box.firstElementChild?.children ?? [])] as HTMLElement[];
      const tops = [...new Set(chips.map((c) => c.offsetTop))].sort((a, b) => a - b);
      const third = tops[2];
      setClip(
        third === undefined
          ? null
          : { height: third - 4, hidden: chips.filter((c) => c.offsetTop >= third).length },
      );
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(box);
    return () => ro.disconnect();
  }, [issue.labels]);
  return (
    <div className="flex min-w-0 flex-1 flex-col items-start">
      <LabelPicker
        value={issue.labels.map((l) => l.id)}
        onChange={(label_ids) => onChange({ label_ids })}
        defaultOpen={defaultOpen}
        trigger={
          <button
            type="button"
            className="flex min-h-7 w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-sm hover:bg-[var(--surface-hover)]"
          >
            {issue.labels.length ? (
              <span
                ref={boxRef}
                className="relative block w-full overflow-hidden"
                style={clip && !all ? { maxHeight: clip.height } : undefined}
              >
                <LabelChips labels={issue.labels} />
              </span>
            ) : (
              <>
                <Tag className="h-3.5 w-3.5 text-[var(--text-tertiary)]" />
                <span className="text-[var(--text-tertiary)]">{t('label.none')}</span>
              </>
            )}
          </button>
        }
      />
      {clip && (
        <TeamTip text={all ? undefined : issue.labels.map((l) => l.name).join('、')}>
          <button
            type="button"
            aria-expanded={all}
            className="ml-1 rounded px-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
            data-labels-more={clip.hidden}
            onClick={() => setAll((v) => !v)}
          >
            {all ? t('label.showLess') : `+${clip.hidden}`}
          </button>
        </TeamTip>
      )}
    </div>
  );
}

/**
 * 属性栏收起时标题下的紧凑属性条：状态（图标 + 文字）、优先级、负责人，最右是最近一次运行的状态 chip
 * （「✓ 已完成 · 1m 19s · 查看记录」，失败时红色「运行失败 · 重试」），点 chip 打开执行记录。
 */
export function PropertyStrip({
  issue,
  runs,
  onChange,
  onRunsChanged,
  full = false,
}: {
  issue: TeamIssue;
  runs: TeamRun[];
  onChange: (patch: Record<string, unknown>, handoff?: HandoffChoice) => void;
  onRunsChanged: () => void;
  /** 侧边预览：没有属性栏，常用属性都放在这一条上 */
  full?: boolean;
}) {
  const { t } = useTranslation('teamIssues');
  return (
    <div
      className="mt-2 flex min-w-0 flex-wrap items-center gap-x-1 gap-y-1"
      aria-label={t('detail.properties')}
      data-property-strip
    >
      <StatusPicker
        value={issue.status}
        projectId={issue.project_id}
        issue={issue}
        onChange={(status, handoff) => onChange({ status }, handoff)}
        isDuplicate={Boolean(issue.duplicate_of)}
      />
      <PriorityPicker value={issue.priority} onChange={(priority) => onChange({ priority })} />
      <AssigneeField issue={issue} onChange={onChange} className="max-w-[12em]" />
      {full && (
        <>
          <ProjectPicker
            value={issue.project_id}
            showCurrentArchived
            onChange={(project_id) => onChange({ project_id })}
          />
          {issue.start_date && (
            <DateChip
              start
              label={t('field.startDate')}
              value={issue.start_date}
              onChange={(start_date) => onChange({ start_date })}
            />
          )}
          <DateChip
            label={t('field.dueDate')}
            value={issue.due_date}
            onChange={(due_date) => onChange({ due_date })}
            overdue={isOverdue(issue.due_date, issue.status_category)}
          />
          <LabelPicker
            value={issue.labels.map((l) => l.id)}
            onChange={(label_ids) => onChange({ label_ids })}
          />
        </>
      )}
      <span className="flex-1" />
      <LatestRunChip runs={runs} onChanged={onRunsChanged} />
    </div>
  );
}

export function IssueProperties({
  issue,
  runFailed,
  onChange,
  onEditUnblock,
}: {
  issue: TeamIssue;
  /** 受阻时点「在等」一行：改等谁 / 做什么 */
  onEditUnblock?: () => void;
  /** 最近一次运行失败（状态旁加红色「运行失败」小标） */
  runFailed?: boolean;
  /** 改某几个字段（由页面负责确认窗、乐观更新和冲突处理）；改状态经过了工作流交接确认时带 handoff */
  onChange: (patch: Record<string, unknown>, handoff?: HandoffChoice) => void | Promise<TeamIssue | null>;
}) {
  const { t } = useTranslation('teamIssues');
  const { t: tr } = useTranslation('teamRuns');
  const { t: tg } = useTranslation('teamGoals');
  const { t: tw } = useTranslation('teamWorkflows');
  const catalog = useIssueCatalog();
  const properties = catalog.properties.filter((p) => !p.archived_at);
  const [markingDuplicate, setMarkingDuplicate] = useState(false);
  const [folded, setFolded] = useState(false);
  // 本次打开这个任务期间露出过的可选行（照 Multica：有值的会补进来，清空值后行不消失，免得编辑时闪或把正开着的选择器带走）；换任务就重来
  const [shown, setShown] = useState<{
    id: string;
    keys: ReadonlySet<string>;
    opening: string | null;
  }>({ id: issue.id, keys: NO_KEYS, opening: null });
  const mine = shown.id === issue.id ? shown : { id: issue.id, keys: NO_KEYS, opening: null };
  const allKeys = [...OPTIONAL_KEYS, ...properties.map((p) => `prop:${p.id}`)];
  const visible = (key: string) => mine.keys.has(key) || isSet(issue, key);
  const opens = (key: string) => mine.opening === key;
  const fieldMenu = useMenuExitSelection(folded ? null : issue.id, (key: string) => {
    setShown({ id: issue.id, keys: new Set([...mine.keys, key]), opening: key });
  });
  useEffect(() => {
    const missing = allKeys.filter((k) => isSet(issue, k) && !mine.keys.has(k));
    if (missing.length) setShown({ ...mine, keys: new Set([...mine.keys, ...missing]) });
    // 刚挂上的那一行读 defaultOpen 弹出选择器，挂完就清掉，免得之后重挂又弹
    else if (mine.opening) setShown({ ...mine, opening: null });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [issue, shown]);
  const addable = allKeys.filter((k) => !visible(k) && (k !== 'stage' || issue.parent_id));
  const addLabel = (key: string) =>
    key.startsWith('prop:')
      ? (properties.find((p) => `prop:${p.id}` === key)?.name ?? '')
      : t(`field.${{ start_date: 'startDate', due_date: 'dueDate' }[key] ?? key}`);
  const addIcon: Record<OptionalKey, ReactNode> = {
    priority: <PriorityIcon priority="medium" />,
    stage: <Milestone className="h-3.5 w-3.5" />,
    start_date: <CalendarClock className="h-3.5 w-3.5" />,
    due_date: <CalendarDays className="h-3.5 w-3.5" />,
    labels: <Tag className="h-3.5 w-3.5" />,
  };
  return (
    <section aria-label={t('detail.properties')}>
      <SidebarSectionHeader title={t('detail.properties')} open={!folded} onToggle={() => setFolded((v) => !v)} />
      {!folded && (
        <PropertyGrid>
          <Row label={t('field.status')}>
            <StatusPicker
              value={issue.status}
              projectId={issue.project_id}
              issue={issue}
              onChange={(status, handoff) => onChange({ status }, handoff)}
              onMarkDuplicate={() => setMarkingDuplicate(true)}
              isDuplicate={Boolean(issue.duplicate_of)}
            />
            {runFailed && (
              <span
                className="ml-1 shrink-0 rounded bg-[var(--error-bg)] px-1.5 py-px text-xs text-[var(--error-fg)]"
                data-run-failed-tag
              >
                {tr('failedTag')}
              </span>
            )}
            <MarkDuplicateDialog
              issue={issue}
              open={markingDuplicate}
              onOpenChange={setMarkingDuplicate}
              onPick={(original) => onChange({ duplicate_of_issue_id: original.id })}
            />
          </Row>
          {isBlocked(issue.status) && (
            <Row label={t('field.waitingOn')}>
              <BlockedOnField issue={issue} onEdit={() => onEditUnblock?.()} />
            </Row>
          )}
          <Row label={t('field.assignee')}>
            <AssigneeField issue={issue} onChange={onChange} />
          </Row>
          <Row label={t('field.project')}>
            <ProjectPicker
              value={issue.project_id}
              showCurrentArchived
              onChange={(project_id) => onChange({ project_id })}
            />
          </Row>
          <IssueFlowCard
            spaceId={issue.space_id}
            projectId={issue.project_id}
            currentStatus={issue.status}
            wrap={(card) => <Row label={tw('project.label')}>{card}</Row>}
          />
          <Row label={tg('field.goal')}>
            <GoalPicker
              spaceId={issue.space_id}
              value={issue.goal ?? null}
              onChange={(goal_id) => onChange({ goal_id })}
            />
          </Row>
          {visible('priority') && (
            <Row label={t('field.priority')}>
              <PriorityPicker
                value={issue.priority}
                onChange={(priority) => onChange({ priority })}
                defaultOpen={opens('priority')}
              />
            </Row>
          )}
          {issue.parent_id && visible('stage') && (
            <Row label={t('field.stage')}>
              <StageField
                value={issue.stage}
                onChange={(stage) => onChange({ stage })}
                defaultOpen={opens('stage')}
              />
            </Row>
          )}
          {visible('start_date') && (
            <Row label={t('field.startDate')}>
              <DateField
                ariaLabel={t('field.startDate')}
                value={issue.start_date}
                onChange={(start_date) => onChange({ start_date })}
                defaultOpen={opens('start_date')}
              />
            </Row>
          )}
          {visible('due_date') && (
            <Row label={t('field.dueDate')}>
              <DateField
                ariaLabel={t('field.dueDate')}
                value={issue.due_date}
                onChange={(due_date) => onChange({ due_date })}
                defaultOpen={opens('due_date')}
                overdue={isOverdue(issue.due_date, issue.status_category)}
              />
            </Row>
          )}
          {visible('labels') && (
            <Row label={t('field.labels')} top>
              <LabelsField issue={issue} onChange={onChange} defaultOpen={opens('labels')} />
            </Row>
          )}
          {properties
            .filter((p) => visible(`prop:${p.id}`))
            .map((p) => (
              <Row key={p.id} label={p.name}>
                <PropertyEditor
                  property={p}
                  value={issue.properties[p.id]}
                  onChange={(value) => onChange({ properties: { [p.id]: value ?? null } })}
                  defaultOpen={opens(`prop:${p.id}`)}
                />
              </Row>
            ))}
          {addable.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className="col-span-2 mt-1 flex w-fit items-center gap-1.5 rounded-md px-1.5 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                >
                  <Plus className="h-3 w-3 shrink-0" />
                  {t('detail.addField')}
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className="z-[10001] min-w-44"
                onCloseAutoFocus={fieldMenu.onCloseAutoFocus}
              >
                {addable.map((k) => (
                  <DropdownMenuItem key={k} onSelect={() => fieldMenu.queueSelection(k)}>
                    {k.startsWith('prop:') ? (
                      <SlidersHorizontal className="h-3.5 w-3.5" />
                    ) : (
                      addIcon[k as OptionalKey]
                    )}
                    <span className="truncate">{addLabel(k)}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </PropertyGrid>
      )}
    </section>
  );
}

/**
 * 右栏「父任务」独立分区（照 Multica）：状态图标 + 编号 + 标题，点了进父任务；悬停出现「移除父任务」。
 * 没有父任务时整区不显示（设置父任务在任务「…」菜单里）。
 */
export function ParentSection({
  issue,
  parent,
  onChange,
}: {
  issue: TeamIssue;
  parent: TeamIssue | null;
  onChange: (patch: Record<string, unknown>) => void;
}) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const navigate = useNavigate();
  const [open, setOpen] = useState(true);
  if (!issue.parent_id) return null;
  return (
    <section aria-label={t('field.parent')} data-testid="parent-section">
      <SidebarSectionHeader title={t('field.parent')} open={open} onToggle={() => setOpen((v) => !v)} />
      {open && (
        <div className="pl-2">
          <div className="group -mx-2 flex items-center gap-0.5 rounded-md px-2 transition-colors hover:bg-[var(--surface-hover)]">
            <button
              type="button"
              className="flex min-w-0 flex-1 items-center gap-1.5 py-1.5 text-left text-xs"
              onClick={() => navigate(teamPath(issue.space_id, `issues/${issue.parent_id}`))}
            >
              {parent && (
                <StatusIcon status={catalog.status(parent.status)} category={parent.status_category} className="h-3.5 w-3.5 shrink-0" />
              )}
              <span className="shrink-0 text-[var(--text-secondary)]">{parent?.identifier ?? ''}</span>
              <span className="truncate group-hover:text-[var(--text-primary)]">{parent?.title ?? issue.parent_id}</span>
            </button>
            <button
              type="button"
              title={t('menu.removeParent')}
              aria-label={t('menu.removeParent')}
              className="shrink-0 rounded p-1 text-[var(--text-secondary)] opacity-0 transition-opacity hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:opacity-100 group-hover:opacity-100"
              onClick={() => onChange({ parent_id: null })}
            >
              <Unlink className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
