/**
 * 上传占位（照 Multica extensions/file-upload.ts 的 uploadAndInsertFile / settleUploadNode / removeUploadNode）：
 * 粘贴 / 拖进编辑器的文件当场在光标处放一个占位（文件名 + 转圈），传完原位换成图片或文件卡片；
 * 失败占位变红、带「移除」。占位不进 Markdown（richMarkdown 写成空串），所以描述自动存、评论草稿都不会把它写出去；
 * 有占位（传着的和失败还没移除的）就是「有活动上传」，评论发送 / 新建任务创建靠它挡（见 CommentEditor 的 hasActiveUploads）。
 * 占位的增删换都不进撤销历史：撤销不会把一个永远传不完的占位复活。
 */
import { Node } from '@tiptap/core';
import { Fragment } from '@tiptap/pm/model';
import type { Node as PMNode } from '@tiptap/pm/model';
import type { EditorView } from '@tiptap/pm/view';
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import { AlertCircle, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';

import { TeamTip } from '../components/TeamTip';
import { attachmentRef } from './attachmentImage';

export const UPLOAD_PLACEHOLDER = 'uploadPlaceholder';
/** 带这个标记的事务只动占位，正文 Markdown 没变：编辑器不触发 onChange（描述不会白存一次），只更新「有没有活动上传」 */
export const PLACEHOLDER_META = 'uploadPlaceholder';

export interface UploadedFile {
  id: string;
  filename: string;
  content_type: string;
}

function PlaceholderView({ node, editor }: NodeViewProps) {
  const { t } = useTranslation('teamIssues');
  const { name, failed } = node.attrs as { name: string; failed: boolean };
  return (
    <NodeViewWrapper as="span" className="inline-block max-w-full align-bottom" contentEditable={false}>
      <span
        data-upload-placeholder={node.attrs.uploadId}
        data-upload-state={failed ? 'failed' : 'uploading'}
        role={failed ? 'alert' : 'status'}
        className={cn(
          'inline-flex max-w-full items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs',
          failed
            ? 'border-[var(--error-fg)] text-[var(--error-fg)]'
            : 'border-[var(--border-default)] bg-[var(--surface-chip)] text-[var(--text-secondary)]',
        )}
      >
        {failed ? <AlertCircle className="h-3.5 w-3.5 shrink-0" /> : <Spinner size={14} />}
        <span className="truncate">{t(failed ? 'upload.failedLabel' : 'upload.uploadingLabel', { filename: name })}</span>
        {failed && (
          <TeamTip text={t('upload.remove')}>
            <button
              type="button"
              aria-label={t('upload.remove')}
              className="shrink-0 rounded p-0.5 hover:bg-[var(--surface-hover)]"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => removePlaceholder(editor.view, node.attrs.uploadId)}
            >
              <X className="h-3 w-3" />
            </button>
          </TeamTip>
        )}
      </span>
    </NodeViewWrapper>
  );
}

export const UploadPlaceholder = Node.create({
  name: UPLOAD_PLACEHOLDER,
  inline: true,
  group: 'inline',
  atom: true,
  selectable: true,
  // 只存在于编辑器里：不从粘贴的 HTML 解析出来
  addAttributes: () => ({ uploadId: { default: '' }, name: { default: '' }, failed: { default: false } }),
  parseHTML: () => [],
  renderHTML: ({ node }) => ['span', { 'data-upload-placeholder': node.attrs.uploadId }, node.attrs.name],
  renderText: () => '',
  addNodeView: () => ReactNodeViewRenderer(PlaceholderView),
});

let seq = 0;
export const newUploadId = () => `up-${Date.now().toString(36)}-${(seq++).toString(36)}`;

/** 这篇文档里有没有占位（传着的、失败还没移除的都算） */
export function docHasUploads(doc: PMNode): boolean {
  let found = false;
  doc.descendants((node) => {
    if (found) return false;
    if (node.type.name === UPLOAD_PLACEHOLDER) found = true;
    return !found;
  });
  return found;
}

function find(view: EditorView, uploadId: string): { pos: number; node: PMNode } | null {
  let hit: { pos: number; node: PMNode } | null = null;
  view.state.doc.descendants((node, pos) => {
    if (hit) return false;
    if (node.type.name === UPLOAD_PLACEHOLDER && node.attrs.uploadId === uploadId) {
      hit = { pos, node };
      return false;
    }
    return undefined;
  });
  return hit;
}

/** 在光标（选区）处放一个占位；光标在代码块里时放到代码块后面的新段落（代码块只收文字） */
export function insertPlaceholder(view: EditorView, uploadId: string, name: string): void {
  const { state } = view;
  const node = state.schema.nodes[UPLOAD_PLACEHOLDER].create({ uploadId, name });
  const { $from } = state.selection;
  const tr = $from.parent.type.spec.code
    ? state.tr.insert($from.after(), state.schema.nodes.paragraph.create(null, node))
    : state.tr.replaceSelectionWith(node, false);
  view.dispatch(tr.setMeta(PLACEHOLDER_META, true).setMeta('addToHistory', false).scrollIntoView());
}

/** 传完：图片原位换成图片节点；其余文件换成文件卡片（块，放在占位所在段落后面；段落里只有占位时就用卡片顶替这个段落） */
export function settlePlaceholder(view: EditorView, uploadId: string, blob: UploadedFile): boolean {
  const hit = view.isDestroyed ? null : find(view, uploadId);
  if (!hit) return false;
  const { state } = view;
  const { pos, node } = hit;
  const tr = state.tr.setMeta('addToHistory', false);
  if (blob.content_type.startsWith('image/')) {
    tr.replaceWith(pos, pos + node.nodeSize, state.schema.nodes.image.create({ src: attachmentRef(blob.id), alt: blob.filename }));
  } else {
    const card = state.schema.nodes.fileCard.create({ id: blob.id, name: blob.filename });
    const $pos = state.doc.resolve(pos);
    const onlyChild = $pos.parent.childCount === 1 && $pos.depth === 1;
    if (onlyChild) tr.replaceWith($pos.before(), $pos.after(), Fragment.from(card));
    else {
      tr.delete(pos, pos + node.nodeSize);
      tr.insert(tr.mapping.map($pos.after(1)), card);
    }
  }
  view.dispatch(tr);
  return true;
}

/** 传失败：占位变红，等用户移除 */
export function failPlaceholder(view: EditorView, uploadId: string): void {
  const hit = view.isDestroyed ? null : find(view, uploadId);
  if (!hit) return;
  view.dispatch(
    view.state.tr.setNodeMarkup(hit.pos, undefined, { ...hit.node.attrs, failed: true }).setMeta(PLACEHOLDER_META, true).setMeta('addToHistory', false),
  );
}

/** 去掉占位（宿主说这个文件不放进正文时，比如新建任务弹窗里的非图片文件） */
export function removePlaceholder(view: EditorView, uploadId: string): void {
  const hit = view.isDestroyed ? null : find(view, uploadId);
  if (!hit) return;
  view.dispatch(view.state.tr.delete(hit.pos, hit.pos + hit.node.nodeSize).setMeta(PLACEHOLDER_META, true).setMeta('addToHistory', false));
}
