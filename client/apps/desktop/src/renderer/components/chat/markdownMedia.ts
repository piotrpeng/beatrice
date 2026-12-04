// Modified by the Kwork project.
import { extractMediaPathQuery, parseRemoteMediaUrl } from '../../../shared/remoteMediaUrl';

// xdt-file:// 是作者在回复里引用的工作区 / 本机文件(`![](video/a.mp4)` 归一后的形态)。
const MANAGED_MEDIA_SCHEME_RE = /^(?:cindy-media|xdt-video|xdt-file|cindy-remote-media):\/\//i;
const VIDEO_EXTENSION_RE = /\.(?:mp4|webm|mov|m4v)(?:[?#]|$)/i;

/**
 * 解码后的「原始媒体 URL」：已编码的 `cindy-remote-media://m/<b64>/<b64>` 没有可见
 * 扩展名，判类型必须解出内层 URL 再看 scheme 与扩展名；解不出(或不是远程媒体 URL)
 * 时按原 URL 判定。
 */
function managedVideoTarget(src: string): string | null {
  const target = parseRemoteMediaUrl(src)?.origUrl ?? src;
  return MANAGED_MEDIA_SCHEME_RE.test(target) && hasVideoExtension(target) ? target : null;
}

/** xdt-file:// 的文件名在 `?path=` 里,后面还可能跟 `&v=` 版本参数。 */
function hasVideoExtension(url: string): boolean {
  return VIDEO_EXTENSION_RE.test(extractMediaPathQuery(url) ?? url);
}

/**
 * Markdown 图片语法指向视频时升级成播放卡片。只认应用自己的媒体地址和作者引用的
 * 本机 / 工作区文件(xdt-file://),任意 http(s) 地址不升级,免得外链悄悄变成播放器。
 */
export function isManagedMarkdownVideoUrl(src: string | undefined): src is string {
  return Boolean(src && managedVideoTarget(src));
}

/** 大图 / 大屏入口拿到的地址是不是视频(远程媒体 URL 先解出原始地址再看扩展名)。 */
export function isVideoMediaUrl(src: string): boolean {
  return hasVideoExtension(parseRemoteMediaUrl(src)?.origUrl ?? src);
}

/** Use the alt text for the preview label, with the managed URL as fallback. */
export function markdownMediaFilename(src: string, alt?: string): string {
  const label = alt?.trim();
  if (label) return label;

  // 已编码的远程媒体 URL 用解码后的原始 URL 取文件名，避免把 base64 段当文件名。
  const target = parseRemoteMediaUrl(src)?.origUrl ?? src;
  const filePath = extractMediaPathQuery(target);
  if (filePath) return filePath.split(/[\\/]/).pop() || 'video';
  try {
    const pathname = new URL(target).pathname;
    const filename = decodeURIComponent(pathname.split('/').pop() ?? '').trim();
    if (filename) return filename;
  } catch {
    // Keep the stable fallback below for malformed or legacy media URLs.
  }
  return 'video';
}
