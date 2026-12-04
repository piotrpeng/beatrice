/** Explicit model or gateway context-window errors shared by both agents and desktop diagnostics. */
// Modified by the Kwork project.
export const CONTEXT_OVERFLOW_REASON = 'context-overflow';

/**
 * Pattern 与 desktop `providerErrors.ts` 的 `CONTEXT_TOO_LONG_RE` 同源，另补两条：
 *  - `(input|request|message).{0,20}exceed.{0,40}context`：litellm/Azure 的
 *    "Your input exceeds the context window of this model"（exceed 在 context **前**，
 *    原正则只覆盖 exceed 在后的语序）。
 *  - `context_length_exceeded` 的字面错误码在 message 未附带错误码 JSON 时可能缺席，
 *    上一条语序补齐正是为此。
 * 大小写不敏感。判定对象是 redact 后的 API 错误 envelope 文本，不是工具输出，
 * 误伤面与既有 overload / network pattern 同级。
 */
const CONTEXT_OVERFLOW_RE =
  /prompt is too long|maximum (context|prompt) length|context.{0,20}(length|window).{0,40}(exceed|too)|(input|request|message).{0,20}exceeds?.{0,40}context.{0,20}(length|window)|context_length_exceeded/i;

/** 是否是上下文超限类错误。命中 = 不可原样重试，恢复动作是压缩上下文或新开会话。 */
export function isContextOverflowErrorMessage(message: string): boolean {
  return CONTEXT_OVERFLOW_RE.test(message);
}
