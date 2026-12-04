/** 设置 → 用量历史。控制面汇总本人跨节点的日用量和指定日期范围的任务排行。 */
import { useCallback, useEffect, useMemo, useState } from 'react';

import type { Session } from '@/lib/ccAgent.types';
import * as sessionService from '@/lib/sessionService';
import { AWB_USAGE_HISTORY_DAYS } from '@/lib/awbUsageHistoryWindow';
import { zeroUsageMoney } from '../../shared/regionalMoney';
import type {
  UsageHistoryModel,
  UsageHistoryModelDay,
  UsageHistoryPayload,
} from './useUsageHistory';
import { useAwbPersonalUsageChanges } from './awbUsageEvents';
import type { UsageTaskRow } from '@/components/settings/usage/UsageTaskTable';

/** 本机可打开的近期会话列表上限。 */
const LOCAL_SESSION_SCAN = 1000;
const LOCAL_TASK_DEVICE = 'local';
/** Server 认证模式的取值（awb_common.engine.engine_auth）。Codex 订阅复用同一个值。 */
const SUBSCRIPTION_AUTH_MODE = 'claude_subscription';
const GATEWAY_AUTH_MODE = 'gateway';
const SERVER_TASK_DEVICE = 'server';

type Raw = Record<string, unknown>;

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function rows(v: unknown): Raw[] {
  return Array.isArray(v) ? v.filter((r): r is Raw => !!r && typeof r === 'object') : [];
}

export function localDayKey(d: Date): string {
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}

function agentKindOf(engine: string): UsageHistoryModelDay['agentKind'] {
  return engine === 'codex' ? 'codex' : 'claude-code';
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function usageTaskProvider(engine: string, authMode: string): string | null {
  if (authMode === SUBSCRIPTION_AUTH_MODE) return engine === 'codex' ? 'ChatGPT' : 'Anthropic';
  if (authMode === GATEWAY_AUTH_MODE) return 'Kwork';
  return null;
}

function findLocalSession(
  sessions: readonly Session[],
  serverSessionId: string,
  serverTitle: string,
  resumeId: string,
): Session | null {
  const marker = `awb:${serverSessionId}`;
  return (
    sessions.find(
      (s) =>
        s.id === serverTitle ||
        s.sdkSessionId === marker ||
        (!!resumeId && s.sdkSessionId === resumeId),
    ) ?? null
  );
}

/** 跨节点日用量 → 图表与汇总数据。 */
export function toUsageHistoryPayload(
  raw: unknown,
  todayKey: string,
  now = Date.now(),
): UsageHistoryPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Raw;
  if (!Array.isArray(r.daily_by_engine_model)) return null;
  const zero = zeroUsageMoney();

  const modelDaily: UsageHistoryModelDay[] = [];
  const dayTokens = new Map<string, number>();
  const models = new Map<string, UsageHistoryModel>();
  for (const row of rows(r.daily_by_engine_model)) {
    const day = str(row.day);
    if (!day) continue;
    const agentKind = agentKindOf(str(row.engine));
    const model = str(row.model) || 'unknown';
    const inputTokens = num(row.input_tokens);
    const outputTokens = num(row.output_tokens);
    const cacheReadTokens = num(row.cache_read_tokens);
    const cacheCreateTokens = num(row.cache_creation_tokens);
    const tokens = inputTokens + outputTokens + cacheReadTokens + cacheCreateTokens;
    modelDaily.push({
      day,
      agentKind,
      model,
      money: zero,
      apiMoney: zero,
      subscriptionEstimateMoney: zero,
      tokens,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreateTokens,
    });
    dayTokens.set(day, (dayTokens.get(day) ?? 0) + tokens);
    const key = `${agentKind}\u0000${model}`;
    const acc = models.get(key) ?? {
      agentKind,
      model,
      money: zero,
      estimatedMoney: null,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
    };
    acc.inputTokens += inputTokens;
    acc.outputTokens += outputTokens;
    acc.cacheReadTokens += cacheReadTokens;
    acc.cacheCreateTokens += cacheCreateTokens;
    models.set(key, acc);
  }
  modelDaily.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  const days = [...dayTokens.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([day, tokens]) => ({ day, money: zero, tokens }));

  const todayTokens = dayTokens.get(todayKey) ?? 0;
  return {
    generatedAt: now,
    todayKey,
    days,
    modelDaily,
    models: [...models.values()],
    streak: { current: 0, longest: 0 },
    totals: {
      today: zero,
      last30Days: zero,
      last30DaysWithEstimatedValue: zero,
      last30DaysEstimatedValue: zero,
      todayTokens,
      last30DaysTokens: days.reduce((sum, d) => sum + d.tokens, 0),
    },
    anomaly: { isAnomalous: false, trailing7DayAvg: null },
  };
}

