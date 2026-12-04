// 账号列表与账号详情共用：生命周期取值 / RPC / 确认文案 / 账号行取值。
import { rpc, type ControlPlaneOperator } from "../api";
import type { Tone } from "../components/ui";

export type LifecycleTarget = "active" | "suspended" | "archived";

/** 数字员工的状态以团队侧为准：员工归档或账号非启用都算「已归档」；档案已删的遗留账号按账号自身状态。 */
export function lifecycleOf(operator: ControlPlaneOperator): string {
  const own = String((operator as { lifecycle?: unknown }).lifecycle || (operator.active ? "active" : "suspended"));
  if (operator.kind === "ai" && operator.employee) return operator.employee.state === "archived" || own !== "active" ? "archived" : "active";
  return own;
}

export function lifecycleLabel(lifecycle: string): string {
  return lifecycle === "active" ? "启用" : lifecycle === "archived" ? "已归档" : "已停用";
}

export function lifecycleTone(lifecycle: string): Tone {
  return lifecycle === "active" ? "ok" : lifecycle === "archived" ? "warn" : "off";
}

const LIFECYCLE_RPC: Record<LifecycleTarget, string> = {
  suspended: "admin_operator_suspend",
  archived: "admin_operator_archive",
  active: "admin_operator_resume",
};

export const LIFECYCLE_DONE: Record<LifecycleTarget, string> = {
  suspended: "账号已停用",
  archived: "账号已归档，磁盘数据已保留。",
  active: "账号已恢复启用",
};

export function setOperatorLifecycle(token: string, userId: string, target: LifecycleTarget) {
  return rpc(token, LIFECYCLE_RPC[target], { user_id: userId });
}

export const CONFIRM_BODY = {
  reset: "新密码只显示一次，旧的登录凭证立即失效。",
  suspend: "停用后禁止登录和节点票刷新，可随时恢复启用。",
  archive: "归档后禁止登录，磁盘数据保留。",
} as const;

/** 数字员工没有登录。团队里还在用的员工，归档和删除在团队空间里做；管理端只删遗留员工（团队空间已删）。 */
export const AI_CONFIRM_BODY = {
  stop: "会同时取消它在团队里排队和进行中的运行，再停掉节点上的运行时进程，不删任何数据。",
} as const;

export const AI_LIFECYCLE_DONE = { active: "员工已恢复", suspended: "员工已归档", archived: "员工已归档" } as const;

export const lifecycleDone = (target: LifecycleTarget, ai: boolean) => (ai ? AI_LIFECYCLE_DONE : LIFECYCLE_DONE)[target];

const ERROR_TEXT: Record<string, string> = {
  operator_is_ai: "数字员工不能登录，没有密码和自建工作区",
  team_employee_orphan: "它所在的团队空间已删除，只能删除清理",
  team_employee_busy: "它还有运行在排队或进行中，先在团队里停掉再迁移",
  team_sole_owner: "他是某个团队空间唯一的 owner，先在「团队空间」页指定新 owner",
  team_owns_employees: "他名下还有数字员工，先在「团队空间」页转交",
  team_last_owner: "团队空间至少要保留一个启用中的 owner",
  team_employee_owner_invalid: "新所有者必须是这个空间里启用中的真人成员",
  team_employee_leads_squad: "它是某个小队的队长，先在团队里换队长或删小队",
  team_employee_node_cleanup_failed: "节点清理失败，员工已归档，节点恢复后再删一次",
  team_employee_managed_in_team: "团队里在用的数字员工请到团队空间里归档或删除",
};

/** rpc 把错误拼成「文案 (code)」；认得的错误码换成中文，其余原样。 */
export function message(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const code = Object.keys(ERROR_TEXT).find((key) => text.includes(key));
  return code ? ERROR_TEXT[code] : text;
}

export function operatorPath(id: string, tab?: string): string {
  return `/operators/${encodeURIComponent(id)}${tab ? `?tab=${tab}` : ""}`;
}

// ── 账号行（列表 + 详情共用）
export type OperatorRow = ControlPlaneOperator & {
  lifecycle?: string;
  workspaces?: number;
  sessions?: number;
  last_login_at?: string | null;
};

export const isAi = (row: ControlPlaneOperator) => row.kind === "ai";

/** 额度用到这个百分比以上，列表上标「额度紧张」。 */
export const QUOTA_TIGHT_PERCENT = 80;

export function workspaceCount(row: OperatorRow): number {
  for (const key of ["workspaces", "workspace_count"] as const) {
    const raw = row[key];
    if (raw === undefined || raw === null) continue;
    const value = Number(raw);
    if (Number.isFinite(value)) return value;
  }
  return 0;
}

/**
 * 活会话数单独取值：心跳不再逐个 operator 探测 daemon，未采集时后端发 null。
 * 「不知道」要显示成「-」，不能塌成 0 —— 那会把「没采集」谎报成「一个会话都没有」。
 */
export function sessionCountOf(row: OperatorRow): number | null {
  for (const key of ["sessions", "session_count"] as const) {
    const raw = row[key];
    if (raw === undefined || raw === null) continue;
    const value = Number(raw);
    if (Number.isFinite(value)) return value;
  }
  return null;
}

/** 会话合计：任一账号未采集（null）整个合计就显示「-」，不把「没采集」当 0 求和。 */
export function sessionCountTotal(rows: OperatorRow[]): string {
  const counts = rows.map(sessionCountOf);
  if (counts.some((value) => value === null)) return "-";
  return String(counts.reduce((sum: number, value) => sum + (value ?? 0), 0));
}
