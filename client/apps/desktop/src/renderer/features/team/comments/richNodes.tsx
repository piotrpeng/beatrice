/**
 * 任务描述编辑器（richMarkdown）里 StarterKit 没有的节点：
 * - 图片 / 文件：`![名字](attachment://<blob_id>)` 在正文原位显示（点开应用内预览），单独一段的 `[名字](attachment://<blob_id>)` 是文件卡片；
 *   员工读到的就是这行 Markdown，用 attachment_download 工具按 blob_id 取文件
 * - 任务清单：列表项的 `checked`（null 是普通项），左边的复选框是装饰，点一下就勾 / 取消
 * - 原样保留：编辑器不认识的块（HTML、引用式链接定义……）和行内片段，显示成等宽原文，保存时一字不差写回
 * - 表格列对齐（`:---:`）
 * - 列表项里 Tab 缩进、Shift-Tab 退一级
 */
import { Extension, InputRule, Node } from '@tiptap/core';
import Image from '@tiptap/extension-image';
import { liftListItem, sinkListItem, splitListItem } from '@tiptap/pm/schema-list';
import { Plugin, TextSelection, type Command } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import { Paperclip } from 'lucide-react';
import { useState } from 'react';

import { cn } from '@/lib/utils';

import { AttachmentReferencePreview, useOpenPreviewItem } from '../issues/attachments';
import { imageDimensions } from '../issues/markdownMedia';
import { AttachmentImage } from './attachmentImage';

// ---------------------------------------------------------------- 附件引用

function ImageView({ node, selected, editor, deleteNode }: NodeViewProps) {
  const { src, alt } = node.attrs as { src: string; alt: string | null };
  return (
    <NodeViewWrapper as="span" className="inline-block max-w-full align-bottom" contentEditable={false}>
      <AttachmentImage src={src} alt={alt ?? ''} selected={selected}
        dimensions={imageDimensions(node.attrs.imageWidth, node.attrs.imageHeight)}
        onDelete={editor.isEditable ? deleteNode : undefined} />
    </NodeViewWrapper>
  );
}

/** 行内图片（和 Markdown 一样放在段落里）；src 是 http(s) 地址或 attachment://<blob_id> */
export const RichImage = Image.configure({ inline: true, allowBase64: false }).extend({
  addAttributes() {
    return { ...this.parent?.(), sourceHtml: { default: null, rendered: false },
      imageWidth: { default: null, rendered: false }, imageHeight: { default: null, rendered: false } };
  },
  addNodeView: () => ReactNodeViewRenderer(ImageView),
});

function FileCardView({ node }: NodeViewProps) {
  const { id, name } = node.attrs as { id: string; name: string };
  const [open, setOpen] = useState(false);
  const openAt = useOpenPreviewItem();
  return (
    <NodeViewWrapper className="my-2" contentEditable={false}>
      <button
        type="button"
        data-file-card={id}
        className="inline-flex max-w-full items-center gap-2 rounded-md border border-[var(--border-default)] bg-[var(--surface-chip)] px-2.5 py-1.5 text-sm hover:bg-[var(--surface-hover)]"
        onClick={() => { if (!openAt?.(id)) setOpen(true); }}
      >
        <Paperclip className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" />
        <span className="truncate">{name}</span>
      </button>
      {open && <AttachmentReferencePreview blobId={id} onClose={() => setOpen(false)} />}
    </NodeViewWrapper>
  );
}

/** 单独一段的附件链接：文件卡片（整块，退格整块删） */
export const FileCard = Node.create({
  name: 'fileCard',
  group: 'block',
  atom: true,
  selectable: true,
  addAttributes: () => ({ id: { default: '' }, name: { default: '' } }),
  parseHTML: () => [
    { tag: 'div[data-file-card]', getAttrs: (el) => ({ id: (el as HTMLElement).getAttribute('data-file-card'), name: (el as HTMLElement).textContent }) },
  ],
  renderHTML: ({ node }) => ['div', { 'data-file-card': node.attrs.id }, node.attrs.name],
  addNodeView: () => ReactNodeViewRenderer(FileCardView),
});

