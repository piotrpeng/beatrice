/**
 * readFile 的「这是二进制」合同信号。
 * 本地 / SSH file-service 抛 BINARY_FILE;AWB Server fs_read 抛 fs_binary。
 * 渲染层只认 BINARY_FILE,所以 IPC 边界必须先归一。
 */
export function isBinaryFileReadError(error: unknown): boolean {
  const code =
    error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : '';
  return code === 'BINARY_FILE' || code === 'fs_binary';
}

/**
 * AWB Server fs_read 超过整读上限（2 MiB）抛 fs_too_large。IPC 边界把它转成
 * OVERSIZE + stat，渲染层就走和 SSH / 设备一样的「取回到本机缓存再预览」。
 */
export function isFileTooLargeReadError(error: unknown): boolean {
  return (
    !!error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'fs_too_large'
  );
}
