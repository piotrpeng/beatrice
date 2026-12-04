/**
 * 图片附件的原位缩略图：按 blob_id 缓存 **Blob**（见 ../blobCache），同一张图在评论、对话、预览之间
 * 不重复读、不重复解码。object URL 由每个组件在自己的 effect 里创建 / 回收，缓存淘汰不影响正在显示的图。
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { decodeTeamError, teamApi } from '../api';
import { cachedBlob, loadBlob, putBlob } from '../blobCache';

/** 刚上传的图：下次要显示时不用再读回来 */
export function rememberLocalBlob(blobId: string, file: Blob): void {
  if (!file.type.startsWith('image/') || cachedBlob(blobId)) return;
  putBlob(blobId, file);
}

export function blobObjectUrl(blobId: string, contentType: string): Promise<string> {
  return loadBlob(blobId, contentType).then((blob) => URL.createObjectURL(blob));
}

export function thumbnailBlob(blobId: string, signal: AbortSignal): Promise<Blob> {
  return teamApi.readBlobThumbnail(blobId, signal)
    .then((bytes) => new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'image/webp' }));
}

function probe(url: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => reject(new Error('decode failed'));
    img.src = url;
  });
}

export type Thumb = { state: 'idle' | 'loading' | 'failed' } | { state: 'ready'; url: string; width: number; height: number };

export function useImageVisibility(eager = false): { ref: (el: Element | null) => void; visible: boolean } {
  const [seen, setSeen] = useState(false);
  const observer = useRef<IntersectionObserver | null>(null);
  const ref = useCallback((el: Element | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!el || seen || eager) return;
    if (typeof IntersectionObserver === 'undefined') return setSeen(true);
    observer.current = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setSeen(true);
        observer.current?.disconnect();
      }
    });
    observer.current.observe(el);
  }, [eager, seen]);
  useEffect(() => () => observer.current?.disconnect(), []);
  return { ref, visible: eager || seen };
}

/**
 * 缩略图状态：元素进视口才开始读（长评论串里几十张图不一次全拉）。读不到 / 解不出来是 failed，调用方退回文件卡片。
 * 没有 IntersectionObserver 的环境（jsdom）直接读。
 */
export function useImageThumb(
  blobId: string,
  contentType: string,
  enabled = true,
  { thumbnail = false, fallbackToOriginal = true }: { thumbnail?: boolean; fallbackToOriginal?: boolean } = {},
): { ref: (el: Element | null) => void; thumb: Thumb } {
  const { ref, visible } = useImageVisibility();
  const [thumb, setThumb] = useState<Thumb>({ state: 'idle' });
  useEffect(() => {
    if (!visible || !enabled) return;
    const controller = new AbortController();
    let gone = false;
    let objectUrl: string | null = null;
    setThumb({ state: 'loading' });
    const measure = async (url: string) => {
      if (gone) {
        URL.revokeObjectURL(url);
        return null;
      }
      objectUrl = url;
      try {
        return { url, ...(await probe(url)) };
      } catch (error) {
        if (objectUrl === url) {
          URL.revokeObjectURL(url);
          objectUrl = null;
        }
        throw error;
      }
    };
    const loadOriginal = () => blobObjectUrl(blobId, contentType).then(measure);
    const load = thumbnail
      ? thumbnailBlob(blobId, controller.signal)
        .then((blob) => URL.createObjectURL(blob))
        .then(measure)
        .catch((error) => {
          const { status, code } = decodeTeamError(error);
          if (fallbackToOriginal && !gone && (status === 0 || status >= 500 || code === 'team_thumbnail_unavailable')) {
            return loadOriginal();
          }
          throw error;
        })
      : loadOriginal();
    load
      .then(
        (ready) => {
          if (ready) !gone && setThumb({ state: 'ready', ...ready });
        },
        () => !gone && setThumb({ state: 'failed' }),
      );
    return () => {
      gone = true;
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      objectUrl = null;
    };
  }, [blobId, contentType, visible, enabled, thumbnail, fallbackToOriginal]);
  return { ref, thumb };
}
