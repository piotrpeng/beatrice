/**
 * 自动化详情（照 Multica autopilot-detail-page）：标题行「自动化 › 名称」+ 启用开关 + 带颜色的状态（启用绿、已暂停黄），
 * 上次运行失败时再挂黄色「最近一次运行失败」（重试后又失败写「连续 N 次运行失败」），点了滚到运行历史并展开那一行；
 * 右侧描边「编辑」和深色「立即运行」。窄窗口（< 1100）「编辑」只留图标、失败标签缩成「失败 N 次」（全称在 aria-label 和
 * 悬停提示里），宽度让给标题；「立即运行」照 Multica 一直带文字。
 * 下面每个分区都是「13px 加粗标题 + 和触发器同款的卡片」：属性（两列，数字员工代建的写「X（代 Y 创建）」；执行者、关联项目
 * 可点，去数字员工 / 小队、项目详情，没关联写「未关联」）、
 * Runbook（标题字号封顶）、触发器、运行历史（空时卡片里一行灰字；时间取最近一次尝试；原因用任务页同一套失败文案、
 * 原始报错在悬停里，窄窗口任务列单行、原因只在展开行里；失败行最右是「重试」（任务页同一个重试接口，只有创建任务的有）
 * 和「查看任务」，点「重试」这一行立即变成蓝色转圈「运行中」、按钮变成禁用的「运行中…」，结束后按结果更新并 toast
 * （又失败写原因，认得出是克隆仓库出错的写「工作环境准备失败（克隆仓库失败）」）；
 * 点这一行展开中文结论 + 建议，英文原始输出收在「错误详情」里，重试过的再列出「尝试 i / n」（状态和行上同一套：失败红点、
 * 进行中蓝色转圈「运行中」）；工作环境准备失败（多半是克隆仓库失败）时结论卡和重试又失败的 toast 带修复入口：关联了项目
 * 「去项目改仓库地址」（打开项目详情 `?fix=repo`），没关联「去关联项目」（打开编辑、展开「关联项目」）；
 * 「仅运行」的运行记录（有运行、没建任务）行尾是「查看执行日志」，打开员工那次运行的转录（运行中也能看）；
 * 「已跳过」的运行合成运行历史最下面默认折叠的一行（「已跳过 · N 条跳过的运行」+ 最近一次时间），点开逐条列出；
 * 数据没回来前画属性 / 触发器 / 运行历史三段骨架，请求失败（不是 404）是红字 + 「重试」，404 才写「未找到该自动化」。
 * 宽窗口原因列最多两行不截断，窄窗口能展开的行在状态后挂 ›；从列表「上次运行」进来先滚到这里）、
 * Webhook 运行展开后还有收起的事件预览（照 Multica webhook-payload-preview）、
 * Webhook 投递（行上带「重放」和收到次数，点这一行开投递详情弹窗，见 `autopilots/DeliveryDetail.tsx`）、规则版本（暂停 / 恢复分开写）、协作者、
 * 红色的危险操作（删除 = 归档）。收到本自动化的 `autopilot:*` 或 `reset` 重取。
 */
import { toggleAtScrollAnchor } from '../components/scrollAnchorToggle';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, Ban, ChevronDown, ChevronRight, Pencil, Play, Plus, RotateCcw, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate, useParams } from 'react-router-dom';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { STATE } from '../stateColors';
import { TeamTip } from '../components/TeamTip';
import { decodeTeamError, teamApi } from '../api';
import { AutopilotDialog, usePickerData } from '../autopilots/AutopilotDialog';
import {
  autopilotErrorText,
  autopilotPath,
  canReplay,
  CARD,
  DELIVERY_ONLY,
  failureStreak,
  failureText,
  FIELD_LABEL,
  formatShortDateTime,
  GROUP_TITLE,
  RUN_DOT,
  skipText,
  splitSkipped,
  STATUS_TEXT,
  type Autopilot,
  type AutopilotRun,
  type RuleVersion,
} from '../autopilots/autopilotData';
import { DeliveryDetailDialog, WebhookPayloadPreview } from '../autopilots/DeliveryDetail';
import { TriggersSection } from '../autopilots/TriggersSection';
import { LoadFailed, Skeleton } from '../components/LoadStates';
import { revealBottom } from '../components/scrollFollow';
import { TeamPage } from '../components/TeamPage';
import { TeamBreadcrumb } from '../components/TeamBreadcrumb';
import { teamPath, useTeamSpaceId } from '../nav';
import { teamQueryClient } from '../query/client';
import { autopilotDetailOptions, autopilotKeys, autopilotRunsOptions } from '../query/pageQueries';
import { ActorAvatar, ActorFace } from '../avatar/ActorAvatar';
import { OptionsPicker } from '../issues/pickers';
import { RunTranscriptDialog } from '../issues/detail/ExecutionLog';
import type { TeamRun } from '../issues/types';
import { TeamMarkdown } from '../issues/mentions';
import { rememberRecent } from '../search/recent';
import { useSpace } from '../spaces/useSpace';
import { useEmployees } from '../squads/squadData';
import { useNarrowWindow } from '../useNarrowWindow';
import { TOAST_ACTION_MS, teamScrollBehavior } from '../components/motion';

