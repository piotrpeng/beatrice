import { waitForAdminState } from "../../adminEvents";
// 空间清理几处页面共用的文案和小工具。
import { spaceApi, type SpaceCatalogItem, type SpaceEntryTag, type SpaceItemParams, type SpaceOrder, type SpaceProtectReason } from "../../api";

export const TAG_LABEL: Record<SpaceEntryTag, string> = {
  protected: "受保护",
  workspace: "工作区",
  tmp: "临时文件",
  cache: "下载缓存",
  regenerable: "可重新生成",
  user: "用户文件",
  orphan: "已删账号遗留",
  engine_old: "旧引擎版本",
  log: "日志",
};

/** 受保护条目的标签文字和鼠标悬停说明 */
export const REASON_LABEL: Record<Exclude<SpaceProtectReason, "root">, [string, string]> = {
  session: ["会话记录", "会话记录和回退要用的文件，不能删"],
  credential: ["凭证", "SSH 密钥、Git / GitHub 登录这类凭证，不能删"],
  agent_config: ["账号配置", "账号的 Claude / Codex / Agents 配置，不能删"],
  contains: ["含受保护内容", "里面有不能删的东西，展开后逐项勾选"],
  account: ["账号目录", "现有账号的个人目录，展开后按这个账号的规则勾选"],
  engine_active: ["在用的引擎", "引擎的当前版或上一版，不能删"],
  node: ["节点运行需要", "节点运行要用的文件（认证、密钥、socket、状态等），不能删"],
};

export const SKIP_REASON: Record<string, string> = {
  space_path_protected: "受保护",
  space_in_use: "有进程正在使用",
  space_path_missing: "已不存在",
  space_path_invalid: "路径中间有软链",
};

export const ORDER_STATUS: Record<SpaceOrder["status"], [string, "ok" | "warn" | "bad" | "off"]> = {
  running: ["执行中", "warn"],
  done: ["已完成", "ok"],
  partial: ["部分失败", "warn"],
  failed: ["失败", "bad"],
  cancelled: ["已取消", "off"],
};

export const ORDER_SOURCE: Record<SpaceOrder["source"], string> = { manual: "按项目清理", browse: "文件浏览", rule: "清理规则" };

export const TRIGGER_LABEL = { daily: "每天定时", node_disk: "节点磁盘超过", user_quota: "账号配额超过" } as const;

/** 清理项目的默认勾选和天数 */
export function defaultItems(catalog: SpaceCatalogItem[], onlyDefault = true): SpaceItemParams {
  const out: SpaceItemParams = {};
  for (const item of catalog) if (!onlyDefault || item.default) out[item.key] = item.days == null ? {} : { days: item.days };
  return out;
}

/** 按分组排好的清理项目：[分组名, 项目][] */
export function groupedCatalog(catalog: SpaceCatalogItem[]): Array<[string, SpaceCatalogItem[]]> {
  const groups = new Map<string, SpaceCatalogItem[]>();
  for (const item of catalog) groups.set(item.group, [...(groups.get(item.group) || []), item]);
  return [...groups.entries()];
}

/** 等清理单跑完（浏览里勾选删除用：几秒内就完） */
export async function waitOrder(token: string, orderId: string, timeoutMs = 10 * 60_000): Promise<SpaceOrder> {
  return waitForAdminState(
    token, (topic, id) => topic === "space-orders" && id === orderId,
    () => spaceApi.order(token, orderId), (order) => order.status !== "running", timeoutMs,
  );
}

export function orderSummary(order: SpaceOrder): { cleaned: number; skipped: number; failed: number } {
  return order.results.reduce(
    (acc, r) => ({ cleaned: acc.cleaned + r.cleaned.length, skipped: acc.skipped + r.skipped.length, failed: acc.failed + r.failed.length + (r.status === "failed" ? 1 : 0) }),
    { cleaned: 0, skipped: 0, failed: 0 },
  );
}

export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
