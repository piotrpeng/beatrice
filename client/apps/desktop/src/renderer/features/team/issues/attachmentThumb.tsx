/**
 * 图片附件的缩略图按钮。画在 background-image 上而不是 <img>：应用里「看大图」的唯一 <img> 是看图层里那张，
 * 缩略图不该和它混在一起（也不该被当成可拖走、可另存的图）。读不到 / 解不出来时画 fallback（普通文件卡片）。
 */
import { cn } from '@/lib/utils';

import type { Thumb } from './attachmentMedia';
import type { PreviewFile } from './previewKind';
import { imageDimensions } from './markdownMedia';

/** 原位铺开的最大框（评论、对话里的图）和待发条上的方块边长 */
const INLINE_MAX = { width: 320, height: 200 };
const THUMBNAIL_MAX = { width: 160, height: 120 };
const FULL_MAX = { width: 880, height: 480 };
const CHIP_SIZE = 44;

export function ImageThumb({
  file,
  thumb,
  innerRef,
  variant,
  onOpen,
  className,
}: {
  file: Pick<PreviewFile, 'filename' | 'image_width' | 'image_height'>;
  /** `useImageThumb` 的结果；failed 时由调用方改画文件卡片，不会走到这里 */
  thumb: Thumb;
  innerRef: (el: Element | null) => void;
  /** inline：按图的比例铺开；chip：固定方块（待发条） */
  variant: 'inline' | 'chip' | 'thumbnail' | 'full';
  onOpen: () => void;
  className?: string;
}) {
  const ready = thumb.state === 'ready';
  const known = imageDimensions(file.image_width, file.image_height);
  const dimensions = ready ? thumb : known;
  const max = variant === 'thumbnail' ? THUMBNAIL_MAX : variant === 'full' ? FULL_MAX : INLINE_MAX;
  let size: { width: number; height?: number; aspectRatio?: number };
  if (variant === 'chip') size = { width: CHIP_SIZE, height: CHIP_SIZE };
  else if (dimensions) {
    const scale = Math.min(1, max.width / dimensions.width, max.height / dimensions.height);
    size = {
      width: Math.max(1, Math.round(dimensions.width * scale)),
      aspectRatio: dimensions.width / dimensions.height,
    };
  } else size = { width: 160, height: 100 };
  return (
    <button
      ref={innerRef}
      type="button"
      aria-label={file.filename}
      title={file.filename}
      data-thumb={thumb.state}
      data-image-variant={variant}
      onClick={onOpen}
      className={cn(
        'block max-w-full shrink-0 overflow-hidden rounded-md border border-[var(--border-default)] bg-[var(--surface-chip)] bg-center bg-no-repeat hover:opacity-90',
        variant === 'chip' ? 'bg-cover' : 'bg-contain',
        !ready && 'animate-pulse',
        className,
      )}
      style={{ ...size, backgroundImage: thumb.state === 'ready' ? `url("${thumb.url}")` : undefined }}
    />
  );
}
