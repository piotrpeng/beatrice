// 团队空间页共用：Access 文案、风险判断、路径、数字员工的工位状态。
import type { TeamSpaceEmployee, TeamSpaceSummary } from "../../api";
import type { Tone } from "../../components/ui";

export const ACCESS_LABEL: Record<string, string> = { private: "仅自己", members: "指定成员", space: "整个团队空间" };
export const ROLE_LABEL: Record<string, string> = { owner: "owner", admin: "管理员", member: "成员" };

export const spacePath = (id: string) => `/teams/${encodeURIComponent(id)}`;

export const hasRisk = (s: TeamSpaceSummary) => s.no_active_owner || s.stuck_employee_count > 0;

/** 工位状态：一个数字员工此刻是在干活、待命、闲置，还是谁也唤不醒。 */
export type Seat = { key: "busy" | "ready" | "idle" | "stuck" | "archived"; tone: Tone; label: string; why: string };
export const SEAT_ORDER: Seat["key"][] = ["stuck", "busy", "ready", "idle", "archived"];
export const SEAT_NAME: Record<Seat["key"], string> = { busy: "在干活", ready: "待命", idle: "闲置", stuck: "唤不醒", archived: "已归档" };
export function seatOf(e: TeamSpaceEmployee): Seat {
  if (e.state === "archived") return { key: "archived", tone: "off", label: "已归档", why: "已归档" };
  if (!e.owner_ok) return { key: "stuck", tone: "bad", label: "唤不醒", why: `所有者 ${e.owner_name || "?"} 已停用或不在空间里，没人能派活` };
  if (e.active_runs > 0) return { key: "busy", tone: "ok", label: "在干活", why: `${e.active_runs} 个任务在跑` };
  const days = e.last_run_at ? Math.floor((Date.now() - new Date(e.last_run_at).getTime()) / 86400000) : null;
  if (days !== null && days <= 3) return { key: "ready", tone: "info", label: "待命", why: days === 0 ? "今天干过活" : `${days} 天前干过活` };
  return { key: "idle", tone: "warn", label: "闲置", why: days === null ? "建好后还没干过活" : `${days} 天没活了` };
}

