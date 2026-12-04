/**
 * 任务详情侧栏的「唤醒」区（照 Multica issues/components/wakeups-section.tsx）：
 * 当前规则 + 折叠的历史；每行是触发与目标摘要、执行状态，右侧开关 / 取消本次执行 / 再次启用 / 重新设置时间；
 * 点开是详情弹层（指令编辑、触发记录、立即唤醒、删除）。有子任务时显示系统规则「子任务结束时唤醒负责人」，关闭时归入历史。
 *
 *   <WakeupsSection issueId={issue.id} closed={isTerminal} defaultEmployeeId={assigneeEmployeeId} />
 *
 * 新建表单从团队字典取数字员工与成员（字典挂在团队外壳上）。
 */
import { Bell, ChevronRight, CircleDot, Clock3, GitPullRequest, Link2, ListChecks, Play } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { DateTimeField } from '@/components/ui/date-picker';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Textarea } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/lib/toast';
import { Collapse } from '@/components/ui/collapse';
import { cn } from '@/lib/utils';

import { teamApi } from '../api';
import { useTeamSpaceId } from '../nav';
import { childDoneOptions, issueWakeupsOptions, wakeupKeys, wakeupRunsOptions } from '../query/pageQueries';
import { teamQueryClient } from '../query/client';
import { revealTimelineEnd } from '../issues/detail/reveal';
import { SidebarSectionHeader } from '../issues/detail/SidebarSectionHeader';
import { useConditionNames } from './useConditionNames';
import {
  CHILD_DONE_INSTRUCTION_MAX_BYTES,
  WAKEUP_INSTRUCTION_MAX_BYTES,
  childDonePath,
  controlKind,
  describeTrigger,
  rowSummary,
  eventLabel,
  formatTime,
  isActiveRun,
  isCurrentWakeup,
  wakeupPath,
  type SystemChildDone,
  type Wakeup,
} from './model';
import { toastWakeupError, WakeupCreate } from './WakeupCreate';
import { CHEVRON_MOTION } from '../components/motion';

function conditionIcon(w: Wakeup) {
  switch (w.condition?.type) {
    case 'children_done':
      return ListChecks;
    case 'pull_request':
      return GitPullRequest;
    case 'other_issue':
      return Link2;
    case 'issue_field':
      return CircleDot;
    default:
      return w.kind === 'event' ? Bell : Clock3;
  }
}

/** 指令编辑：带上开始编辑那一刻看到的旧指令与修订（快照，不跟着后来刷新的 wakeup 走），别人改过就 409，草稿留着。 */
export function InstructionEditor({
  wakeup,
  onSaved,
  startEditing = false,
}: {
  wakeup: Wakeup;
  onSaved: () => void;
  /** 一打开就在编辑态（清单行的铅笔直接进来改） */
  startEditing?: boolean;
}) {
  const { t } = useTranslation('teamWakeups');
  const [draft, setDraft] = useState<string | null>(
    startEditing ? (wakeup.instruction ?? '') : null,
  );
  const [base, setBase] = useState({ instruction: wakeup.instruction ?? '', revision: wakeup.revision });
  const [busy, setBusy] = useState(false);
  if (draft === null) {
    return (
      <>
        <div className="flex items-center justify-between gap-2">
          <p className="text-12 font-medium">{t('instruction_title')}</p>
          <Button size="xxs" variant="secondary" compact onClick={() => {
            setBase({ instruction: wakeup.instruction ?? '', revision: wakeup.revision });
            setDraft(wakeup.instruction ?? '');
          }}>
            {t('edit_instruction')}
          </Button>
        </div>
        <p className="whitespace-pre-wrap break-words text-12">{wakeup.instruction}</p>
      </>
    );
  }
  const save = async () => {
    setBusy(true);
    try {
      await teamApi.patch(`${wakeupPath(wakeup.issue_id, wakeup.id)}/instruction`, {
        instruction: draft,
        expected_instruction: base.instruction,
        revision: base.revision,
      });
      setDraft(null);
      onSaved();
    } catch (e) {
      toastWakeupError(t, e, t('instruction_save_error'));
    } finally {
      setBusy(false);
    }
  };
  const tooLong = new TextEncoder().encode(draft).length > WAKEUP_INSTRUCTION_MAX_BYTES;
  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-12 font-medium">{t('instruction_title')}</p>
      <Textarea
        aria-label={t('instruction_title')}
        rows={4}
        value={draft}
        error={tooLong}
        onChange={setDraft}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && draft.trim() && !busy && !tooLong) {
            e.preventDefault();
            void save();
          }
        }}
      />
      {tooLong && (
        <p role="alert" className="text-12 text-[var(--text-danger)]">
          {t('create.instruction_too_long')}
        </p>
      )}
      <p className="text-11 text-[var(--text-tertiary)]">{t('instruction_effect')}</p>
      <div className="flex justify-end gap-1">
        <Button
          size="xxs"
          variant="secondary"
          onClick={() => (startEditing ? onSaved() : setDraft(null))}
          disabled={busy}
        >
          {t('instruction_cancel')}
        </Button>
        <Button size="xxs" variant="primary" onClick={() => void save()} loading={busy} disabled={!draft.trim() || tooLong}>
          {t('instruction_save')}
        </Button>
      </div>
    </div>
  );
}

