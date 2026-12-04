/**
 * 附件引用（`attachment://<blob_id>`）的显示：正文里的附件图片，读到之前 / 读不到时显示名字，点开应用内看图层。
 * 编辑器（richNodes）和只读渲染（issues/mentions）共用，不依赖 Tiptap。
 */
import { useAttachmentDownload } from '../issues/useAttachmentDownload';
import { autoUpdate, flip, hide, offset, shift, useFloating } from '@floating-ui/react-dom';
import { Download, ImageIcon, Link2, Maximize2, Trash2 } from 'lucide-react';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../api';
import { loadBlob } from '../blobCache';
import { AttachmentPreviewLayer, useOpenPreviewItem } from '../issues/attachments';
import { thumbnailBlob, useImageVisibility } from '../issues/attachmentMedia';
import { bodyImageFile, externalImageUrl, imageDimensions, type ImageDimensions } from '../issues/markdownMedia';
import type { TeamAttachment } from '../issues/types';
import { TeamTip } from '../components/TeamTip';

const ATTACHMENT_SRC = /^attachment:\/\/([0-9A-Za-z_-]+)$/;

export const attachmentRef = (blobId: string) => `attachment://${blobId}`;
export const attachmentIdOf = (src: string | null | undefined): string | null => ATTACHMENT_SRC.exec(src ?? '')?.[1] ?? null;

// 字节缓存只存 Blob（见 ../blobCache）；object URL 由组件在 effect 里创建 / 回收。
const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
};

function imageType(name: string): string | undefined {
  return IMAGE_TYPES[name.split('.').pop()?.toLowerCase() ?? ''];
}

export function blobImageUrl(blobId: string, name: string): Promise<string> {
  return loadBlob(blobId, imageType(name)).then((blob) => URL.createObjectURL(blob));
}

/** 附件图片的可显示地址；还在读是 null，读不到是 'failed' */
export function useBlobImage(blobId: string | null, name: string, thumbnail = false): string | 'failed' | null {
  const [url, setUrl] = useState<string | 'failed' | null>(null);
  useEffect(() => {
    if (!blobId) return;
    const controller = new AbortController();
    let alive = true;
    let objectUrl: string | null = null;
    setUrl(null);
    const original = () => loadBlob(blobId, imageType(name));
    const request = thumbnail ? thumbnailBlob(blobId, controller.signal).catch((error) => {
      const { status, code } = decodeTeamError(error);
      if (alive && (status === 0 || status >= 500 || code === 'team_thumbnail_unavailable')) return original();
      throw error;
    }) : original();
    request.then(
      (blob) => {
        if (!alive) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      },
      () => alive && setUrl('failed'),
    );
    return () => {
      alive = false;
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [blobId, name, thumbnail]);
  return url;
}

const TOOL_BTN = 'flex h-6 w-6 items-center justify-center rounded text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]';
const TOOLBAR_MIDDLEWARE = [
  offset(4),
  flip({ altBoundary: true, padding: 4, crossAxis: false, flipAlignment: false }),
  shift({ altBoundary: true, padding: 4, crossAxis: true }),
  hide(),
];
const KnownImages = createContext<ReadonlyMap<string, ImageDimensions> | null>(null);

export function AttachmentImageSizes({ attachments, children }: { attachments: readonly TeamAttachment[]; children: ReactNode }) {
  const known = useMemo(() => {
    const sizes = new Map<string, ImageDimensions>();
    for (const attachment of attachments) {
      const dimensions = imageDimensions(attachment.image_width, attachment.image_height);
      if (dimensions) sizes.set(attachment.blob_id, dimensions);
    }
    return sizes;
  }, [attachments]);
  return <KnownImages.Provider value={known}>{children}</KnownImages.Provider>;
}

/** 把已显示的图片画到画布上，以 PNG 写进剪贴板（剪贴板只收 PNG） */
async function imageAsPng(img: HTMLImageElement): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  canvas.getContext('2d')?.drawImage(img, 0, 0);
  const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!png) throw new Error('toBlob');
  return png;
}