// ---------------------------------------------------------------- 原样保留

const RAW_CLASS = 'font-mono text-[length:var(--app-code-font-size)] text-[var(--text-secondary)]';

export const RawBlock = Node.create({
  name: 'rawBlock',
  group: 'block',
  content: 'text*',
  marks: '',
  code: true,
  defining: true,
  parseHTML: () => [{ tag: 'pre[data-raw-block]', preserveWhitespace: 'full', priority: 100 }],
  renderHTML: () => [
    'pre',
    { 'data-raw-block': '', class: cn(RAW_CLASS, 'my-2 whitespace-pre-wrap break-all rounded-md bg-[var(--msg-code-block-bg)] p-3') },
    ['code', 0],
  ],
});

export const RawInline = Node.create({
  name: 'rawInline',
  group: 'inline',
  inline: true,
  atom: true,
  addAttributes: () => ({ raw: { default: '' } }),
  parseHTML: () => [{ tag: 'span[data-raw-inline]', getAttrs: (el) => ({ raw: (el as HTMLElement).textContent }) }],
  renderHTML: ({ node }) => ['span', { 'data-raw-inline': '', class: cn(RAW_CLASS, 'rounded bg-[var(--msg-md-inline-code-bg)] px-1 [overflow-wrap:anywhere]') }, node.attrs.raw],
  renderText: ({ node }) => node.attrs.raw,
});

// ---------------------------------------------------------------- 任务清单

/** 列表项的 `checked`：null 是普通项，false / true 是未勾 / 已勾的任务项；左边的复选框是装饰，点一下切换 */
const TaskItems = Extension.create({
  name: 'teamTaskItems',
  addGlobalAttributes: () => [
    {
      types: ['listItem'],
      attributes: {
        checked: {
          default: null,
          parseHTML: (el: HTMLElement) => (el.hasAttribute('data-checked') ? el.getAttribute('data-checked') === 'true' : null),
          renderHTML: (attrs: Record<string, unknown>) => (attrs.checked == null ? {} : { 'data-checked': String(attrs.checked) }),
        },
      },
    },
  ],
  addInputRules: () => [
    // 列表项开头打「[ ] 」「[x] 」变任务项
    new InputRule({
      find: /^\[([ xX])?\]\s$/,
      handler: ({ state, range, match }) => {
        const $from = state.doc.resolve(range.from);
        if ($from.depth < 2 || $from.node(-1).type.name !== 'listItem' || $from.index(-1) !== 0) return null;
        state.tr
          .delete(range.from, range.to)
          .setNodeMarkup($from.before(-1), undefined, { ...$from.node(-1).attrs, checked: /x/i.test(match[1] ?? '') });
      },
    }),
  ],
  addProseMirrorPlugins: () => [
    new Plugin({
      props: {
        decorations: (state) => {
          const widgets: Decoration[] = [];
          state.doc.descendants((node, pos) => {
            if (node.type.name !== 'listItem' || node.attrs.checked == null) return;
            const checked = node.attrs.checked === true;
            widgets.push(
              Decoration.widget(
                pos + 1,
                (view, getPos) => {
                  const box = document.createElement('input');
                  box.type = 'checkbox';
                  box.checked = checked;
                  box.setAttribute('data-task-checkbox', '');
                  box.addEventListener('mousedown', (e) => e.preventDefault());
                  box.addEventListener('click', (e) => {
                    e.preventDefault();
                    const at = (getPos() ?? 0) - 1;
                    const item = view.state.doc.nodeAt(at);
                    if (item?.type.name === 'listItem') view.dispatch(view.state.tr.setNodeMarkup(at, undefined, { ...item.attrs, checked: !checked }));
                  });
                  return box;
                },
                { side: -1, key: `task-${pos}-${checked}`, stopEvent: () => true, ignoreSelection: true },
              ),
            );
          });
          return DecorationSet.create(state.doc, widgets);
        },
      },
    }),
  ],
});

