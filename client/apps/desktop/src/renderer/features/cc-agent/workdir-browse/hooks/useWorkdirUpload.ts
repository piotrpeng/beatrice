import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { dbToMakerAgentKind } from '@/../shared/agentKindConversion';
import { SSH_WORKDIR_SCHEME } from '@/../shared/awbProfile';
import { fileBrowserApiFor } from '@/lib/fileBrowserTransport';
import { createLogger } from '@/lib/logger';
import * as sessionService from '@/lib/sessionService';
import { toast } from '@/lib/toast';

import { basename, formatBytes } from '../lib/fileMeta';

import type { UseFileTreeReturn } from './useFileTree';

const log = createLogger('cc-agent.workdir-browse.upload');

export interface WorkdirUploadProgress {
  uploadId: string;
  phase: 'preparing' | 'packing' | 'uploading' | 'extracting';
  totalFiles: number;
  totalBytes: number;
  completedFiles: number;
  completedBytes: number;
  currentPath: string | null;
  errors: Array<{ localPath: string; message: string }>;
}

interface UseWorkdirUploadOptions {
  workdir: string;
  /** 会话 id —— `ssh://` 工作区据此问 Server「这条会话的引擎允不允许上传」。 */
  sessionId?: string | null;
  remoteHostId?: string | null;
  deviceId?: string | null;
  tree: Pick<UseFileTreeReturn, 'refresh' | 'expandToPath'>;
  onSelectFile?: (relPath: string) => void | Promise<void>;
}

/** "a.zip (1.2 GB)、b.iso (3.4 GB) 等 5 个文件" — cap the list so the toast stays readable. */
function describeOversized(items: Array<{ localPath: string; size: number }>): string {
  const shown = items
    .slice(0, 3)
    .map((o) => `${basename(o.localPath)} (${formatBytes(o.size)})`)
    .join('、');
  return items.length > 3 ? `${shown} 等 ${items.length} 个文件` : shown;
}