/** 分区：13px 加粗标题 + 卡片（和触发器卡片同款） */
function Section({ title, children, danger = false, bare = false, id }: {
  title: string;
  children: ReactNode;
  danger?: boolean;
  /** 内容自己带卡片（表格） */
  bare?: boolean;
  id?: string;
}) {
  return (
    <section id={id} aria-label={title} className="flex scroll-mt-4 flex-col gap-2">
      <h2 className={cn(GROUP_TITLE, danger && 'text-[var(--error-fg)]')}>{title}</h2>
      {bare ? children : (
        <div className={cn(CARD, 'flex flex-col gap-2 p-4',
          danger && 'border-[color-mix(in_srgb,var(--error-fg)_35%,transparent)]')}>
          {children}
        </div>
      )}
    </section>
  );
}

function Prop({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1 text-14">
      <span className={FIELD_LABEL}>{label}</span>
      <span className="min-w-0 truncate">{children}</span>
    </div>
  );
}

/** 头像 + 名字（头像按 id 从团队字典取；`note` 有值时整句替换名字，数字员工代建的「X（代 Y 创建）」） */
function PersonChip({ userId, name, note }: { userId: string; name: string; note?: string }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <ActorFace type="member" id={userId} name={name} size="sm" />
      <span className="truncate">{note ?? name}</span>
    </span>
  );
}

/** 加载中：属性 / 触发器 / 运行历史三段（照 Multica 自动化详情的骨架） */
function DetailSkeleton() {
  const { t } = useTranslation('team');
  return (
    <div role="status" aria-label={t('state.loading')} className="mx-auto flex max-w-4xl flex-col gap-7 px-6 py-5">
      {[4, 2, 3].map((rows, i) => (
        <div key={i} className="flex flex-col gap-2">
          <Skeleton className="h-4 w-20" />
          <div className={cn(CARD, 'flex flex-col gap-3 p-4')}>
            {Array.from({ length: rows }, (_, j) => <Skeleton key={j} className="h-4" style={{ width: `${45 + ((j * 19 + i * 7) % 45)}%` }} />)}
          </div>
        </div>
      ))}
    </div>
  );
}

/** 卡片里居中的一行灰字（空状态） */
const EMPTY_LINE = 'py-4 text-center text-13 text-muted-foreground';

/** Runbook 里的 Markdown 标题封顶到正文大小，不把页面撑开 */
const RUNBOOK_CLASS = '[&_h1]:!my-2 [&_h1]:!text-[15px] [&_h1]:!font-semibold [&_h2]:!my-2 [&_h2]:!text-[14px] [&_h2]:!font-semibold '
  + '[&_h3]:!text-[14px] [&_h4]:!text-[14px]';

/** 规则版本里改动的字段 → 属性区的文案 key */
const VERSION_FIELD: Record<string, string> = {
  assignee_type: 'assignee', assignee_id: 'assignee', status: 'ruleStatus', description: 'runbook',
  execution_mode: 'outputMode', issue_title_template: 'titleTemplate', triggers: 'triggers',
};

/** 新建那一版把这些字段全记成「改了」，显示成「新建」 */
const CREATED_FIELDS = 6;

const HISTORY_ID = 'autopilot-run-history';

/** 立即运行 / 重放后新记录出现在运行历史里，长出来了就把历史带进视口 */
const revealHistory = () => revealBottom(() => document.getElementById(HISTORY_ID), undefined, true);

/** 链接样式（任务名）：常驻淡下划线，悬停加深 */
const LINK = 'underline decoration-[var(--border-default)] underline-offset-2 hover:decoration-current';
/** 投递行上的「重放」「N 次尝试」小标 */
const BADGE = 'rounded-full border border-[var(--border-default)] px-1.5 text-11 text-muted-foreground';

/** 运行记录（任务运行）还没结束的状态：和行上一样显示「运行中」 */
const IN_PROGRESS = new Set(['queued', 'deferred', 'dispatched', 'running', 'waiting_local_directory']);

/** 运行历史行和各次尝试共用的状态：失败 / 完成 / 跳过前面是状态点（和列表「上次运行」同一套），运行中是蓝色转圈 */
function RunStatusMark({ status, label }: { status: string; label: string }) {
  return (
    <span className={cn('inline-flex items-center gap-1', STATUS_TONE[status])}>
      {status === 'running'
        ? <Spinner size={11} />
        : RUN_DOT[status] && <span aria-hidden className={cn('h-2 w-2 shrink-0 rounded-full', RUN_DOT[status])} />}
      {label}
    </span>
  );
}

type RepoFix = 'repo' | 'project';

/** 工作环境准备失败（多半是克隆仓库失败）的修复入口：关联了项目去项目改仓库地址，没关联（且能改）去编辑里关联项目 */
function repoFix(ap: Autopilot, code: string | null | undefined): RepoFix | null {
  if (code !== 'environment_prepare_failed') return null;
  if (ap.project_id) return 'repo';
  return ap.can_write && ap.status !== 'archived' ? 'project' : null;
}

