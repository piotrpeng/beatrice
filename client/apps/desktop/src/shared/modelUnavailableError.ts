/**
 * `model-unavailable` —— 「模型在目录里有、但网关供不出来」这类**确定性失败**的稳定 reason。
 *
 * New API 系网关对「模型没挂在任何渠道上」回 **503 + 固定文案**
 * （`No available channel for model <id> under group <g> (distributor)`），而不是 404。
 * 这与真实上游抖动（同样 503）在文本上只差几个字，于是 SDK 的 10 次重试与桌面的
 * `isNetworkishErrorMessage`（`\b50[234]\b`）都把它当「网络抖动、可自愈」：SDK 退避重试
 * 一整轮，落地后自动续跑再接过去重试，而**按设计红条被压住** —— 用户看到的是
 * 「一直转圈、零提示」，且历史里一条错误行都没有。
 *
 * 注入本 reason 让四处消费方按确定性失败处理：自动续跑判据（结构化 reason 非空即不接管）、
 * 红条文案、持久化错误卡、（reducer 里的 errorReason）。
 *
 * 判据与服务端 `awb_common/engine/model_connection_test.py` 的 `_classify_http_error`
 * 逐字对齐（同一份网关文案），两边漂移会让「测试连接」说模型可用、会话里却永远失败。
 */

export const MODEL_UNAVAILABLE_REASON = 'model-unavailable';

const MODEL_UNAVAILABLE_RE = /no available channel for model|model_not_found/i;
const MODEL_UNAVAILABLE_MODEL_RE = /no available channel for model\s+([^\s,;)]+)/i;

export function isModelUnavailableErrorMessage(message: string | null | undefined): boolean {
  return typeof message === 'string' && MODEL_UNAVAILABLE_RE.test(message);
}

/**
 * 从终端错误原文里取模型 id（`… for model <id> under group …`）。
 * 拿不到返回 null —— 文案不带模型名时（如裸 `model_not_found`）由调用方退回无模型名的说法。
 */
export function extractModelUnavailableModelId(message: string | null | undefined): string | null {
  if (typeof message !== 'string') return null;
  const matched = MODEL_UNAVAILABLE_MODEL_RE.exec(message);
  return matched ? matched[1] : null;
}

/**
 * 是否该给这条 terminal error 注入 `MODEL_UNAVAILABLE_REASON`。
 *
 * - 只对 **AWB-backed** 会话注入（`awb://` 工作区与 `ssh://` 项目都算，判据由调用方
 *   用 `isAwbBackedSession` 给出）：本机会话的同类失败走既有 auth / 网络分支，不在本次
 *   范围内；按 `remoteHostId === 'awb'` 判会把 SSH 项目整类漏掉。
 * - 已有 reason 时不覆盖：结构化信号优先于文案（与 `isInterruptedTurnError` 同口径）。
 */
export function resolveModelUnavailableReason(input: {
  message: unknown;
  existingReason: unknown;
  awbBacked: boolean;
}): typeof MODEL_UNAVAILABLE_REASON | null {
  if (!input.awbBacked) return null;
  if (typeof input.existingReason === 'string' && input.existingReason.trim().length > 0) {
    return null;
  }
  return isModelUnavailableErrorMessage(typeof input.message === 'string' ? input.message : '')
    ? MODEL_UNAVAILABLE_REASON
    : null;
}