/** 任务项上回车：新一项接着是未勾的任务项；空的任务项先变回普通项（再回车退出列表，见 ComposerListNodes）。返回 true 表示处理掉了 */
export function taskItemEnter(view: EditorView): boolean {
  const { state } = view;
  const { $from, empty } = state.selection;
  if (!empty) return false;
  for (let d = $from.depth; d > 0; d--) {
    const item = $from.node(d);
    if (item.type.name !== 'listItem') continue;
    if (item.attrs.checked == null) return false;
    if (item.childCount === 1 && item.textContent === '') {
      view.dispatch(state.tr.setNodeMarkup($from.before(d), undefined, { ...item.attrs, checked: null }));
      return true;
    }
    return splitListItem(state.schema.nodes.listItem, { checked: false })(state, view.dispatch);
  }
  return false;
}

// ---------------------------------------------------------------- 列表缩进

/**
 * Tab 缩进：选区从第一项起选了多项时，stock sinkListItem 因「第一项前面没有可挂靠的」直接放弃；
 * 照 Multica extensions/list-item.ts，把第一项留作锚点，剩下的缩进到它下面（在选区缩到第二项起的派生状态上跑，仍是一次撤销）。
 */
const sinkListItemRange: Command = (state, dispatch) => {
  const itemType = state.schema.nodes.listItem;
  if (sinkListItem(itemType)(state, dispatch)) return true;
  const { $from, $to } = state.selection;
  const range = $from.blockRange($to, (node) => node.childCount > 0 && node.firstChild?.type === itemType);
  if (!range || range.startIndex !== 0 || range.endIndex - range.startIndex < 2) return false;
  const secondItemStart = range.start + range.parent.child(0).nodeSize + 2;
  const narrowed = state.apply(state.tr.setSelection(TextSelection.between(state.doc.resolve(secondItemStart), $to)));
  return sinkListItem(itemType)(narrowed, dispatch);
};

/**
 * 列表项里 Tab 缩进、Shift-Tab 退一级 / 退出列表（含待办项，照 Multica）。光标在列表项里时 Tab 一律吞掉，
 * 缩不动（第一项、已到最深）也不让焦点跳出编辑器。只在团队编辑器里挂，Solo 输入框的 Tab / Shift-Tab（推荐填入、权限轮切）不受影响。
 */
const ListTab = Extension.create({
  name: 'teamListTab',
  addKeyboardShortcuts() {
    const inItem = () => {
      const { $from } = this.editor.state.selection;
      // 表格单元格在列表项里时 Tab 归表格（跳下一格）
      for (let d = $from.depth; d > 0; d--) {
        const name = $from.node(d).type.name;
        if (name === 'tableCell' || name === 'tableHeader') return false;
        if (name === 'listItem') return true;
      }
      return false;
    };
    return {
      Tab: () => {
        if (!inItem()) return false;
        sinkListItemRange(this.editor.state, this.editor.view.dispatch);
        return true;
      },
      'Shift-Tab': () => inItem() && liftListItem(this.editor.state.schema.nodes.listItem)(this.editor.state, this.editor.view.dispatch),
    };
  },
});

// ---------------------------------------------------------------- 表格

/** 表格单元格的列对齐：left / center / right（Markdown 的 `:---` `:---:` `---:`） */
const TableAlign = Extension.create({
  name: 'teamTableAlign',
  addGlobalAttributes: () => [
    {
      types: ['tableCell', 'tableHeader'],
      attributes: {
        align: {
          default: null,
          parseHTML: (el: HTMLElement) => el.style.textAlign || null,
          renderHTML: (attrs: Record<string, unknown>) => (attrs.align ? { style: `text-align: ${attrs.align}` } : {}),
        },
      },
    },
  ],
});

export const RICH_NODE_EXTENSIONS = [RichImage, FileCard, RawBlock, RawInline, TaskItems, ListTab, TableAlign];
