import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { fileBrowserApiFor } from '@/lib/fileBrowserTransport';
import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';

const log = createLogger('cc-agent.workdir-browse.download');

export interface WorkdirDownloadProgress {
  downloadId: string;
  phase: 'preparing' | 'downloading' | 'packing';
  totalFiles: number;
  totalBytes: number;
  completedFiles: number;
  completedBytes: number;
  currentPath: string | null;
}

function createDownloadId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `download_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
  );
}

export function useWorkdirDownload(options: {
  workdir: string;
  remoteHostId?: string | null;
  deviceId?: string | null;
}) {
  const { workdir, remoteHostId = null, deviceId = null } = options;
  const { t } = useTranslation();
  const [progress, setProgress] = useState<WorkdirDownloadProgress | null>(null);
  const activeId = useRef<string | null>(null);

  useEffect(
    () =>
      window.electronAPI.fileBrowser.onDownloadProgress((event) => {
        if (event.downloadId !== activeId.current || event.workdir !== workdir) return;
        setProgress(event);
      }),
    [workdir],
  );

  const download = useCallback(
    async (relPath: string) => {
      if (activeId.current) return;
      const downloadId = createDownloadId();
      activeId.current = downloadId;
      setProgress({
        downloadId,
        phase: 'preparing',
        totalFiles: 0,
        totalBytes: 0,
        completedFiles: 0,
        completedBytes: 0,
        currentPath: null,
      });
      try {
        const result = await fileBrowserApiFor(deviceId).download({
          downloadId,
          workdir,
          relPath,
          remoteHostId,
          deviceId,
        });
        if (!result.ok) {
          toast.error(
            t('ccAgent.workdirBrowse.downloadFailed', {
              defaultValue: 'Download failed: {{message}}',
              message: result.message,
            }),
          );
        } else if (!result.canceled) {
          toast.success(
            t('ccAgent.workdirBrowse.downloadOk', {
              defaultValue: 'Downloaded {{count}} file(s)',
              count: result.files ?? 0,
            }),
          );
        }
      } catch (error) {
        log.warn('download failed', { error: String(error) });
        toast.error(
          t('ccAgent.workdirBrowse.downloadFailed', {
            defaultValue: 'Download failed: {{message}}',
            message: error instanceof Error ? error.message : String(error),
          }),
        );
      } finally {
        if (activeId.current === downloadId) activeId.current = null;
        setProgress((current) => (current?.downloadId === downloadId ? null : current));
      }
    },
    [deviceId, remoteHostId, t, workdir],
  );

  return { download, progress, isDownloading: progress !== null };
}
