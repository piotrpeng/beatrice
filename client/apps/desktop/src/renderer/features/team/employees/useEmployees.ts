/**
 * 数字员工列表页 / 详情页的数据：员工、团队空间成员、活动运行（算工作负载）。
 * 来自共享缓存；`employee:*` / `run:*` / `member:*` / `reset` 由外壳上的实时同步失效（员工、运行类事件 1s 合并）。
 */
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useState } from 'react';

import { decodeTeamError } from '../api';
import { teamQueryClient } from '../query/client';
import { activeRunsOptions, employeeListOptions, memberListOptions, runKeys, workspaceKeys } from '../query/queries';
import type { EmployeeRun, SpaceMember, TeamEmployee } from './types';

const NO_MEMBERS: SpaceMember[] = [];
const NO_EMPLOYEES: TeamEmployee[] = [];
const NO_RUNS: EmployeeRun[] = [];

export function useSpaceMembers(spaceId: string): SpaceMember[] {
  return useQuery(memberListOptions(spaceId), teamQueryClient).data ?? NO_MEMBERS;
}

/** 两个名字算不算同名：和服务端一样去首尾空格、不分大小写（库的排序规则不分大小写） */
export const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * 名称在团队空间里是不是已经被占了（归档的也算，和服务端 `_check_name_free` 一样）；输入停 300ms 再比。
 * 只能比自己看得到的员工，看不到的撞名由服务端 `team_employee_name_taken` 兜底。`selfId` 是改名时的自己。
 */
export function useNameTaken(spaceId: string, name: string, selfId?: string): boolean {
  const employees = useQuery(employeeListOptions(spaceId), teamQueryClient).data ?? NO_EMPLOYEES;
  const [settled, setSettled] = useState(name.trim());
  useEffect(() => {
    const timer = setTimeout(() => setSettled(name.trim()), 300);
    return () => clearTimeout(timer);
  }, [name]);
  return Boolean(settled) && employees.some((e) => sameName(e.name, settled) && e.id !== selfId);
}

export function useEmployees(spaceId: string) {
  const employeesQuery = useQuery(employeeListOptions(spaceId), teamQueryClient);
  const runsQuery = useQuery(activeRunsOptions(spaceId), teamQueryClient);

  const refresh = useCallback(() => {
    void teamQueryClient.invalidateQueries({ queryKey: workspaceKeys.employees(spaceId) });
    void teamQueryClient.invalidateQueries({ queryKey: runKeys.active(spaceId) });
  }, [spaceId]);

  return {
    employees: employeesQuery.data ?? NO_EMPLOYEES,
    activeRuns: runsQuery.data ?? NO_RUNS,
    loaded: !employeesQuery.isPending,
    error: employeesQuery.error ? decodeTeamError(employeesQuery.error).message : '',
    refresh,
  };
}
