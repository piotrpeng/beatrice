// Modified by the Kwork project.
import { shouldShowOpenPathError } from '../../../shared/openPathResult';
import { isDangerousAttachmentName } from '../../../shared/attachmentSafety';
/**
 * useFileChipContextMenu
 * ---------------------------------------------------------------------------
 * 聊天消息里各种文件引用(正文路径 chip / 链接、用户 @file、附件、工具调用文件、
 * 生成物、本轮改动)共用的平铺右键菜单与快捷操作:
 *   - HTML:侧边栏浏览器 / 默认浏览器(Shift 点击)/ 查看源文件;
 *   - 其它文件:在侧边栏文件浏览器中打开 / 用默认应用打开(Shift 点击);
 *   - 之后:定位(本机)或取回副本后定位(远程;远程文件夹改为打包成 zip 下载)/
 *     复制文件 / 复制路径 / 复制位置。
 *
 * 远程会话(AWB / SSH)的字节在 Server 上:打开、定位、复制都先取回本机缓存副本,
 * 「复制路径」保留远端原始路径。脚本 / 安装包等危险类型不给「用默认应用打开」,
 * 走到打开入口的也由 openRemoteChatFile 改成只另存(绝不 openPath)。
 *
 * `onActivate` 统一左键 / 键盘 / 中键:普通点击走调用方的默认动作,Shift / Ctrl /
 * ⌘ / 中键另开(HTML 交系统浏览器,其它交默认应用)。`getAbsPath` 懒执行,
 * 只在用户真的选了动作时才解析路径。
 */

import { lazy, Suspense, useRef, useState, type ReactElement } from 'react';
import {
  AppWindow,
  ClipboardCopy,
  Copy,
  Download,
  FileCode,
  FolderOpen,
  FolderTree,
  Globe,
  PanelRight,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { toast } from '@/lib/toast';
import { formatFileLocation, type FileLocation } from '@/lib/fileLocation';
import { mapIpcErrorToI18nKey } from '@/utils/ipcError';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  openUrlInSidebarBrowser,
  pathToFileUrl,
} from '@/features/right-sidebar/lib/openInSidebarBrowser';
import {
  openDirInSidebarFileBrowser,
  openExternalFileInSidebarFileBrowser,
  openFileInSidebarFileBrowser,
} from '@/features/right-sidebar/lib/openInSidebarFileBrowser';
import { isRemoteFileOrigin } from '@/lib/sessionFileOrigin';
import {
  copyRemoteChatFile,
  downloadRemoteChatFolder,
  fetchChatFileWithToasts,
  openRemoteChatFile,
  revealRemoteChatFile,
} from '@/lib/remoteFileOpen';
import { toWorkdirRel } from '../../../shared/workdirPath';
import { useSidebarActionNavigation } from '@/features/right-sidebar/lib/sidebarActionNavigation';
import { useSidebarTargetSessionId } from '@/features/cc-agent/embeddedSessionNavigation';
import { useChatSessionFile } from './ChatSessionFileContext';
import { isSeparateLinkActivation, linkMenuPosition } from './linkInteraction';

// 源码预览只在用户点「查看源文件」时才加载。
const SourcePreview = lazy(() =>
  import('./TextLightbox').then((module) => ({ default: module.TextLightbox })),
);

export interface UseFileChipContextMenu {
  onContextMenu: (e: React.MouseEvent) => void;
  openAt: (x: number, y: number, trigger: HTMLElement) => void;
  onActivate: (
    event: React.MouseEvent<HTMLElement>,
    openDefault: () => void | Promise<void>,
  ) => void;
  menu: ReactElement;
}

/**
 * @param fileName          只用于判定菜单项(危险类型不给「用默认应用打开」);
 *                          真正打开时 openRemoteChatFile 还会按解析后的路径再判一次。
 * @param getAbsPath        每次选中动作时懒执行;必须返回绝对路径。
 * @param canOpenInBrowser  HTML 文件(isBrowserOpenablePath)切到浏览器那组菜单。
 * @param sidebarFileBrowserKind  文件 chip 选中文件;目录 chip 展开目录。
 * @param sidebarOpenSessionId  覆盖侧边栏浏览器的目标会话,不改变文件来源。
 * @param onViewSource      提供时「查看源文件」复用调用方的预览;否则用 TextLightbox。
 */
