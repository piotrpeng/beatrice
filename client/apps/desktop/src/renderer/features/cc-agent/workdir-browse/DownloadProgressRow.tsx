import { Download } from 'lucide-react';

import type { WorkdirDownloadProgress } from './hooks/useWorkdirDownload';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function DownloadProgressRow({ progress }: { progress: WorkdirDownloadProgress | null }) {
  if (!progress) return null;
  const percent =
    progress.totalBytes > 0
      ? Math.min(100, Math.round((progress.completedBytes / progress.totalBytes) * 100))
      : progress.totalFiles > 0
        ? Math.min(100, Math.round((progress.completedFiles / progress.totalFiles) * 100))
        : 0;
  const detail =
    progress.phase === 'preparing'
      ? 'Preparing download...'
      : progress.phase === 'packing'
        ? 'Creating ZIP...'
        : `${progress.completedFiles}/${progress.totalFiles} · ${formatBytes(progress.completedBytes)}/${formatBytes(progress.totalBytes)}`;
  return (
    <div
      className="shrink-0 border-b border-[var(--border-default)] px-3 py-1.5"
      role="status"
      aria-live="polite"
    >
      <div className="flex min-w-0 items-center gap-2 text-11 text-[var(--text-tertiary)]">
        <Download size={12} className="shrink-0" aria-hidden="true" />
        <span className="shrink-0">{detail}</span>
        {progress.currentPath ? (
          <span className="min-w-0 truncate" title={progress.currentPath}>
            {progress.currentPath}
          </span>
        ) : null}
      </div>
      <div className="mt-1 h-1 overflow-hidden rounded-full bg-[var(--surface-elevated)]">
        <div
          className="h-full rounded-full bg-sidebar-action-icon transition-[width]"
          style={{ width: `${percent}%` }}
        />
      </div>
    </div>
  );
}
