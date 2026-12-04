/**
 * 小队页面共用的数据：控制面 `awb_cp/team/squads.py` 的视图类型、当前用户在本空间的身份、
 * 选择器用的数字员工 / 成员目录，以及错误文案。
 */
import type { TFunction } from 'i18next';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

import { decodeTeamError } from '../api';
import { teamQueryClient } from '../query/client';
import { employeeListOptions } from '../query/queries';
import { useSpace, type SpaceMember } from '../spaces/useSpace';

export type SquadMemberType = 'employee' | 'member';

export interface SquadMember {
  squad_id: string;
  member_type: SquadMemberType;
  member_id: string;
  role: string;
  name: string;
  created_at: string;
}

export interface Squad {
  id: string;
  space_id: string;
  name: string;
  description: string;
  instructions: string;
  collaboration_mode: 'leader' | 'direct';
  avatar: string;
  leader_id: string;
  leader_name: string;
  creator_id: string;
  creator_name: string;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  member_count: number;
  member_preview: SquadMember[];
  can_manage?: boolean;
}

export interface SquadMemberStatus {
  member_type: SquadMemberType;
  member_id: string;
  status: 'working' | 'idle' | 'archived' | null;
  active_issues: { issue_id: string; identifier: string; title: string; issue_status: string }[];
  last_active_at: string | null;
}

export interface TeamEmployeeLite {
  id: string;
  name: string;
  avatar: string;
  owner_id: string;
  can_invoke?: boolean;
  archived_at: string | null;
}

/** 小队页的卡片底，和 Solo 设置卡片同底色、同圆角 */
export const SQUAD_CARD = 'rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]';

export const squadsPath = (spaceId: string) => `/team/v1/spaces/${encodeURIComponent(spaceId)}/squads`;
export const squadPath = (squadId: string) => `/team/v1/squads/${encodeURIComponent(squadId)}`;

/** 当前用户在本空间的 user_id 和是否 owner/admin（桌面用户 id 是 `awb:<用户名>`，按用户名对上成员表）。 */
export function useSquadViewer(spaceId: string): {
  myId: string;
  isAdmin: boolean;
  members: SpaceMember[];
} {
  const { space, members, myId } = useSpace(spaceId);
  return { myId: myId ?? '', isAdmin: space?.role === 'owner' || space?.role === 'admin', members };
}

/** 本空间未归档的数字员工（我看得到的）；`employee:*` 由实时同步刷新。 */
const NO_EMPLOYEES: TeamEmployeeLite[] = [];
export function useEmployees(spaceId: string): TeamEmployeeLite[] {
  const all = useQuery(employeeListOptions(spaceId), teamQueryClient).data;
  return useMemo(() => (all ? (all as TeamEmployeeLite[]).filter((e) => !e.archived_at) : NO_EMPLOYEES), [all]);
}

/** 能放进小队的数字员工：owner/admin 任意，普通成员只能选自己能调用的（与服务端一致）。 */
export function wireable(employees: TeamEmployeeLite[], isAdmin: boolean): TeamEmployeeLite[] {
  return isAdmin ? employees : employees.filter((e) => e.can_invoke);
}

export function squadErrorText(t: TFunction, error: unknown): string {
  const e = decodeTeamError(error);
  return t(`errors.${e.code}`, { defaultValue: e.message || t('errors.generic') });
}

export function formatDate(value: string | null | undefined, lang: string): string {
  return value ? new Date(value).toLocaleDateString(lang) : '';
}
