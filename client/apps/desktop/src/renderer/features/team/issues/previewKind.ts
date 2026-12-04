/**
 * 附件是什么类型（照 Multica utils/preview）。独立成文件：附件卡片只需要分类，不该为此把预览（看图层、pdf.js）拉进来。
 */

import { detectRenderable } from '@/lib/textPreview';

export interface PreviewFile {
  blob_id: string;
  /** 项目文件（共享文件夹 / Git 只读浏览）的下载地址；有它就按地址取，不按 blob_id */
  url?: string;
  /** 正文中的网络图片由浏览器直接显示。 */
  external_image_url?: string;
  filename: string;
  content_type: string;
  size_bytes: number;
  image_width?: number | null;
  image_height?: number | null;
}

export type PreviewKind = 'image' | 'pdf' | 'html' | 'markdown' | 'text' | 'video' | 'audio';

/** 读字节的上限和 main 的 TEAM_PREVIEW_MAX_BYTES 一致；文本另限 2 MB（再长渲染不动，也没人在弹窗里读） */
export const PREVIEW_MAX_BYTES = 30 * 1024 * 1024;
export const TEXT_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif', 'ico']);
const VIDEO_EXT = new Set(['mp4', 'webm', 'mov', 'm4v', 'ogv']);
const AUDIO_EXT = new Set(['mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac', 'opus']);
// 照 Multica utils/preview TEXT_EXTENSIONS（md / html 单独成类）
const TEXT_EXT = new Set([
  'txt', 'log', 'csv', 'tsv', 'json', 'jsonl', 'ndjson', 'xml', 'yml', 'yaml', 'toml', 'ini', 'conf',
  'dockerfile', 'makefile', 'gitignore', 'sh', 'bash', 'zsh', 'py', 'rb', 'go', 'rs', 'ts', 'tsx', 'js', 'jsx',
  'mjs', 'cjs', 'css', 'scss', 'sass', 'less', 'sql', 'java', 'kt', 'swift', 'c', 'cc', 'cpp', 'h', 'hpp', 'cs',
  'php', 'lua', 'vim', 'env', 'diff', 'patch',
]);
const TEXT_TYPES = new Set([
  'application/json', 'application/x-ndjson', 'application/javascript', 'application/xml', 'application/x-yaml',
  'application/yaml', 'application/toml', 'application/x-sh',
]);

export function previewKind(filename: string, contentType: string): PreviewKind | null {
  const base = filename.toLowerCase().split('/').pop() ?? '';
  const ext = base.includes('.') ? base.slice(base.lastIndexOf('.') + 1) : base;
  const type = (contentType || '').toLowerCase().split(';')[0].trim();
  if (IMAGE_EXT.has(ext) || type.startsWith('image/')) return 'image';
  if (ext === 'pdf' || type === 'application/pdf') return 'pdf';
  if (ext === 'html' || ext === 'htm' || type === 'text/html') return 'html';
  if (ext === 'md' || ext === 'markdown' || type === 'text/markdown') return 'markdown';
  if (VIDEO_EXT.has(ext) || type.startsWith('video/')) return 'video';
  if (AUDIO_EXT.has(ext) || type.startsWith('audio/')) return 'audio';
  if (TEXT_EXT.has(ext) || type.startsWith('text/') || TEXT_TYPES.has(type) || detectRenderable(filename).kind === 'code') return 'text';
  return null;
}

/** 文本类里能画成表格 / 树的：csv、tsv、json（照 Multica 的 table / structured 两类，预览里默认画成表格 / 树，可切回原文） */
export type StructuredKind = 'csv' | 'tsv' | 'json';

export function structuredKind(filename: string, contentType: string): StructuredKind | null {
  if (previewKind(filename, contentType) !== 'text') return null;
  const ext = (filename.toLowerCase().split('/').pop() ?? '').split('.').pop();
  const type = (contentType || '').toLowerCase().split(';')[0].trim();
  if (ext === 'csv' || type === 'text/csv') return 'csv';
  if (ext === 'tsv' || type === 'text/tab-separated-values') return 'tsv';
  if (ext === 'json' || type === 'application/json') return 'json';
  return null;
}

/** 缩略图 / 原位铺开只对不超过这么大的图片做（再大的读进来太慢，退回文件卡片，点开照旧预览） */
export const THUMB_MAX_BYTES = 8 * 1024 * 1024;

export function isThumbnailable(file: PreviewFile): boolean {
  return previewKind(file.filename, file.content_type) === 'image' && file.size_bytes <= THUMB_MAX_BYTES;
}
