/**
 * 把目录窗口口径原样告诉节点上的 claude 二进制。
 *
 * 节点跑的是官方发行版 CLI: 它只认自家模型表, 不读 XDT_MAKER_MODEL_CONTEXT_WINDOWS
 * (那是 maker-core 侧的约定, 官方 CLI 与 cc-mgr 都不消费)。目录外模型(grok / 折扣
 * GPT 等)会落进官方的 unknown-model 强制档 —— CLI 按自己假设的小窗口做 auto-compact,
 * 用户侧表现为"圆环才两成就压缩"。官方给了两条口子, 按窗口分流:
 *   - ≥1M → `[1m]` wire 后缀(与 Server runtime_claude._sdk_model_string 一致);
 *   - 其余已知窗口 → CLAUDE_CODE_MAX_CONTEXT_TOKENS。
 * 窗口未知时两者都不给, 保持 CLI 原有判定 —— 与 translator / AutoCompactController
 * 同样的"不估算"原则。
 *
 * 独立模块而非并进 awb-cc.ts: 后者经 logger 依赖 electron, 单测跑不起来。
 */
export function resolveDaemonModelWindow(
  model: string,
  windows: Record<string, number>,
): { model: string; maxContextTokens?: number } {
  const trimmed = model.trim();
  if (!trimmed) return { model: '' };
  const bare = trimmed.endsWith('[1m]') ? trimmed.slice(0, -'[1m]'.length) : trimmed;
  const window = windows[bare] ?? windows[trimmed];
  if (typeof window !== 'number' || !Number.isFinite(window) || window <= 0) {
    return { model: trimmed };
  }
  if (window >= 1_000_000) return { model: `${bare}[1m]` };
  return { model: bare, maxContextTokens: Math.floor(window) };
}