function createUploadId(): string {
  return globalThis.crypto?.randomUUID?.() ??
    `upload_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/** Shared local-picker → workdir upload flow used by both file-browser surfaces. */
export function useWorkdirUpload({
  workdir,
  sessionId = null,
  remoteHostId = null,
  deviceId = null,
  tree,
  onSelectFile,
}: UseWorkdirUploadOptions) {
  const { t } = useTranslation();
  const [progress, setProgress] = useState<WorkdirUploadProgress | null>(null);
  // SSH 项目往的是别人的机器,平台管理员没打开开关就当没有写入这回事——入口
  // 直接不给,而不是让用户点了才吃一个报错。AWB / 本机工作区一律可写。
  //
  // 这个开关管的不只是上传:新建文件/文件夹、改名、删除也都落在「往别人的
  // 机器上增删搬」这一档,和 Server 侧 `_require_ssh_upload` 拦的是同一类操作,
  // 所以四处菜单项共用这一个值。改既有文件的内容(编辑器保存)不在此列,
  // Server 对 `ssh_fs_write` 也不挂闸。
  const [canWriteRemote, setCanWriteRemote] = useState(!workdir.startsWith(SSH_WORKDIR_SCHEME));
  const activeUploadIdRef = useRef<string | null>(null);
  const isUploading = progress !== null;

  useEffect(() => {
    if (!workdir.startsWith(SSH_WORKDIR_SCHEME)) {
      setCanWriteRemote(true);
      return;
    }
    let live = true;
    setCanWriteRemote(false);
    void (async () => {
      try {
        const awb = window.electronAPI.awb;
        if (!awb || !sessionId) return;
        // 能力包按引擎问:这条会话跑 Codex 就问 Codex 的,不能一律拿 Claude 的
        // 能力包替它作答。会话行是引擎的唯一真源(agent_kind)。
        const session = await sessionService.get(sessionId);
        const { result } = await awb.rpc('agent_capabilities', {
          agent: dbToMakerAgentKind(session?.agentKind),
        });
        const enabled = (result as { ssh_upload_enabled?: unknown } | null)?.ssh_upload_enabled;
        if (live) setCanWriteRemote(enabled === true);
      } catch (error) {
        // 问不到就当没开:多藏一个菜单项,好过点下去报错。
        log.warn('ssh write capability lookup failed', { error: String(error) });
      }
    })();
    return () => {
      live = false;
    };
  }, [sessionId, workdir]);

  useEffect(() => window.electronAPI.fileBrowser.onUploadProgress((event) => {
    if (event.uploadId !== activeUploadIdRef.current || event.workdir !== workdir) return;
    setProgress(event);
  }), [workdir]);

  const reportFailure = useCallback(
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      toast.error(
        t('ccAgent.workdirBrowse.uploadFailed', {
          defaultValue: 'Upload failed: {{message}}',
          message,
        }),
      );
    },
    [t],
  );

  const finishUpload = useCallback(
    async (res: Awaited<ReturnType<typeof window.electronAPI.fileBrowser.uploadLocal>>) => {
      if (!res.ok) {
        if (res.code === 'FS_TOO_LARGE') {
          // Nothing was uploaded — name the offenders so the user knows what to
          // remove, and don't refresh (the tree is untouched).
          const oversized = res.oversized ?? [];
          const limitBytes = res.limit ?? 0;
          const limitText = formatBytes(limitBytes);
          const packedBytes = typeof res.packedBytes === 'number' ? res.packedBytes : 0;
          const packedText = formatBytes(packedBytes);
          const overText = formatBytes(Math.max(0, packedBytes - limitBytes));
          toast.error(
            oversized.length > 0
              ? t('ccAgent.workdirBrowse.uploadTooLarge', {
                  defaultValue: '文件超过上限 {{limit}}，已取消上传：{{files}}',
                  limit: limitText,
                  files: describeOversized(oversized),
                })
              : t('ccAgent.workdirBrowse.uploadFolderTooLarge', {
                  defaultValue:
                    '文件夹整体 {{packed}}，超过上限 {{limit}}（超出 {{over}}），已取消上传',
                  limit: limitText,
                  packed: packedText,
                  over: overText,
                }),
          );
          return;
        }
        reportFailure(res.message);
        // Still refresh — partial mkdir / failed extract may have left markers.
        await tree.refresh().catch(() => undefined);
        return;
      }
      const uploadedCount = res.uploaded?.length ?? 0;
      const errorCount = res.errors?.length ?? 0;
      const emptyFolderOnly =
        uploadedCount > 0 &&
        (res.uploaded ?? []).every((item) => !item.size || item.size === 0);
      if (uploadedCount > 0) {
        toast.success(
          emptyFolderOnly
            ? t('ccAgent.workdirBrowse.uploadEmptyFolderOk', {
                defaultValue: 'Uploaded empty folder',
                count: uploadedCount,
              })
            : t('ccAgent.workdirBrowse.uploadOk', {
                defaultValue: 'Uploaded {{count}} file(s)',
                count: uploadedCount,
              }),
        );
      } else if (errorCount === 0) {
        toast.warning(
          t('ccAgent.workdirBrowse.uploadEmpty', {
            defaultValue: 'Nothing was uploaded',
          }),
        );
      }
      if (errorCount > 0) {
        const firstErr = res.errors?.[0];
        toast.warning(
          t('ccAgent.workdirBrowse.uploadPartial', {
            defaultValue:
              firstErr?.message
                ? `${errorCount} note(s): ${firstErr.message}`
                : '{{count}} file(s) failed',
            count: errorCount,
            message: firstErr?.message ?? '',
          }),
        );
      }
      await tree.refresh();
      const first = res.uploaded?.[0]?.relPath;
      if (!first) return;
      await tree.expandToPath(first);
      if (!first.includes('/') || first.split('/').length <= 2) {
        await onSelectFile?.(first);
      }
    },
    [onSelectFile, reportFailure, t, tree],
  );

  const runUpload = useCallback(async (parentRel: string, localPaths: string[]) => {
    if (activeUploadIdRef.current || localPaths.length === 0) return;
    const uploadId = createUploadId();
    activeUploadIdRef.current = uploadId;
    setProgress({
      uploadId,
      phase: 'preparing',
      totalFiles: 0,
      totalBytes: 0,
      completedFiles: 0,
      completedBytes: 0,
      currentPath: null,
      errors: [],
    });
    try {
      await finishUpload(await fileBrowserApiFor(deviceId).uploadLocal({
        uploadId,
        workdir,
        remoteHostId,
        destDir: parentRel,
        localPaths,
      }));
    } catch (error) {
      log.warn('upload failed', { error: String(error) });
      reportFailure(error);
    } finally {
      if (activeUploadIdRef.current === uploadId) activeUploadIdRef.current = null;
      setProgress((current) => current?.uploadId === uploadId ? null : current);
    }
  }, [deviceId, finishUpload, remoteHostId, reportFailure, workdir]);

  const uploadFiles = useCallback(async (parentRel: string) => {
    if (activeUploadIdRef.current) return;
    const picked = await window.electronAPI.dialog.showOpenFile({ multiSelections: true });
    if (!picked?.success || activeUploadIdRef.current) return;
    const localPaths = Array.isArray(picked.paths) && picked.paths.length > 0
      ? picked.paths
      : picked.path ? [picked.path] : [];
    await runUpload(parentRel, localPaths);
  }, [runUpload]);

  const uploadFolder = useCallback(async (parentRel: string) => {
    if (activeUploadIdRef.current) return;
    const picked = await window.electronAPI.dialog.showOpenDirectory({});
    if (!picked?.success || !picked.path || activeUploadIdRef.current) return;
    await runUpload(parentRel, [picked.path]);
  }, [runUpload]);

  /**
   * 直接按本机绝对路径上传(拖拽落点用,不走文件选择 dialog)。
   * 文件 / 文件夹都接受,单个或多个皆可;文件夹递归、AWB 走 zip 管线。
   */
  const uploadPaths = useCallback(
    async (parentRel: string, localPaths: string[]) => {
      const paths = Array.isArray(localPaths) ? localPaths.filter(Boolean) : [];
      if (activeUploadIdRef.current || paths.length === 0) return;
      await runUpload(parentRel, paths);
    },
    [runUpload],
  );

  return { uploadFiles, uploadFolder, uploadPaths, progress, isUploading, canWriteRemote };
}
