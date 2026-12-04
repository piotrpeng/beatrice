import { useCallback, useEffect, useRef, useState } from "react";
import { checkEngineUpdates, getEngineNodeVersions, type AdminData, type ControlPlaneNode } from "../../api";
import { bytes, list, normalizeUser, number, obj, pick } from "../../components/nodeResources";

export type NodeRow = { node: ControlPlaneNode; snapshot: AdminData; error: string };
export type Versions = Record<string, { claude?: string | null; codex?: string | null; error?: string }>;
export const ENGINE_KEYS = ["claude", "codex"] as const;
export const engineLabel = (engine: "claude" | "codex") => (engine === "claude" ? "Claude Code" : "Codex");

export function message(reason: unknown): string { return reason instanceof Error ? reason.message : String(reason); }

export function system(row: NodeRow): AdminData {
  return obj(pick(row.snapshot, "system", "server.system", "server.system.resource") || row.node.resource || {});
}
export function nodeCounts(row: NodeRow) {
  const users = list(row.snapshot, "operators").map(normalizeUser);
  return {
    users: users.length,
    sessions: users.reduce((total, item) => total + (item.sessionCount ?? item.sessions.length), 0),
    processes: users.reduce((total, item) => total + (item.processes ?? 0), 0),
  };
}
/** 快照是不是旧过线：CP 侧已标 stale，这里只兜一层（cached_at 老于 30s 也算）。 */
export function snapshotStale(row: NodeRow): boolean {
  if (pick(row.snapshot, "stale") === true) return true;
  const collected = pick(row.snapshot, "cached_at", "collected_at");
  const parsed = collected ? new Date(String(collected)).getTime() : NaN;
  return Number.isNaN(parsed) || Date.now() - parsed > 30000;
}

export type Usage = { value: number | null; used: number | null; total: number | null; text: string };
/** 已用 / 总量算百分比；没有字节数时回落到 usage_percent 字段。 */
export function ratio(host: AdminData, resource: "memory" | "disk"): Usage {
  const used = number(pick(host, `${resource}.used_bytes`, `${resource}_used_bytes`));
  const total = number(pick(host, `${resource}.total_bytes`, `${resource}_total_bytes`));
  const percent = number(pick(host, `${resource}.usage_percent`, `${resource}_percent`));
  if (used !== null && total) return { value: (used / total) * 100, used, total, text: `${bytes(used)} / ${bytes(total)}` };
  return { value: percent, used, total, text: "" };
}
export function cpuOf(host: AdminData): number | null { return number(pick(host, "cpu.usage_percent", "cpu_percent")); }
export const fmtPercent = (value: number) => `${value.toFixed(value >= 10 ? 0 : 1)}%`;

/** 各引擎最新版本 + 各节点实测版本。检查失败就保持旧值（页面只标「可更新」，不报错）。 */
export function useEngineVersions(token: string | null | undefined) {
  const [latest, setLatest] = useState<Record<string, string>>({});
  const [versions, setVersions] = useState<Versions>({});
  const [checking, setChecking] = useState(false);
  const [failure, setFailure] = useState("");
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  /** force：绕过控制面 10 分钟的最新版本缓存，给「检查更新」「立即采集」这类手动按钮用。 */
  const reload = useCallback(async (force = false) => {
    if (!token) return;
    setChecking(true);
    try {
      const [checked, installed] = await Promise.allSettled([checkEngineUpdates(token, force), getEngineNodeVersions(token)]);
      if (!alive.current) return;
      if (checked.status === "fulfilled") setLatest(checked.value.versions);
      if (installed.status === "fulfilled") setVersions(installed.value.nodes);
      const failed = [checked, installed].find((item): item is PromiseRejectedResult => item.status === "rejected");
      setFailure(failed ? message(failed.reason) : "");
    } finally { if (alive.current) setChecking(false); }
  }, [token]);
  useEffect(() => { void reload(); }, [reload]);
  return { latest, versions, checking, failure, reload, setVersions };
}

/**
 * 配置同步异常时的告警文案，正常（已同步）返回 null 不占版面。
 * 用户跨节点迁移的预检会因为「配置未同步完成」直接拦人（见 operator_migration），那时得有个地方看到卡在哪。
 */
export function configSyncWarning(node: ControlPlaneNode): string | null {
  const desired = number(node.desired_config_revision), applied = number(node.applied_config_revision);
  if (node.config_sync_error) return `平台配置未同步到该节点：${String(node.config_sync_error)}`;
  if (desired !== null && applied !== null && desired !== applied) return `平台配置未同步到该节点：节点停在 r${applied}，目标 r${desired}。该节点上的账号暂时不能迁移。`;
  if (node.config_sync_status === "failed") return "平台配置未同步到该节点：最近一次应用失败。该节点上的账号暂时不能迁移。";
  return null;
}
