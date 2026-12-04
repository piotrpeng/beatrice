/**
 * 用量（照 Multica dashboard-page）：页签「概览 | 错误」+ 时间范围 + 项目筛选。
 * 概览：总计 KPI（费用、tokens、运行时长、运行数）、趋势卡（按天/按周 × 费用/tokens/时长/运行）、按数字员工排行；
 * 按数字员工的行点进员工详情。趋势默认看所选时间内第一个有数据的指标（Tokens → 费用 → 时长 → 运行），
 * 「运行」按成功 / 失败 / 已停止堆叠，指标全为 0 时图里写一句说明。
 * 错误页：失败 KPI、按天失败、失败构成（色条、图例与表格按具体原因对齐）、
 * 按数字员工（可切按失败数 / 失败率排，失败率不足 10 次的样本沉底）；点原因或员工那一行，下面列出对应的失败运行并滚到它
 * （任务编号 + 标题；不在任务上的写「对话：名字」或「任务已删除」），点一条去任务 / 对话，「执行记录」直接打开那次运行的记录。
 * 列不出来的（私有数字员工、别人的私聊、已删除的对话）按缘由分别计数；失败数旁的提示写「可查看 N / 共 M」。
 * 看不见的私有数字员工合并成「受限」一行。
 * 卡片、KPI 小块、柱图、下拉都照 Solo 设置 → 用量历史的样式。费用为 0（没配单价）时一律写「未计价 / —」。
 * 选了项目时筛选器旁有「×」回到全部项目，项目下拉里每项带项目图标。收到运行结束事件或 `reset` 时重取。
 * 头部右侧写「时区偏移 · 更新于 HH:MM」（按个人资料里的时区，时间是最近一次取数成功的时刻）；
 * 第一次取数前画骨架块（不画 0 值 KPI 和空状态），取数失败给「加载失败 + 重试」，不把失败当成「没有用量」。
 */
import { ArrowDown, BarChart3, ChevronRight, Lock, RefreshCw, ScrollText, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { NoMatches } from '../inbox/EmptyState';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { SelectField } from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';

import { useQuery } from '@tanstack/react-query';
import { TeamTip } from '../components/TeamTip';
import { timezoneOffset } from '../autopilots/autopilotData';
import { LoadFailed, Skeleton } from '../components/LoadStates';
import { TeamPage } from '../components/TeamPage';
import { ActorFace } from '../avatar/ActorAvatar';
import { useIssueCatalog } from '../issues/catalog';
import { RunTranscriptDialog } from '../issues/detail/ExecutionLog';
import { teamPath, useTeamSpaceId } from '../nav';
import { teamQueryClient } from '../query/client';
import { usagePageOptions, type UsagePageData } from '../query/pageQueries';
import { projectListOptions } from '../query/queries';
import { ProjectIcon } from '../projects/pickers';
import { BarChart } from '../usage/BarChart';
import { TabIndicator, teamScrollBehavior } from '../components/motion';
import {
  bucketize,
  dayKeys,
  durationScale,
  fmtCost,
  fmtDuration,
  fmtTokens,
  HIDDEN_CAUSES,
  MIN_RATE_SAMPLE,
  reasonLabel,
  RESTRICTED,
  sortFailures,
  sumTotals,
  TIME_RANGES,
  totalTokens,
  viewerTz,
  type DailyUsage,
  type EmployeeUsage,
  type FailedRun,
  type FailedRunsPage,
  type FailureByEmployee,
  type FailureDaily,
  type TimeRange,
  type UsageTotals,
} from '../usage/model';

type Tab = 'usage' | 'errors';
type Metric = 'cost' | 'tokens' | 'time' | 'runs';
const GRAINS = ['daily', 'weekly'] as const;
type Grain = (typeof GRAINS)[number];

function grainsFor(days: number): readonly Grain[] {
  if (days <= 7) return ['daily'];
  if (days >= 180) return ['weekly'];
  return GRAINS;
}

function useUsageData(spaceId: string, days: TimeRange, projectId: string) {
  const q = useQuery(usagePageOptions(spaceId, days, projectId), teamQueryClient);
  return {
    data: q.data,
    loading: q.isFetching,
    failed: q.isError && q.data === undefined,
    updatedAt: q.dataUpdatedAt ? new Date(q.dataUpdatedAt) : null,
    reload: () => void q.refetch(),
  };
}

function useProjects(spaceId: string) {
  return useQuery(projectListOptions(spaceId), teamQueryClient).data ?? NO_PROJECTS;
}
const NO_PROJECTS: { id: string; title: string; icon: string }[] = [];

/** KPI 小块：照 Solo 用量历史「概览」的灰底小块（数值在上、说明在下）。 */
function Kpi({ label, value, hint, muted, reserveHint }: { label: string; value: ReactNode; hint?: string; muted?: boolean; reserveHint?: boolean }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 rounded-lg bg-[var(--surface-chip)] px-3 py-2">
      <span className={cn('text-16 font-medium leading-[1.4] tabular-nums', muted ? 'text-[var(--text-secondary)]' : 'text-[var(--text-primary)]')}>
        {value}
      </span>
      <span className="text-12 leading-[1.5] text-[var(--text-secondary)]">{label}</span>
      {(hint || reserveHint) && (
        <span title={reserveHint ? hint : undefined} className={cn('text-12 leading-[1.5] text-[var(--text-tertiary)]', reserveHint && 'min-h-[1.5em] truncate')}>
          {hint}
        </span>
      )}
    </div>
  );
}

