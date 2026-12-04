/**
 * 头像裁剪（照 Multica AvatarCropDialog）：选完图片弹出，图片在取景框下拖动、缩放，取景框和最终头像同形，框外压暗；
 * 保存时按取景框截出正方形、缩到 256px 存成 WebP data URL，所以任意大小的图片都能用。
 * 没装 react-easy-crop，拖动 / 缩放自己写（pointer 事件 + canvas）；不做旋转。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { Minus, Plus } from 'lucide-react';
import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';

import { avatarRadius } from './Avatar';

/** 取景框边长（px）和输出边长（2xl 档在高分屏上看大图也够清楚） */
const VIEW = 240;
// 输出边长：团队成员、员工、小队头像都在 56 px 以内展示，128 px 留足 2 倍屏清晰度，体积也远低于 256 KB 上限
const OUTPUT = 128;
const MIN_ZOOM = 1;
const MAX_ZOOM = 3;

/** 取景框中心相对图片中心的偏移，限制在图片仍盖满取景框的范围内 */
export function clampOffset(offset: { x: number; y: number }, size: { w: number; h: number }, zoom: number) {
  const scale = (VIEW / Math.min(size.w, size.h)) * zoom;
  const maxX = Math.max(0, (size.w * scale - VIEW) / 2);
  const maxY = Math.max(0, (size.h * scale - VIEW) / 2);
  return { x: Math.min(maxX, Math.max(-maxX, offset.x)), y: Math.min(maxY, Math.max(-maxY, offset.y)) };
}

/** 取景框对应原图里的正方形（原图像素） */
export function cropRect(offset: { x: number; y: number }, size: { w: number; h: number }, zoom: number) {
  const scale = (VIEW / Math.min(size.w, size.h)) * zoom;
  return {
    sx: (size.w * scale - VIEW) / 2 / scale - offset.x / scale,
    sy: (size.h * scale - VIEW) / 2 / scale - offset.y / scale,
    side: VIEW / scale,
  };
}

export function AvatarCropDialog({
  file,
  onCancel,
  onConfirm,
}: {
  /** 选中的图片；null 时不显示 */
  file: File | null;
  onCancel: () => void;
  onConfirm: (dataUrl: string) => void;
}) {
  const { t } = useTranslation();
  const [url, setUrl] = useState<string | null>(null);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const [zoom, setZoom] = useState(MIN_ZOOM);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [failed, setFailed] = useState(false);
  const imgRef = useRef<HTMLImageElement>(null);
  const drag = useRef<{ x: number; y: number; from: { x: number; y: number } } | null>(null);

  useEffect(() => {
    setSize(null);
    setFailed(false);
    setZoom(MIN_ZOOM);
    setOffset({ x: 0, y: 0 });
    if (!file) return setUrl(null);
    const next = URL.createObjectURL(file);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [file]);

  const changeZoom = (value: number) => {
    const z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(value * 100) / 100));
    setZoom(z);
    if (size) setOffset((o) => clampOffset(o, size, z));
  };
  const onDown = (e: PointerEvent) => {
    drag.current = { x: e.clientX, y: e.clientY, from: offset };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onMove = (e: PointerEvent) => {
    const d = drag.current;
    if (!d || !size) return;
    setOffset(clampOffset({ x: d.from.x + e.clientX - d.x, y: d.from.y + e.clientY - d.y }, size, zoom));
  };
  const save = () => {
    const img = imgRef.current;
    if (!img || !size) return;
    const { sx, sy, side } = cropRect(offset, size, zoom);
    const canvas = document.createElement('canvas');
    canvas.width = OUTPUT;
    canvas.height = OUTPUT;
    canvas.getContext('2d')?.drawImage(img, sx, sy, side, side, 0, 0, OUTPUT, OUTPUT);
    // PNG 保留透明底；Server 收 png / jpeg / webp / gif 的图片 data URL
    onConfirm(canvas.toDataURL('image/png'));
  };

  const scale = size ? (VIEW / Math.min(size.w, size.h)) * zoom : 1;
  return (
    <Dialog.Root open={Boolean(file)} onOpenChange={(open) => !open && onCancel()}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-fit w-[360px] max-w-[calc(100vw-32px)] flex-col"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
          onPointerDownOutside={(e) => e.preventDefault()}
        >
          <Dialog.Title className="px-6 pb-2 pt-5 text-20 font-normal leading-tight text-[var(--msg-assistant-text)]">
            {t('avatar.crop.title')}
          </Dialog.Title>
          <div className="flex flex-col items-center gap-4 px-6 pb-2 pt-2">
            <div
              data-avatar-crop-view
              className="relative cursor-grab touch-none select-none overflow-hidden rounded-lg bg-[var(--surface-chip)] active:cursor-grabbing"
              style={{ width: VIEW, height: VIEW }}
              onPointerDown={onDown}
              onPointerMove={onMove}
              onPointerUp={() => (drag.current = null)}
              onPointerCancel={() => (drag.current = null)}
            >
              {failed ? (
                <p className="absolute inset-0 flex items-center justify-center px-4 text-center text-13 text-[var(--error-fg)]">
                  {t('avatar.crop.loadFailed')}
                </p>
              ) : (
                url && (
                  <img
                    ref={imgRef}
                    src={url}
                    alt=""
                    draggable={false}
                    onLoad={(e) => setSize({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
                    onError={() => setFailed(true)}
                    className="pointer-events-none absolute max-w-none"
                    style={
                      size
                        ? {
                            width: size.w * scale,
                            height: size.h * scale,
                            left: VIEW / 2 - (size.w * scale) / 2 + offset.x,
                            top: VIEW / 2 - (size.h * scale) / 2 + offset.y,
                          }
                        : { visibility: 'hidden' }
                    }
                  />
                )
              )}
              {/* 取景框和头像同形（圆角方形），框外压暗 */}
              <div className="pointer-events-none absolute inset-0 shadow-[0_0_0_999px_rgba(0,0,0,0.45)]" style={{ borderRadius: avatarRadius(VIEW) }} />
            </div>
            <div className="flex w-full items-center gap-2">
              <button
                type="button"
                aria-label={t('avatar.crop.zoomOut')}
                disabled={!size || zoom <= MIN_ZOOM}
                onClick={() => changeZoom(zoom - 0.1)}
                className="flex size-7 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] disabled:opacity-40"
              >
                <Minus size={14} />
              </button>
              <input
                type="range"
                aria-label={t('avatar.crop.zoom')}
                min={MIN_ZOOM}
                max={MAX_ZOOM}
                step={0.01}
                value={zoom}
                disabled={!size}
                onChange={(e) => changeZoom(Number(e.target.value))}
                className="min-w-0 flex-1"
              />
              <button
                type="button"
                aria-label={t('avatar.crop.zoomIn')}
                disabled={!size || zoom >= MAX_ZOOM}
                onClick={() => changeZoom(zoom + 0.1)}
                className="flex size-7 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] disabled:opacity-40"
              >
                <Plus size={14} />
              </button>
            </div>
          </div>
          <footer className="flex justify-end gap-2 px-6 pb-5 pt-2">
            <Button type="button" variant="secondary" size="md" compact onClick={onCancel}>
              {t('avatar.crop.cancel')}
            </Button>
            <Button type="button" variant="cta" size="md" compact disabled={!size || failed} onClick={save}>
              {t('avatar.crop.save')}
            </Button>
          </footer>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
