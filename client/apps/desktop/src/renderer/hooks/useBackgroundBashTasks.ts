/**
 * useBackgroundBashTasks —— 会话内仍在运行的后台 Bash 任务(taskType=local_bash,
 * 即 run_in_background 的 Bash 工具)的响应式列表 + 一键全停。
 *
 * 与 useSessionBackgroundActivity 互补:那边的信号源是「CC 子进程仍在调模型」
 * (loopback proxy 活动),只覆盖后台 subagent;后台 Bash 不调模型,永远点不亮那个
 * 信号。本 hook 直接从 makerChatStore 的 taskUpdates(agent_task_update 事件流)
 * 折算,并用 main 的 listSessionBackgroundTasks 快照做对账:
 * - 挂载 / 历史重载后补回「订阅前已启动 / reloadMessages 清空」的存量任务;
 * - 只要仍有 running 的 local_bash 条目,每 BACKGROUND_BASH_RECONCILE_INTERVAL_MS
 *   对账一次,收口终态事件丢失的 stale running(主进程表里已无该任务)。条目清空
 *   即停,没有 running 条目时不发请求。
 * store 侧只补未见过的条目、只收口候选集内的 running,不会复活已终态任务。
 *
 * 注意:这里的折算是纯 UI 信号,不参与 makerChatStore 的 running 语义(local_bash
 * 不折算 running 的既有决策不变 —— dev server 不能把会话 spinner 永转)。
 */
// Modified by the Kwork project.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { makerChatStore } from '@/lib/makerChatStore';
import type { AgentTaskUpdate } from '@/lib/makerChatStore';
import { isRemoteSession, isRemoteSessionSticky } from '@/lib/makerTransport';

/**
 * 有 running 的后台 Bash 时的对账间隔。这是对账的唯一周期性触发:终态事件丢失时
 * 的收口只能靠它(后台 Bash 不调模型,「后台活动熄灭」的边沿永远不翻)。
 * 一次只是一个本机 IPC + 小数组,且无 running 条目即停。
 */
export const BACKGROUND_BASH_RECONCILE_INTERVAL_MS = 30_000;

export interface RunningBashTask {
  taskId: string;
  title?: string;
}

/**
 * 从 taskUpdates 折算「仍在运行的后台 Bash 任务」列表(纯函数,供单测)。
 * Map 里同一任务按 taskId / parentToolUseId 双 key 存两份 —— 按 taskId 去重。
 * 只认 claude-code:codex 会话没有对应的 stopTask 通道,列出来也停不掉。
 */
export function listRunningClaudeBashTasks(
  taskUpdates: ReadonlyMap<string, AgentTaskUpdate> | undefined,
): RunningBashTask[] {
  if (!taskUpdates || taskUpdates.size === 0) return [];
  const out = new Map<string, RunningBashTask>();
  for (const update of taskUpdates.values()) {
    if (update.provider !== 'claude-code') continue;
    if (update.taskType !== 'local_bash') continue;
    if (update.status !== 'running') continue;
    if (out.has(update.taskId)) continue;
    out.set(update.taskId, {
      taskId: update.taskId,
      ...(update.title ? { title: update.title } : {}),
    });
  }
  return [...out.values()];
}

/**
 * 拉一次 main 的后台任务快照并对账(挂载 / 定时共用)。
 * 候选集在发起请求前捕获(时序论证见 store 的 reconcileStaleRunningTasks),
 * 空表 + 非空候选正是「全部已收口」的信号,不得 early-return。对账 gating 用
 * **粘滞版**远程判定(与 BackgroundTasksBody、Stop gating 同口径):relay 瞬断窗口
 * remoteMirror(非粘滞)会把远程会话误判成本机,本机空快照会把镜像里真实在跑的
 * 任务错误收口 —— 粘滞判定命中远程时只 seed 不对账。
 * isCurrent 为假(卸载 / 切会话)时丢弃响应。
 */