/** 实底卡片：照 Solo 用量历史的 Card（圆角、实底、内边距；标题 14px）。 */
function Card({ title, subtitle, actions, children }: { title: string; subtitle?: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-4" aria-label={title}>
      <div className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1">
        <h2 className="text-14 font-medium text-[var(--text-primary)]">{title}</h2>
        {subtitle && <span className="text-12 text-[var(--text-tertiary)]">{subtitle}</span>}
        {actions && <div className="ml-auto flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

function TrendGrainControl({ grains, value, onChange }: { grains: readonly Grain[]; value: Grain; onChange: (value: Grain) => void }) {
  const { t } = useTranslation('teamUsage');
  return (
    <SegmentedControl aria-label={t('trend.grain')} value={value} onValueChange={onChange}
      className={grains.length === 1 ? 'invisible' : undefined} disabled={grains.length === 1}
      height={26} optionHeight={22}
      options={GRAINS.map((g) => ({ value: g, label: t(`trend.${g}`) }))} />
  );
}

const ALL_PROJECTS = '__all__';

/** 第一次取数前的占位：KPI 四块 + 趋势图 + 排行表（和取到数据后的版面同尺寸，不跳）。 */
function UsageSkeleton() {
  const { t } = useTranslation('team');
  return (
    <div role="status" aria-label={t('state.loading')} className="flex flex-col gap-3.5">
      <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-4">
        <Skeleton className="mb-3 h-4 w-32" />
        <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
          {Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-[74px]" />)}
        </div>
      </div>
      <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-4">
        <Skeleton className="mb-3 h-4 w-24" />
        <Skeleton className="h-48 w-full" />
      </div>
      <div className="flex flex-col gap-3 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-4">
        <Skeleton className="h-4 w-28" />
        {Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-4 w-full" />)}
      </div>
    </div>
  );
}

export function UsagePage() {
  const { t } = useTranslation('teamUsage');
  const tabList = useRef<HTMLDivElement>(null);
  const spaceId = useTeamSpaceId();
  const [params, setParams] = useSearchParams();
  const tab: Tab = params.get('tab') === 'errors' ? 'errors' : 'usage';
  const [days, setDays] = useState<TimeRange>(30);
  const [projectId, setProjectId] = useState('');
  const projects = useProjects(spaceId);
  const { data, loading, failed, updatedAt, reload } = useUsageData(spaceId, days, projectId);

  const setTab = (next: Tab) => setParams(next === 'usage' ? {} : { tab: next }, { replace: true });

  return (
    <TeamPage headerVariant="list" icon={BarChart3}
      title={t('page.title')}
      actions={
        <>
          {updatedAt && (
            <span className="mr-2 text-12 tabular-nums text-[var(--text-tertiary)]">
              {t('page.timezoneUpdated', {
                tz: timezoneOffset(viewerTz()),
                time: updatedAt.toLocaleTimeString('en-GB', { timeZone: viewerTz(), hour: '2-digit', minute: '2-digit' }),
              })}
            </span>
          )}
          <Button size="xs" variant="secondary" tone="quiet" compact aria-label={t('page.refresh')} onClick={reload}
            disabled={loading}>
            <Spinner icon={RefreshCw} size={14} spinning={loading} />
          </Button>
        </>
      }
    >
      <div className="flex h-11 items-center justify-between gap-2 overflow-x-auto border-b border-[var(--border-default)] px-4">
        <div ref={tabList} role="tablist" className="relative flex h-full items-stretch">
          {(['usage', 'errors'] as const).map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              onClick={() => setTab(id)}
              className={cn(
                'border-b-2 border-transparent px-2.5 text-13 text-[var(--text-secondary)] transition-colors',
                tab === id ? 'font-medium text-[var(--text-primary)]' : 'hover:text-[var(--text-primary)]',
              )}
            >
              {t(`tabs.${id}`)}
            </button>
          ))}
          <TabIndicator list={tabList} active={tab} />
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <SelectField
            ariaLabel={t('page.range')}
            value={String(days)}
            onValueChange={(v) => setDays(Number(v) as TimeRange)}
            options={TIME_RANGES.map((d) => ({ value: String(d), label: t('range.days', { count: d }) }))}
            size="sm"
            className="w-[96px]"
          />
          <div className="flex items-center gap-1">
            <SelectField
              size="sm"
              className="w-[180px]"
              ariaLabel={t('page.project')}
              value={projectId || ALL_PROJECTS}
              onValueChange={(v) => setProjectId(v === ALL_PROJECTS ? '' : v)}
              options={[{ value: ALL_PROJECTS, label: t('page.allProjects') }, ...projects.map((p) => ({ value: p.id, label: p.title, icon: <ProjectIcon value={p.icon} size={14} /> }))]}
            />
            {projectId && (
              <TeamTip text={t('page.clearProject')}>
                <Button size="xs" variant="secondary" tone="quiet" compact aria-label={t('page.clearProject')}
                  onClick={() => setProjectId('')}>
                  <X size={14} />
                </Button>
              </TeamTip>
            )}
          </div>
        </div>
      </div>
      <div className="mx-auto flex max-w-6xl flex-col gap-3.5 p-6">
        {failed ? (
          <LoadFailed onRetry={reload} />
        ) : !data ? (
          <UsageSkeleton />
        ) : tab === 'usage' ? (
          <UsageTab data={data} onShowAll={() => setProjectId('')} />
        ) : (
          <ErrorsTab data={data} />
        )}
      </div>
    </TeamPage>
  );
}

const metricValue = (m: Metric, u: UsageTotals | undefined) =>
  !u ? 0 : m === 'cost' ? u.cost_usd : m === 'tokens' ? totalTokens(u) : m === 'time' ? u.total_seconds : u.run_count;
/** 默认指标的先后：Tokens（照 Multica）→ 费用 → 时长 → 运行 */
const METRIC_ORDER: Metric[] = ['tokens', 'cost', 'time', 'runs'];
/** 「运行」趋势按结果堆叠：成功 / 失败 / 已停止 */
const RUN_SERIES = [
  { id: 'completed', color: 'var(--usage-model-1)' },
  { id: 'failed', color: 'var(--error-fg)' },
  { id: 'cancelled', color: 'var(--text-tertiary)' },
] as const;
const runParts = (u: UsageTotals | undefined) =>
  !u ? [0, 0, 0] : [Math.max(0, u.run_count - u.failed_count - u.cancelled_count), u.failed_count, u.cancelled_count];

function UsageTab({ data, onShowAll }: { data: UsagePageData; onShowAll: () => void }) {
  const { t } = useTranslation('teamUsage');
  const { days, projectId } = data;
  const grains = grainsFor(days);
  const [grain, setGrain] = useState<Grain>(grains[0]);
  const [picked, setPicked] = useState<Metric | null>(null);
  const activeGrain = grains.includes(grain) ? grain : grains[0];
  const totals = useMemo(() => sumTotals(data.daily), [data.daily]);
  const keys = useMemo(() => dayKeys(days), [days]);
  const byDate = useMemo(() => new Map(data.daily.map((d) => [d.date, d])), [data.daily]);

  const empty = data.daily.length === 0 && data.byEmployee.length === 0;

  // 费用是 0：用到的模型没配单价（照 Multica 按 0 计）。KPI 有 tokens 时写「未计价」并说明原因、没有就「—」，
  // 表格一律「—」，不出现 $0.00（筛到单个项目时也一样）。趋势默认看 Tokens（照 Multica）。
  const unpriced = totals.cost_usd === 0;
  const hasTokens = totalTokens(totals) > 0;
  // 没手动选过就看所选时间内第一个有数据的指标（Tokens 优先，照 Multica），不让图只剩一排灰短横
  const metric: Metric = picked ?? METRIC_ORDER.find((m) => metricValue(m, totals) > 0) ?? 'tokens';
  const format = (m: Metric, v: number) =>
    m === 'cost' ? (v > 0 ? fmtCost(v) : '—') : m === 'tokens' ? fmtTokens(v) : m === 'time' ? fmtDuration(t, v) : String(v);
  const buckets = bucketize(keys, (k) => metricValue(metric, byDate.get(k)), activeGrain,
    metric === 'runs' ? (k) => runParts(byDate.get(k)) : undefined);
  // 时长的刻度按秒 / 分钟 / 小时取整档，不出现「<1 分钟」
  const time = metric === 'time' ? durationScale(Math.max(0, ...buckets.map((b) => b.value))) : null;

  return (
    <>
      <Card title={t('kpi.title')} subtitle={t('range.days', { count: days })}>
        <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
          <Kpi reserveHint label={t('kpi.cost', { count: days })}
            value={!unpriced ? fmtCost(totals.cost_usd) : hasTokens ? t('kpi.unpriced') : '—'}
            muted={unpriced} hint={unpriced && hasTokens ? t('kpi.unpricedHint') : undefined} />
          <Kpi reserveHint label={t('kpi.tokens', { count: days })} value={hasTokens ? fmtTokens(totalTokens(totals)) : '—'}
            hint={hasTokens ? t('kpi.tokensHint', { input: fmtTokens(totals.input_tokens), output: fmtTokens(totals.output_tokens) }) : undefined} />
          <Kpi label={t('kpi.time', { count: days })} value={fmtDuration(t, totals.total_seconds)}
            hint={t('kpi.timeHint', { runs: totals.run_count })} />
          <Kpi label={t('kpi.runs', { count: days })} value={totals.run_count}
            hint={t('kpi.runsHint', { failed: totals.failed_count, issues: totals.issue_count })} />
        </div>
      </Card>
      <Card
        title={t('trend.title')}
        actions={
          <>
            <TrendGrainControl grains={grains} value={activeGrain} onChange={setGrain} />
            <SegmentedControl aria-label={t('trend.metric')} value={metric} onValueChange={setPicked}
              height={26} optionHeight={22}
              options={(['cost', 'tokens', 'time', 'runs'] as const).map((m) => ({ value: m, label: t(`trend.${m}`) }))} />
          </>
        }
      >
        <BarChart
          ariaLabel={t('trend.title')}
          integer={metric === 'runs'}
          buckets={buckets}
          format={(v) => format(metric, v)}
          scale={time ?? undefined}
          tickFormat={time ? (v) => t(`duration.tick.${time.unit}`, { n: v / time.per }) : undefined}
          series={RUN_SERIES.map((s) => ({ label: t(`trend.series.${s.id}`), color: s.color }))}
          showLegend={metric === 'runs' && buckets.some((b) => b.value > 0)}
          emptyText={t(`trend.empty.${metric}`)}
        />
      </Card>
      <Card title={t('leaderboard.title')} subtitle={t('range.days', { count: days })}>
        {empty && projectId ? (
          <NoMatches title={t('empty.projectTitle')} hint={t('empty.projectBody')} hasFilters onReset={onShowAll} />
        ) : empty ? (
          <p className="text-12 text-[var(--text-tertiary)]">{t('empty.title')}</p>
        ) : (
          <Leaderboard data={data} unpriced={unpriced} />
        )}
      </Card>
    </>
  );
}

type SortKey = 'cost' | 'tokens' | 'time' | 'runs';
const SORT_VALUE: Record<SortKey, (r: UsageTotals) => number> = {
  cost: (r) => r.cost_usd,
  tokens: totalTokens,
  time: (r) => r.total_seconds,
  runs: (r) => r.run_count,
};
const NUM_TH = 'whitespace-nowrap border-b border-[var(--border-default)] pb-2 pl-3 text-right text-12 font-medium';
const NUM_TD = 'whitespace-nowrap border-b border-[var(--border-default)] py-2 pl-3 text-right text-13 tabular-nums';
/** 卡片内容区窄于这个宽度时：数字列收到 72px、名字列最少 120px，全是「—」的费用列不显示 */
function EmployeeName({ id, name, archived }: { id: string; name: string; archived?: boolean }) {
  const { t } = useTranslation('teamUsage');
  const restricted = id === RESTRICTED;
  const label = restricted ? t('leaderboard.restricted') : name || t('leaderboard.deleted');
  return (
    <span className="flex min-w-0 items-center gap-2">
      {restricted ? (
        <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-[var(--surface-chip)] text-[var(--text-tertiary)]">
          <Lock size={13} />
        </span>
      ) : (
        <ActorFace type="employee" id={id} name={name} size="md" />
      )}
      <span className={cn('min-w-0 truncate', restricted && 'italic text-[var(--text-secondary)]')} title={label}>{label}</span>
      {archived && <span className="shrink-0 text-11 text-[var(--text-tertiary)]">{t('leaderboard.archived')}</span>}
    </span>
  );
}

/**
 * 按数字员工：沿用 Multica 的排行榜结构，但使用 Kwork 现有 Card / SegmentedControl / 主题 token。
 * 当前排序指标同时决定行顺序、独立占比条和高亮列；默认只展示前 10 名，窄窗口保留横向滚动。
 */
function Leaderboard({ data, unpriced }: { data: UsagePageData; unpriced: boolean }) {
  const { t } = useTranslation('teamUsage');
  const catalog = useIssueCatalog();
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const [kind, setKind] = useState<'employees' | 'squads'>('employees');
  const [sort, setSort] = useState<SortKey>('tokens');
  const [showAll, setShowAll] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const rows = kind === 'employees' ? data.byEmployee : data.bySquad;
  const sorted = useMemo(() => {
    const value = SORT_VALUE[sort];
    return [...rows].sort((a, b) => value(b) - value(a));
  }, [rows, sort]);
  const keys: SortKey[] = unpriced ? ['tokens', 'time', 'runs'] : ['cost', 'tokens', 'time', 'runs'];
  const showCost = !unpriced;
  const max = Math.max(0, ...rows.map((r) => SORT_VALUE[sort](r)));
  const visible = showAll ? sorted : sorted.slice(0, 10);

  return (
    <div>
      <SegmentedControl aria-label={t('leaderboard.title')} value={kind} onValueChange={(value) => setKind(value as typeof kind)}
        options={[
          { value: 'employees', label: t('leaderboard.employee') },
          { value: 'squads', label: t('leaderboard.squad') },
        ]} />
      {rows.length === 0 && <p className="mt-2 text-xs text-muted-foreground">{t('leaderboard.empty')}</p>}
      <div className="mb-3 mt-2 flex flex-wrap items-center justify-between gap-2">
        <span className="text-12 text-[var(--text-secondary)]">{t('leaderboard.sortLabel')}</span>
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl aria-label={t('leaderboard.sortLabel')} value={sort} onValueChange={(value) => setSort(value as SortKey)}
            height={26} optionHeight={22} options={keys.map((key) => ({ value: key, label: t(`leaderboard.${key}`) }))} />
          {sorted.length > 10 && (
            <Button size="xs" variant="secondary" tone="quiet" compact onClick={() => setShowAll((value) => !value)}>
              {showAll ? t('leaderboard.showLess') : t('leaderboard.showAll')}
            </Button>
          )}
        </div>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full table-fixed border-collapse" style={{ minWidth: unpriced ? 620 : 700 }}>
          <thead>
            <tr>
              <th className="w-[180px] border-b border-[var(--border-default)] pb-2 text-left text-12 font-medium text-[var(--text-secondary)]">{t(kind === 'employees' ? 'leaderboard.employee' : 'leaderboard.squad')}</th>
              <th className="min-w-[160px] border-b border-[var(--border-default)] pb-2 pl-3 text-left text-12 font-medium text-[var(--text-secondary)]">{t('leaderboard.relative')}</th>
              {keys.map((key) => <th key={key} className={cn(NUM_TH, key === sort ? 'text-[var(--text-primary)]' : 'text-[var(--text-secondary)]')}>{t(`leaderboard.${key}`)}{key === sort && <ArrowDown size={12} className="ml-0.5 inline" />}</th>)}
            </tr>
          </thead>
          <tbody>
          {visible.flatMap((row) => {
            const renderRow = (r: UsageTotals, id: string, name: ReactNode, click?: () => void, opened?: boolean, title?: string) => {
              const share = max > 0 ? SORT_VALUE[sort](r) / max : 0;
              return (
                <tr key={id} onClick={click} aria-expanded={opened} title={title}
                  tabIndex={click ? 0 : undefined} onKeyDown={click ? (ev) => {
                    if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); click(); }
                  } : undefined}
                  className={cn(click && 'cursor-pointer outline-none hover:bg-[var(--surface-hover)] focus-visible:bg-[var(--surface-hover)]')}>
                  <td className="border-b border-[var(--border-default)] py-2 text-13">{name}</td>
                  <td className="border-b border-[var(--border-default)] py-2 pl-3">
                    <div className="flex items-center gap-2">
                      <div className="h-1.5 min-w-[90px] flex-1 overflow-hidden rounded-full bg-[var(--surface-chip)]">
                        <div className="h-full rounded-full bg-[var(--usage-model-1)]" style={{ width: `${share * 100}%` }} />
                      </div>
                      <span className="w-9 text-right text-11 tabular-nums text-[var(--text-tertiary)]">{Math.round(share * 100)}%</span>
                    </div>
                  </td>
                  {showCost && <td className={NUM_TD}>{fmtCost(r.cost_usd)}</td>}
                  <td className={NUM_TD}>{totalTokens(r) > 0 ? fmtTokens(totalTokens(r)) : <Dash />}</td>
                  <td className={NUM_TD}>{r.total_seconds > 0 ? fmtDuration(t, r.total_seconds) : <Dash />}</td>
                  <td className={NUM_TD}>{r.run_count}</td>
                </tr>
              );
            };
            if ('employee_id' in row) {
              const open = row.employee_id === RESTRICTED || !row.name ? undefined
                : () => navigate(teamPath(spaceId, `employees/${encodeURIComponent(row.employee_id)}`));
              return [renderRow(row, row.employee_id,
                <EmployeeName id={row.employee_id} name={row.name} archived={row.archived} />, open, undefined, open ? t('leaderboard.openEmployee') : undefined)];
            }
            const name = catalog.actorName('squad', row.squad_id) || t('leaderboard.deleted');
            const opened = expanded.has(row.squad_id);
            const members = [...(row.members ?? [])].sort((a, b) => SORT_VALUE[sort](b) - SORT_VALUE[sort](a));
            return [
              renderRow(row, row.squad_id, <span className="flex min-w-0 items-center gap-1.5">
                <ChevronRight aria-hidden className={cn('size-3 shrink-0', opened && 'rotate-90')} />
                <ActorFace type="squad" id={row.squad_id} name={name} />
                <span className="truncate">{name}</span>
              </span>, () => setExpanded((current) => {
                const next = new Set(current);
                if (next.has(row.squad_id)) next.delete(row.squad_id);
                else next.add(row.squad_id);
                return next;
              }), opened),
              ...(opened ? members.map((member) => renderRow(member, `${row.squad_id}:${member.employee_id}`,
                <span className="block pl-5"><EmployeeName id={member.employee_id}
                  name={catalog.actorName('employee', member.employee_id)} archived={false} /></span>)) : []),
            ];
          })}
          </tbody>
        </table>
      </div>
      {sorted.length > 10 && <p className="mt-2 text-12 text-[var(--text-tertiary)]">{t('leaderboard.countHint', { visible: visible.length, total: sorted.length })}</p>}
    </div>
  );
}

const Dash = () => <span className="text-[var(--text-tertiary)]">—</span>;

/** 错误页签点开的那一组：某个原因，或某个数字员工 */
type Drill = { kind: 'reason'; key: string } | { kind: 'employee'; key: string; name: string };
const inDrill = (d: Drill) => (r: { reason: string; employee_id: string }) =>
  d.kind === 'reason' ? r.reason === d.key : r.employee_id === d.key;

const FAILURE_REASON_TINTS = [48, 86, 72, 30, 60, 38, 100];

type FailureReasonRow = { reason: string; label: string; count: number; color: string };

function ErrorsTab({ data }: { data: UsagePageData }) {
  const { days } = data;
  const { t } = useTranslation('teamUsage');
  const grains = grainsFor(days);
  const [grain, setGrain] = useState<Grain>(grains[0]);
  const [drill, setDrill] = useState<Drill | null>(null);
  const [offenderSort, setOffenderSort] = useState<'failed' | 'rate'>('failed');
  const activeGrain = grains.includes(grain) ? grain : grains[0];
  const keys = useMemo(() => dayKeys(days), [days]);

  const { total, failed, byDate, byReason, byEmployee } = useMemo(() => {
    const failedByDate = new Map<string, number>();
    const reasons = new Map<string, number>();
    const emps = new Map<string, { name: string; total: number; failed: number; reasons: Map<string, number> }>();
    let all = 0;
    let bad = 0;
    for (const r of data.failuresDaily) {
      all += r.run_count;
      if (r.status !== 'failed') continue;
      bad += r.run_count;
      failedByDate.set(r.date, (failedByDate.get(r.date) ?? 0) + r.run_count);
      reasons.set(r.failure_reason, (reasons.get(r.failure_reason) ?? 0) + r.run_count);
    }
    for (const r of data.failuresByEmployee) {
      const e = emps.get(r.employee_id) ?? { name: r.name, total: 0, failed: 0, reasons: new Map() };
      e.total += r.run_count;
      if (r.status === 'failed') {
        e.failed += r.run_count;
        e.reasons.set(r.failure_reason, (e.reasons.get(r.failure_reason) ?? 0) + r.run_count);
      }
      emps.set(r.employee_id, e);
    }
    return {
      total: all,
      failed: bad,
      byDate: failedByDate,
      byReason: [...reasons.entries()].sort((a, b) => b[1] - a[1]),
      byEmployee: [...emps.entries()].filter(([, e]) => e.failed > 0).sort((a, b) => b[1].failed - a[1].failed),
    };
  }, [data.failuresDaily, data.failuresByEmployee]);
  const offenders = useMemo(() => sortFailures(byEmployee, offenderSort), [byEmployee, offenderSort]);
  const worst = byEmployee[0];
  const worstName = worst
    ? worst[0] === RESTRICTED ? t('leaderboard.restricted') : worst[1].name || t('leaderboard.deleted')
    : '';
  const reasonRows = byReason.map(([reason, count], index): FailureReasonRow => {
    const tint = FAILURE_REASON_TINTS[index % FAILURE_REASON_TINTS.length];
    return {
      reason,
      label: reasonLabel(t, reason),
      count,
      color: `color-mix(in oklch, var(--error-fg) ${tint}%, var(--surface-elevated))`,
    };
  });

  // 换了时间范围 / 项目后，点开的那组没了就收起
  const drillCount = !drill ? 0 : drill.kind === 'reason'
    ? (byReason.find(([r]) => r === drill.key)?.[1] ?? 0)
    : (byEmployee.find(([id]) => id === drill.key)?.[1].failed ?? 0);
  useEffect(() => {
    if (drill && drillCount === 0) setDrill(null);
  }, [drill, drillCount]);
  const pick = (next: Drill) => setDrill(drill?.kind === next.kind && drill.key === next.key ? null : next);
  /** 失败数旁的提示：列不全时写「可查看 N / 共 M」 */
  const countTitle = (group: Drill, total: number) => {
    const shown = data.failedRuns.runs.filter(inDrill(group)).length;
    return shown < total ? t('errors.visibleOf', { shown, total }) : undefined;
  };
  const rowProps = (next: Drill, label: string) => {
    const selected = drill?.kind === next.kind && drill.key === next.key;
    return {
      onClick: () => pick(next),
      onKeyDown: (ev: KeyboardEvent) => (ev.key === 'Enter' || ev.key === ' ') && (ev.preventDefault(), pick(next)),
      tabIndex: 0,
      'aria-expanded': selected,
      'aria-label': `${label} · ${t('errors.showRuns')}`,
      title: t('errors.showRuns'),
      className: cn(
        'cursor-pointer outline-none hover:bg-[var(--surface-hover)] focus-visible:bg-[var(--surface-hover)]',
        selected && 'bg-[var(--surface-hover)]',
      ),
    };
  };

  const rate = total ? `${((failed / total) * 100).toFixed(1)}%` : '—';
  const th = 'whitespace-nowrap border-b border-[var(--border-default)] pb-2 text-12 font-medium text-[var(--text-secondary)]';
  const td = 'border-b border-[var(--border-default)] py-2 text-13';
  const chevron = (open: boolean) => (
    <ChevronRight size={13} aria-hidden className={cn('shrink-0 text-[var(--text-tertiary)] transition-transform', open && 'rotate-90')} />
  );
  return (
    <>
      <Card title={t('kpi.title')} subtitle={t('range.days', { count: days })}>
        <div className="grid grid-cols-3 gap-2">
          <Kpi label={t('errors.failed', { count: days })} value={failed} hint={t('errors.failedHint', { total })} />
          <Kpi label={t('errors.rate')} value={rate} />
          {/* 照 Multica：数的就是下面「按数字员工」的行，看不见的合成一行，所以和列表对得上 */}
          <Kpi
            label={t('errors.affected', { count: days })}
            value={byEmployee.length}
            hint={worst ? t('errors.affectedHint', { name: worstName, count: worst[1].failed }) : undefined}
          />
        </div>
      </Card>
      <Card
        title={t('errors.trend')}
        actions={<TrendGrainControl grains={grains} value={activeGrain} onChange={setGrain} />}
      >
        <BarChart ariaLabel={t('errors.trend')} tone="error" format={String} integer emptyText={t('errors.none')}
          buckets={bucketize(keys, (k) => byDate.get(k) ?? 0, activeGrain)} />
      </Card>
      <div className="grid gap-3.5 lg:grid-cols-2">
        <Card title={t('errors.mix')} subtitle={failed > 0 ? t('errors.mixCount', { count: failed }) : undefined}>
          {reasonRows.length === 0 ? (
            <p className="text-12 text-[var(--text-tertiary)]">{t('errors.none')}</p>
          ) : (
            <>
              <FailureMix rows={reasonRows} failed={failed} />
              <table className="w-full table-fixed border-collapse">
                <thead>
                  <tr>
                    <th className={cn(th, 'text-left')}>{t('errors.colReason')}</th>
                    <th className={cn(th, 'w-[88px] pl-3 text-right')}>{t('errors.colFailed')}</th>
                  </tr>
                </thead>
                <tbody>
                  {reasonRows.map(({ reason, label, count, color }) => {
                    const props = rowProps({ kind: 'reason', key: reason }, label);
                    return (
                      <tr key={reason} {...props}>
                        <td className={td}>
                          <span className="flex min-w-0 items-center gap-1.5">
                            <FailureReasonDot color={color} />
                            <span className="truncate" title={reason}>{label}</span>
                            {chevron(props['aria-expanded'])}
                          </span>
                        </td>
                        <td className={cn(td, 'pl-3 text-right tabular-nums text-[var(--error-fg)]')}>
                          <span title={countTitle({ kind: 'reason', key: reason }, count)}>{count}</span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </>
          )}
        </Card>
        <Card
          title={t('errors.byEmployee')}
          actions={byEmployee.length > 0 && (
            <SegmentedControl aria-label={t('errors.sortLabel')} value={offenderSort} onValueChange={setOffenderSort}
              height={26} optionHeight={22}
              options={[{ value: 'failed', label: t('errors.sortFailed') }, { value: 'rate', label: t('errors.sortRate') }]} />
          )}
        >
          {byEmployee.length === 0 ? (
            <p className="text-12 text-[var(--text-tertiary)]">{t('errors.none')}</p>
          ) : (
            <table className="w-full table-fixed border-collapse">
              <thead>
                <tr>
                  <th className={cn(th, 'text-left')}>{t('leaderboard.employee')}</th>
                  <th className={cn(th, 'w-[56px] pl-3 text-right')}>{t('errors.colFailed')}</th>
                  <th className={cn(th, 'w-[56px] pl-3 text-right')} title={t('errors.colRunsHint')}>{t('errors.colRuns')}</th>
                  <th className={cn(th, 'w-[64px] pl-3 text-right', offenderSort === 'rate' && 'text-[var(--text-primary)]')}>{t('errors.rate')}</th>
                </tr>
              </thead>
              <tbody>
                {offenders.map(([id, e]) => {
                  const top = [...e.reasons.entries()].sort((a, b) => b[1] - a[1])[0];
                  const name = id === RESTRICTED ? t('leaderboard.restricted') : e.name || t('leaderboard.deleted');
                  const props = rowProps({ kind: 'employee', key: id, name }, name);
                  return (
                    <tr key={id} {...props}>
                      <td className={td}>
                        <span className="flex min-w-0 items-center gap-1.5">
                          {chevron(props['aria-expanded'])}
                          <EmployeeName id={id} name={e.name} />
                        </span>
                        {top && <div className="ml-[52px] truncate text-12 text-[var(--text-tertiary)]">{reasonLabel(t, top[0])}</div>}
                      </td>
                      <td className={cn(td, 'pl-3 text-right tabular-nums font-medium text-[var(--error-fg)]')}>
                        <span title={countTitle({ kind: 'employee', key: id, name }, e.failed)}>{e.failed}</span>
                      </td>
                      <td className={cn(td, 'pl-3 text-right tabular-nums')}>{e.total}</td>
                      {/* 样本不足 10 次的失败率灰着写，按失败率排时沉在后面 */}
                      <td className={cn(td, 'pl-3 text-right tabular-nums', e.total < MIN_RATE_SAMPLE && 'text-[var(--text-tertiary)]')}
                        title={e.total < MIN_RATE_SAMPLE ? t('errors.smallSample', { count: MIN_RATE_SAMPLE }) : undefined}>
                        {e.total ? `${((e.failed / e.total) * 100).toFixed(0)}%` : '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </Card>
      </div>
      {drill && (
        <FailedRuns
          title={t('errors.runsTitle', { filter: drill.kind === 'reason' ? reasonLabel(t, drill.key) : drill.name })}
          runs={data.failedRuns.runs.filter(inDrill(drill))}
          hidden={data.failedRuns.hidden.filter(inDrill(drill))}
          onClose={() => setDrill(null)}
        />
      )}
    </>
  );
}

function FailureReasonDot({ color }: { color: string }) {
  return <span aria-hidden className="h-2 w-2 shrink-0 rounded-[2px]" style={{ backgroundColor: color }} />;
}

function FailureMix({ rows, failed }: { rows: FailureReasonRow[]; failed: number }) {
  const { t } = useTranslation('teamUsage');
  return (
    <div className="mb-3 flex flex-col gap-2">
      <div className="flex h-2 w-full overflow-hidden rounded-full bg-[var(--surface-chip)]" aria-hidden>
        {rows.map(({ reason, label, count, color }) => (
          <div key={reason} title={`${label} · ${count}`} className="h-full"
            style={{ width: `${(count / failed) * 100}%`, backgroundColor: color }} />
        ))}
      </div>
      <ul aria-label={t('errors.byReason')} className="flex flex-wrap items-center gap-x-4 gap-y-1">
        {rows.map(({ reason, label, count, color }) => (
          <li key={reason} className="flex min-w-0 max-w-full items-center gap-1.5 text-12">
            <FailureReasonDot color={color} />
            <span className="truncate" title={label}>{label}</span>
            <span className="shrink-0 tabular-nums text-[var(--text-tertiary)]">{count}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * 点开的那组失败运行：任务编号 + 标题（不在任务上的写「对话：名字」或「任务已删除」）、数字员工、时间、原因；
 * 整行点去任务页 / 那段对话，「执行记录」直接打开那次运行的记录（复用任务详情的执行记录弹窗）。
 * 打开或换了一组时滚到这张卡片。列不出来的按缘由分别写个数（私有数字员工、别人的私聊、已删除的对话、超出上限）。
 */
function FailedRuns({ title, runs, hidden, onClose }: {
  title: string;
  runs: FailedRun[];
  /** 这一组里没列出的，按缘由计数 */
  hidden: FailedRunsPage['hidden'];
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation('teamUsage');
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const section = useRef<HTMLElement>(null);
  const [transcript, setTranscript] = useState<FailedRun | null>(null);
  useEffect(() => {
    section.current?.scrollIntoView?.({ block: 'nearest', behavior: teamScrollBehavior() });
  }, [title]);
  const parts = HIDDEN_CAUSES.map((cause) => {
    const count = hidden.filter((h) => h.cause === cause).reduce((sum, h) => sum + h.run_count, 0);
    return count > 0 ? t(`errors.hidden.${cause}`, { count }) : null;
  }).filter((p): p is string => p !== null);
  const when = (r: FailedRun) => {
    const d = new Date(r.completed_at ?? r.created_at);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(i18n.language, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  };
  const target = (r: FailedRun) =>
    r.issue_id && !r.issue_deleted
      ? teamPath(spaceId, `issues/${encodeURIComponent(r.issue_id)}`)
      : r.chat_id
        ? teamPath(spaceId, `chat?session=${encodeURIComponent(r.chat_id)}&employee=${encodeURIComponent(r.employee_id)}`)
        : null;
  const label = (r: FailedRun) =>
    r.issue_title ??
    (r.issue_deleted
      ? t('errors.issueDeleted')
      : r.chat_id
        ? t('errors.chat', { title: r.chat_title || t('errors.untitledChat') })
        : t('errors.noIssue'));
  return (
    <section ref={section} aria-label={title}
      className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-4">
      <div className="mb-3 flex items-center gap-2">
        <h2 className="min-w-0 flex-1 truncate text-14 font-medium text-[var(--text-primary)]">{title}</h2>
        <TeamTip text={t('errors.closeRuns')}>
          <Button size="xs" variant="secondary" tone="quiet" compact aria-label={t('errors.closeRuns')}
            onClick={onClose}>
            <X size={14} />
          </Button>
        </TeamTip>
      </div>
      {runs.length === 0 ? (
        <p className="text-12 text-[var(--text-tertiary)]">
          {parts.length ? t('errors.runsEmpty', { parts: parts.join(t('errors.hiddenJoin')) }) : t('errors.none')}
        </p>
      ) : (
        <ul className="flex flex-col">
          {runs.map((r) => {
            const to = target(r);
            const text = label(r);
            return (
              <li key={r.id} data-run-id={r.id}
                className="flex items-center gap-3 border-b border-[var(--border-default)] py-2 text-13 last:border-0">
                <TeamTip text={to ? t(r.issue_title ? 'errors.openRun' : 'errors.openChat') : undefined}>
                <button type="button" disabled={!to} onClick={() => to && navigate(to)}
                  className="flex min-w-0 flex-1 items-center gap-2 rounded-md text-left enabled:hover:underline">
                  {r.issue_identifier && (
                    <span className="shrink-0 font-mono text-12 text-[var(--text-secondary)]">{r.issue_identifier}</span>
                  )}
                  <span className={cn('min-w-0 truncate', !r.issue_title && 'text-[var(--text-secondary)]')} title={text}>{text}</span>
                </button>
                </TeamTip>
                <span className="hidden max-w-[160px] shrink-0 items-center gap-1.5 text-12 text-[var(--text-secondary)] sm:flex" title={r.employee_name}>
                  <ActorFace type="employee" id={r.employee_id} name={r.employee_name} />
                  <span className="min-w-0 truncate">{r.employee_name}</span>
                </span>
                <span className="max-w-[180px] shrink-0 truncate text-12 text-[var(--error-fg)]" title={r.error ?? r.reason}>
                  {reasonLabel(t, r.reason)}
                </span>
                <span className="w-[92px] shrink-0 text-right text-12 tabular-nums text-[var(--text-tertiary)]">{when(r)}</span>
                <Button size="xs" variant="secondary" tone="quiet" onClick={() => setTranscript(r)}>
                  <ScrollText size={13} className="mr-1" />
                  {t('errors.transcript')}
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      {runs.length > 0 && parts.length > 0 && (
        <p className="mt-2 text-12 text-[var(--text-tertiary)]">{t('errors.runsHidden', { parts: parts.join(t('errors.hiddenJoin')) })}</p>
      )}
      <RunTranscriptDialog run={transcript} onClose={() => setTranscript(null)} />
    </section>
  );
}
