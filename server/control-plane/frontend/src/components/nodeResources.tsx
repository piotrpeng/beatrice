/**
 * 节点资源快照的展示层：字段取值、归一化、以及账号明细的渲染。
 *
 * 节点工作台的资源采样与节点详情的「运行状态」
 * 读的是同一份快照、同一套字段路径，差别只在表格交互。取值和明细渲染放这里共用，
 * 免得两处各写一份、改一边忘一边。
 */
import type { AdminData } from "../api";
import type { Tone } from "./ui";

// 快照里每个账号一个引擎桶（awb_node/resources.py 同时产 claude 与 codex）。
export const ENGINES = [
  { key: "claude", label: "Claude" },
  { key: "codex", label: "Codex" },
] as const;


export type EngineResource = { key: string; label: string; cpu: number | null; memory: number | null; processes: number | null; sessionCount: number | null; sessionsAvailable: boolean; daemon: string; sessions: AdminData[] };
export type UserResource = { id: string; name: string; engines: EngineResource[]; cpu: number | null; memory: number | null; processes: number | null; sessionCount: number | null; diskUsed: number | null; diskLimit: number | null; diskPercent: number | null; daemonsRunning: number; activity: string | null; sessions: AdminData[]; workspaces: AdminData[] };

export function obj(value: unknown): AdminData { return value && typeof value === "object" && !Array.isArray(value) ? value as AdminData : {}; }
export function pick(root: AdminData, ...paths: string[]): any { for (const path of paths) { let value: any = root; for (const part of path.split(".")) value = obj(value)[part]; if (value !== undefined && value !== null) return value; } return undefined; }
export function list(root: AdminData, ...paths: string[]): AdminData[] { for (const path of paths) { const value = pick(root, path); if (Array.isArray(value)) return value.map(obj); } return []; }
export function number(value: unknown): number | null { if (value === null || value === undefined || value === "") return null; const parsed = Number(value); return Number.isFinite(parsed) ? parsed : null; }
export function bytes(value: unknown): string { const parsed = number(value); if (parsed === null) return "不可用"; const units = ["B", "KB", "MB", "GB", "TB"]; let size = Math.max(0, parsed), unit = 0; while (size >= 1024 && unit < 4) { size /= 1024; unit += 1; } return `${size.toFixed(unit > 1 && size < 10 ? 1 : 0)} ${units[unit]}`; }
export function percent(value: unknown): string { const parsed = number(value); return parsed === null ? "不可用" : `${parsed.toFixed(parsed >= 10 ? 0 : 1)}%`; }
export function count(value: number | null): string { return value === null ? "不可用" : value.toLocaleString("zh-CN"); }
/** 接受 ISO 串或 epoch 毫秒（余量窗口的重置时间就是秒/毫秒数）。 */
export function time(value: unknown): string { if (!value) return "不可用"; const raw = number(value); const parsed = raw !== null && raw > 10_000_000_000 ? new Date(raw) : new Date(String(value)); return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toLocaleString("zh-CN", { hour12: false }); }
export function sum(values: (number | null)[]): number | null { const known = values.filter((value): value is number => value !== null); return known.length ? known.reduce((total, value) => total + value, 0) : null; }

export function normalizeEngine(raw: AdminData, key: string, label: string): EngineResource {
  const bucket = obj(pick(raw, key));
  return {
    key, label,
    cpu: number(pick(bucket, "cpu_percent")), memory: number(pick(bucket, "rss_bytes")),
    processes: number(pick(bucket, "process_count")),
    // codex app-server 还没接会话级 live-count（快照里 available=false、count=null），
    // 那是协议事实：不可用就报不可用，不要当成 0 混进合计。
    sessionCount: number(pick(bucket, "live_sessions.count")), sessionsAvailable: pick(bucket, "live_sessions.available") === true,
    daemon: pick(bucket, "daemon_pid") != null ? "运行中" : "已停止",
    sessions: list(bucket, "live_sessions.sessions").map((row) => ({ ...row, engine: key })),
  };
}

export function normalizeUser(raw: AdminData, index: number): UserResource {
  const engines = ENGINES.map((engine) => normalizeEngine(raw, engine.key, engine.label));
  const workspaces = list(raw, "disk.workspaces");
  const countable = engines.filter((engine) => engine.sessionsAvailable);
  return {
    id: String(pick(raw, "operator_id", "name") ?? index),
    name: String(pick(raw, "display_name", "name") || `账号 ${index + 1}`),
    engines,
    cpu: sum(engines.map((engine) => engine.cpu)), memory: sum(engines.map((engine) => engine.memory)),
    processes: sum(engines.map((engine) => engine.processes)),
    sessionCount: countable.length ? sum(countable.map((engine) => engine.sessionCount)) : null,
    diskUsed: number(pick(raw, "disk.total_usage_bytes")), diskLimit: number(pick(raw, "disk.quota_bytes")), diskPercent: number(pick(raw, "disk.quota_used_percent")),
    daemonsRunning: engines.filter((engine) => engine.daemon === "运行中").length,
    activity: pick(raw, "last_activity_at") || null,
    sessions: engines.flatMap((engine) => engine.sessions), workspaces,
  };
}

export function daemonTone(value: string) { return value === "运行中" ? "ok" : "off"; }
/** 旧 badge tone（ok/warn/danger/neutral）转成 StatusDot 的 tone。 */
export function dotTone(tone: string): Tone { return tone === "ok" ? "ok" : tone === "warn" ? "warn" : tone === "danger" ? "bad" : "off"; }
/**
 * 快照里各引擎的活跃清单，按引擎收成 id 集合，供会话列表标「运行中」。
 *
 * 两个引擎的活跃键不同名：Claude 是桌面会话 id（落在会话行的 title），Codex 是
 * app-server 的 threadId（落在会话行的 resume_id）。`available !== true` 表示这次
 * 没采到（心跳不再逐个探测 daemon），这种要给空集合而不是当成"没有会话"。
 *
 * Claude 侧同时收下 id 的 48 字符前缀：建会话时 title 存的是
 * `desktopSessionId.slice(0, 48)`（见 chatTransport.ensureAwbServerSession），桌面
 * 会话 id 一旦超过 48 字符就被截断，只比全长会静默匹配不上（表现是「运行中」永不
 * 亮、停止按钮恒灰）。
 */
const SESSION_TITLE_MAX = 48;
export function operatorSessionKeys(operators: AdminData[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const op of operators) {
    for (const engine of ENGINES) {
      const bucket = obj(pick(op, engine.key));
      if (pick(bucket, "live_sessions.available") !== true) continue;
      const keyField = engine.key === "codex" ? "threadId" : "sessionId";
      const set = out.get(engine.key) || new Set<string>();
      for (const row of list(bucket, "live_sessions.sessions")) {
        const id = String(pick(row, keyField, "id") || "");
        if (!id) continue;
        set.add(id);
        if (engine.key !== "codex") set.add(id.slice(0, SESSION_TITLE_MAX));
      }
      out.set(engine.key, set);
    }
  }
  return out;
}

export function engineSplit(user: UserResource, read: (engine: EngineResource) => number | null, render: (value: number | null) => string): string { return user.engines.map((engine) => `${engine.label} ${render(read(engine))}`).join(" · "); }
export function diskText(user: UserResource): string { return user.diskUsed === null ? percent(user.diskPercent) : `${bytes(user.diskUsed)}${user.diskLimit !== null && user.diskLimit > 0 ? ` / ${bytes(user.diskLimit)}` : " / 不限"}`; }

