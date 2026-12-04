/**
 * 附件：选文件 / 拖进来 / 粘贴 → 上传成控制面 blob（拿 blob_id 再随任务 / 评论 / 对话消息提交）；附件卡片点开是应用内预览（AttachmentPreview）。
 * 拖放和粘贴照 Multica use-file-drop-zone、extensions/file-upload：整个输入框都是投放区，拖着文件进来时描一圈虚线框。
 * 任务描述和评论上的附件卡片带删除（照 Multica DeleteAttachment：上传者本人或 owner / admin），只摘掉附件、不删文件本身。
 * 图片附件原位显示成缩略图（点开是看图层），其余是文件卡片；两种都带「下载」（弹另存为）。
 * 任务页 / 对话用 PreviewSequenceProvider 把一页里的附件排成一串，打开任意一个都能翻上一个 / 下一个（照 Multica PreviewSequenceProvider）。
 * 评论、描述、新建任务弹窗：粘贴 / 拖进正文的图片嵌在光标处；回形针选的、拖到正文外的文件，以及粘贴 / 拖进正文的非图片，
 * 进回形针右边的附件小条（AttachmentTray），按非嵌入附件（attachment_ids）提交。
 */
import { useAttachmentDownload } from './useAttachmentDownload';
import { Download, Paperclip, X } from 'lucide-react';
import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type ReactNode,
  type SyntheticEvent,
} from 'react';
import { useTranslation } from 'react-i18next';

import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { toast } from '@/lib/toast';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../api';
import { TeamTip } from '../components/TeamTip';
import type { CommentImageLayout } from '../comments/composerPrefs';
import type { PreviewSequence } from './AttachmentPreview';
import { rememberLocalBlob, useImageThumb } from './attachmentMedia';
import { ImageThumb } from './attachmentThumb';
import { useIssueCatalog } from './catalog';
import { isThumbnailable, previewKind, type PreviewFile } from './previewKind';
import type { TeamAttachment, TeamMember } from './types';

// 预览（看图层、pdf.js、隔离页）点开时才加载
const AttachmentPreview = lazy(() => import('./AttachmentPreview').then((m) => ({ default: m.AttachmentPreview })));

export interface UploadedBlob {
  id: string;
  filename: string;
  size_bytes: number;
  content_type: string;
  image_width?: number | null;
  image_height?: number | null;
  /** 从正文粘贴 / 拖入嵌进去的（评论草稿里用来区分「正文里的」和「附件小条里的」） */
  embedded?: boolean;
}

/**
 * 粘贴超过这么多字的纯文本变成 `pasted-text.txt` 附件（照 Multica paste-as-file PASTE_AS_FILE_THRESHOLD）。
 * 和 Multica 一样只有对话输入框这样做：描述里长段粘贴就是内容本身，评论是要给人在讨论里读的。
 */
export const PASTE_AS_FILE_THRESHOLD = 4000;
export const PASTED_TEXT_FILENAME = 'pasted-text.txt';

export function pastedTextFile(text: string): File {
  return new File([text], PASTED_TEXT_FILENAME, { type: 'text/plain' });
}

function toBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/** 逐个上传；传了 onFail 时单个失败只通知调用方、继续传后面的，已传好的照常返回；不传则第一个失败就抛 */
export async function uploadFiles(
  spaceId: string,
  files: File[],
  onFail?: (file: File, error: unknown) => void,
): Promise<UploadedBlob[]> {
  const out: UploadedBlob[] = [];
  for (const file of files) {
    try {
      const blob = await teamApi.upload<UploadedBlob>(spaceId, {
        filename: file.name,
        contentType: file.type || 'application/octet-stream',
        base64: await toBase64(file),
      });
      // 刚传的图直接拿本机文件做缩略图，不从服务端读回来
      rememberLocalBlob(blob.id, file);
      out.push(blob);
    } catch (e) {
      if (!onFail) throw e;
      onFail(file, e);
    }
  }
  return out;
}

