import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';

import type { SequenceFile } from './attachments';
import { previewKind } from './previewKind';
import type { TeamAttachment, TeamComment, TimelineAttachment } from './types';

export interface ImageDimensions {
  width: number;
  height: number;
}

interface MarkdownNode {
  type: string;
  children?: MarkdownNode[];
  value?: string;
  identifier?: string;
  url?: string;
  alt?: string | null;
  data?: { hProperties?: Record<string, string | number> };
}

const ATTACHMENT_PREFIX = 'https://attachment.kwork.invalid/';
const ATTACHMENT = /^(?:attachment:\/\/|https:\/\/attachment\.kwork\.invalid\/)([a-z0-9_-]+)$/i;
export const renderedAttachmentUrl = (blobId: string) => ATTACHMENT_PREFIX + blobId;
export const previewBlobId = (url: string) => ATTACHMENT.exec(url)?.[1] ?? null;

export function externalImageUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.username || url.password || url.origin === 'https://attachment.kwork.invalid') return null;
    return url.href;
  } catch {
    return null;
  }
}

export function imageDimensions(width: unknown, height: unknown): ImageDimensions | null {
  const number = (v: unknown) => typeof v === 'number' || (typeof v === 'string' && /^\d+$/.test(v)) ? Number(v) : NaN;
  const w = number(width);
  const h = number(height);
  return Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0 && w < 2 ** 31 && h < 2 ** 31
    ? { width: w, height: h } : null;
}

function walk<T>(root: T, children: (node: T) => readonly T[] | undefined): T[] {
  const nodes: T[] = [];
  const stack = [root];
  while (stack.length) {
    const node = stack.pop()!;
    nodes.push(node);
    const descendants = children(node);
    if (descendants) for (let i = descendants.length - 1; i >= 0; i--) stack.push(descendants[i]);
  }
  return nodes;
}

interface HtmlImage {
  raw: string;
  src: string;
  alt: string;
  dimensions: ImageDimensions | null;
}

/** 抽出 img，留下原文片段。解析器只读语法树，不加载其中的资源。 */
export function splitHtmlImages(raw: string): (string | HtmlImage)[] | null {
  if (!/<img(?=[\s/>])/i.test(raw)) return null;
  const tree = parseFragment(raw, { sourceCodeLocationInfo: true });
  const images = walk<DefaultTreeAdapterTypes.Node>(tree, (node) => 'childNodes' in node ? node.childNodes : undefined)
    .filter((node): node is DefaultTreeAdapterTypes.Element => 'tagName' in node && node.tagName === 'img')
    .sort((a, b) => (a.sourceCodeLocation?.startOffset ?? 0) - (b.sourceCodeLocation?.startOffset ?? 0));
  const out: (string | HtmlImage)[] = [];
  let offset = 0;
  for (const node of images) {
    if (!node.sourceCodeLocation) continue;
    const attrs = Object.fromEntries(node.attrs.map(({ name, value }) => [name, value]));
    const blobId = previewBlobId(attrs.src ?? '');
    const src = blobId ? `attachment://${blobId}` : externalImageUrl(attrs.src ?? '');
    if (!src) continue;
    const { startOffset, endOffset } = node.sourceCodeLocation;
    if (startOffset > offset) out.push(raw.slice(offset, startOffset));
    out.push({ src, raw: raw.slice(startOffset, endOffset), alt: attrs.alt ?? '', dimensions: imageDimensions(attrs.width, attrs.height) });
    offset = endOffset;
  }
  if (offset === 0) return null;
  if (offset < raw.length) out.push(raw.slice(offset));
  return out;
}

export function remarkTeamHtmlImages() {
  return (root: MarkdownNode) => {
    for (const node of walk(root, (item) => item.children)) {
      if ((node.type === 'image' || node.type === 'link' || node.type === 'definition') && node.url) {
        const blobId = previewBlobId(node.url);
        if (blobId) node.url = renderedAttachmentUrl(blobId);
      }
      if (!node.children) continue;
      node.children = node.children.flatMap((child) => {
        const parts = child.type === 'html' && child.value ? splitHtmlImages(child.value) : null;
        if (!parts) return [child];
        const images: MarkdownNode[] = parts.map((part) => {
          if (typeof part === 'string') return { type: 'text', value: part };
          const blobId = previewBlobId(part.src);
          return { type: 'image', url: blobId ? renderedAttachmentUrl(blobId) : part.src, alt: part.alt,
            ...(part.dimensions && { data: { hProperties: { ...part.dimensions } } }) };
        });
        return node.type === 'root' || node.type === 'blockquote' || node.type === 'listItem'
          ? [{ type: 'paragraph', children: images }] : images;
      });
    }
  };
}

interface BodyReference { url: string; label: string; image: boolean }
const parser = unified().use(remarkParse).use(remarkGfm).use(remarkTeamHtmlImages);
const references = new Map<string, BodyReference[]>();

