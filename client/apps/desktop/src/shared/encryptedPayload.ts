/**
 * 这段文本是不是 OpenAI 下发的加密负载（Fernet 形态：`gAAAAA` 开头的 base64url，中间无空白）。
 *
 * 多 Agent 的 spawn 任务说明在 rollout 里就是这种密文，本地解不开，不能当正文展示。
 * ponytail: 只认 `gAAAAA` 前缀；其他格式的密文仍会被当正文显示，遇到再扩。
 */
const FERNET_PREFIX = 'gAAAAA';
const MIN_LENGTH = 40;
const BASE64URL = /^[A-Za-z0-9_=-]+$/;

export function isEncryptedPayload(value: string): boolean {
  const text = value.trim();
  return text.length >= MIN_LENGTH && text.startsWith(FERNET_PREFIX) && BASE64URL.test(text);
}
