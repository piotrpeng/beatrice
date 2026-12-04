// Modified by the Kwork project.
import fs from 'node:fs';

/**
 * Windows 上部分文件系统过滤驱动（透明加密、杀毒）会让同目录 rename 报 EXDEV
 * （ERROR_NOT_SAME_DEVICE），而 tmp 与目标并不跨盘。这种情况下退回复制 + 删 tmp：
 * 数据不丢，但这一步不再原子，中途崩溃可能留下半截目标。只在 EXDEV 时生效。
 */
export function isCrossDeviceRenameError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'EXDEV';
}

export function copyReplaceFileSync(tmp: string, target: string): void {
  fs.copyFileSync(tmp, target);
  try {
    fs.rmSync(tmp, { force: true });
  } catch {
    // 临时副本删不掉（杀毒占用）不影响已经落位的目标，残留交给下一次写入清理。
  }
}

export function replaceFileSync(tmp: string, target: string): void {
  try {
    fs.renameSync(tmp, target);
  } catch (error) {
    if (!isCrossDeviceRenameError(error)) throw error;
    copyReplaceFileSync(tmp, target);
  }
}
