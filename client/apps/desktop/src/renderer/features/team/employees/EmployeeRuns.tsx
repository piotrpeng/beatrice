/**
 * 数字员工在干什么、干过什么（照 Multica agent 详情的 Now / Recent work + Work 页签）：
 * 概览顶上「进行中」「最近完成」两张卡片；「运行」页签列出全部运行，可按状态筛。
 * 「进行中」每行行尾一个停止按钮（照 Multica activity 页签 cancel_task；任何成员都能停，ADR-0007）。
 * 每行：任务编号 + 标题（运行列表接口直接带 issue_identifier / issue_title；私聊运行用对话标题；都拿不到时用触发摘要，提及换成名字）、状态标签、触发方式、耗时、时间；
 * 整行点开是这次运行的执行记录（复用任务详情的执行记录弹窗）；标题本身是链接，去任务页或那段对话。
 * 私聊运行只列当前用户自己的（接口 include_chats）。
 */
import { ArrowUpRight, ScrollText, X } from 'lucide-react';
import { useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { useNavigate } from 'react-router-dom';

import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { formatSessionDuration } from '@/lib/sessionDurationFormat';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { TeamTip } from '../components/TeamTip';
import { decodeTeamError } from '../api';
import { plainSummary } from '../issues/mentions';
import { useNow } from '../issues/detail/runTime';
import { ACTIVE_RUN_STATUSES } from '../issues/types';
import { teamPath } from '../nav';
import { fmtTokens, totalTokens } from '../usage/model';
import { employeeApi, type EmployeeRun } from './types';
import { STATE } from '../stateColors';
import { useTeamMe } from '../useTeamMe';
import { awaitsReplyFrom, type Wakeup } from '../wakeups/model';
import { useWakeupCues } from '../wakeups/WakeupCardCue';
import { listRowState } from '../components/listRow';

/** 概览「最近完成」最多列几条，更多去「运行」页签 */
const RECENT_LIMIT = 8;

export const isActive = (run: EmployeeRun) => ACTIVE_RUN_STATUSES.includes(run.status);

/** 进行中：运行中在前，同档按创建时间；最近完成：按结束时间倒序 */
export function splitRuns(runs: EmployeeRun[]): { active: EmployeeRun[]; done: EmployeeRun[] } {
  const rank = (r: EmployeeRun) => (r.status === 'running' ? 0 : r.status === 'dispatched' || r.status === 'waiting_local_directory' ? 1 : 2);
  const active = runs.filter(isActive).sort((a, b) => rank(a) - rank(b) || a.created_at.localeCompare(b.created_at));
  const done = runs
    .filter((r) => !isActive(r))
    .sort((a, b) => (b.completed_at ?? b.created_at).localeCompare(a.completed_at ?? a.created_at));
  return { active, done };
}

function runTitle(run: EmployeeRun, t: TFunction): string {
  if (run.restricted) return t('runs.privateProject');
  if (run.issue_title) return run.issue_title;
  if (run.chat_title) return run.chat_title;
  const summary = plainSummary(run.trigger_summary ?? '');
  return summary || t(`runKind.${run.kind}`, { defaultValue: run.kind });
}

export function runDurationMs(run: EmployeeRun, now = Date.now()): number | null {
  const start = Date.parse(run.started_at ?? '');
  if (Number.isNaN(start)) return null;
  const end = run.completed_at ? Date.parse(run.completed_at) : now;
  return Number.isNaN(end) ? null : Math.max(0, end - start);
}

/** live：有没有进行中的运行；有就每秒刷新，耗时走表 */
function useRunFormat(live: boolean) {
  const { t: tr, i18n } = useTranslation('teamRuns');
  const { t: tc } = useTranslation();
  const now = useNow(live);
  return {
    duration: (run: EmployeeRun) => {
      const ms = runDurationMs(run, now);
      return ms == null ? '—' : formatSessionDuration(ms, tc);
    },
    when: (run: EmployeeRun) => {
      const d = new Date(run.completed_at ?? run.started_at ?? run.created_at);
      return Number.isNaN(d.getTime())
        ? ''
        : d.toLocaleString(i18n.language, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    },
    trigger: (run: EmployeeRun) => tr(`trigger.${run.trigger_source}`, { defaultValue: run.trigger_source }),
  };
}

/** 运行状态按状态六色表（stateColors）：在跑的橙、做完的绿、失败的红、还没轮到 / 已停止的灰 */
const STATUS_TONE: Record<string, string> = {
  running: STATE.orange.tint,
  dispatched: STATE.orange.tint,
  waiting_local_directory: STATE.gray.tint,
  queued: STATE.gray.tint,
  deferred: STATE.gray.tint,
  cancelled: STATE.gray.tint,
  completed: STATE.green.tint,
  failed: STATE.red.tint,
};

/**
 * 跑完了、但在等你回复的运行：这位员工在这条任务上最近一次运行已完成，任务上还挂着这位员工「等你本人回复」的唤醒规则。
 * 标签写青色「等你回复」，不写绿色「已完成」。
 * ponytail: 唤醒只看空间摘要里每条任务的前几条预览，规则多到挤出预览时认不出；要准就让接口带上 awaiting 标记
 */
export function awaitingRunIds(
  runs: EmployeeRun[],
  summaries: Record<string, { previews: Wakeup[] }>,
  meId: string | null | undefined,
): Set<string> {
  const latest = new Map<string, EmployeeRun>();
  for (const run of runs) {
    if (!run.issue_id) continue;
    const key = `${run.issue_id}:${run.employee_id}`;
    const cur = latest.get(key);
    if (!cur || run.created_at > cur.created_at) latest.set(key, run);
  }
  const out = new Set<string>();
  for (const run of latest.values()) {
    if (run.status !== 'completed') continue;
    const waits = summaries[run.issue_id!]?.previews ?? [];
    if (waits.some((w) => w.employee_id === run.employee_id && awaitsReplyFrom(w, meId))) out.add(run.id);
  }
  return out;
}

function useAwaitingRuns(runs: EmployeeRun[], spaceId: string): Set<string> {
  const me = useTeamMe();
  const { summaries } = useWakeupCues(spaceId);
  return useMemo(() => awaitingRunIds(runs, summaries, me?.id), [runs, summaries, me?.id]);
}

export function RunStatusTag({ status, awaiting = false }: { status: string; awaiting?: boolean }) {
  const { t } = useTranslation('teamRuns');
  return (
    <span
      data-run-status={status}
      data-awaiting-me={awaiting || undefined}
      className={cn(
        'inline-flex shrink-0 items-center whitespace-nowrap rounded-full px-2 py-0.5 text-11 font-medium',
        awaiting ? STATE.teal.tint : (STATUS_TONE[status] ?? STATE.gray.tint),
      )}
    >
      {awaiting ? t('status.awaiting') : t(`status.${status}`, { defaultValue: status })}
    </span>
  );
}

/** 这次运行干活的地方：任务页，或私聊那段对话；都没有（快速创建等）就是 null */
export function runTarget(run: EmployeeRun, spaceId: string): string | null {
  if (run.issue_id) return teamPath(spaceId, `issues/${encodeURIComponent(run.issue_id)}`);
  if (run.chat_id) {
    return teamPath(spaceId, `chat?session=${encodeURIComponent(run.chat_id)}&employee=${encodeURIComponent(run.employee_id)}`);
  }
  return null;
}

function TargetArrow({ spaceId, run }: { spaceId: string; run: EmployeeRun }) {
  const { t } = useTranslation('teamEmployees');
  const navigate = useNavigate();
  const target = runTarget(run, spaceId);
  if (!target) return null;
  const label = run.issue_id ? t('runs.openIssue') : t('runs.openChat');
  return (
    <TeamTip text={label}>
      <button
        type="button"
        aria-label={label}
        onClick={(e) => {
          e.stopPropagation();
          navigate(target);
        }}
        className="flex size-6 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] opacity-0 hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:opacity-100 group-hover:opacity-100"
      >
        <ArrowUpRight size={14} />
      </button>
    </TeamTip>
  );
}

/** 停一次运行；停掉后 `run:cancelled` 推过来，列表自己刷新。 */
function StopRunButton({ run }: { run: EmployeeRun }) {
  const { t } = useTranslation('teamEmployees');
  const [stopping, setStopping] = useState(false);
  const label = stopping ? t('runs.stopping') : t('runs.stop');
  return (
    <TeamTip text={label}>
      <button
        type="button"
        aria-label={t('runs.stop')}
        disabled={stopping}
        onClick={(e) => {
          e.stopPropagation();
          setStopping(true);
          employeeApi.cancelRun(run.id).catch((err) => {
            toast.error(decodeTeamError(err).message);
            setStopping(false);
          });
        }}
        className="flex size-6 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--error-fg)] disabled:cursor-not-allowed disabled:opacity-50"
      >
        <X size={14} />
      </button>
    </TeamTip>
  );
}

function RunListRow({
  run,
  spaceId,
  onOpen,
  stoppable = false,
  awaiting = false,
}: {
  run: EmployeeRun;
  spaceId: string;
  onOpen: (run: EmployeeRun) => void;
  stoppable?: boolean;
  /** 跑完了、在等你回复（见 awaitingRunIds） */
  awaiting?: boolean;
}) {
  const { t } = useTranslation('teamEmployees');
  const fmt = useRunFormat(isActive(run));
  const title = runTitle(run, t);
  return (
    <li className={cn('group flex items-center gap-2 rounded-md px-4', listRowState(false))} data-run-id={run.id}>
      <button
        type="button"
        onClick={() => onOpen(run)}
        disabled={run.restricted}
        title={run.restricted ? title : t('runs.openTranscript')}
        className="flex min-w-0 flex-1 flex-col gap-1 py-2.5 text-left"
      >
        <span className="flex min-w-0 items-center gap-2 text-13">
          {run.issue_identifier && <span className="shrink-0 font-mono text-12 text-[var(--text-secondary)]">{run.issue_identifier}</span>}
          <span className="truncate text-[var(--text-primary)]" title={title}>
            {title}
          </span>
        </span>
        <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-12 text-[var(--text-secondary)]">
          <RunStatusTag status={run.status} awaiting={awaiting} />
          <span>{fmt.trigger(run)}</span>
          <span aria-hidden>·</span>
          <span>{fmt.duration(run)}</span>
          <span aria-hidden>·</span>
          <span>{fmt.when(run)}</span>
        </span>
      </button>
      <TargetArrow spaceId={spaceId} run={run} />
      {stoppable && !run.restricted && <StopRunButton run={run} />}
    </li>
  );
}

function RunCard({ title, subtitle, children }: { title: string; subtitle?: string; children: ReactNode }) {
  return (
    <section className={SETTINGS_CARD_CLASS} aria-label={title}>
      <div className="flex items-baseline gap-2 px-4 pb-2 pt-3.5">
        <h2 className="text-14 font-medium text-[var(--settings-section-title)]">{title}</h2>
        {subtitle && <span className="text-12 text-[var(--text-secondary)]">{subtitle}</span>}
      </div>
      {children}
    </section>
  );
}

function EmptyLine({ children }: { children: ReactNode }) {
  return <p className="px-4 pb-4 text-13 text-[var(--text-secondary)]">{children}</p>;
}

/** 概览顶上两张卡片：进行中、最近完成。 */
export function RunsOverview({
  runs,
  loaded,
  spaceId,
  onOpen,
  onShowAll,
}: {
  runs: EmployeeRun[];
  loaded: boolean;
  spaceId: string;
  onOpen: (run: EmployeeRun) => void;
  onShowAll: () => void;
}) {
  const { t } = useTranslation('teamEmployees');
  const { active, done } = useMemo(() => splitRuns(runs), [runs]);
  const recent = done.slice(0, RECENT_LIMIT);
  const awaiting = useAwaitingRuns(runs, spaceId);
  const list = (items: EmployeeRun[], stoppable = false) => (
    <ul className="divide-y divide-[var(--settings-theme-card-border)] border-t border-[var(--settings-theme-card-border)]">
      {items.map((run) => (
        <RunListRow
          key={run.id}
          run={run}
          spaceId={spaceId}
          onOpen={onOpen}
          stoppable={stoppable}
          awaiting={awaiting.has(run.id)}
        />
      ))}
    </ul>
  );
  return (
    <>
      <RunCard title={t('runs.now')} subtitle={active.length ? t('runs.nowCount', { count: active.length }) : undefined}>
        {active.length ? list(active, true) : <EmptyLine>{loaded ? t('runs.nowEmpty') : t('common.loading')}</EmptyLine>}
      </RunCard>
      <RunCard title={t('runs.recent')}>
        {recent.length ? list(recent) : <EmptyLine>{loaded ? t('runs.recentEmpty') : t('common.loading')}</EmptyLine>}
        {/* 完整列表（带筛选、用量、时长）只从这里进：有运行（含进行中的）就留着入口 */}
        {runs.length > 0 && (
          <button
            type="button"
            onClick={onShowAll}
            className="w-full border-t border-[var(--settings-theme-card-border)] px-4 py-2 text-left text-12 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            {t('runs.showAll', { count: runs.length })}
          </button>
        )}
      </RunCard>
    </>
  );
}

type RunFilter = 'all' | 'active' | 'failed' | 'completed';

const FILTERS: Record<RunFilter, (run: EmployeeRun) => boolean> = {
  all: () => true,
  active: isActive,
  failed: (run) => run.status === 'failed',
  completed: (run) => run.status === 'completed',
};

/** 行本身聚焦时回车 / 空格打开（行内的链接和按钮自己处理，不重复触发） */
function openOnKey(e: KeyboardEvent, open: () => void) {
  if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return;
  e.preventDefault();
  open();
}

/** 窗口窄于这个宽度时，「触发方式」「Tokens」两列收到任务标题下面一行（和概览两行写法一样） */
const WIDE = 'min-[1100px]:table-cell';

/** 「运行」页签：全部运行，按状态筛；列为任务 · 状态 · 触发方式 · 耗时 · tokens · 时间 · 查看记录。
 * 任务标题是链接（去任务页或那段对话），整行点开执行记录；任务列至少 220px、标题最多两行。 */
export function RunsTab({
  runs,
  loaded,
  spaceId,
  onOpen,
}: {
  runs: EmployeeRun[];
  loaded: boolean;
  spaceId: string;
  onOpen: (run: EmployeeRun) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  const { t: tr } = useTranslation('teamRuns');
  const navigate = useNavigate();
  const [filter, setFilter] = useState<RunFilter>('all');
  const shown = useMemo(() => runs.filter(FILTERS[filter]), [runs, filter]);
  const awaiting = useAwaitingRuns(runs, spaceId);
  const fmt = useRunFormat(shown.some(isActive));
  const th = 'whitespace-nowrap px-3 py-2 text-left font-normal';
  const td = 'whitespace-nowrap px-3 py-2.5';
  const tokens = (run: EmployeeRun) => (run.usage ? fmtTokens(totalTokens(run.usage)) : '—');
  return (
    <div className="flex flex-col gap-3">
      <SegmentedControl<RunFilter>
        aria-label={t('runs.filter')}
        value={filter}
        height={30}
        optionHeight={24}
        className="self-start"
        options={(Object.keys(FILTERS) as RunFilter[]).map((f) => ({
          value: f,
          label: `${t(`runs.filters.${f}`)} ${runs.filter(FILTERS[f]).length}`,
        }))}
        onValueChange={setFilter}
      />
      <div className={cn(SETTINGS_CARD_CLASS, 'overflow-x-auto')}>
        {shown.length === 0 ? (
          <p className="px-4 py-8 text-center text-13 text-[var(--text-secondary)]">
            {!loaded ? t('common.loading') : runs.length ? t('runs.noMatch') : t('runs.empty')}
          </p>
        ) : (
          <table className="w-full text-13">
            <thead>
              <tr className="border-b border-[var(--settings-theme-card-border)] text-12 text-[var(--text-secondary)]">
                <th className={cn(th, 'min-w-[220px] pl-4')}>{t('runs.col.issue')}</th>
                <th className={th}>{t('runs.col.status')}</th>
                <th className={cn(th, 'hidden', WIDE)}>{t('runs.col.trigger')}</th>
                <th className={th}>{t('runs.col.duration')}</th>
                <th className={cn(th, 'hidden', WIDE)}>{t('runs.col.tokens')}</th>
                <th className={th}>{t('runs.col.time')}</th>
                <th className={cn(th, 'pr-4')} />
              </tr>
            </thead>
            <tbody>
              {shown.map((run) => {
                const title = runTitle(run, t);
                const target = runTarget(run, spaceId);
                return (
                  <tr
                    key={run.id}
                    data-run-id={run.id}
                    onClick={run.restricted ? undefined : () => onOpen(run)}
                    onKeyDown={run.restricted ? undefined : (e) => openOnKey(e, () => onOpen(run))}
                    tabIndex={run.restricted ? undefined : 0}
                    title={run.restricted ? title : t('runs.openTranscript')}
                    className="group cursor-pointer border-b border-[var(--settings-theme-card-border)] last:border-b-0 hover:bg-[var(--surface-hover)] focus-visible:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
                  >
                    <td className="w-full min-w-[220px] py-2.5 pl-4 pr-3">
                      <span className="flex min-w-0 items-start gap-2">
                        {run.issue_identifier && <span className="shrink-0 pt-px font-mono text-12 text-[var(--text-secondary)]">{run.issue_identifier}</span>}
                        {target ? (
                          <a
                            href={`#${target}`}
                            title={title}
                            data-run-link
                            onClick={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              navigate(target);
                            }}
                            className="line-clamp-2 min-w-0 break-words text-[var(--text-primary)] underline-offset-2 hover:underline"
                          >
                            {title}
                          </a>
                        ) : (
                          <span className="line-clamp-2 min-w-0 break-words" title={title}>
                            {title}
                          </span>
                        )}
                      </span>
                      <span className="mt-0.5 block text-12 text-[var(--text-secondary)] min-[1100px]:hidden">
                        {fmt.trigger(run)} · {t('runs.tokensInline', { value: tokens(run) })}
                      </span>
                    </td>
                    <td className={td}>
                      <RunStatusTag status={run.status} awaiting={awaiting.has(run.id)} />
                    </td>
                    <td className={cn(td, 'hidden text-[var(--text-secondary)]', WIDE)}>{fmt.trigger(run)}</td>
                    <td className={cn(td, 'tabular-nums text-[var(--text-secondary)]')}>{fmt.duration(run)}</td>
                    <td className={cn(td, 'hidden tabular-nums text-[var(--text-secondary)]', WIDE)}>{tokens(run)}</td>
                    <td className={cn(td, 'text-[var(--text-secondary)]')}>{fmt.when(run)}</td>
                    <td className="py-2.5 pl-3 pr-4">
                      <button
                        type="button"
                        disabled={run.restricted}
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpen(run);
                        }}
                        className="ml-auto flex items-center gap-1 whitespace-nowrap rounded-md px-1.5 py-0.5 text-12 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                      >
                        <ScrollText size={13} />
                        {tr('transcript')}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