export function useFileChipContextMenu({
  fileName,
  getAbsPath,
  canOpenInBrowser = false,
  sidebarFileBrowserKind = 'file',
  sidebarOpenSessionId,
  onViewSource,
  location,
}: {
  fileName: string;
  getAbsPath: () => Promise<string> | string;
  canOpenInBrowser?: boolean;
  sidebarFileBrowserKind?: 'file' | 'directory';
  sidebarOpenSessionId?: string;
  onViewSource?: () => void | Promise<void>;
  /** Only supplied by resolved Markdown references; existing path-copy stays absolute. */
  location?: FileLocation;
}): UseFileChipContextMenu {
  const { t } = useTranslation();
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const [sourcePath, setSourcePath] = useState<string | null>(null);
  // 远程会话(AWB / SSH):文件字节在 Server 上,打开 / 定位 / 复制文件都先取回
  // 缓存副本;「复制路径」保留远端原始路径。聊天流外 context 是 local 默认值。
  const sessionFileCtx = useChatSessionFile();
  const remoteOrigin = isRemoteFileOrigin(sessionFileCtx.origin) ? sessionFileCtx.origin : null;
  const remoteDirectory = remoteOrigin !== null && sidebarFileBrowserKind === 'directory';
  const navigateForSidebar = useSidebarActionNavigation();
  const sidebarFileTargetSessionId = useSidebarTargetSessionId(sessionFileCtx.sessionId);
  const sidebarBrowserTargetSessionId = useSidebarTargetSessionId(
    sidebarOpenSessionId ?? sessionFileCtx.sessionId,
  );
  const copyLocation =
    location && sidebarFileBrowserKind === 'file'
      ? formatFileLocation(sessionFileCtx.workingDir, location)
      : null;

  /** 本机可读的路径:远程先取回缓存副本(失败已 toast,回 null)。 */
  async function localReadablePath(abs: string): Promise<string | null> {
    if (!remoteOrigin) return abs;
    return fetchChatFileWithToasts(remoteOrigin, sessionFileCtx.workingDir, abs);
  }

  async function handleCopyLocation(): Promise<void> {
    setMenuPos(null);
    if (!copyLocation) return;
    try {
      await navigator.clipboard.writeText(copyLocation);
      toast.success(t('chat.markdownRenderer.locationCopied'));
    } catch {
      toast.error(t('chat.media.copyFailed'));
    }
  }

  async function handleCopyFile(): Promise<void> {
    setMenuPos(null);
    const abs = await getAbsPath();
    if (remoteOrigin) {
      await copyRemoteChatFile(remoteOrigin, sessionFileCtx.workingDir, abs);
      return;
    }
    const res = await window.electronAPI.copyMediaToClipboard({ filePath: abs });
    if (res.success) toast.success(t('chat.markdownRenderer.fileCopied'));
    else toast.error(res.error ?? t('chat.media.copyFailed'));
  }

  async function handleCopyPath(): Promise<void> {
    setMenuPos(null);
    const abs = await getAbsPath();
    try {
      await navigator.clipboard.writeText(abs);
      toast.success(t('chat.markdownRenderer.pathCopied'));
    } catch {
      toast.error(t('chat.media.copyFailed'));
    }
  }

  async function handleReveal(): Promise<void> {
    setMenuPos(null);
    const abs = await getAbsPath();
    if (remoteOrigin) {
      // 远端路径本机不存在:文件夹打包下载(另存为 zip);文件下载缓存副本后在文件管理器中定位副本。
      if (remoteDirectory) await downloadRemoteChatFolder(remoteOrigin, sessionFileCtx.workingDir, abs);
      else await revealRemoteChatFile(remoteOrigin, sessionFileCtx.workingDir, abs);
      return;
    }
    const res = await window.electronAPI.showItemInFolder({ filePath: abs });
    if (!res.success) toast.error(res.error ?? t('chat.media.openFolderFailed'));
  }

  async function handleOpenInBrowser(): Promise<void> {
    setMenuPos(null);
    const filePath = await localReadablePath(await getAbsPath());
    if (!filePath) return;
    try {
      await window.electronAPI.openFileInBrowser(filePath);
    } catch (error) {
      toast.error(
        t(
          mapIpcErrorToI18nKey(error, {
            namespace: 'chat.markdownRenderer',
            fallback: 'chat.markdownRenderer.openInBrowserFailed',
          }),
        ),
      );
    }
  }

  async function handleOpenInSidebar(): Promise<void> {
    setMenuPos(null);
    if (!sidebarBrowserTargetSessionId) return;
    const filePath = await localReadablePath(await getAbsPath());
    if (!filePath) return;
    try {
      await navigateForSidebar?.();
      await openUrlInSidebarBrowser(sidebarBrowserTargetSessionId, pathToFileUrl(filePath));
    } catch {
      // store 层已 log(addTab 上限 / IPC 异常),这里只给用户反馈。
      toast.error(t('chat.markdownRenderer.openInSidebarFailed'));
    }
  }

  async function handleOpenInSidebarFileBrowser(): Promise<void> {
    setMenuPos(null);
    const sessionId = sidebarFileTargetSessionId;
    if (!sessionId) return;
    const abs = await getAbsPath();
    const rel = toWorkdirRel(sessionFileCtx.workingDir, abs);
    try {
      if (sidebarFileBrowserKind === 'directory') {
        if (!rel) {
          toast.error(t('chat.markdownRenderer.openInSidebarFileBrowserOutsideWorkdir'));
          return;
        }
        await openDirInSidebarFileBrowser(sessionId, rel);
        return;
      }
      if (rel) {
        await openFileInSidebarFileBrowser(sessionId, rel);
        return;
      }
      // workdir 外文件复用文件浏览器的外部文件拖入语义，只读预览。远程来源的
      // 绝对路径在远端机器上，先取回本机缓存副本再预览副本。
      const localPath = await localReadablePath(abs);
      if (!localPath) return;
      await openExternalFileInSidebarFileBrowser(sessionId, localPath);
    } catch {
      toast.error(t('chat.markdownRenderer.openInSidebarFileBrowserFailed'));
    }
  }

  async function handleViewSource(): Promise<void> {
    setMenuPos(null);
    if (onViewSource) await onViewSource();
    else setSourcePath(await getAbsPath());
  }

  async function handleOpenWithDefault(): Promise<void> {
    setMenuPos(null);
    const abs = await getAbsPath();
    if (remoteOrigin) {
      // 远程文件统一走 openRemoteChatFile:取回副本再打开,脚本 / 安装包只另存。
      if (remoteDirectory) await downloadRemoteChatFolder(remoteOrigin, sessionFileCtx.workingDir, abs);
      else await openRemoteChatFile(remoteOrigin, sessionFileCtx.workingDir, abs);
      return;
    }
    const res = await window.electronAPI.openPath(abs);
    if (shouldShowOpenPathError(res))
      toast.error(res.error ?? t('chat.markdownRenderer.openWithAppFailed'));
  }

  const openAt: UseFileChipContextMenu['openAt'] = (x, y, trigger) => {
    triggerRef.current = trigger;
    setMenuPos({ x, y });
  };

  const onContextMenu = (e: React.MouseEvent): void => {
    e.preventDefault();
    e.stopPropagation();
    const { x, y } = linkMenuPosition(e as React.MouseEvent<HTMLElement>);
    openAt(x, y, e.currentTarget as HTMLElement);
  };
  const onActivate: UseFileChipContextMenu['onActivate'] = (event, openDefault) => {
    event.preventDefault();
    event.stopPropagation();
    void (async () => {
      if (!isSeparateLinkActivation(event)) await openDefault();
      else if (canOpenInBrowser) await handleOpenInBrowser();
      else await handleOpenWithDefault();
    })().catch(() => toast.error(t('chat.markdownRenderer.openWithAppFailed')));
  };

  const run = (action: () => Promise<void>) => () => {
    void action().catch(() => toast.error(t('chat.markdownRenderer.openLinkFailed')));
  };
  const canLocateInSidebar = Boolean(sidebarFileTargetSessionId && sessionFileCtx.workingDir);
  const canOpenWithDefault =
    sidebarFileBrowserKind === 'file' && !(remoteOrigin && isDangerousAttachmentName(fileName));
  const hasOpenActions = canOpenInBrowser || canLocateInSidebar || canOpenWithDefault;
  const menu = (
    <>
      <DropdownMenu
        open={menuPos !== null}
        onOpenChange={(open) => {
          if (!open) setMenuPos(null);
        }}
      >
        <DropdownMenuTrigger asChild>
          <span
            aria-hidden
            data-fixed-menu-anchor
            style={{
              position: 'fixed',
              left: menuPos?.x ?? 0,
              top: menuPos?.y ?? 0,
              width: 0,
              height: 0,
              pointerEvents: 'none',
            }}
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          sideOffset={2}
          // The chip and this menu render as siblings inside a clickable ancestor
          // (e.g. AgentActionRow's row has onClick→open-file). DropdownMenuContent
          // is DOM-portaled to <body>, but React synthetic events still bubble up
          // the React *tree* — so a click on any item would bubble item → content →
          // … → the row and re-trigger its open-file onClick. Stop it here (after
          // the item's own handler has already run at the target).
          onClick={(event) => event.stopPropagation()}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (triggerRef.current?.isConnected) triggerRef.current.focus({ preventScroll: true });
          }}
        >
          {canOpenInBrowser ? (
            <>
              {sidebarBrowserTargetSessionId ? (
                <DropdownMenuItem onClick={run(handleOpenInSidebar)}>
                  <PanelRight className="mr-2 h-4 w-4" />
                  {t('chat.markdownRenderer.openInSidebarBrowser')}
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem onClick={run(handleOpenInBrowser)}>
                <Globe className="mr-2 h-4 w-4" />
                {t('chat.markdownRenderer.openInDefaultBrowser')}
                <DropdownMenuShortcut aria-hidden>
                  {t('chat.markdownRenderer.shiftClick')}
                </DropdownMenuShortcut>
              </DropdownMenuItem>
              <DropdownMenuItem onClick={run(handleViewSource)}>
                <FileCode className="mr-2 h-4 w-4" />
                {t('chat.markdownRenderer.viewSourceFile')}
              </DropdownMenuItem>
            </>
          ) : (
            <>
              {canLocateInSidebar ? (
                <DropdownMenuItem onClick={run(handleOpenInSidebarFileBrowser)}>
                  <FolderTree className="mr-2 h-4 w-4" />
                  {t('chat.markdownRenderer.openInSidebarFileBrowser')}
                </DropdownMenuItem>
              ) : null}
              {canOpenWithDefault ? (
                <DropdownMenuItem onClick={run(handleOpenWithDefault)}>
                  <AppWindow className="mr-2 h-4 w-4" />
                  {t('chat.media.openWithApp')}
                  <DropdownMenuShortcut aria-hidden>
                    {t('chat.markdownRenderer.shiftClick')}
                  </DropdownMenuShortcut>
                </DropdownMenuItem>
              ) : null}
            </>
          )}
          {hasOpenActions ? <DropdownMenuSeparator /> : null}
          <DropdownMenuItem onClick={run(handleReveal)}>
            {remoteDirectory ? (
              <Download className="mr-2 h-4 w-4" />
            ) : (
              <FolderOpen className="mr-2 h-4 w-4" />
            )}
            {remoteDirectory
              ? t('ccAgent.workdirBrowse.treeMenu.download')
              : remoteOrigin
                ? t('chat.remoteFile.revealLocalCopy')
                : t('chat.markdownRenderer.revealFile')}
          </DropdownMenuItem>
          {!canOpenInBrowser && !remoteDirectory ? (
            <DropdownMenuItem onClick={run(handleCopyFile)}>
              <Copy className="mr-2 h-4 w-4" />
              {t('chat.markdownRenderer.copyFile')}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem onClick={run(handleCopyPath)}>
            <ClipboardCopy className="mr-2 h-4 w-4" />
            {t('chat.markdownRenderer.copyFilePath')}
          </DropdownMenuItem>
          {copyLocation ? (
            <DropdownMenuItem onClick={run(handleCopyLocation)}>
              <ClipboardCopy className="mr-2 h-4 w-4" />
              {t('chat.markdownRenderer.copyLocation')}
            </DropdownMenuItem>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {sourcePath ? (
        <Suspense fallback={null}>
          <SourcePreview
            filePath={sourcePath}
            initialLine={location?.line}
            triggerRef={triggerRef}
            onClose={() => setSourcePath(null)}
          />
        </Suspense>
      ) : null}
    </>
  );

  return { onContextMenu, onActivate, openAt, menu };
}
