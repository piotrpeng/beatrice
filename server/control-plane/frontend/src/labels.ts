// 后端原样吐出的英文枚举值 → 界面中文。没登记的值原样显示（模型 ID、引擎名这类专有名词本来就该保留）。
const LABELS: Record<string, string> = {
  // 发版状态
  draft: "草稿",
  published: "已发布",
  withdrawn: "已撤回",
  // 通用运行状态
  pending: "等待中",
  queued: "排队中",
  running: "进行中",
  ok: "正常",
  ready: "就绪",
  not_ready: "未就绪",
  success: "成功",
  succeeded: "成功",
  completed: "已完成",
  done: "已完成",
  failed: "失败",
  error: "出错",
  cancelled: "已取消",
  canceled: "已取消",
  interrupted: "已中断",
  timeout: "超时",
  // 认证模式
  gateway: "网关认证",
  claude_subscription: "订阅认证",
  subscription: "订阅认证",
  // 模型目录来源
  "gateway-stale": "网关（上次成功的结果）",
  chatgpt: "ChatGPT 订阅",
  "chatgpt-stale": "ChatGPT 订阅（上次成功的结果）",
  "subscription-unconfigured": "订阅（未配置）",
  "subscription-unavailable": "订阅（不可用）",
  anthropic: "Anthropic 官方",
  static: "内置目录",
  fallback: "内置兜底目录",
  unavailable: "不可用",
};

/** 英文枚举 → 中文；空值显示 empty。 */
export function enumLabel(value: string | null | undefined, empty = "未知"): string {
  const raw = String(value ?? "").trim();
  if (!raw) return empty;
  return LABELS[raw.toLowerCase()] ?? raw;
}
