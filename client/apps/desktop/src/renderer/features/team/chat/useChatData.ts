/** 对话页和任务页「私聊」分栏共用的数据：我的对话、数字员工、项目、在跑的对话，由实时同步（query/realtime.ts）刷新。 */
import { useQuery } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';

import type { TeamEmployee } from '../employees/types';
import { teamQueryClient } from '../query/client';
import {
  chatKeys,
  chatListOptions,
  chatPendingOptions,
  employeeListOptions,
  projectListOptions,
} from '../query/queries';
import type { ChatProject, TeamChat } from './model';

/** 能发起对话的数字员工 */
export const usableEmployees = (employees: TeamEmployee[]) => employees.filter((e) => !e.archived_at && e.can_invoke);

const LAST_EMPLOYEE_KEY = (spaceId: string) => `team-chat-last-employee:${spaceId}`;

/** 上次发消息用的数字员工（任务负责人不是数字员工时默认选它） */
export function lastEmployee(spaceId: string): string | null {
  try {
    return localStorage.getItem(LAST_EMPLOYEE_KEY(spaceId));
  } catch {
    return null;
  }
}

export function rememberEmployee(spaceId: string, employeeId: string) {
  try {
    localStorage.setItem(LAST_EMPLOYEE_KEY(spaceId), employeeId);
  } catch {
    /* 存不了就下次再选 */
  }
}

/**
 * 新对话默认选哪个数字员工：上次发消息用的（还能用的话），否则内置助手 Kwork，再否则第一个能用的。
 * 对话页、任务页「私聊」分栏、右下角浮动对话共用。
 */
export function defaultChatEmployee(spaceId: string, employees: TeamEmployee[]): string | null {
  const usable = usableEmployees(employees);
  const remembered = lastEmployee(spaceId);
  return (
    usable.find((e) => e.id === remembered)?.id ??
    usable.find((e) => e.system_key === 'kwork')?.id ??
    usable[0]?.id ??
    null
  );
}

/** 每个对话取头部那一轮：已经领出去的在前，其余按创建先后（接口已按创建先后给）。排在后面的消息不是头部。 */
export function headRuns(list: { run_id: string; status: string; chat_id: string }[]): Map<string, string> {
  const out = new Map<string, { runId: string; active: boolean }>();
  for (const r of list) {
    const active = r.status !== 'queued' && r.status !== 'deferred';
    const cur = out.get(r.chat_id);
    if (!cur || (active && !cur.active)) out.set(r.chat_id, { runId: r.run_id, active });
  }
  return new Map([...out].map(([chatId, v]) => [chatId, v.runId]));
}

const NO_CHATS: TeamChat[] = [];
const NO_EMPLOYEES: TeamEmployee[] = [];
const NO_PROJECTS: ChatProject[] = [];

export function useChatData(spaceId: string) {
  const chatsQuery = useQuery(chatListOptions(spaceId), teamQueryClient);
  const employeesQuery = useQuery(employeeListOptions(spaceId), teamQueryClient);
  const pendingQuery = useQuery(chatPendingOptions(spaceId), teamQueryClient);
  const projectsQuery = useQuery(projectListOptions(spaceId), teamQueryClient);

  /** 有一轮没结束的对话 → 它头部那一轮的运行 id（行上的「停止」停它） */
  const running = useMemo(() => headRuns(pendingQuery.data ?? []), [pendingQuery.data]);
  /** 有交互在等用户回答（ask-user / 审批 / 计划审阅）的对话 → 列表亮蓝点，照 Solo 的「等你处理」 */
  const awaiting = useMemo(
    () => new Set((pendingQuery.data ?? []).filter((r) => r.awaiting).map((r) => r.chat_id)),
    [pendingQuery.data],
  );
  /** 本地增删对话（新建 / 删除后立刻反映），之后实时同步会拿服务端的覆盖 */
  const setChats = useCallback(
    (fn: (list: TeamChat[]) => TeamChat[]) => {
      teamQueryClient.setQueryData<TeamChat[]>(chatListOptions(spaceId).queryKey, (prev) => fn(prev ?? NO_CHATS));
    },
    [spaceId],
  );
  const loadChats = useCallback(() => {
    void teamQueryClient.invalidateQueries({ queryKey: chatKeys.all(spaceId) });
  }, [spaceId]);

  return {
    chats: chatsQuery.data ?? NO_CHATS,
    setChats,
    employees: employeesQuery.data ?? NO_EMPLOYEES,
    employeesLoaded: !employeesQuery.isPending,
    running,
    awaiting,
    projects: (projectsQuery.data as ChatProject[] | undefined) ?? NO_PROJECTS,
    loaded: !chatsQuery.isPending,
    loadChats,
  };
}