export function toUsageTaskRows(raw: unknown, sessions: readonly Session[]): UsageTaskRow[] {
  return rows(raw).flatMap((t) => {
    const sid = str(t.session_id);
    if (!sid) return [];
    const serverTitle = str(t.title);
    const local = findLocalSession(sessions, sid, serverTitle, str(t.resume_id));
    const lastActiveAt = Date.parse(str(t.last_active_at));
    return [
      {
        taskKey: sid,
        tokens: num(t.total_tokens),
        deviceId: local ? LOCAL_TASK_DEVICE : SERVER_TASK_DEVICE,
        sessionId: local?.id ?? sid,
        title: local?.title || (UUID_RE.test(serverTitle) ? '' : serverTitle),
        model: local?.model || str(t.model),
        provider: usageTaskProvider(str(t.engine), str(t.auth_mode)),
        contextTokens: local?.contextTokens ?? 0,
        contextWindow: local?.contextWindow ?? 0,
        lastActiveAt: Number.isFinite(lastActiveAt) ? lastActiveAt : 0,
      },
    ];
  });
}

/**
 * 打开、用量入账或恢复连接时读取。读不到（未配置 Server / 网络失败）时 history 保持 null、refreshing=false，
 * 页面走上游的「加载失败」态。
 */
export function useAwbUsageHistory(days = AWB_USAGE_HISTORY_DAYS): {
  history: UsageHistoryPayload | null; refreshing: boolean; partial: boolean; retry: () => void;
} {
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  useAwbPersonalUsageChanges(retry);
  const [state, setState] = useState({
    history: null as UsageHistoryPayload | null, refreshing: true, partial: false,
  });
  useEffect(() => {
    let cancelled = false;
    setState((old) => ({ ...old, refreshing: true }));
    void (async () => {
      let history: UsageHistoryPayload | null = null;
      let partial = false;
      try {
        const api = window.electronAPI?.awb;
        const snap = await api?.get();
        if (api?.rpc && snap?.configured) {
          const res = await api.rpc('personal_usage_history', { days });
          const raw = (res as { result?: unknown })?.result ?? res;
          history = toUsageHistoryPayload(raw, localDayKey(new Date()));
          if (!history) throw new Error('invalid usage history');
          partial = rows((raw as Raw)?.errors).length > 0;
        }
      } catch {
        partial = true;
      }
      if (!cancelled) setState((old) => ({
        history: history ?? old.history, refreshing: false, partial,
      }));
    })();
    return () => { cancelled = true; };
  }, [attempt, days]);
  return { ...state, retry };
}


type TaskRanking = {
  key: string;
  tasks: unknown[];
  coverageStart: string;
  partial: boolean;
  failed: boolean;
};

export function useAwbUsageTaskRanking(
  start: string | undefined,
  end: string | undefined,
  keepPreviousRows = false,
) {
  const key = start && end ? `${start}:${end}` : '';
  const enabled = !!key;
  const [sessions, setSessions] = useState<Session[]>([]);
  const [attempt, setAttempt] = useState(0);
  const [settled, setSettled] = useState<{ attempt: number; ranking: TaskRanking } | null>(null);
  const retry = useCallback(() => setAttempt(value => value + 1), []);
  useAwbPersonalUsageChanges(retry, enabled);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    void sessionService.list(LOCAL_SESSION_SCAN, 'all').then(
      value => { if (active) setSessions(value); },
      () => {},
    );
    return () => { active = false; };
  }, [enabled]);

  useEffect(() => {
    if (!key) return;
    let active = true;
    void (async () => {
      try {
        const res = await window.electronAPI?.awb?.rpc?.('personal_usage_task_ranking', {
          start_date: start, end_date: end,
        });
        const raw = ((res as { result?: unknown })?.result ?? res) as Raw;
        if (!Array.isArray(raw?.tasks)) throw new Error('invalid usage task ranking');
        if (active) setSettled({ attempt, ranking: {
          key, tasks: raw.tasks, coverageStart: str(raw.coverage_start),
          partial: rows(raw.errors).length > 0, failed: false,
        } });
      } catch {
        if (active) setSettled({ attempt, ranking: {
          key, tasks: [], coverageStart: '', partial: false, failed: true,
        } });
      }
    })();
    return () => { active = false; };
  }, [attempt, end, key, start]);

  const ranking = settled?.ranking.key === key ? settled.ranking : null;
  const isPlaceholder = enabled && !ranking && keepPreviousRows && Boolean(settled?.ranking.tasks.length);
  const tasks = isPlaceholder ? settled?.ranking.tasks : ranking?.tasks;
  return {
    rows: useMemo(() => toUsageTaskRows(tasks, sessions), [tasks, sessions]),
    isPlaceholder,
    coverageStart: ranking?.coverageStart,
    partial: ranking?.partial,
    failed: ranking?.failed,
    refreshing: enabled && (!ranking || settled?.attempt !== attempt),
    retry,
  };
}
