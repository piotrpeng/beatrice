/**
 * server-arg.ts — `--server <name>` 解析。
 *
 * 单独成模块而不是塞在 bin 里:bin 在 import 期就会 main() 起 stdio server,
 * 测试不能碰它。
 */

import { isProxyableMcpServerName } from '@cindy/maker-cc-manager';

/**
 * 名字只做格式校验,不再要求精确命中内置 8 个能力名 —— 这个壳本来就不解释
 * 内容,谁在乎它代理谁是桌面和 daemon 的事(daemon 认不认这个名字、desktop
 * 有没有对应的注册表项,决定的是真正能不能用)。格式不对时早失败好过起一个
 * 连什么都不知道要连谁的死壳。
 */
export function parseServerArg(argv: readonly string[]): string | null {
  const idx = argv.indexOf('--server');
  const value = idx >= 0 ? (argv[idx + 1] ?? '').trim() : '';
  if (!value) return null;
  return isProxyableMcpServerName(value) ? value : null;
}
