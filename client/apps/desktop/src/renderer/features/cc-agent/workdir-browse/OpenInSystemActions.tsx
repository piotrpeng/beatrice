// Modified by the Kwork project.
import { Button } from '@/components/ui/button';
import { isDangerousAttachmentName } from '../../../../shared/attachmentSafety';
import { shouldShowOpenPathError } from '../../../../shared/openPathResult';
import { Eye, ExternalLink, FolderOpen } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

export interface OpenInSystemActionsProps {
  /** Absolute filesystem path of the file to open. */
  absPath: string;
  /** Absolute filesystem path of the file's containing folder. */
  folderPath: string;
  /** Extra classes applied to the outer button row. */
  className?: string;
  systemPreview?: boolean;
}

export function OpenInSystemActions({
  absPath,
  folderPath,
  className,
  systemPreview = true,
}: OpenInSystemActionsProps) {
  const { t } = useTranslation();

  const onOpenFile = async () => {
    try {
      // 脚本 / 安装包交给系统打开就是在本机执行(远程工作区里多半是 agent 生成的),只定位不打开。
      if (isDangerousAttachmentName(absPath)) {
        const name = absPath.split(/[\\/]/).pop() || absPath;
        toast.info(t('chat.remoteFile.dangerousRevealOnly', { name }));
        await window.electronAPI.showItemInFolder({ filePath: absPath });
        return;
      }
      const r = await window.electronAPI.openPath(absPath);
      if (shouldShowOpenPathError(r)) toast.error(r.error || t('ccAgent.common.openFailed'));
    } catch (err) {
      toast.error(
        t('ccAgent.common.openFailedWith', {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  };

  const onOpenFolder = async () => {
    try {
      const r = await window.electronAPI.openPath(folderPath);
      if (shouldShowOpenPathError(r)) toast.error(r.error || t('ccAgent.common.openFolderFailed'));
    } catch (err) {
      toast.error(
        t('ccAgent.common.openFolderFailedWith', {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  };

  return (
    <div className={cn('flex flex-wrap items-center justify-center gap-2', className)}>
      {systemPreview && !isDangerousAttachmentName(absPath) && typeof window.electronAPI.openSystemPreview === 'function' &&
        ['darwin', 'win32'].includes(window.electronAPI.platform) && (
        <Button variant="secondary" size="md" compact type="button" onClick={async () => {
          if (!(await window.electronAPI.openSystemPreview(absPath).catch(() => false))) toast.error(t('ccAgent.common.openFailed'));
        }}>
          <Eye size={14} />{t('ccAgent.workdirBrowse.systemPreview')}
        </Button>
      )}
      <Button variant="cta" size="md" compact type="button" onClick={onOpenFile}>
        <ExternalLink size={14} />
        {t('ccAgent.workdirBrowse.unrenderable.openInSystem')}
      </Button>
      <button
        type="button"
        onClick={onOpenFolder}
        className={cn(
          'flex h-8 items-center justify-center gap-1.5 rounded-lg px-3.5 text-13 font-medium',
          'bg-[var(--settings-menu-bg-hover)] text-foreground hover:bg-[var(--surface-hover)]',
          'border border-[var(--cmd-palette-border)]',
        )}
      >
        <FolderOpen size={14} />
        {t('ccAgent.workdirBrowse.unrenderable.revealFolder')}
      </button>
    </div>
  );
}
