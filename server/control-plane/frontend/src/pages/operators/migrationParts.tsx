// 迁移相关的共用部件：预检结果、进度条、阶段 / 阻断原因文案。迁移向导和「列表拖拽改节点」确认框共用。
import { useRef } from "react";
import type { ControlPlaneNode, MigrationPlan, OperatorMigration } from "../../api";
import { StatusDot, type Tone } from "../../components/ui";
import { sessionCountOf, type OperatorRow } from "../operatorShared";
import { bytes, duration, obj } from "./data";

export const MIGRATION_PHASES: Record<string, string> = {
  preflight: "预检",
  provision: "目标节点准备账号",
  precopy: "预拷贝（用户照常可用）",
  freeze: "冻结账号（断开连接）",
  final: "补传冻结前的改动",
  commit: "落位到目标节点",
  verify: "校验",
  flip: "切换归属",
  evict: "驱逐源连接",
  done: "完成",
};
export const MIGRATE_NOTICE =
  "先在后台预拷贝，这段时间用户照常可用；最后切换时账号会断开一两分钟，正在跑的任务会被停掉，请先通知用户。迁完客户端自动连到新节点，源节点数据会保留，确认无误后再清理。";
export const MIGRATION_CANCELLABLE = new Set(["preflight", "provision", "precopy"]);
export const MIGRATION_BLOCKERS: Record<string, string> = {
  already_on_target_node: "目标节点与当前节点相同",
  source_node_offline: "源节点离线",
  target_node_offline: "目标节点离线",
  source_config_not_applied: "源节点配置未同步完成",
  target_config_not_applied: "目标节点配置未同步完成",
  source_node_missing: "源节点不存在",
  target_node_missing: "目标节点不存在",
  source_node_outdated: "源节点版本过旧，请先在「引擎与升级」里升级",
  target_node_outdated: "目标节点版本过旧，请先在「引擎与升级」里升级",
  operators_root_mismatch: "两节点账号目录根不一致（会导致会话无法续聊）",
  target_node_required: "请选择目标节点",
  target_disk_insufficient: "目标节点磁盘不够（要放一份账号数据，迁完还得剩 1 GB）",
};

export function blockerText(code: string): string {
  return MIGRATION_BLOCKERS[code] || code;
}

type Check = { label: string; tone: Tone; text: string };

function nodeCheck(label: string, plan: MigrationPlan, prefix: "source" | "target"): Check {
  const codes = plan.blockers.filter((code) => code.startsWith(`${prefix}_`) || (prefix === "target" && (code === "already_on_target_node" || code === "target_node_required")));
  if (codes.length) return { label, tone: "bad", text: codes.map(blockerText).join("；") };
  const node = obj(plan[`${prefix}_node`]);
  const version = node.server_version || node.version;
  return { label, tone: "ok", text: `在线，配置已同步${version ? ` · 版本 ${version}` : ""}` };
}

/** 预检结果逐项列出：节点、账号目录、磁盘、运行中会话。 */
export function planChecks(plan: MigrationPlan, operator: OperatorRow): Check[] {
  const deep = "source_operators_root" in plan;
  const checks: Check[] = [nodeCheck("源节点", plan, "source"), nodeCheck("目标节点", plan, "target")];
  if (!deep) {
    checks.push({ label: "账号目录与磁盘", tone: "off", text: "节点检查未通过，尚未检查" });
  } else {
    checks.push(
      plan.blockers.includes("operators_root_mismatch")
        ? { label: "账号目录", tone: "bad", text: blockerText("operators_root_mismatch") }
        : { label: "账号目录", tone: "ok", text: "两节点账号目录一致，续聊不受影响" },
    );
    const size = typeof plan.user_bytes === "number" ? `账号数据约 ${bytes(plan.user_bytes)}` : "";
    if (plan.blockers.includes("target_disk_insufficient")) checks.push({ label: "目标磁盘", tone: "bad", text: `${size ? size + "，" : ""}${blockerText("target_disk_insufficient")}` });
    else if (plan.warnings.includes("disk_check_unavailable")) checks.push({ label: "目标磁盘", tone: "warn", text: `没能检查磁盘空间，请自行确认目标节点空间充足${size ? "（" + size + "）" : ""}` });
    else checks.push({ label: "目标磁盘", tone: "ok", text: `${size ? size + "，" : ""}空间充足` });
  }
  const sessions = sessionCountOf(operator);
  checks.push(
    sessions === null
      ? { label: "运行中会话", tone: "off", text: "未采集；最后切换时正在跑的任务会被停掉" }
      : sessions > 0
        ? { label: "运行中会话", tone: "warn", text: `${sessions} 个，最后切换时会被停掉，请先通知用户` }
        : { label: "运行中会话", tone: "ok", text: "无" },
  );
  const known = new Set(Object.keys(MIGRATION_BLOCKERS));
  for (const code of plan.blockers) if (!known.has(code)) checks.push({ label: "其它", tone: "bad", text: code });
  return checks;
}

export function PlanSummary({ plan, operator }: { plan: MigrationPlan; operator: OperatorRow }) {
  const blocked = plan.blockers.length > 0;
  return (
    <div className="acc-plan">
      <div className="acc-checks">
        {planChecks(plan, operator).map((check) => (
          <div className="acc-check" key={check.label}>
            <StatusDot tone={check.tone}>{check.label}</StatusDot>
            <span className={check.tone === "bad" ? "err" : "muted"}>{check.text}</span>
          </div>
        ))}
      </div>
      <p className={blocked ? "err" : "ok"}>{blocked ? "预检未通过，不能开始迁移。" : "预检通过，可以开始迁移。"}</p>
    </div>
  );
}

export const nodeLabelOf = (nodes: ControlPlaneNode[], id: string) => nodes.find((node) => node.id === id)?.name || id;

/** 本轮同步的进度条。速率按本页看到的第一个样本算平均，换阶段 / 换轮重新起算。 */
export function MigrationProgress({ migration }: { migration: OperatorMigration }) {
  const first = useRef<{ key: string; done: number; at: number } | null>(null);
  const total = Number(migration.bytes_total || 0);
  const done = Math.min(Number(migration.bytes_done || 0), total);
  const key = `${migration.id}:${migration.phase}:${total}`;
  if (!first.current || first.current.key !== key) first.current = { key, done, at: Date.now() };
  if (migration.state !== "running" || total <= 0) return null;
  const elapsed = (Date.now() - first.current.at) / 1000;
  const rate = elapsed >= 2 ? (done - first.current.done) / elapsed : 0;
  const percent = Math.floor((done / total) * 100);
  return (
    <div className="acc-prog">
      <div className="acc-prog-head">
        <strong>{percent}%</strong>
        <span>
          {bytes(done)} / {bytes(total)}
          {rate > 0 ? ` · ${bytes(rate)}/s · 约剩 ${duration((total - done) / rate)}` : ""}
        </span>
      </div>
      <progress max={100} value={percent} />
    </div>
  );
}