const STATUS_TONE: Record<string, string> = {
  // 状态六色表：运行中橙、完成绿、失败 / 被拒红
  running: STATE.orange.text,
  completed: STATE.green.text,
  failed: STATE.red.text,
  rejected: STATE.red.text,
  skipped: 'text-muted-foreground',
  ignored: 'text-muted-foreground',
};

const NO_RUNS: AutopilotRun[] = [];

export function AutopilotDetailPage() {
  const { t, i18n } = useTranslation('teamAutopilots');
  const { t: tRuns } = useTranslation('teamRuns');
  const narrow = useNarrowWindow();
  const { confirm } = useConfirmDialog();
  const navigate = useNavigate();
  const spaceId = useTeamSpaceId();
  const autopilotId = useParams<{ autopilotId: string }>().autopilotId ?? '';
  const { space, members } = useSpace(spaceId);
  const employees = useEmployees(spaceId);
  const pickers = usePickerData(spaceId, employees, members, space?.name);
  const query = useQuery(autopilotDetailOptions(spaceId, autopilotId), teamQueryClient);
  const runsQuery = useQuery(autopilotRunsOptions(spaceId, autopilotId), teamQueryClient);
  const ap: Autopilot | null = query.data ?? null;
  useEffect(() => {
    if (ap) rememberRecent(spaceId, { type: 'autopilot', id: ap.id, title: ap.title });
  }, [spaceId, ap?.id, ap?.title]); // eslint-disable-line react-hooks/exhaustive-deps
  const runs = runsQuery.data ?? NO_RUNS;
  const errorStatus = query.error ? decodeTeamError(query.error).status : 0;
  /** 404 / 403：没有这条自动化或没权限 */
  const missing = errorStatus === 404 || errorStatus === 403;
  /** 没拿到自动化、又不是 404（断网 / 服务端出错）：给「重试」 */
  const loadError = query.error && !missing ? autopilotErrorText(t, query.error) : null;
  /** 「仅运行」那次运行的转录弹窗 */
  const [transcript, setTranscript] = useState<TeamRun | null>(null);
  /** 「已跳过」那一行是否展开 */
  const [skippedOpen, setSkippedOpen] = useState(false);
  /** 编辑弹窗；focus 给了就打开后直接展开那一项（「去关联项目」） */
  const [editing, setEditing] = useState<{ focus?: 'project' } | null>(null);
  const [busy, setBusy] = useState(false);
  const stoppingRef = useRef(new Set<string>());
  const [stopping, setStopping] = useState<ReadonlySet<string>>(new Set());
  /** 展开了失败详情的那一行 */
  const [expanded, setExpanded] = useState<string | null>(null);
  /** 打开了详情的 Webhook 投递 */
  const [openDelivery, setOpenDelivery] = useState<AutopilotRun | null>(null);
  /** 点了「重试」还没有结果的运行：id → 点的时间、当时有几次尝试（多出一次且不在跑了就是有结果了） */
  const [retrying, setRetrying] = useState<Record<string, { at: string; attempts: number }>>({});
  const retryingRef = useRef(retrying);
  retryingRef.current = retrying;
  /** 从列表「上次运行」点进来：滚到运行历史 */
  const focusHistory = (useLocation().state as { focus?: string } | null)?.focus === 'history';

  const base = autopilotPath(autopilotId);
  /** 改完让这条自动化的详情、运行历史和列表一起重取 */
  const load = useCallback(() => void teamQueryClient.invalidateQueries({ queryKey: autopilotKeys.all(spaceId) }), [spaceId]);
  /** 修复入口：去项目详情改仓库地址（项目页按 `?fix=repo` 打开仓库设置），或打开编辑展开「关联项目」 */
  const openFix = (fix: RepoFix, projectId: string | null) => (fix === 'repo'
    ? navigate(`${teamPath(spaceId, `projects/${projectId}`)}?fix=repo`)
    : setEditing({ focus: 'project' }));
  // 重试有结果了：又失败 toast 原因（工作环境准备失败的带修复入口），成了 toast 成功，这一行回到按真实结果显示
  useEffect(() => {
    const done = runs.filter((r) => {
      const p = retryingRef.current[r.id];
      return p && (r.attempts?.length ?? 0) > p.attempts && !r.active && (r.status === 'failed' || r.status === 'completed');
    });
    if (!done.length) return;
    for (const r of done) {
      if (r.status === 'completed') toast.success(t('detail.retrySucceeded'));
      else {
        const fix = ap && repoFix(ap, r.failure_code);
        const projectId = ap?.project_id ?? null;
        const label = r.failure_code
          ? tRuns(`failure.${r.failure_code}`, { defaultValue: r.failure_code })
          : failureText(t, tRuns, null, r.failure_reason);
        toast.error(t('detail.retryFailedAgain', { reason: label }), fix ? {
          duration: TOAST_ACTION_MS, action: { label: t(`detail.fix.${fix}`), onClick: () => openFix(fix, projectId) },
        } : undefined);
      }
    }
    setRetrying((m) => Object.fromEntries(Object.entries(m).filter(([id]) => !done.some((r) => r.id === id))));
    // 只在运行记录变了时看；ap 取当时的就够
  }, [runs, t, tRuns]); // eslint-disable-line react-hooks/exhaustive-deps
  const loaded = ap !== null;
  useEffect(() => {
    if (focusHistory && loaded) document.getElementById(HISTORY_ID)?.scrollIntoView({ block: 'start' });
  }, [focusHistory, loaded]);

  /** 标题行的「自动化 ›」面包屑，点它回列表 */
  const crumb = (leaf?: ReactNode) => <TeamBreadcrumb segments={[{ label: t('page.title'), to: teamPath(spaceId, 'autopilots') }]} leaf={leaf} />;

  if (missing) {
    return <TeamPage title={crumb()}><p className="p-6 text-13 text-muted-foreground">{t('detail.notFound')}</p></TeamPage>;
  }
  if (!ap) {
    return (
      <TeamPage title={crumb()}>
        {loadError ? <LoadFailed message={loadError} onRetry={() => void query.refetch()} /> : <DetailSkeleton />}
      </TeamPage>
    );
  }

  const archived = ap.status === 'archived';
  const canWrite = Boolean(ap.can_write) && !archived;
  const act = async (fn: () => Promise<unknown>, success: string) => {
    setBusy(true);
    try {
      await fn();
      toast.success(success);
      load();
      return true;
    } catch (error) {
      toast.error(autopilotErrorText(t, error));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const runNow = async () => {
    setBusy(true);
    try {
      const run = await teamApi.post<AutopilotRun>(`${base}/trigger`);
      if (run.status === 'skipped') toast.warning(skipText(t, run));
      else toast.success(t('detail.triggered'));
      load();
      revealHistory();
    } catch (error) {
      toast.error(autopilotErrorText(t, error));
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    if (!(await confirm({
      title: t('detail.deleteTitle'), description: t('detail.deleteDescription', { title: ap.title }),
      confirmText: t('detail.deleteConfirm'), confirmVariant: 'destructive',
    }))) return;
    if (await act(() => teamApi.del(base), t('detail.deleted'))) navigate(teamPath(spaceId, 'autopilots'));
  };

  const history = runs.filter((r) => !DELIVERY_ONLY.has(r.status));
  const { visible, skipped } = splitSkipped(history);
  /** 运行历史的行：非跳过的在前，「已跳过」折叠组在最后，展开后逐条跟在它后面 */
  const historyRows: (AutopilotRun | 'skipped')[] = [...visible, ...(skipped.length ? ['skipped' as const] : []), ...(skippedOpen ? skipped : [])];
  const viewLog = (r: AutopilotRun) => setTranscript({
    id: r.run_id!, employee_name: ap.assignee_name, status: r.run_status ?? 'running', created_at: r.triggered_at,
  } as unknown as TeamRun);
  const reasonText = (r: AutopilotRun) => (r.status === 'skipped'
    ? skipText(t, r) : failureText(t, tRuns, r.failure_code, r.failure_reason));
  const pendingRetry = Object.keys(retrying).length > 0;
  const streak = failureStreak(history);
  const failedLabel = streak >= 2 ? t('detail.failedInARow', { count: streak }) : t('detail.lastRunFailed');
  const failedShort = t('detail.failedShort', { count: Math.max(streak, 1) });
  const retry = async (r: AutopilotRun) => {
    setRetrying((m) => ({ ...m, [r.id]: { at: new Date().toISOString(), attempts: r.attempts.length } }));
    try {
      await teamApi.post(`/team/v1/runs/${encodeURIComponent(r.retry_run_id!)}/retry`, { fresh: false });
      toast.success(t('detail.retried'));
    } catch (error) {
      setRetrying(({ [r.id]: _, ...rest }) => rest);
      toast.error(autopilotErrorText(t, error));
    }
    load();
  };
  const stopStandaloneRun = async (run: AutopilotRun) => {
    if (stoppingRef.current.has(run.id)) return;
    stoppingRef.current.add(run.id);
    setStopping(new Set(stoppingRef.current));
    try {
      const stopped = await teamApi.post<AutopilotRun>(`${base}/runs/${encodeURIComponent(run.id)}/stop`);
      teamQueryClient.setQueryData(autopilotRunsOptions(spaceId, autopilotId).queryKey, (history) =>
        history?.map((row) => row.id === stopped.id ? stopped : row));
      toast.success(t('runs.stopped'));
      load();
    } catch (error) {
      toast.error(autopilotErrorText(t, error));
    } finally {
      stoppingRef.current.delete(run.id);
      setStopping(new Set(stoppingRef.current));
    }
  };
  /** 页头「最近一次运行失败」：滚到运行历史并展开那一行 */
  const showLatestFailure = () => {
    const latest = history.find((r) => r.status === 'failed');
    if (latest) setExpanded(latest.id);
    document.getElementById(HISTORY_ID)?.scrollIntoView({ behavior: teamScrollBehavior(), block: 'start' });
  };
  const openIssue = (issueId: string) => navigate(teamPath(spaceId, `issues/${issueId}`));
  const cols = narrow ? 5 : 6;
  const deliveries = runs.filter((r) => r.source === 'webhook');
  const replay = (d: AutopilotRun) =>
    act(() => teamApi.post(`${base}/runs/${encodeURIComponent(d.id)}/replay`), t('detail.replayed')).then((ok) => { if (ok) revealHistory(); return ok; });
  const grantable = members.filter((m) => m.kind !== 'ai' && m.user_id !== ap.created_by
    && !ap.collaborators.some((c) => c.user_id === m.user_id));

  /** 新建 / 暂停 / 恢复 / 删除单独说，其余列出改了哪些 */
  const versionLabel = (v: RuleVersion) => {
    if (v.changed.length >= CREATED_FIELDS) return t('detail.versionCreated');
    const status = v.config_summary?.status;
    return [...new Set(v.changed.map((f) => (f === 'status' && status
      ? t(`detail.versionStatus.${status}`)
      : t(`detail.${VERSION_FIELD[f] ?? 'properties'}`))))].join('、');
  };
  const versionActor = (v: RuleVersion) => {
    if (v.actor_type === 'system') return t('detail.systemActor');
    return v.actor_type === 'employee' && v.on_behalf_of_name
      ? t('detail.onBehalf', { employee: v.actor_name, creator: v.on_behalf_of_name })
      : v.actor_name;
  };

  return (
    <TeamPage
      title={crumb(
        <span className="flex min-w-0 items-center gap-2.5">
          <span className="truncate">{ap.title}</span>
          {!archived && (
            <Switch checked={ap.status === 'active'} disabled={!canWrite || busy} aria-label={t('detail.statusSwitch')}
              onCheckedChange={(on: boolean) => void act(() => teamApi.patch(base, { status: on ? 'active' : 'paused' }),
                on ? t('detail.resumed') : t('detail.paused'))} />
          )}
          <span className={cn('shrink-0 text-12 font-normal', STATUS_TEXT[ap.status] ?? 'text-muted-foreground')}>
            {t(`status.${ap.status}`)}
          </span>
          {ap.last_run_status === 'failed' && !pendingRetry && (
            <TeamTip text={narrow ? failedLabel : null}>
              <button type="button" style={WINDOW_NO_DRAG_STYLE} onClick={showLatestFailure}
                aria-label={narrow ? failedLabel : undefined}
                className={cn('inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-12 font-medium hover:brightness-95', STATE.red.tint)}>
                <AlertTriangle size={12} />{narrow ? failedShort : failedLabel}
              </button>
            </TeamTip>
          )}
        </span>
      )}
      actions={canWrite ? (
        <>
          {/* 壁纸上默认描边几乎看不见，加深一档 */}
          <TeamTip text={narrow ? t('detail.edit') : null}>
            <Button size="md" variant="secondary" compact onClick={() => setEditing({})} aria-label={narrow ? t('detail.edit') : undefined}
              className="[--button-face-border:var(--text-tertiary-stone)]">
              <Pencil className="h-3.5 w-3.5" />{!narrow && t('detail.edit')}
            </Button>
          </TeamTip>
          <Button size="md" variant="cta" compact disabled={busy || ap.status !== 'active'} onClick={() => void runNow()}>
            <Play className="h-3.5 w-3.5" />{t('detail.runNow')}
          </Button>
        </>
      ) : undefined}
    >
      <div className="mx-auto flex max-w-4xl flex-col gap-7 px-6 py-5">
        {ap.pause_reason === 'project_archived' && ap.status === 'paused' && (
          <p role="status" className="rounded-md bg-[var(--surface-hover)] px-3 py-2 text-13">
            {t('detail.projectArchivePaused')}
            {ap.project_id && <button type="button" className="ml-2 underline"
              onClick={() => navigate(teamPath(spaceId, `projects/${ap.project_id}`))}>
              {ap.project_title || t('detail.project')}
            </button>}
          </p>
        )}
        {ap.pause_reason === 'auto_paused_high_failure_rate' && ap.status === 'paused' && (
          <p role="alert" className="rounded-md bg-[var(--error-bg)] px-3 py-2 text-13 text-[var(--error-fg)]">
            {t('detail.autoPaused')}
          </p>
        )}
        <Section title={t('detail.properties')}>
          <div className="grid grid-cols-1 gap-x-8 gap-y-3 sm:grid-cols-2">
            <Prop label={t('detail.assignee')}>
              <button type="button" className="inline-flex max-w-full items-center gap-1.5 text-left"
                onClick={() => navigate(teamPath(spaceId, `${ap.assignee_type === 'squad' ? 'squads' : 'employees'}/${ap.assignee_id}`))}>
                <ActorAvatar name={ap.assignee_name} type={ap.assignee_type} id={ap.assignee_id} hoverCard />
                <span className={cn('truncate', LINK)}>{ap.assignee_name}</span>
                {ap.assignee_type === 'squad' && <span className="text-11 text-muted-foreground">{t('page.squadTag')}</span>}
              </button>
            </Prop>
            <Prop label={t('detail.creator')}>
              <PersonChip userId={ap.created_by} name={ap.creator_name}
                note={ap.created_via_employee_name
                  ? t('detail.createdVia', { employee: ap.created_via_employee_name, creator: ap.creator_name })
                  : undefined} />
            </Prop>
            <Prop label={t('detail.outputMode')}>{t(`mode.${ap.execution_mode}`)}</Prop>
            <Prop label={t('detail.project')}>
              {ap.project_id ? (
                <button type="button" className={cn('max-w-full truncate text-left', LINK)}
                  onClick={() => navigate(teamPath(spaceId, `projects/${ap.project_id}`))}>
                  {ap.project_title}
                </button>
              ) : <span className="text-muted-foreground">{t('detail.noProject')}</span>}
            </Prop>
            {ap.execution_mode === 'create_issue' && ap.issue_title_template && (
              <Prop label={t('detail.titleTemplate')}><span className="font-mono text-12">{ap.issue_title_template}</span></Prop>
            )}
            <Prop label={t('detail.subscribers')}>
              {ap.subscribers.length ? (
                <span className="flex flex-wrap gap-x-3 gap-y-1">
                  {ap.subscribers.map((s) => <PersonChip key={s.user_id} userId={s.user_id} name={s.name} />)}
                </span>
              ) : t('detail.none')}
            </Prop>
          </div>
        </Section>

        <Section title={t('detail.runbook')}>
          {ap.description
            ? <div className={RUNBOOK_CLASS}><TeamMarkdown content={ap.description} /></div>
            : <span className="text-14 text-muted-foreground">{t('detail.none')}</span>}
        </Section>

        <TriggersSection autopilot={ap} spaceId={spaceId} onChanged={load} />

        <Section title={t('detail.history')} bare id={HISTORY_ID}>
          {history.length === 0 ? (
            <div className={CARD}><p className={EMPTY_LINE}>{t('detail.noRuns')}</p></div>
          ) : (
            <div className={cn(CARD, 'overflow-x-auto')}>
              <table className="w-full">
                <thead>
                  <tr className="border-b border-[var(--settings-theme-card-border)] text-left text-12 text-muted-foreground">
                    {(['source', 'time', 'status', 'target', ...(narrow ? [] : ['reason' as const])] as const)
                      .map((c) => <th key={c} className="whitespace-nowrap px-3 py-2 font-normal">{t(`runs.${c}`)}</th>)}
                    <th aria-label={t('runs.actions')} />
                  </tr>
                </thead>
                <tbody>
                  {historyRows.map((r) => {
                    if (r === 'skipped') {
                      return (
                        <tr key="skipped-group" className="border-b border-[var(--settings-theme-card-border)] bg-[var(--surface-hover)]/40 text-13 last:border-b-0">
                          <td colSpan={cols} className="p-0">
                            <button type="button" aria-expanded={skippedOpen} onClick={(event) => toggleAtScrollAnchor(event.currentTarget, () => setSkippedOpen((o) => !o))}
                              className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-[var(--surface-hover)]">
                              {skippedOpen ? <ChevronDown size={12} className="text-muted-foreground" /> : <ChevronRight size={12} className="text-muted-foreground" />}
                              <Ban size={12} className="text-muted-foreground" />
                              <span className="font-medium text-muted-foreground">{t('runs.skippedLabel')}</span>
                              <span className="min-w-0 flex-1 truncate text-12 text-muted-foreground">{t('runs.skippedSummary', { count: skipped.length })}</span>
                              <span className="shrink-0 text-12 text-muted-foreground">
                                {formatShortDateTime(skipped[0].last_attempt_at ?? skipped[0].triggered_at, i18n.language)}
                              </span>
                            </button>
                          </td>
                        </tr>
                      );
                    }
                    const pending = retrying[r.id];
                    const running = Boolean(r.active || pending);
                    const failed = r.status === 'failed' && !running;
                    const attempts = r.attempts ?? [];
                    const reason = running ? '' : reasonText(r);
                    // 失败的、重试过的、Webhook 带事件内容的可以展开；窄窗口没有原因列，有原因的也能展开看
                    const payload = r.source === 'webhook' && r.trigger_payload != null;
                    const expandable = failed || attempts.length > 1 || payload || (narrow && Boolean(reason));
                    const open = expandable && expanded === r.id;
                    const status = running ? 'running' : r.status;
                    const fix = failed ? repoFix(ap, r.failure_code) : null;
                    return [
                      <tr key={r.id} data-run-status={r.status} data-run-active={running || undefined}
                        onClick={expandable ? (event) => toggleAtScrollAnchor(event.currentTarget, () => setExpanded(open ? null : r.id)) : undefined}
                        aria-expanded={expandable ? open : undefined}
                        className={cn('border-b border-[var(--settings-theme-card-border)] text-13',
                          !open && 'last:border-b-0', expandable && 'cursor-pointer hover:bg-[var(--surface-hover)]')}>
                        <td className="whitespace-nowrap px-3 py-2">{t(`source.${r.source}`)}</td>
                        <td className="whitespace-nowrap px-3 py-2 text-12 text-muted-foreground">
                          {formatShortDateTime(pending?.at ?? r.last_attempt_at ?? r.triggered_at, i18n.language)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 text-12">
                          <span className="inline-flex items-center gap-1">
                            <RunStatusMark status={status} label={t(`runStatus.${status}`)} />
                            {/* 窄窗口没有原因列，能展开的行在状态后挂 › */}
                            {narrow && expandable && (open
                              ? <ChevronDown size={12} className="text-muted-foreground" />
                              : <ChevronRight size={12} className="text-muted-foreground" />)}
                          </span>
                        </td>
                        {/* 窄窗口任务列单行截断，把宽度留给它 */}
                        <td className={cn('px-3 py-2 text-12', narrow && 'w-full max-w-0')}>
                          {r.issue_id ? (
                            <button type="button" className={cn(LINK, 'text-left', narrow && 'block max-w-full truncate')}
                              title={narrow ? `${r.issue_identifier ?? ''} ${r.issue_title ?? ''}` : undefined}
                              onClick={(e) => {
                                e.stopPropagation();
                                openIssue(r.issue_id!);
                              }}>
                              {r.issue_identifier} {r.issue_title}
                            </button>
                          ) : r.run_id ? (
                            <span className={cn(narrow && 'block truncate')} title={r.result ?? undefined}>
                              {t('runs.run', { status: r.run_status ?? '' })}
                            </span>
                          ) : '--'}
                        </td>
                        {!narrow && (
                          // 原因最多两行，不截成「…」
                          <td className="min-w-[220px] px-3 py-2 text-12 text-muted-foreground">
                            <span className="flex min-w-0 items-start gap-1">
                              {expandable && (open ? <ChevronDown size={12} className="mt-0.5 shrink-0" /> : <ChevronRight size={12} className="mt-0.5 shrink-0" />)}
                              <span className="line-clamp-2" title={r.failure_reason ?? ''}>{reason}</span>
                            </span>
                          </td>
                        )}
                        <td className="whitespace-nowrap px-3 py-2 text-right">
                          {r.run_id && !r.issue_id && (
                            <Button size="xxs" variant="secondary" className="mr-1.5" onClick={(e) => {
                              e.stopPropagation();
                              viewLog(r);
                            }}>
                              {t('runs.viewLog')}
                            </Button>
                          )}
                          {ap.can_write && r.run_status === 'running' && r.run_id && !r.issue_id && (
                            <Button size="xxs" variant="secondary" loading={stopping.has(r.id)} aria-busy={stopping.has(r.id)} onClick={(e) => {
                              e.stopPropagation();
                              void stopStandaloneRun(r);
                            }}>
                              {t('runs.stop')}
                            </Button>
                          )}
                          {(failed || running) && (
                            <span className="inline-flex gap-1.5" onClick={(e) => e.stopPropagation()}>
                              {running && r.issue_id ? (
                                <Button size="xxs" variant="secondary" disabled>
                                  <Spinner size={11} />{t('detail.retrying')}
                                </Button>
                              ) : failed && r.retry_run_id && (
                                <Button size="xxs" variant="secondary" disabled={busy} onClick={() => void retry(r)}>
                                  <RotateCcw size={11} />{tRuns('retry')}
                                </Button>
                              )}
                              {r.issue_id && (
                                <Button size="xxs" variant="secondary" onClick={() => openIssue(r.issue_id!)}>{t('runs.viewIssue')}</Button>
                              )}
                            </span>
                          )}
                        </td>
                      </tr>,
                      open && (
                        <tr key={`${r.id}:detail`} className="border-b border-[var(--settings-theme-card-border)] last:border-b-0">
                          <td colSpan={cols} className="px-3 pb-3">
                            {/* 先给中文结论和建议，英文原始输出收在「错误详情」里 */}
                            {failed ? (
                              <ErrorNotice
                                message={r.failure_code ? tRuns(`failure.${r.failure_code}`, { defaultValue: r.failure_code }) : reason}
                                description={r.failure_code ? tRuns(`failureHint.${r.failure_code}`, { defaultValue: '' }) || undefined : undefined}
                                details={r.failure_code ? r.failure_reason ?? undefined : undefined}
                                actions={fix && (
                                  <Button size="sm" compact variant="secondary" onClick={() => openFix(fix, ap.project_id)}>
                                    {t(`detail.fix.${fix}`)}
                                  </Button>
                                )} />
                            ) : reason && <p className="text-12 text-muted-foreground">{reason}</p>}
                            {attempts.length > 1 && (
                              <ol aria-label={t('runs.attempts')} className="mt-2 flex flex-col gap-1 text-12">
                                {attempts.map((a, i) => (
                                  <li key={a.run_id} className="flex flex-wrap gap-x-1.5 text-muted-foreground">
                                    <span className="text-[var(--text-primary)]">{t('runs.attempt', { n: i + 1, total: attempts.length })}</span>
                                    <span>· {formatShortDateTime(a.at, i18n.language)}</span>
                                    <span>·</span>
                                    {IN_PROGRESS.has(a.status)
                                      ? <RunStatusMark status="running" label={t('runStatus.running')} />
                                      : <RunStatusMark status={a.status} label={a.status === 'failed'
                                        ? t('runStatus.failed') : tRuns(`status.${a.status}`, { defaultValue: a.status })} />}
                                    {a.failure_code && <span>· {tRuns(`failure.${a.failure_code}`, { defaultValue: a.failure_code })}</span>}
                                  </li>
                                ))}
                              </ol>
                            )}
                            {payload && <WebhookPayloadPreview payload={r.trigger_payload} />}
                          </td>
                        </tr>
                      ),
                    ];
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Section>

        {ap.triggers.some((tr) => tr.kind === 'webhook') && (
          <Section title={t('detail.deliveries')}>
            {deliveries.length === 0 ? <p className={EMPTY_LINE}>{t('detail.noDeliveries')}</p> : (
              <ul className="-my-1.5 flex flex-col divide-y divide-[var(--settings-theme-card-border)] text-12">
                {deliveries.map((d) => (
                  <li key={d.id} className="flex flex-wrap items-center gap-x-3 py-1.5">
                    {/* 点这一行看投递详情（请求体、请求头、响应） */}
                    <button type="button" aria-label={t('delivery.open', { event: d.event })} onClick={() => setOpenDelivery(d)}
                      className="-mx-1 flex min-w-0 flex-1 flex-wrap items-center gap-x-3 rounded px-1 text-left hover:bg-[var(--surface-hover)]">
                      <span className="whitespace-nowrap text-muted-foreground">{formatShortDateTime(d.triggered_at, i18n.language)}</span>
                      <span className="font-mono">{d.event}</span>
                      <span className={STATUS_TONE[d.status]}>{t(`runStatus.${d.status}`)}</span>
                      {d.dedupe_key && <span className="text-muted-foreground">{t('detail.dedupeKey', { key: d.dedupe_key })}</span>}
                      {d.failure_reason && <span className="text-muted-foreground">{d.status === 'skipped' ? skipText(t, d) : d.failure_reason}</span>}
                      {d.replayed_from && <span className={BADGE}>{t('delivery.replayBadge')}</span>}
                      {(d.attempt_count ?? 1) > 1 && <span className={BADGE}>{t('delivery.attempts', { count: d.attempt_count! })}</span>}
                    </button>
                    {canWrite && canReplay(d) && (
                      <Button size="xxs" variant="secondary" disabled={busy || ap.status !== 'active'}
                        onClick={() => void replay(d)}>
                        {t('detail.replay')}
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Section>
        )}

        {(ap.rule_versions ?? []).length > 0 && (
          <Section title={t('detail.versions')}>
            <ul className="flex flex-col gap-1.5 text-13">
              {(ap.rule_versions ?? []).map((v) => (
                <li key={v.id} className="flex flex-wrap gap-x-3">
                  <span className="whitespace-nowrap text-12 text-muted-foreground">{formatShortDateTime(v.created_at, i18n.language)}</span>
                  <span>{versionActor(v)}</span>
                  <span className="text-muted-foreground">{versionLabel(v)}</span>
                </li>
              ))}
            </ul>
          </Section>
        )}

        <Section title={t('access.title')}>
          {ap.collaborators.length === 0 && <p className="text-13 text-muted-foreground">{t('access.empty')}</p>}
          <ul className="flex flex-col gap-1">
            {ap.collaborators.map((c) => (
              <li key={c.user_id} className="flex items-center gap-2 text-13">
                <ActorAvatar name={c.name} type="member" id={c.user_id} />
                <span className="min-w-0 flex-1 truncate" title={c.name}>{c.name}</span>
                {ap.can_manage_access && !archived && (
                  <button type="button" aria-label={t('access.remove', { name: c.name })}
                    className="shrink-0 rounded p-1 text-muted-foreground hover:bg-[var(--surface-hover)]"
                    onClick={() => void act(() => teamApi.del(`${base}/collaborators/${encodeURIComponent(c.user_id)}`),
                      t('access.revoked'))}>
                    <X size={14} />
                  </button>
                )}
              </li>
            ))}
          </ul>
          {ap.can_manage_access && !archived && (
            <OptionsPicker ariaLabel={t('access.add')} width="w-64"
              options={grantable.map((m) => ({ value: m.user_id, label: m.display_name || m.username,
                icon: <ActorFace name={m.display_name || m.username} type="member" id={m.user_id} /> }))}
              selected={[]}
              onSelect={(userId) => void act(() => teamApi.post(`${base}/collaborators`, { user_id: userId }), t('access.granted'))}
              trigger={
                <Button size="sm" variant="secondary" compact className="self-start" disabled={busy || grantable.length === 0}>
                  <Plus className="h-3.5 w-3.5" />{t('access.add')}
                </Button>
              } />
          )}
        </Section>

        {canWrite && (
          <Section title={t('detail.danger')} danger>
            <div>
              <Button size="sm" variant="secondary" tone="danger-surface" onClick={() => void remove()}>{t('detail.delete')}</Button>
            </div>
          </Section>
        )}
      </div>
      <RunTranscriptDialog run={transcript} onClose={() => setTranscript(null)} />
      <DeliveryDetailDialog delivery={openDelivery} onOpenChange={(v) => !v && setOpenDelivery(null)} canWrite={canWrite}
        active={ap.status === 'active'} onReplay={replay} />
      <AutopilotDialog open={editing !== null} onOpenChange={(v) => !v && setEditing(null)} spaceId={spaceId} data={pickers}
        editing={ap} focus={editing?.focus}
        onSaved={() => {
          toast.success(t('dialog.updated'));
          load();
        }} />
    </TeamPage>
  );
}
