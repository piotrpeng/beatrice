/**
 * 上传编号生成。
 *
 * 两种来源，语义不同：
 *  - **例行自动上报**（`deriveDailyUploadCode` / `dailyUploadSeed`）：`(设备, 日期)` 的
 *    确定性哈希。同一天无论重试几次都落进服务端同一份文件，不会把一天的日志摊成十几份。
 *  - **手动 / 崩溃上报**（`generateUploadCode`）：随机编号。这类上报是用户报障时才发生的，
 *    编号要能口述，且不该反过来暴露设备与日期的可推导关系。
 *
 * 字符集去掉 0/1/I/L/O/U（字形或读音冲突），8 位分成 `XXXX-XXXX` 两组。
 */
// Modified by the Kwork project.

import {
  formatUploadCode,
  UPLOAD_CODE_ALPHABET,
  UPLOAD_CODE_LENGTH,
} from '../../shared/logUpload';

/** 注入随机字节，便于单测给定序列。 */
export type RandomBytes = (size: number) => Uint8Array;

/** 注入摘要算法（`sha256` 即可），便于单测脱离 node:crypto。 */
export type Digest = (input: string) => Uint8Array;

export function generateUploadCode(randomBytes: RandomBytes): string {
  const alphabet = UPLOAD_CODE_ALPHABET;
  // 最大可用值:落在 [limit, 256) 的字节丢弃,保证均匀。
  const limit = Math.floor(256 / alphabet.length) * alphabet.length;
  const chars: string[] = [];
  while (chars.length < UPLOAD_CODE_LENGTH) {
    // 一次多取一些,减少系统调用。字符集 30 个字符 ⇒ limit = 240,落在 [240, 256) 的
    // 16 个字节被丢弃,丢弃率 16/256 = 6.25%;取 2× 长度一轮基本够。
    const bytes = randomBytes(UPLOAD_CODE_LENGTH * 2);
    for (const byte of bytes) {
      if (byte >= limit) continue;
      chars.push(alphabet[byte % alphabet.length]);
      if (chars.length >= UPLOAD_CODE_LENGTH) break;
    }
  }
  return formatUploadCode(chars.join(''));
}

/**
 * 例行上报的编号种子。把设备与本地日期绑在一起：换日即换编号，同一天恒定。
 *
 * 用**本地**日期（与日志文件名的 `dateKeyLocal` 同口径），否则跨时区/跨零点时编号与
 * 文件落在不同的日子上，服务端目录里会出现「编号说 15 号、文件名说 14 号」的错位。
 */
export function dailyUploadSeed(deviceId: string, dateKey: string): string {
  return `kwork-log-upload|${deviceId}|${dateKey}`;
}

/**
 * 由种子推出确定性编号。
 *
 * 这里**故意**用取模而不是 rejection sampling：要的是「同一输入必得同一编号」，
 * 均匀性无关紧要（编号是给「一台设备一天」做稳定标识，没有可枚举的对抗面）。
 * 随机编号那条路径才需要消除取模偏置。
 */
export function deriveDailyUploadCode(seed: string, digest: Digest): string {
  const alphabet = UPLOAD_CODE_ALPHABET;
  const chars: string[] = [];
  for (const byte of digest(seed)) {
    chars.push(alphabet[byte % alphabet.length]);
    if (chars.length >= UPLOAD_CODE_LENGTH) break;
  }
  if (chars.length < UPLOAD_CODE_LENGTH) {
    throw new Error('digest too short to derive an upload code');
  }
  return formatUploadCode(chars.join(''));
}