function History({ wakeup }: { wakeup: Wakeup }) {
  const { t } = useTranslation('teamWakeups');
  const spaceId = useTeamSpaceId();
  const query = useQuery(wakeupRunsOptions(spaceId, wakeup.issue_id, wakeup.id, wakeup.last_run_id ?? null), teamQueryClient);
  const runs = query.data ?? null;
  const failed = query.isError;
  return (
    <div className="space-y-1">
      <p className="text-12 font-medium">{t('detail.history_title')}</p>
      {failed ? (
        <p className="text-12 text-[var(--text-tertiary)]">{t('detail.history_error')}</p>
      ) : runs && runs.length === 0 ? (
        <p className="text-12 text-[var(--text-tertiary)]">{t('detail.history_empty')}</p>
      ) : (
        <ul className="space-y-0.5">
          {(runs ?? []).map((run) => (
            <li key={run.id} className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 text-12">
              <span className="tabular-nums text-[var(--text-tertiary)]">{formatTime(run.created_at)}</span>
              <span className="min-w-0 break-words">
                {run.checkin_note
                  ? `${t('detail.run_checkin')} · ${run.checkin_note}`
                  : run.commented
                    ? t('detail.run_commented', { state: t(`run_states.${run.status}`) })
                    : t(`run_states.${run.status}`)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function Control({
  wakeup,
  closed,
  busy,
  onDisable,
  onEnable,
}: {
  wakeup: Wakeup;
  closed: boolean;
  busy: boolean;
  onDisable: () => void;
  onEnable: (input?: { at?: string; rearm?: boolean }) => void;
}) {
  const { t } = useTranslation('teamWakeups');
  const [at, setAt] = useState('');
  const kind = controlKind(wakeup, closed);
  const canEnable = !closed && (!isActiveRun(wakeup.last_run_status) || wakeup.mode === 'continuous');
  if (kind === 'switch') {
    return (
      <Switch
        checked={wakeup.enabled}
        disabled={busy || (!wakeup.enabled && !canEnable)}
        aria-label={t('toggle', { agent: wakeup.employee_name })}
        onCheckedChange={(checked) => (checked ? onEnable() : onDisable())}
      />
    );
  }
  if (kind === 'withdraw') {
    return (
      <Button size="xxs" variant="secondary" compact disabled={busy} onClick={onDisable}>
        {t('withdraw')}
      </Button>
    );
  }
  if (kind === 'resubscribe') {
    return (
      <Button size="xxs" variant="secondary" compact disabled={busy || !canEnable} onClick={() => onEnable({ rearm: true })}>
        {t('resubscribe')}
      </Button>
    );
  }
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button size="xxs" variant="secondary" compact disabled={busy || !canEnable}>
          {t('reschedule')}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 space-y-2 p-3">
        <DateTimeField ariaLabel={t('reschedule')} className="w-full" value={at} onChange={setAt} />
        <Button
          size="xs"
          variant="primary"
          onClick={() => {
            const date = new Date(at);
            if (!Number.isFinite(date.getTime()) || date.getTime() <= Date.now()) {
              toast.error(t('future_time'));
              return;
            }
            onEnable({ at: date.toISOString(), rearm: true });
          }}
        >
          {t('reschedule')}
        </Button>
      </PopoverContent>
    </Popover>
  );
}

/** 一条规则的停用 / 启用 / 其它写操作：忙碌态、失败 toast、成功后通知外面刷新（任务侧栏与空间清单共用）。 */
export function useWakeupActions(wakeup: Wakeup, onChanged: () => void) {
  const { t } = useTranslation('teamWakeups');
  const [busy, setBusy] = useState(false);
  const path = wakeupPath(wakeup.issue_id, wakeup.id);
  const act = async (fn: () => Promise<unknown>, fallback: string, done?: string) => {
    setBusy(true);
    try {
      await fn();
      if (done) toast.success(done);
      onChanged();
      return true;
    } catch (e) {
      toastWakeupError(t, e, fallback);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const disable = () => void act(() => teamApi.post(`${path}/disable`), t('disable_error'));
  const enable = (input: { at?: string; rearm?: boolean } = {}) =>
    void act(
      () => teamApi.post(`${path}/enable`, { revision: wakeup.revision, ...input }),
      t('enable_error'),
    );
  return { busy, act, path, disable, enable };
}

function WakeupRow({
  wakeup,
  closed,
  onChanged,
}: {
  wakeup: Wakeup;
  closed: boolean;
  onChanged: () => void;
}) {
  const { t } = useTranslation('teamWakeups');
  const names = useConditionNames();
  const { confirm } = useConfirmDialog();
  const { busy, act, path, disable, enable } = useWakeupActions(wakeup, onChanged);
  const Icon = conditionIcon(wakeup);
  const trigger = describeTrigger(t, wakeup, names);
  const run = wakeup.last_run_status;
  const remove = async () => {
    const ok = await confirm({
      title: t('detail.delete_title'),
      description: t('detail.delete_body', { agent: wakeup.employee_name }),
      confirmText: t('detail.delete'),
      confirmVariant: 'destructive',
    });
    if (ok) await act(() => teamApi.del(path), t('detail.delete_error'));
  };
  const paused = wakeup.paused_reason ? t(`paused.${wakeup.paused_reason}`, { count: wakeup.fire_count }) : '';

  return (
    <div className="flex items-start gap-1" data-testid="wakeup-row" aria-busy={busy}>
      <Popover>
        <PopoverTrigger asChild>
          <button
            type="button"
            className="flex min-w-0 flex-1 flex-col rounded-md px-2 py-1.5 text-left text-12 hover:bg-[var(--surface-hover)]"
          >
            <span className="flex min-w-0 items-start gap-2">
              <Icon size={14} strokeWidth={1.8} className="mt-px shrink-0 text-[var(--text-tertiary)]" aria-hidden />
              <span className="line-clamp-2 min-w-0 break-words font-medium">{trigger}</span>
            </span>
            <span className="pl-[22px] text-[var(--text-tertiary)]">
              {rowSummary(t, wakeup, closed)}
            </span>
            {run && (
              <span className="pl-[22px] text-[var(--text-tertiary)]">
                {t(isActiveRun(run) || wakeup.mode === 'once' ? 'execution_summary' : 'recent_execution', {
                  state: t(`run_states.${run}`),
                })}
              </span>
            )}
            {(wakeup.disabled_at || closed) && isActiveRun(run) && (
              <span className="pl-[22px] text-[var(--text-tertiary)]">{t('stopped_running')}</span>
            )}
            {paused && <span className="pl-[22px] text-[var(--warning-fg)]">{paused}</span>}
            {wakeup.last_error && <span className="pl-[22px] text-[var(--error-fg)]">{t('needs_attention')}</span>}
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className="max-h-[70vh] w-80 space-y-2 overflow-y-auto p-3 text-12">
          <p className="text-13 font-medium">{trigger}</p>
          <p className="text-[var(--text-tertiary)]">
            {t('wake_agent', { agent: wakeup.employee_name })} · {t(wakeup.mode === 'once' ? 'once' : 'continuous')}
          </p>
          <p className="text-[var(--text-tertiary)]">
            {t('source_title')}:{' '}
            {wakeup.created_by_employee
              ? t('source_agent', { agent: wakeup.source_employee_name, name: wakeup.created_by_name })
              : t('source_member', { name: wakeup.created_by_name })}
          </p>
          {wakeup.expires_at && (
            <p className="text-[var(--text-tertiary)]">
              {t('expiry_title')}:{' '}
              {wakeup.timed_out_at
                ? t('expiry_timed_out', { time: formatTime(wakeup.timed_out_at) })
                : t('expiry_at', { time: formatTime(wakeup.expires_at) })}{' '}
              · {wakeup.on_timeout === 'wake' ? t('timeout_then_wake', { agent: wakeup.employee_name }) : t('timeout_then_end')}
            </p>
          )}
          {wakeup.fire_count > 0 && (
            <p className="text-[var(--text-tertiary)]">
              {wakeup.max_fires
                ? t('detail.fires_max', { count: wakeup.fire_count, max: wakeup.max_fires })
                : t('detail.fires', { count: wakeup.fire_count })}
            </p>
          )}
          {paused && (
            <p className="text-[var(--warning-fg)]">{paused}</p>
          )}
          <InstructionEditor wakeup={wakeup} onSaved={onChanged} />
          {wakeup.kind === 'event' && !wakeup.condition && (
            <p className="break-words text-[var(--text-tertiary)]">
              {t('any_event')}: {wakeup.event_types.map((e) => eventLabel(t, e, wakeup.filter_employee_name)).join('; ')}
            </p>
          )}
          {wakeup.filter_actor_type && (
            <p className="text-[var(--text-tertiary)]">
              {t('source_actor')}: {wakeup.filter_actor_name || wakeup.filter_actor_id}
            </p>
          )}
          {wakeup.filter_run_id && (
            <p className="break-all text-[var(--text-tertiary)]">
              {t('source_run')}: {wakeup.filter_run_id}
            </p>
          )}
          {wakeup.next_fire_at && !wakeup.condition && (
            <p className="text-[var(--text-tertiary)]">{t('next_at', { time: formatTime(wakeup.next_fire_at) })}</p>
          )}
          {wakeup.cron_expression && (
            <code className="block text-[var(--text-tertiary)]">
              {wakeup.cron_expression} · {wakeup.timezone}
            </code>
          )}
          {wakeup.last_checkin_note && (
            <p className="text-[var(--text-tertiary)]">
              {t('detail.run_checkin')}: {wakeup.last_checkin_note}
            </p>
          )}
          {wakeup.last_error && <p className="break-words text-[var(--error-fg)]">{wakeup.last_error}</p>}
          <History wakeup={wakeup} />
          {!closed && (
            <div className="flex items-center gap-1 border-t border-[var(--border-default)] pt-2">
              {/* 停用的、只触发一次且已经触发过的不能立即唤醒（服务端回 400） */}
              {!wakeup.disabled_at && !(wakeup.mode === 'once' && wakeup.last_run_id) && (
                <Button
                  size="xxs"
                  variant="secondary"
                  disabled={busy}
                  onClick={() =>
                    void act(
                      () => teamApi.post(`${path}/trigger`),
                      t('detail.wake_now_error'),
                      t('detail.wake_now_done', { agent: wakeup.employee_name }),
                    ).then((ok) => ok && revealTimelineEnd())
                  }
                >
                  <Play size={12} /> {t('detail.wake_now')}
                </Button>
              )}
              <span className="flex-1" />
              <Button size="xxs" variant="secondary" tone="danger" disabled={busy} onClick={() => void remove()}>
                {t('detail.delete')}
              </Button>
            </div>
          )}
        </PopoverContent>
      </Popover>
      <div className="flex min-h-8 shrink-0 items-center pr-1">
        <Control wakeup={wakeup} closed={closed} busy={busy} onDisable={disable} onEnable={enable} />
      </div>
    </div>
  );
}

/** 系统规则：子任务（某一阶段）全部结束时唤醒负责人。只能在任务上开关、改指令。 */
function SystemRow({ issueId, rule, onChanged, onTurnedOff }: {
  issueId: string;
  rule: SystemChildDone;
  onChanged: () => void;
  onTurnedOff?: () => void;
}) {
  const { t } = useTranslation('teamWakeups');
  const [draft, setDraft] = useState<string | null>(null);
  const tooLong = draft !== null && new TextEncoder().encode(draft).length > CHILD_DONE_INSTRUCTION_MAX_BYTES;
  const put = async (body: Record<string, unknown>) => {
    try {
      await teamApi.put(childDonePath(issueId), body);
      setDraft(null);
      onChanged();
    } catch (e) {
      toastWakeupError(t, e, t('system.save_error'));
    }
  };
  const o = rule.observed;
  const target = rule.target
    ? rule.target.type === 'member'
      ? t('system.notify_member', { name: rule.target.name })
      : t('system.wake_assignee', { name: rule.target.name })
    : t('system.blocked_none');
  return (
    <div className="flex items-start gap-1" data-testid="wakeup-system-row">
      <Popover>
        <PopoverTrigger asChild>
          <button
            type="button"
            className="flex min-w-0 flex-1 flex-col rounded-md px-2 py-1.5 text-left text-12 hover:bg-[var(--surface-hover)]"
          >
            <span className="flex min-w-0 items-start gap-2">
              <ListChecks size={14} strokeWidth={1.8} className="mt-px shrink-0 text-[var(--text-tertiary)]" aria-hidden />
              <span className="min-w-0 font-medium">
                {o.next_stage ? t('system.title_stage', { stage: o.next_stage }) : t('system.title_all')}
              </span>
              <span className="rounded bg-[var(--surface-hover)] px-1 text-11 text-[var(--text-tertiary)]">{t('system.badge')}</span>
            </span>
            <span className="pl-[22px] text-[var(--text-tertiary)]">
              {target} · {t('system.progress', { done: o.closed, total: o.total })}
            </span>
            {!rule.enabled && <span className="pl-[22px] text-[var(--text-tertiary)]">{t('system.turned_off')}</span>}
            {!rule.space_enabled && <span className="pl-[22px] text-[var(--text-tertiary)]">{t('system.default_off')}</span>}
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-80 space-y-2 p-3 text-12">
          <p className="text-[var(--text-tertiary)]">{t('system.source')}</p>
          <p className="text-[var(--text-tertiary)]">{rule.space_enabled ? t('system.default_on') : t('system.default_off')}</p>
          <p className="font-medium">{t('system.instruction')}</p>
          {draft === null ? (
            <>
              {rule.instruction ? (
                <p className="whitespace-pre-wrap break-words">{rule.instruction}</p>
              ) : (
                <p className="whitespace-pre-wrap break-words text-[var(--text-tertiary)]">
                  {t('system.instruction_default')} {rule.default_instruction}
                </p>
              )}
              <Button size="xxs" variant="secondary" onClick={() => setDraft(rule.instruction)}>
                {t('system.instruction_edit')}
              </Button>
            </>
          ) : (
            <>
              <Textarea
                aria-label={t('system.instruction')}
                rows={4}
                value={draft}
                error={tooLong}
                placeholder={t('system.instruction_placeholder')}
                onChange={setDraft}
              />
              {tooLong && (
                <p role="alert" className="text-12 text-[var(--text-danger)]">
                  {t('settings.instruction_invalid', { max: CHILD_DONE_INSTRUCTION_MAX_BYTES })}
                </p>
              )}
              <div className="flex justify-end gap-1">
                <Button size="xxs" variant="secondary" onClick={() => setDraft(null)}>
                  {t('instruction_cancel')}
                </Button>
                <Button size="xxs" variant="primary" disabled={tooLong} onClick={() => void put({ instruction: draft })}>
                  {t('instruction_save')}
                </Button>
              </div>
            </>
          )}
        </PopoverContent>
      </Popover>
      <div className="flex min-h-8 shrink-0 items-center pr-1">
        <Switch checked={rule.enabled} aria-label={t('system.toggle')} onCheckedChange={(enabled) => {
          if (!enabled) onTurnedOff?.();
          void put({ enabled });
        }} />
      </div>
    </div>
  );
}

/** 标题 chip 点了滚到这里 */
export const WAKEUPS_SECTION_ID = 'team-issue-wakeups';

export function WakeupsSection({
  issueId,
  closed = false,
  defaultEmployeeId,
}: {
  issueId: string;
  /** 任务处于 done / cancelled 类状态 */
  closed?: boolean;
  /** 新建时默认唤醒谁（任务的数字员工负责人） */
  defaultEmployeeId?: string;
}) {
  const { t } = useTranslation('teamWakeups');
  const spaceId = useTeamSpaceId();
  const [open, setOpen] = useState(true);
  const [historyOpen, setHistoryOpen] = useState(false);

  const rulesQuery = useQuery(issueWakeupsOptions(spaceId, issueId), teamQueryClient);
  const rules = rulesQuery.data ?? [];
  const failed = rulesQuery.isError;
  const system = useQuery(childDoneOptions(spaceId, issueId), teamQueryClient).data ?? null;
  // 写操作之后：这条任务上的规则、系统规则、卡片小标和空间清单一起刷
  const load = useCallback(() => {
    void teamQueryClient.invalidateQueries({ queryKey: wakeupKeys.all(spaceId) });
  }, [spaceId]);

  if (closed && rules.length === 0 && !failed) return null;
  const current = rules.filter(isCurrentWakeup);
  const history = rules.filter((w) => !isCurrentWakeup(w));
  const systemRule = !closed && system && system.observed.total > 0 ? system : null;
  const currentSystem = systemRule?.enabled && systemRule.space_enabled ? systemRule : null;
  const historicalSystem = currentSystem ? null : systemRule;
  const historyCount = history.length + (historicalSystem ? 1 : 0);

  return (
    <section id={WAKEUPS_SECTION_ID} aria-label={t('title')}>
      <SidebarSectionHeader
        title={t('title')}
        count={current.length + (currentSystem ? 1 : 0)}
        open={open}
        onToggle={() => setOpen(!open)}
        actions={!closed && <WakeupCreate issueId={issueId} defaultEmployeeId={defaultEmployeeId} onCreated={load} />}
      />
      <Collapse open={open}>
        <div>
          {failed && (
            <button type="button" className="px-2 text-12 text-[var(--text-tertiary)]" onClick={load}>
              {t('retry')}
            </button>
          )}
          {closed && <p className="px-2 text-12 text-[var(--text-tertiary)]">{t('closed_hint')}</p>}
          {currentSystem && (
            <SystemRow issueId={issueId} rule={currentSystem} onChanged={load} onTurnedOff={() => setHistoryOpen(true)} />
          )}
          {current.map((w) => (
            <WakeupRow key={w.id} wakeup={w} closed={closed} onChanged={load} />
          ))}
          {historyCount > 0 && (
            <>
              <button
                type="button"
                aria-expanded={historyOpen}
                onClick={() => setHistoryOpen(!historyOpen)}
                className="flex w-full items-center gap-1 rounded-md px-2 py-1 text-12 text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)]"
              >
                <ChevronRight size={12} className={cn(CHEVRON_MOTION, historyOpen && 'rotate-90')} aria-hidden />
                {t('ended', { count: historyCount })}
              </button>
              <Collapse open={historyOpen}>
                {historicalSystem && <SystemRow issueId={issueId} rule={historicalSystem} onChanged={load} />}
                {history.map((w) => (
                  <WakeupRow key={w.id} wakeup={w} closed={closed} onChanged={load} />
                ))}
              </Collapse>
            </>
          )}
        </div>
      </Collapse>
    </section>
  );
}
