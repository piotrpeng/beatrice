/**
 * awbImportLocalProject —— 把本机目录上传成全新 AWB Server 工作区。
 *
 * 侧栏「新建项目」与新会话下拉「选择其他项目文件夹」共用这条链路:选目录 →
 * 鉴权检查 → 进度 toast → testConnection → importLocalFolderAsWorkspace。
 * 上传成功后只回 imported 结果,**是否建会话 / 绑草稿由调用方决定**(侧栏建
 * session 跳会话页;新会话把草稿绑到新建工作区留在创建页)。
 */

import { createLogger } from '@/lib/logger';
import { refreshKnownAwbProjects } from '@/hooks/useKnownAwbProjects';
import { toast } from '@/lib/toast';
import { notifySkippedDirs } from '@/lib/folderSkippedDirsNotice';

const log = createLogger('awbImportLocalProject');

export interface AwbImportLocalOutcome {
  /** 上传成功后的 AWB 工作区路径(`awb://<name>`)。 */
  workingDir: string;
  workspaceName: string;
  /** 被跳过的文件数 —— 0 表示完整导入。 */
  skipped: number;
  uploaded: number;
}

export type AwbImportLocalResult =
  | { ok: true; imported: AwbImportLocalOutcome }
  | { ok: false; reason: 'canceled' | 'unconfigured' | 'error'; message?: string };

/**
 * 打开本机目录选择框并上传成 AWB 工作区。共用 i18n key 前缀 `ccAgent.sidebar.*`
 * (侧栏同款文案);toast 由本函数负责,调用方只读返回值。
 */
export async function importLocalProjectToAwb(
  t: (key: string, opts?: { defaultValue?: string; [k: string]: unknown }) => string,
  localPath?: string,
): Promise<AwbImportLocalResult> {
  const awbApi = window.electronAPI?.awb;
  if (!awbApi) {
    return {
      ok: false,
      reason: 'error',
      message: t('ccAgent.sidebar.awbBridgeUnavailable', {
        defaultValue: '客户端暂时无法连接 Kwork 服务',
      }),
    };
  }

  let snap: { configured?: boolean } | null = null;
  try {
    snap = await awbApi.get();
  } catch {
    snap = null;
  }
  if (!snap?.configured) {
    return {
      ok: false,
      reason: 'unconfigured',
      message: t('ccAgent.sidebar.awbNotConfigured', {
        defaultValue: '请先登录 Kwork',
      }),
    };
  }

  const result = localPath ? { canceled: false, path: localPath } : await window.electronAPI.showOpenDirectoryDialog();
  if (result.canceled || !result.path) {
    return { ok: false, reason: 'canceled' };
  }

  const importId = `proj-${Date.now().toString(36)}`;
  const loadingToastId = toast.info(
    t('ccAgent.sidebar.awbImporting', {
      defaultValue: '正在上传项目文件…',
    }),
    { duration: 0 },
  );
  const unsub = awbApi.onImportLocalFolderProgress?.((payload) => {
    if (payload.importId !== importId) return;
    if (payload.phase === 'packing') {
      toast.update(
        loadingToastId,
        t('ccAgent.sidebar.awbImportPacking', {
          defaultValue: '正在本地打包文件夹…',
        }),
      );
      return;
    }
    if (payload.phase === 'uploading') {
      toast.update(
        loadingToastId,
        payload.totalFiles
          ? t('ccAgent.sidebar.awbImportProgress', {
              defaultValue: '上传中 {{done}}/{{total}}…',
              done: payload.completedFiles ?? 0,
              total: payload.totalFiles,
            })
          : t('ccAgent.sidebar.awbImportUploading', {
              defaultValue: '正在上传压缩包…',
            }),
      );
      return;
    }
    if (payload.phase === 'extracting') {
      toast.update(
        loadingToastId,
        t('ccAgent.sidebar.awbImportExtracting', {
          defaultValue: '服务端解压中…',
        }),
      );
    }
  });

  try {
    const test = await awbApi.testConnection();
    if (!test.ok) {
      throw new Error(
        test.error || t('settings.awb.testFailed', { defaultValue: '连接失败' }),
      );
    }
    const imported = await awbApi.importLocalFolderAsWorkspace({
      localPath: result.path,
      importId,
    });

    toast.dismiss(loadingToastId);
    const skipped = imported.errors?.length ?? 0;
    if (skipped > 0) {
      toast.warning(
        t('ccAgent.sidebar.awbImportDonePartial', {
          defaultValue:
            '已创建项目，但有 {{skipped}} 项未导入（成功 {{uploaded}} 个文件）',
          uploaded: imported.uploaded.length,
          skipped,
        }),
      );
    } else {
      toast.success(
        t('ccAgent.sidebar.awbImportDone', {
          defaultValue: '文件已上传，项目会话已创建',
        }),
      );
    }
    notifySkippedDirs(imported.skippedDirs, t);

    // 让下拉 / 侧栏立刻能看到新工作区。
    await refreshKnownAwbProjects();

    return {
      ok: true,
      imported: {
        workingDir: imported.workingDir,
        workspaceName: imported.workspaceName,
        skipped,
        uploaded: imported.uploaded.length,
      },
    };
  } catch (err) {
    toast.dismiss(loadingToastId);
    log.warn('upload local folder as AWB workspace failed', err);
    return {
      ok: false,
      reason: 'error',
      message: err instanceof Error ? err.message : String(err),
    };
  } finally {
    unsub?.();
  }
}