function reconcileBackgroundTaskSnapshot(sessionId: string, isCurrent: () => boolean): void {
  const api = window.electronAPI?.maker;
  if (!api?.listSessionBackgroundTasks) return;
  const staleRunningCandidates = isRemoteSessionSticky(sessionId)
    ? undefined
    : makerChatStore.captureRunningClaudeTaskIds(sessionId);
  void api
    .listSessionBackgroundTasks(sessionId)
    .then(({ tasks }) => {
      if (!isCurrent() || !Array.isArray(tasks)) return;
      // 响应落地前复查粘滞判定:请求在飞期间远程注册表才完成会话水合的话,
      // 本机 main「查无此会话」的空表不可再套用(候选集是按本机误判捕获的,
      // 套用会误收镜像里真实在跑的任务)。本 hook 不服务远程会话,整体丢弃。
      if (isRemoteSessionSticky(sessionId)) return;
      if (tasks.length === 0 && !(staleRunningCandidates && staleRunningCandidates.size > 0)) {
        return;
      }
      makerChatStore.seedBackgroundTaskSnapshots(
        sessionId,
        tasks,
        staleRunningCandidates ? { staleRunningCandidates } : undefined,
      );
    })
    .catch(() => {
      // 静默:与 useSessionBackgroundActivity 的快照失败同口径(失败不对账)。
    });
}

export function useBackgroundBashTasks(
  sessionId: string | undefined,
  taskUpdates: ReadonlyMap<string, AgentTaskUpdate> | undefined,
  /** historyLoaded 翻 true 时重新水合(reloadMessages 会清空 taskUpdates 再重载)。 */
  historyLoaded?: boolean,
): {
  tasks: RunningBashTask[];
  stopping: boolean;
  stopAll: () => Promise<void>;
} {
  const [stopping, setStopping] = useState(false);

  // device-link 镜像会话:session 活在被控端,本地 main 拿不到 handle(快照返回
  // 空、stop 假成功),且镜像事件有设计内丢失窗口 —— 与「远程会话豁免 running
  // 折算」同口径,整个信号在控制端关闭,由被控端自己的 UI 承载。
  const remoteMirror = Boolean(sessionId) && isRemoteSession(sessionId as string);

  const tasks = useMemo(
    () => (remoteMirror ? [] : listRunningClaudeBashTasks(taskUpdates)),
    [remoteMirror, taskUpdates],
  );

  // 挂载 / 切会话 / 历史重载完成后拉一次存量并对账。maker 未 init 等瞬态失败
  // 保持现状 —— 实时事件流仍会自然补上。
  useEffect(() => {
    if (!sessionId || remoteMirror) return;
    let disposed = false;
    reconcileBackgroundTaskSnapshot(sessionId, () => !disposed);
    return () => {
      disposed = true;
    };
  }, [sessionId, remoteMirror, historyLoaded]);

  // 有 running 的后台 Bash 时定时对账:收口终态事件丢失的 stale running,条目清空即停。
  const hasRunningBash = tasks.length > 0;
  useEffect(() => {
    if (!sessionId || remoteMirror || !hasRunningBash) return;
    let disposed = false;
    const timer = setInterval(() => {
      reconcileBackgroundTaskSnapshot(sessionId, () => !disposed);
    }, BACKGROUND_BASH_RECONCILE_INTERVAL_MS);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [sessionId, remoteMirror, hasRunningBash]);

  // stopAll 读 ref 而非闭包列表:按钮点击时以最新运行集为准,避免陈旧闭包重复停。
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;

  const stopAll = useCallback(async () => {
    const api = window.electronAPI?.maker;
    if (!sessionId || !api?.stopAgentTask) return;
    const targets = tasksRef.current;
    if (targets.length === 0) return;
    setStopping(true);
    try {
      // 逐个停,单个失败不拦其余;成功与否都交给 task_notification 事件流收口,
      // 这里不改本地状态(单一事实源)。
      await Promise.allSettled(targets.map((t) => api.stopAgentTask(sessionId, t.taskId)));
    } finally {
      setStopping(false);
    }
  }, [sessionId]);

  return { tasks, stopping, stopAll };
}
