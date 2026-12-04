// 账号详情用的取值 / 格式化小工具。节点返回的 JSON 形状不固定，统一从这里取。
import type { AdminData } from "../../api";
import type { Tone } from "../../components/ui";

export function obj(value: unknown): AdminData {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as AdminData) : {};
}

/** 按多个候选路径（a.b.c）取第一个非空值。 */
export function pick(root: AdminData, ...paths: string[]): any {
  for (const path of paths) {
    let value: any = root;
    for (const part of path.split(".")) value = obj(value)[part];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

export function rowsOf(root: AdminData, ...paths: string[]): AdminData[] {
  for (const path of paths) {
    const value = pick(root, path);
    if (Array.isArray(value)) return value.map(obj);
  }
  return [];
}

export function bytes(value: unknown): string {
  const n = Number(value);
  if (value === undefined || value === null || !Number.isFinite(n)) return "不可用";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = Math.max(0, n);
  let i = 0;
  while (size >= 1024 && i < 4) {
    size /= 1024;
    i += 1;
  }
  return `${size.toFixed(i > 1 && size < 10 ? 1 : 0)} ${units[i]}`;
}

export function fmtTime(value: unknown): string {
  if (!value) return "-";
  const raw = Number(value);
  const d = new Date(Number.isFinite(raw) && raw > 1e9 ? (raw < 1e12 ? raw * 1000 : raw) : String(value));
  return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString("zh-CN", { hour12: false });
}

export function tokens(value: unknown): string {
  const n = Number(value || 0);
  if (n >= 100000000) return `${(n / 100000000).toFixed(2)}亿`;
  if (n >= 10000) return `${(n / 10000).toFixed(2)}万`;
  return String(n);
}

export function duration(seconds: number): string {
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} 秒`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟`;
  return `${Math.floor(seconds / 3600)} 小时 ${Math.round((seconds % 3600) / 60)} 分`;
}

/** 未结束的迁移按当前时间计算，进度变化时随作业状态更新。 */
export function migrationElapsed(start?: string | null, end?: string | null): string {
  const ms = (end ? Date.parse(end) : Date.now()) - Date.parse(start || "");
  return Number.isFinite(ms) ? duration(Math.max(0, ms) / 1000) : "-";
}

/** 节点状态色 → 圆点色 */
export const dotTone = (tone: string): Tone => (tone === "ok" ? "ok" : tone === "warn" ? "warn" : tone === "danger" ? "bad" : "off");

export type QuotaMode = "global" | "custom" | "unlimited";

/** 从节点详情里读额度：模式（跟随默认 / 自定义 / 不限）、生效上限、已用。 */
export function quotaInfo(detail: AdminData) {
  const modeOf = (raw: unknown): QuotaMode => (raw === 0 ? "unlimited" : Number(raw) > 0 ? "custom" : "global");
  const wsRaw = pick(detail, "workspace_quota_bytes", "workspace.quota_bytes");
  const tkRaw = pick(detail, "token_quota_5h", "token_quota.quota_5h");
  const tokenLimit = Number(pick(detail, "token_quota_limit") || 0);
  const tokenUsed = Number(pick(detail, "token_quota_used") || 0);
  const wsLimit = Number(pick(detail, "workspace_quota_limit", "workspace.quota_limit") || 0);
  const wsUsed = Number(pick(detail, "workspace_usage_bytes", "workspace.usage_bytes") || 0);
  return {
    tokenMode: modeOf(tkRaw),
    tokenCustomM: Number(tkRaw) > 0 ? Number(tkRaw) / 1e6 : null,
    tokenLimit,
    tokenUsed,
    tokenPct: tokenLimit > 0 ? Math.round((tokenUsed / tokenLimit) * 100) : null,
    resetsAt: pick(detail, "token_quota_resets_at") as number | undefined,
    wsMode: modeOf(wsRaw),
    wsCustomMb: Number(wsRaw) > 0 ? Math.round(Number(wsRaw) / 1048576) : null,
    wsLimit,
    wsUsed,
    wsPct: wsLimit > 0 ? Math.round((wsUsed / wsLimit) * 100) : null,
  };
}

/** 当前额度对应的接口取值：跟随默认 null，不限 0，自定义为字节 / token 数。 */
export function quotaRaw(kind: "token" | "workspace", q: ReturnType<typeof quotaInfo>): number | null {
  const mode = kind === "token" ? q.tokenMode : q.wsMode;
  if (mode === "unlimited") return 0;
  if (mode !== "custom") return null;
  return kind === "token" ? Math.round((q.tokenCustomM || 0) * 1e6) : Math.round((q.wsCustomMb || 0) * 1048576);
}