async function originalPng(blobId: string, name: string): Promise<Blob> {
  const url = await blobImageUrl(blobId, name);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return await imageAsPng(image);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * 正文里的附件图片：读到之前显示名字，读不到也显示名字；点开应用内看图层。
 * 鼠标放上去出一排工具（照 Multica editor/attachment 的 image-toolbar）：查看、下载、复制链接、复制图片，`onDelete` 给了（编辑器里）再加删除。
 * 复制链接：附件图片复制的是 `![名字](attachment://<blob_id>)`（文件在对象存储里要登录才能取，没有公开地址；粘贴进别的描述 / 评论就是同一张图）。
 */
export function AttachmentImage({ src, alt, selected, onDelete, dimensions, compact = false }: {
  src: string; alt: string; selected?: boolean; onDelete?: () => void; dimensions?: ImageDimensions | null; compact?: boolean;
}) {
  const { t } = useTranslation('teamIssues');
  const blobId = attachmentIdOf(src);
  const known = useContext(KnownImages);
  const intrinsic = (blobId ? known?.get(blobId) : undefined) ?? dimensions;
  const remote = blobId ? null : externalImageUrl(src);
  const { ref: observe, visible } = useImageVisibility(Boolean(selected));
  const loaded = useBlobImage(visible ? blobId : null, alt, compact);
  const openAt = useOpenPreviewItem();
  const [open, setOpen] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [touched, setTouched] = useState(false);
  const img = useRef<HTMLImageElement>(null);
  const { downloading, download } = useAttachmentDownload(`blob:${blobId ?? ""}`);
  const url = blobId ? loaded : visible ? remote : null;
  const toolbarOpen = Boolean(url && url !== 'failed' && (hovered || focused || touched));
  const { refs, placement, floatingStyles, isPositioned, middlewareData } = useFloating<HTMLSpanElement>({
    open: toolbarOpen,
    placement: 'top-end',
    strategy: 'fixed',
    middleware: TOOLBAR_MIDDLEWARE,
    whileElementsMounted: autoUpdate,
  });
  const setReference = refs.setReference;
  const attachFigure = useCallback((node: HTMLSpanElement | null) => {
    observe(node);
    setReference(node);
  }, [observe, setReference]);
  useEffect(() => {
    if (!touched) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !refs.reference.current?.contains(event.target)) setTouched(false);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [touched, refs.reference]);
  const toolbarVisible = toolbarOpen && isPositioned && !middlewareData.hide?.referenceHidden;
  const file = bodyImageFile(src, alt);
  const openImage = () => {
    if (!file) return;
    setTouched(false);
    if (!openAt?.(blobId ?? file.id)) setOpen(true);
  };
  const limits = compact ? { width: 224, height: 144 } : { width: 880, height: 480 };
  const scale = intrinsic ? Math.min(1, limits.width / intrinsic.width, limits.height / intrinsic.height) : 1;
  const size = intrinsic ? { width: Math.max(1, intrinsic.width * scale), aspectRatio: intrinsic.width / intrinsic.height } : undefined;
  const tool = (label: string, icon: ReactNode, run: () => void, disabled = false) => (
    <TeamTip text={label}>
      <button type="button" disabled={disabled} aria-label={label} className={TOOL_BTN} onClick={run}>
        {icon}
      </button>
    </TeamTip>
  );
  const copy = (text: string) =>
    navigator.clipboard.writeText(text).then(
      () => toast.success(t('image.linkCopied')),
      () => toast.error(t('image.copyLinkFailed')),
    );
  return (
    <>
      <span ref={attachFigure} className="relative inline-block max-w-full align-bottom" style={size}
        onPointerEnter={(event) => { if (event.pointerType !== 'touch') setHovered(true); }}
        onPointerLeave={() => setHovered(false)}
        onFocus={() => setFocused(true)}
        onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false); }}
        data-team-image-layout={compact ? 'thumbnail' : 'full'}>
      {url === 'failed' || url === null ? (
        <span className={cn('absolute inset-0 inline-flex items-center justify-center overflow-hidden rounded-md bg-[var(--surface-chip)] px-1 text-xs text-[var(--text-tertiary)]',
          !size && 'relative h-16 w-24')} data-team-image-placeholder="">{alt || '…'}</span>
      ) : (
        <>
          <img
            ref={img}
            src={url}
            alt={alt}
            draggable={false}
            decoding="async"
            referrerPolicy="no-referrer"
            loading="lazy"
            width={intrinsic?.width}
            height={intrinsic?.height}
            data-description-image=""
            className={cn('h-auto max-w-full cursor-zoom-in rounded-md', size && 'w-full',
              compact ? 'max-h-36 max-w-[min(100%,224px)]' : 'max-h-[480px]',
              selected && 'ring-2 ring-[var(--accent-cta-bg)]')}
            onClick={(event) => {
              if (onDelete && 'pointerType' in event.nativeEvent && event.nativeEvent.pointerType === 'touch') {
                setTouched(true);
              } else openImage();
            }}
          />
          <span
            ref={toolbarOpen ? refs.setFloating : null}
            data-image-toolbar=""
            data-placement={toolbarVisible ? placement : undefined}
            style={toolbarOpen ? floatingStyles : undefined}
            className={cn(
              'absolute right-0 top-0 z-30 flex w-max max-w-[calc(100vw-8px)] flex-wrap items-center gap-0.5 rounded-md border border-[var(--border-default)] bg-[var(--surface-elevated)] p-0.5 shadow-[var(--shadow-menu)]',
              toolbarVisible ? 'pointer-events-auto opacity-100' : 'pointer-events-none opacity-0',
              'after:absolute after:inset-x-0 after:h-1 data-[placement=top-end]:after:top-full data-[placement=bottom-end]:after:bottom-full',
            )}
            onMouseDown={(e) => e.preventDefault()}
          >
            {file && tool(t('image.view'), <Maximize2 className="h-3.5 w-3.5" />, openImage)}
            {blobId &&
              tool(t(downloading ? 'attachment.downloading' : 'image.download'), <Download className="h-3.5 w-3.5" />,
                () => void download(() => teamApi.saveBlob(blobId, alt || blobId)), downloading)}
            {tool(t('image.copyLink'), <Link2 className="h-3.5 w-3.5" />, () => void copy(blobId ? `![${alt}](${attachmentRef(blobId)})` : src))}
            {tool(t('image.copyImage'), <ImageIcon className="h-3.5 w-3.5" />, () => {
              if (!img.current) return;
              const png = blobId && compact ? originalPng(blobId, alt) : imageAsPng(img.current);
              navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]).then(
                () => toast.success(t('image.imageCopied')),
                () => toast.error(t('image.copyImageFailed')),
              );
            })}
            {onDelete && tool(t('image.delete'), <Trash2 className="h-3.5 w-3.5" />, onDelete)}
          </span>
        </>
      )}
      </span>
      {open && file && <AttachmentPreviewLayer file={file} onClose={() => setOpen(false)} />}
    </>
  );
}