function bodyReferences(content: string): BodyReference[] {
  if (!content.includes('![') && !content.includes('attachment://') && !/<img(?=[\s/>])/i.test(content)) return [];
  const cached = references.get(content);
  if (cached) return cached;
  const tree = parser.runSync(parser.parse(content)) as MarkdownNode;
  const nodes = walk(tree, (node) => node.children);
  const definitions = new Map<string, string>();
  for (const node of nodes) {
    if (node.type === 'definition' && node.identifier && node.url && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, node.url);
    }
  }
  const result: BodyReference[] = [];
  for (const node of nodes) {
    if (node.type === 'image' && node.url) result.push({ url: node.url, label: node.alt ?? '', image: true });
    if (node.type === 'imageReference' && node.identifier) {
      const url = definitions.get(node.identifier);
      if (url) result.push({ url, label: node.alt ?? '', image: true });
    }
    if (node.type === 'link' && node.url && previewBlobId(node.url)) {
      result.push({ url: node.url, label: node.children?.map((child) => child.value ?? '').join('') ?? '', image: false });
    }
    if (node.type === 'linkReference' && node.identifier) {
      const url = definitions.get(node.identifier);
      if (url && previewBlobId(url)) result.push({ url, label: '', image: false });
    }
  }
  if (content.length <= 64 * 1024) references.set(content, result);
  if (references.size > 200) references.delete(references.keys().next().value!);
  return result;
}

export function hasBodyPreviewImages(content: string): boolean {
  return bodyReferences(content).some(({ url, image }) => image && Boolean(previewBlobId(url) || externalImageUrl(url)));
}

export function unreferencedAttachments(content: string, attachments: readonly TeamAttachment[], { keepLinked = false } = {}): TeamAttachment[] {
  const referenced = new Set(bodyReferences(content).filter(({ image }) => image || !keepLinked).map(({ url }) => previewBlobId(url)));
  return attachments.filter((file) => !file.embedded && !referenced.has(file.blob_id));
}

export function bodyImageFile(src: string, alt: string, attachment?: TeamAttachment): SequenceFile | null {
  if (attachment) return { ...attachment, content_type: previewKind(attachment.filename, attachment.content_type) === 'image'
    ? attachment.content_type : 'image/*' };
  const blobId = previewBlobId(src);
  if (blobId) return { id: blobId, blob_id: blobId, filename: alt || blobId, content_type: 'image/*', size_bytes: 0 };
  const url = externalImageUrl(src);
  if (url) return { id: url, blob_id: '', external_image_url: url, filename: alt || new URL(url).pathname.split('/').pop() || 'Image',
    content_type: 'image/*', size_bytes: 0 };
  return null;
}

interface PreviewBlock {
  content?: string | null;
  attachments?: readonly TeamAttachment[] | null;
  indexedAttachments?: readonly TeamAttachment[];
}

/** 由内容决定顺序。虚拟列表里尚未挂载的正文和卡片也能参加翻页。 */
export function collectTeamPreviewSequence(blocks: readonly PreviewBlock[]): SequenceFile[] {
  const byBlob = new Map([...blocks.flatMap((block) => block.indexedAttachments ?? []),
    ...blocks.flatMap((block) => block.attachments ?? [])]
    .map((file) => [file.blob_id, file]));
  const result: SequenceFile[] = [];
  const seen = new Set<string>();
  const push = (item: SequenceFile | null | undefined) => {
    if (!item || (!item.external_image_url && !previewKind(item.filename, item.content_type))) return;
    const key = item.external_image_url ?? item.blob_id;
    if (seen.has(key)) return;
    seen.add(key);
    result.push(item);
  };
  for (const block of blocks) {
    for (const { url, label, image } of block.content ? bodyReferences(block.content) : []) {
      const blobId = previewBlobId(url);
      const known = blobId ? byBlob.get(blobId) : undefined;
      push(image ? bodyImageFile(url, label, known) : known);
    }
    for (const file of block.attachments ?? block.indexedAttachments ?? []) {
      if (!file.embedded) push(file);
    }
    for (const file of block.indexedAttachments ?? []) push(file);
  }
  return result;
}

export function collectIssuePreviewSequence(
  description: PreviewBlock,
  comments: readonly TeamComment[],
  inventory: readonly TimelineAttachment[],
): SequenceFile[] {
  type CommentBlock = PreviewBlock & { id: string; created_at: string; indexedAttachments: TeamAttachment[] };
  const descriptionFiles: TeamAttachment[] = [];
  const blocks = new Map<string, CommentBlock>(comments.map(({ id, created_at, content, attachments }) =>
    [id, { id, created_at, content, attachments, indexedAttachments: [] }]));

  for (const file of inventory) {
    if (!file.comment_id) {
      descriptionFiles.push(file);
    } else if (file.comment_created_at) {
      let block = blocks.get(file.comment_id);
      if (!block) {
        block = {
          id: file.comment_id,
          created_at: file.comment_created_at,
          content: file.comment_content,
          indexedAttachments: [],
        };
        blocks.set(block.id, block);
      }
      block.indexedAttachments.push(file);
    }
  }
  const ordered = [...blocks.values()].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  return collectTeamPreviewSequence([{ ...description, indexedAttachments: descriptionFiles }, ...ordered]);
}
