import type { EngineUpdateEntry } from "../../api";

export type Progress = { label: string; meta: string; percent: number | null };

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  if (total < 60) return `${total} 秒`;
  const minutes = Math.floor(total / 60);
  return `${minutes} 分 ${total % 60} 秒`;
}

/** 节点自己记的起止时间（同一台机器的时钟），不受管理端浏览器时钟影响。 */
export function elapsedText(entry: EngineUpdateEntry): string {
  if (!entry.started_at || !entry.updated_at) return "";
  return `已用 ${formatDuration(entry.updated_at - entry.started_at)}`;
}

/** 更新进行中（pending / downloading / takeover）的一行进度：阶段、细节、下载百分比。 */
export function progressOf(entry: EngineUpdateEntry): Progress {
  const registry = entry.registry ? entry.registry.replace(/^https?:\/\//, "") : "";
  if (entry.state === "pending") return { label: "等待节点领取", meta: "节点每 15 秒领取一次任务", percent: null };
  if (entry.state === "takeover" || entry.stage === "takeover") {
    return { label: "切换版本中", meta: "正在停止旧进程并切到新版本，该引擎正在跑的任务会中断", percent: null };
  }
  switch (entry.stage) {
    case "queued": return { label: "排队中", meta: "同一节点上另一个引擎正在更新，完成后自动开始", percent: null };
    case "resolving": return { label: "查询版本信息", meta: registry ? `来自 ${registry}` : "", percent: null };
    case "downloading": {
      const done = entry.downloaded_bytes || 0;
      const total = entry.total_bytes || 0;
      const size = total ? `${formatBytes(done)} / ${formatBytes(total)}` : done ? formatBytes(done) : "";
      return {
        label: "下载中",
        meta: [size, registry && `来自 ${registry}`].filter(Boolean).join(" · "),
        percent: total ? Math.min(100, Math.round((done / total) * 100)) : null,
      };
    }
    case "extracting": return { label: "解压中", meta: "", percent: null };
    case "installing": return { label: "安装依赖中", meta: "npm install，最长约 10 分钟", percent: null };
    case "verifying": return { label: "校验版本", meta: "", percent: null };
    default: return { label: "下载校验中", meta: "", percent: null };
  }
}

const FAILURE_HINT: Record<string, string> = {
  resolve_failed: "节点访问 npm 源失败。检查节点网络，或在节点环境变量里配置内网镜像 AWB_ENGINE_NPM_REGISTRY。",
  download_failed: "下载失败。检查节点到 npm 源的网络。",
  download_timeout: "下载太慢，超过 10 分钟。检查节点到 npm 源的网络，或配置内网镜像 AWB_ENGINE_NPM_REGISTRY。",
  integrity_failed: "下载内容校验不通过，已丢弃。",
  install_timeout: "安装依赖超过 10 分钟。检查节点能否访问 npm 源。",
  install_failed: "安装依赖失败。检查节点能否访问 npm 源。",
  verify_failed: "装好后版本校验没通过，已保留原版本。",
  takeover_failed: "停止旧进程失败，已保留原版本。",
  activate_failed: "切换版本失败，已回到原版本。",
  engine_binary_overridden: "这台节点用 AWB_CLAUDE_BIN / AWB_CODEX_BIN 指定了引擎路径，由节点管理员手工管理，不能在这里更新。",
};

/** 失败原因的中文说明；节点上报的原文放在悬停提示里。 */
export function failureText(entry: EngineUpdateEntry): { hint: string; retry: string } {
  const hint = (entry.error_code && FAILURE_HINT[entry.error_code]) || entry.error || "";
  const wait = entry.retry_at && entry.updated_at ? Math.max(1, Math.round((entry.retry_at - entry.updated_at) / 60)) : 0;
  return { hint, retry: wait ? `节点约 ${wait} 分钟后自动重试` : "" };
}