/** 同一次粘贴 / 拖放里同一个文件可能出现两次（照 Multica dedupFiles） */
export function dedupFiles(files: ArrayLike<File>): File[] {
  const seen = new Set<string>();
  return Array.from(files).filter((f) => {
    const key = `${f.name}\0${f.size}\0${f.type}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** 照 Multica useFileDropZone：拖着文件进来时 isDragOver；编辑器自己处理过的 drop（defaultPrevented）不再重复上传 */
export function useFileDropZone(onDrop: (files: File[]) => void, enabled = true) {
  const [isDragOver, setIsDragOver] = useState(false);
  const onDropRef = useRef(onDrop);
  onDropRef.current = onDrop;
  useEffect(() => {
    if (!enabled) return;
    const clear = () => setIsDragOver(false);
    document.addEventListener('drop', clear);
    document.addEventListener('dragend', clear);
    return () => {
      document.removeEventListener('drop', clear);
      document.removeEventListener('dragend', clear);
    };
  }, [enabled]);
  const dropZoneProps = {
    onDragEnter: (e: DragEvent) => {
      e.preventDefault();
      if (enabled && e.dataTransfer.types.includes('Files')) setIsDragOver(true);
    },
    onDragOver: (e: DragEvent) => e.preventDefault(),
    onDragLeave: (e: DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node)) setIsDragOver(false);
    },
    onDrop: (e: DragEvent) => {
      const handled = e.nativeEvent.defaultPrevented;
      e.preventDefault();
      setIsDragOver(false);
      if (handled || !enabled) return;
      const files = dedupFiles(e.dataTransfer?.files ?? []);
      if (files.length) onDropRef.current(files);
    },
  };
  return { isDragOver: enabled && isDragOver, dropZoneProps };
}

/** 拖着文件悬在投放区上时的虚线框（照 Multica FileDropOverlay）；父元素要 relative */
export function FileDropOverlay() {
  return <div className="pointer-events-none absolute inset-0 z-10 rounded-[inherit] border border-dashed border-[var(--text-tertiary)] bg-[var(--surface-hover-soft)]" data-file-drop-overlay />;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 回形针：点一下选文件（照 Multica FileUploadButton），选好的交给 `onSelect`（进附件小条） */
export function FileUploadButton({ onSelect, className, iconClass }: { onSelect: (files: File[]) => void; className?: string; iconClass?: string }) {
  const { t } = useTranslation('teamIssues');
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        aria-label={t('attachment.add')}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = '';
          if (files.length) onSelect(files);
        }}
      />
      <TeamTip text={t('attachment.add')}>
        <button
          type="button"
          aria-label={t('attachment.add')}
          className={className ?? 'flex h-7 items-center gap-1 rounded-md px-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]'}
          onClick={() => input.current?.click()}
        >
          <Paperclip className={iconClass ?? 'h-3.5 w-3.5'} />
        </button>
      </TeamTip>
    </>
  );
}

/** 能嵌进正文的：图片（粘贴 / 拖进正文时原位显示）；其余文件进附件小条 */
export function isImageFile(file: File): boolean {
  return file.type.startsWith('image/');
}

/**
 * 附件小条的上传：每个文件传的期间是一个转圈的胶囊，传完交给这次 `add` 的 `onUploaded`（调用方并进自己的附件列表 / 挂到任务上；
 * 回调在开始传时就定下，传的期间草稿被发出去了，调用方能据此不再落进来），失败弹一条提示、胶囊消失。`uploading` 时调用方挡住提交。
 */
export function useTrayUploads(spaceId: string) {
  const { t } = useTranslation('teamIssues');
  const [pending, setPending] = useState<{ key: string; filename: string }[]>([]);
  const add = useCallback(
    (files: File[], onUploaded: (blobs: UploadedBlob[]) => void | Promise<void>) => {
      for (const file of files) {
        const key = `${Date.now()}-${Math.random()}`;
        setPending((cur) => [...cur, { key, filename: file.name }]);
        uploadFiles(spaceId, [file])
          .then((blobs) => onUploaded(blobs))
          .catch((e) => toast.error(t('upload.failed', { filename: file.name, reason: decodeTeamError(e).message })))
          .finally(() => setPending((cur) => cur.filter((p) => p.key !== key)));
      }
    },
    [spaceId, t],
  );
  return { pending, add, uploading: pending.length > 0 };
}

/** 附件小条上的一个附件：文件名胶囊，图片前面带小缩略图；点开预览，× 移除。没有 blob 的是还在传的 */
function TrayChip({ filename, blob, onRemove }: { filename: string; blob?: UploadedBlob; onRemove?: () => void }) {
  const { t } = useTranslation('teamIssues');
  const file: PreviewFile | null = blob ? { blob_id: blob.id, filename: blob.filename, content_type: blob.content_type, size_bytes: blob.size_bytes } : null;
  const image = Boolean(file && isThumbnailable(file));
  const { ref, thumb } = useImageThumb(blob?.id ?? '', blob?.content_type ?? '', image);
  const [open, setOpen] = useState(false);
  return (
    <span
      data-attachment-chip={filename}
      className="inline-flex h-6 max-w-[240px] items-center gap-1 rounded-full border border-[var(--chat-input-chip-border)] bg-[var(--chat-input-chip-bg)] pl-2 pr-1 text-12 text-[var(--chat-input-chip-text)]"
    >
      {!file ? (
        <Spinner size={12} aria-label={t('upload.uploadingLabel', { filename })} />
      ) : image && thumb.state !== 'failed' ? (
        <span
          ref={ref}
          className={cn('-ml-1 h-4 w-4 shrink-0 rounded-[3px] bg-[var(--surface-chip)] bg-cover bg-center', thumb.state !== 'ready' && 'animate-pulse')}
          style={{ backgroundImage: thumb.state === 'ready' ? `url("${thumb.url}")` : undefined }}
        />
      ) : (
        <Paperclip size={12} className="shrink-0 text-[var(--chat-input-chip-icon)]" />
      )}
      {file ? (
        <button type="button" className="min-w-0 truncate hover:underline" title={filename} onClick={() => setOpen(true)}>
          {filename}
        </button>
      ) : (
        <span className="min-w-0 truncate text-[var(--text-tertiary)]" title={filename}>
          {filename}
        </span>
      )}
      {onRemove && (
        <button
          type="button"
          aria-label={`${t('upload.remove')} ${filename}`}
          className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full hover:bg-[var(--surface-hover)]"
          onClick={onRemove}
        >
          <X size={11} />
        </button>
      )}
      {open && file && <AttachmentPreviewLayer file={file} onClose={() => setOpen(false)} />}
    </span>
  );
}

/** 回形针右边的附件小条：传好的（能移除）+ 正在传的；放不下就换行。都没有时不占位 */
export function AttachmentTray({
  files,
  pending,
  onRemove,
}: {
  files: UploadedBlob[];
  pending: { key: string; filename: string }[];
  onRemove?: (id: string) => void;
}) {
  if (!files.length && !pending.length) return null;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5" data-attachment-tray>
      {files.map((b) => (
        <TrayChip key={b.id} filename={b.filename} blob={b} onRemove={onRemove && (() => onRemove(b.id))} />
      ))}
      {pending.map((p) => (
        <TrayChip key={p.key} filename={p.filename} />
      ))}
    </div>
  );
}

/** 附件预览弹窗。弹窗是 portal，React 事件仍沿组件树冒泡到评论卡片（右键菜单等），在这里截住 */
export function AttachmentPreviewLayer(props: {
  file: PreviewFile;
  onClose: () => void;
  sequence?: PreviewSequence;
  portalContainer?: HTMLElement;
}) {
  const stop = (e: SyntheticEvent) => e.stopPropagation();
  return (
    <div className="contents" onClick={stop} onContextMenu={stop} onKeyDown={stop} onPointerUp={stop} onMouseDown={stop}>
      <Suspense fallback={null}>
        <AttachmentPreview {...props} />
      </Suspense>
    </div>
  );
}

/** 正文链接可以指向当前任务附件列表以外的文件。 */
export function AttachmentReferencePreview({ blobId, onClose }: { blobId: string; onClose: () => void }) {
  const { t } = useTranslation('teamIssues');
  const [file, setFile] = useState<PreviewFile | null>(null);
  const callbacks = useRef({ onClose, t });
  callbacks.current = { onClose, t };
  useEffect(() => {
    const controller = new AbortController();
    teamApi.get<PreviewFile>(`/team/v1/blobs/${encodeURIComponent(blobId)}/metadata`, controller.signal).then(
      (metadata) => { if (!controller.signal.aborted) setFile(metadata); },
      () => {
        if (controller.signal.aborted) return;
        toast.error(callbacks.current.t('attachment.previewFailed'));
        callbacks.current.onClose();
      },
    );
    return () => controller.abort();
  }, [blobId]);
  return file?.blob_id === blobId ? <AttachmentPreviewLayer file={file} onClose={onClose} /> : null;
}

/** 照 Multica DeleteAttachment：上传者本人，或团队空间 owner / admin */
export function canDeleteAttachment(a: TeamAttachment, me: TeamMember | undefined): boolean {
  if (!me) return false;
  return (a.uploader_type === 'member' && a.uploader_id === me.user_id) || me.role === 'owner' || me.role === 'admin';
}

/** 任务 / 评论附件卡片的删除：确认后 DELETE，成功回调 onDeleted（重取），失败交给 onError */
export function useAttachmentRemoval(onDeleted: () => void, onError: (message: string) => void) {
  const { t } = useTranslation('teamIssues');
  const { me } = useIssueCatalog();
  const dialog = useOptionalConfirmDialog();
  return {
    canDelete: (a: TeamAttachment) => canDeleteAttachment(a, me),
    onDelete: async (a: TeamAttachment) => {
      const ok = dialog
        ? await dialog.confirm({
            title: t('attachment.deleteTitle'),
            description: t('attachment.deleteDescription', { name: a.filename }),
            confirmText: t('action.delete'),
            confirmVariant: 'destructive',
          })
        : true;
      if (!ok) return;
      try {
        await teamApi.del(`/team/v1/attachments/${a.id}`);
        onDeleted();
      } catch (e) {
        onError(decodeTeamError(e).message);
      }
    },
  };
}

export interface SequenceFile extends PreviewFile {
  id: string;
}

const OpenAtContext = createContext<((id: string) => boolean) | null>(null);
export const useOpenPreviewItem = () => useContext(OpenAtContext);

/**
 * 一页里的附件排成一串（任务页：描述 + 每条评论；对话：每条消息）。串里能预览的附件点开后用同一个预览弹窗，可翻上一个 / 下一个，
 * 到头 / 到尾禁用不绕回。打开时冻结这一串——新评论、流式回复不断进来，翻页中的「3 / 7」不能跟着变。
 */
export function PreviewSequenceProvider({ items, children }: { items: SequenceFile[]; children: ReactNode }) {
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const [open, setOpen] = useState<{ list: SequenceFile[]; index: number } | null>(null);
  const openAt = useCallback((id: string) => {
    const list = itemsRef.current.filter((f) => previewKind(f.filename, f.content_type) !== null);
    const index = list.findIndex((f) => f.id === id || f.blob_id === id || f.external_image_url === id);
    if (index < 0) return false;
    setOpen({ list, index });
    return true;
  }, []);
  const current = open?.list[open.index];
  const sequence: PreviewSequence | undefined = open
    ? {
        index: open.index,
        total: open.list.length,
        onPrev: open.index > 0 ? () => setOpen({ ...open, index: open.index - 1 }) : undefined,
        onNext: open.index < open.list.length - 1 ? () => setOpen({ ...open, index: open.index + 1 }) : undefined,
      }
    : undefined;
  return (
    <OpenAtContext.Provider value={openAt}>
      {children}
      {current && <AttachmentPreviewLayer key={current.id} file={current} sequence={sequence} onClose={() => setOpen(null)} />}
    </OpenAtContext.Provider>
  );
}

const CARD_ICON_BUTTON = 'shrink-0 rounded p-0.5 text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]';

function AttachmentItem({
  a,
  onOpen,
  canDelete,
  onDelete,
  imageLayout,
  showImageFilename,
}: {
  a: TeamAttachment;
  onOpen: () => void;
  canDelete: boolean;
  onDelete?: (a: TeamAttachment) => void;
  imageLayout?: CommentImageLayout;
  showImageFilename: boolean;
}) {
  const { t } = useTranslation('teamIssues');
  const { downloading, download } = useAttachmentDownload(`blob:${a.blob_id}`);
  const downloadLabel = t(downloading ? 'attachment.downloading' : 'attachment.download');
  const image = isThumbnailable(a);
  const { ref, thumb } = useImageThumb(a.blob_id, a.content_type, image, { thumbnail: imageLayout === 'thumbnails' });
  const buttons = (
    <>
      <TeamTip text={downloadLabel}>
        <button type="button" disabled={downloading} aria-busy={downloading} aria-label={downloadLabel}
          className={CARD_ICON_BUTTON} onClick={() => void download(() => teamApi.saveBlob(a.blob_id, a.filename))}>
          <Download className="h-3 w-3" />
        </button>
      </TeamTip>
      {canDelete && onDelete && (
        <TeamTip text={t('attachment.delete', { name: a.filename })}>
          <button type="button" aria-label={t('attachment.delete', { name: a.filename })} className={CARD_ICON_BUTTON} onClick={() => onDelete(a)}>
            <X className="h-3 w-3" />
          </button>
        </TeamTip>
      )}
    </>
  );
  // 图片：缩略图按比例显示，下载 / 删除按钮在悬停时浮在右上角。
  if (image && thumb.state !== 'failed')
    return (
      <span className={cn('group/att relative inline-flex flex-col gap-1 text-xs',
        imageLayout === 'full' ? 'basis-full max-w-full' : 'max-w-[320px]')} data-attachment-id={a.id}>
        <ImageThumb file={a} thumb={thumb} innerRef={ref}
          variant={imageLayout === 'full' ? 'full' : imageLayout === 'thumbnails' ? 'thumbnail' : 'inline'} onOpen={onOpen} />
        {showImageFilename && <span className="truncate text-[var(--text-tertiary)]">{a.filename}</span>}
        <span className="absolute right-1 top-1 flex gap-0.5 rounded bg-[var(--surface-chip)] opacity-0 shadow-sm focus-within:opacity-100 group-hover/att:opacity-100">{buttons}</span>
      </span>
    );
  return (
    <span className="group/att flex max-w-[260px] items-center gap-0.5 rounded-md border border-[var(--border-default)] pr-1 text-xs" data-attachment-id={a.id}>
      <button type="button" className="flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1 hover:bg-[var(--surface-hover)]" onClick={onOpen} title={a.filename}>
        <Paperclip className="h-3.5 w-3.5 shrink-0" />
        <span className="min-w-0 truncate">{a.filename}</span>
        <span className="shrink-0 text-[var(--text-tertiary)]">{formatSize(a.size_bytes)}</span>
      </button>
      {buttons}
    </span>
  );
}

export function AttachmentCards({
  attachments,
  canDelete,
  onDelete,
  imageLayout,
  showImageFilename = true,
}: {
  attachments: TeamAttachment[];
  canDelete?: (a: TeamAttachment) => boolean;
  onDelete?: (a: TeamAttachment) => void;
  imageLayout?: CommentImageLayout;
  showImageFilename?: boolean;
}) {
  const openAt = useContext(OpenAtContext);
  const [preview, setPreview] = useState<PreviewFile | null>(null);
  if (!attachments.length) return null;
  return (
    <div className="mt-1.5 flex flex-wrap items-start gap-1.5">
      {attachments.map((a) => (
        <AttachmentItem key={a.id} a={a} onOpen={() => openAt?.(a.id) || setPreview(a)} canDelete={Boolean(canDelete?.(a))}
          onDelete={onDelete} imageLayout={imageLayout} showImageFilename={showImageFilename} />
      ))}
      {preview && <AttachmentPreviewLayer file={preview} onClose={() => setPreview(null)} />}
    </div>
  );
}
