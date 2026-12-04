/**
 * 文件取回进度的统一出口:关联 id 与 ~10Hz 节流只在这里实现一份。
 * 换阶段、回退(重新开始)与最后一包不节流,直接发出。
 */
// Modified by the Kwork project.
export type FileTransferPhase = 'upload' | 'download';

/** renderer 传来的关联 id 原样回带前先限长,非法值当没传。 */
export function fileTransferRequestId(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 64 ? value : undefined;
}

export function createFileTransferProgressReporter(
  identity: { workdir: string; relPath: string; requestId?: unknown },
  publish: (event: {
    workdir: string;
    relPath: string;
    requestId?: string;
    received: number;
    total: number;
    phase: FileTransferPhase;
  }) => void,
) {
  const requestId = fileTransferRequestId(identity.requestId);
  let last: { time: number; received: number; phase: FileTransferPhase } | undefined;
  return (received: number, total: number, phase: FileTransferPhase = 'download') => {
    const now = Date.now();
    if (
      last &&
      last.phase === phase &&
      received >= last.received &&
      now - last.time < 100 &&
      (total <= 0 || received < total)
    )
      return;
    last = { time: now, received, phase };
    publish({ workdir: identity.workdir, relPath: identity.relPath, requestId, received, total, phase });
  };
}
