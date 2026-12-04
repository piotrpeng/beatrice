/**
 * 评论框的富文本编辑器（照 Multica comment-input 的 ContentEditor，用已装的 Tiptap）：
 * 提及是不可拆的 chip 节点（成员 / 数字员工 / 小队 / @all 显示 `@名字`，任务显示实时的编号和标题，项目显示图标和名称），
 * 退格整块删；其余是纯文字，Enter 换行、Shift+Enter 软换行。进出都是 Markdown：一段一行，提及是
 * `[@名字](mention://…)`，粘贴 / 插入带结构化提及的 Markdown 时变成 chip。
 *
 * `onFiles` 给了时：粘贴 / 拖进来的文件交给它（宿主的附件小条，照 Multica extensions/file-upload 的 handlePaste / handleDrop）。
 * `lists` 时再给 `onUploadFile`：粘贴 / 拖进来的图片当场在原位放占位（文件名 + 转圈），传完原位换成图片，失败占位变红可移除
 * （见 uploadPlaceholder），其余文件仍交给 `onFiles`；有占位时 `hasActiveUploads()` 为真，宿主据此挡住发送 / 创建（照 Multica use-upload-gate）。
 *
 * 粘贴（`lists`）先分类（见 richPaste，照 Multica markdown-paste）：带语义的网页 / Word HTML 按文档结构解析，代码块里 / JSON / 超长文本原样插入，
 * 其余（含 VS Code、终端复制来的）按 Markdown。
 *
 * `resolveIssueRef` 给了时（评论框）：打完任务编号再敲空格 / 标点、或粘贴进编号，就地换成任务 chip（见 issueAutolink）。
 *
 * `lists` 打开后（任务描述、评论、新建任务用）：所见即所得，和详情页渲染同一套 Markdown 规则（见 richMarkdown / richNodes）：
 * 标题、加粗、斜体、删除线、链接、引用、列表（复用 Solo 输入框的列表节点，Enter 续下一项、空项 Enter / 退格退出）、任务清单、
 * ``` 代码块、`行内代码`、表格、图片，段落之间空一行；Cmd/Ctrl+B / I / Shift+S / E 加粗 / 斜体 / 删除线 / 代码，Cmd/Ctrl+K 加链接，
 * 选中文字出浮动工具栏（RichBubbleMenu，含 ==高亮== 和在任务里时的「创建子任务」）；Cmd/Ctrl 点链接在系统浏览器打开，鼠标停在链接上出地址卡片（复制 / 打开，见 useLinkHoverCard）。
 * 智能符号（`->` 变 →、弯引号，Typography）在代码块和行内代码外生效。
 *
 *   <CommentEditor ref={editor} initial={md} label="写评论…" onChange={setMd} onTrigger={setTrigger} onKeyDown={keys} />
 *   editor.current?.replace(trigger.from, trigger.to, '[@Eve](mention://employee/e1) ');
 */
import { Node, type JSONContent } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import HardBreak from '@tiptap/extension-hard-break';
import History from '@tiptap/extension-history';
import Paragraph from '@tiptap/extension-paragraph';
import Placeholder from '@tiptap/extension-placeholder';
import Text from '@tiptap/extension-text';
import { Slice, type Fragment, type Node as PMNode } from '@tiptap/pm/model';
import { TextSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { EditorContent, NodeViewWrapper, ReactNodeViewRenderer, useEditor, type NodeViewProps } from '@tiptap/react';
import { markComposerTypingActivity } from '@/lib/composerTypingActivity';
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';

import {
  ComposerBulletList,
  ComposerListItem,
  ComposerOrderedList,
  handleStructuredListBackspace,
  handleStructuredListBreak,
} from '@/components/new-chat/ComposerListNodes';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { AttachmentReferencePreview, dedupFiles, isImageFile, useOpenPreviewItem } from '../issues/attachments';
import { previewBlobId } from '../issues/markdownMedia';
import { isNote, MENTION_RE, mentionMarkdown, mentionText, type MentionKind } from '../issues/mentions';
import { detectSlash } from '../quick-actions/useQuickActionSlash';
import { issueAutolink, type IssueRefResolver } from './issueAutolink';
import { MentionChip } from './MentionChip';
import { useLinkHoverCard } from './MentionHoverCard';
import { RICH_EDITOR_CLASS, RICH_EXTENSIONS, richKeyDown, richMarkdownToDoc, richToMarkdown } from './richMarkdown';
import { attachmentRef } from './attachmentImage';
import { taskItemEnter } from './richNodes';
import { RichBubbleMenu, type CreatedSubIssue } from './RichBubbleMenu';
import { classifyPaste, insertLiteral, pasteNative } from './richPaste';
import {
  docHasUploads,
  failPlaceholder,
  insertPlaceholder,
  newUploadId,
  PLACEHOLDER_META,
  removePlaceholder,
  settlePlaceholder,
  UploadPlaceholder,
  type UploadedFile,
} from './uploadPlaceholder';

const MENTION_NODE = 'teamMention';

/** 光标前的 `@词` 或 `/词`（见 mentionQueryAt / detectSlash）；位置是编辑器里的位置 */
export interface ComposerTrigger {
  char: '@' | '/';
  query: string;
  from: number;
  to: number;
}

export type RoutingMention = { kind: MentionKind; id: string };

export interface CommentEditorHandle {
  /** 把 [from, to) 换成一段 Markdown，光标落到它后面 */
  replace(from: number, to: number, markdown: string): void;
  clear(): void;
  /** 整篇换成一段 Markdown（外部改了值，如发送后清空、填入预测的下一句）；不触发 onChange */
  setContent(markdown: string): void;
  /** 在光标处插入纯文字（不按 Markdown 解析） */
  insertText(text: string): void;
  /** 插入一段 Markdown 并聚焦，光标落到它后面：`cursor` 放在上次的光标处（没聚焦过就接在末尾），`end` 接在末尾 */
  insertMarkdown(markdown: string, at: 'cursor' | 'end'): void;
  focus(): void;
  /** 收起光标：页面快捷键不再被编辑器吞掉（发完评论 / 回复后用） */
  blur(): void;
  /** 在光标处放上传好的文件：图片嵌进正文原位，其余文件是光标所在段落后面的一张文件卡片（见 richNodes） */
  insertAttachment(blob: { id: string; filename: string; content_type: string }): void;
  /** 光标在列表项、代码块、引用、表格里：回车是编辑器自己的换行 / 续项，发送框不要把它当发送键 */
  inBlock(): boolean;
  /** 马上把还没回调的变更发出去（发送 / 保存前调，宿主读到的永远是最新内容） */
  flush(): void;
  /** 有还在传的或传失败还没移除的上传占位（提交时现读，按钮的禁用态会慢一帧；见 uploadPlaceholder） */
  hasActiveUploads(): boolean;
  /** 斜杠菜单现读当前文档里的提及，避免等待 Markdown 防抖和网络预览。 */
  readCommentRouting(): { mentions: RoutingMention[]; note: boolean; pendingMarkdown: boolean };
}

function MentionView({ node }: NodeViewProps) {
  const { kind, id, label } = node.attrs as { kind: MentionKind; id: string; label: string };
  return (
    <NodeViewWrapper as="span" className="inline" contentEditable={false}>
      <MentionChip kind={kind} id={id} label={mentionText(kind, label)} />
    </NodeViewWrapper>
  );
}

const attr = (name: string, fallback: string) => ({
  default: fallback,
  parseHTML: (el: HTMLElement) => el.getAttribute(`data-${name}`) ?? fallback,
  renderHTML: (attrs: Record<string, string>) => ({ [`data-${name}`]: attrs[name] }),
});

export const TeamMention = Node.create({
  name: MENTION_NODE,
  inline: true,
  group: 'inline',
  atom: true,
  selectable: true,
  addAttributes: () => ({ kind: attr('kind', 'member'), id: attr('id', ''), label: attr('label', '') }),
  parseHTML: () => [{ tag: 'span[data-team-mention]' }],
  renderHTML: ({ node, HTMLAttributes }) => [
    'span',
    { ...HTMLAttributes, 'data-team-mention': '' },
    mentionText(node.attrs.kind, node.attrs.label),
  ],
  renderText: ({ node }) => mentionText(node.attrs.kind, node.attrs.label),
  addNodeView: () => ReactNodeViewRenderer(MentionView),
});

/** Markdown → 编辑器文档：一行一段，结构化提及变成 chip 节点；`lists` 时按 Markdown 块（见 richMarkdown） */
export function markdownToDoc(md: string, lists = false): JSONContent {
  if (lists) return richMarkdownToDoc(md);
  return {
    type: 'doc',
    content: md.split('\n').map((line) => {
      const content: JSONContent[] = [];
      let last = 0;
      for (const m of line.matchAll(new RegExp(MENTION_RE.source, 'g'))) {
        if (m.index! > last) content.push({ type: 'text', text: line.slice(last, m.index) });
        content.push({ type: MENTION_NODE, attrs: { kind: m[2], id: m[3], label: m[1].replace(/^@/, '') } });
        last = m.index! + m[0].length;
      }
      if (last < line.length) content.push({ type: 'text', text: line.slice(last) });
      return content.length ? { type: 'paragraph', content } : { type: 'paragraph' };
    }),
  };
}

/** 编辑器内容（整篇或复制出去的一段）→ Markdown */
export function fragmentToMarkdown(fragment: Fragment): string {
  const out: string[] = [];
  let blocks = 0;
  fragment.forEach((node: PMNode) => {
    if (node.isTextblock) out.push((blocks++ ? '\n' : '') + fragmentToMarkdown(node.content));
    else if (node.isText) out.push(node.text ?? '');
    else if (node.type.name === 'hardBreak') out.push('\n');
    else if (node.type.name === MENTION_NODE) out.push(mentionMarkdown(node.attrs.kind, node.attrs.id, node.attrs.label));
  });
  return out.join('');
}

/**
 * 光标前的 `@词`；返回 [起点, 查询词]。`@` 前面是开头、空白、中文或中文标点（「总结差异，@」）都算；
 * 紧跟英文字母数字（邮箱 a@b）、`.` `/` `:`（链接）或 chip 时不算。
 */
export function mentionQueryAt(text: string, caret: number): [number, string] | null {
  const m = /(^|[^\w./:@\ufffc-])@([^\s@\]]*)$/.exec(text.slice(0, caret));
  return m ? [caret - m[2].length - 1, m[2]] : null;
}

/** 每个叶子节点在 textBetween 里占一个字符，下标就等于段内位置；chip 不算空白，紧跟 chip 的 `@` 不触发 */
const leafText = (node: PMNode) => (node.type.name === 'hardBreak' ? '\n' : '\ufffc');

function triggerAt(view: EditorView): ComposerTrigger | null {
  const { $from, empty } = view.state.selection;
  if (!empty) return null;
  const before = $from.parent.textBetween(0, $from.parentOffset, undefined, leafText);
  const at = mentionQueryAt(before, before.length);
  if (at) return { char: '@', query: at[1], from: $from.start() + at[0], to: $from.pos };
  const slash = detectSlash(before, before.length);
  return slash ? { char: '/', query: slash.query, from: $from.start() + slash.from, to: $from.pos } : null;
}

const LIST_LINE = /^\s*([-+*]|\d+[.)])\s/;
/** 代码围栏行：3 个以上的 ` 或 ~，后面是信息串（开）或只剩空白（闭）；CommonMark：闭围栏同字符且不短于开围栏 */
const FENCE_RUN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const MATH_FENCE = /^ {0,3}\$\$\s*$/;
const TABLE_LINE = /^\s*\|/;
const QUOTE_LINE = /^\s*>/;
/** 粘贴的纯文本里有 Markdown 结构（列表、围栏、行内代码、标题、引用、加粗、链接、图片、表格）时按 Markdown 插入 */
const MARKDOWN_HINT = /^\s*([-+*]|\d+[.)])\s|^ {0,3}(```|~~~)|`[^`\n]+`|^#{1,6}\s|^>\s|\*\*[^*\n]+\*\*|!?\[[^\]\n]*\]\([^)\n]+\)|^\|.+\|/m;

/**
 * 粘贴「一行一段」的纯文本（需求、清单）：代码围栏外，下一行既不是列表行也不缩进时补一个空行，
 * 普通行各自成段，列表在下一条普通行处结束（不然「设计：」会被并进上一个列表项）。
 */
export function paragraphize(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  /** 当前代码围栏的开围栏（如 ````）；内层的 ``` 行不结束外层的四反引号围栏 */
  let code: string | null = null;
  let math = false;
  lines.forEach((line, i) => {
    out.push(line);
    const run = FENCE_RUN.exec(line);
    if (code) {
      if (run && run[1][0] === code[0] && run[1].length >= code.length && !run[2].trim()) code = null;
    } else if (math) {
      if (MATH_FENCE.test(line)) math = false;
    } else if (run) {
      code = run[1];
    } else if (MATH_FENCE.test(line)) {
      math = true;
    }
    const fenced = code !== null || math;
    const next = lines[i + 1];
    if (fenced || next === undefined || !line.trim() || !next.trim()) return;
    if (LIST_LINE.test(next) || /^\s/.test(next)) return;
    // 表格行、引用行挨着写才是一张表 / 一个引用
    if ((TABLE_LINE.test(line) && TABLE_LINE.test(next)) || (QUOTE_LINE.test(line) && QUOTE_LINE.test(next))) return;
    out.push('');
  });
  return out.join('\n');
}

function insertMarkdown(view: EditorView, from: number, to: number, md: string, lists = false) {
  const { content } = view.state.schema.nodeFromJSON(markdownToDoc(md, lists));
  // 首尾是段落就接进光标所在的段落；列表、代码块整块插入
  const open = (n: PMNode | null) => (n?.type.name === 'paragraph' ? 1 : 0);
  // 光标在空段落、粘进来的是整块（标题、列表、代码块）：整块顶替这个空段落，不在前面留一行空白
  const $from = view.state.doc.resolve(from);
  if (from === to && $from.parent.type.name === 'paragraph' && !$from.parent.content.size && !open(content.firstChild) && !open(content.lastChild)) {
    from = $from.before();
    to = $from.after();
  }
  const tr = view.state.tr.replace(from, to, new Slice(content, open(content.firstChild), open(content.lastChild)));
  tr.setSelection(TextSelection.create(tr.doc, tr.mapping.map(to)));
  view.dispatch(tr.scrollIntoView());
}

/** 整块接在正文末尾（末尾的空段落让给它），后面补一个空段落放光标 */
function appendMarkdown(view: EditorView, md: string, lists: boolean) {
  const { state } = view;
  const { content } = state.schema.nodeFromJSON(markdownToDoc(md, lists));
  const last = state.doc.lastChild;
  const from = last?.type.name === 'paragraph' && !last.content.size ? state.doc.content.size - last.nodeSize : state.doc.content.size;
  const tr = state.tr.replaceWith(from, state.doc.content.size, content.addToEnd(state.schema.nodes.paragraph.create()));
  tr.setSelection(TextSelection.create(tr.doc, tr.doc.content.size - 1));
  view.dispatch(tr.scrollIntoView());
}

/** 光标挪到末尾；最后一块不是文字块（文件卡片、列表…）就补一个空段落放光标 */
function selectEnd(view: EditorView) {
  if (!view.state.doc.lastChild?.isTextblock) {
    view.dispatch(view.state.tr.insert(view.state.doc.content.size, view.state.schema.nodes.paragraph.create()));
  }
  const { doc } = view.state;
  view.dispatch(view.state.tr.setSelection(TextSelection.create(doc, doc.content.size - 1)));
}

// 列表项不进 block 组：否则 content 里的 `block*` 把 listItem 当成合法子块，Shift-Tab 退出嵌套列表时 liftTarget 会把子项直接放进上一项，而不是并入外层列表
const TeamListItem = ComposerListItem.extend({ group: '' });
const LIST_EXTENSIONS = [TeamListItem, ComposerBulletList, ComposerOrderedList, ...RICH_EXTENSIONS, UploadPlaceholder];

/** 评论 / 回复 / 对话输入框的 onChange 防抖（照 Multica ContentEditor）；任务描述用 1500ms，见 IssueDescription */
export const EDITOR_DEBOUNCE_MS = 100;

export const CommentEditor = forwardRef<
  CommentEditorHandle,
  {
    initial: string;
    /** 无障碍名称兼占位文字 */
    label: string;
    /** 占位文字和 `placeholder` 属性，不给就是 `label`（占位要随状态变而无障碍名称不变时给，如对话输入框） */
    placeholder?: string;
    /** 只读：不能编辑，`aria-disabled`（归档、没权限的对话输入框） */
    disabled?: boolean;
    autoFocus?: boolean;
    /**
     * 停笔多久后回调 onChange（照 Multica ContentEditor：每次编辑重置计时，到点才序列化 Markdown；和上次回调相同就不回调）。
     * 失焦、按键处理前、`flush()`、卸载时补发；评论 / 回复 / 对话传 EDITOR_DEBOUNCE_MS，描述 1500ms；
     * 不传（0）= 每次编辑马上回调（新建任务、指令等打字不热的编辑器）
     */
    debounceMs?: number;
    onChange: (markdown: string) => void;
    onTrigger: (trigger: ComposerTrigger | null) => void;
    /** 返回 true 表示处理掉了（弹层选择、发送等） */
    onKeyDown: (event: KeyboardEvent) => boolean;
    /** 所见即所得的 Markdown（见文件头） */
    lists?: boolean;
    /** 换掉默认的高度和内边距（默认是评论框的样子） */
    className?: string;
    /** 粘贴 / 拖进来的文件（有 `onUploadFile` 时是图片以外的；见文件头）；不给时文件粘贴、拖放走浏览器默认 */
    onFiles?: (files: File[]) => void;
    /**
     * `lists` 时粘贴 / 拖进来的图片在原位放占位并交给它上传（见文件头）：返回传好的文件，原位换成图片；
     * 返回 null 表示这个文件不放进正文（占位去掉）；抛错是上传失败（占位变红，错误信息进提示）
     */
    onUploadFile?: (file: File) => Promise<UploadedFile | null>;
    /** 有没有上传占位变了（评论发送 / 创建任务的按钮靠它禁用） */
    onUploadingChange?: (uploading: boolean) => void;
    /** 粘贴纯文本时先问宿主：返回 true 表示它接管了（如超长文本转成文件），编辑器不再插入 */
    onPasteText?: (text: string) => boolean;
    /** 边打边把任务编号转成 chip（见文件头）；挂载时给了才启用 */
    resolveIssueRef?: IssueRefResolver;
    /** 在某个任务的描述 / 评论里才给：选中文字的浮条上出「用选中内容创建子任务」（见 RichBubbleMenu）；`lists` 时才有浮条 */
    onCreateSubIssue?: (title: string) => Promise<CreatedSubIssue>;
  }
>(function CommentEditor({ initial, label, placeholder, disabled, autoFocus, debounceMs = 0, onChange, onTrigger, onKeyDown, lists = false, className, onFiles, onUploadFile, onUploadingChange, onPasteText, resolveIssueRef, onCreateSubIssue }, ref) {
  const { t } = useTranslation('teamIssues');
  const openPreviewItem = useOpenPreviewItem();
  const [attachmentPreview, setAttachmentPreview] = useState<string | null>(null);
  const handlers = useRef({ onChange, onTrigger, onKeyDown, onFiles, onUploadFile, onUploadingChange, onPasteText, openPreviewItem, t });
  handlers.current = { onChange, onTrigger, onKeyDown, onFiles, onUploadFile, onUploadingChange, onPasteText, openPreviewItem, t };
  const shownPlaceholder = useRef(placeholder ?? label);
  shownPlaceholder.current = placeholder ?? label;
  const uploading = useRef(false);
  const delay = useRef(debounceMs);
  delay.current = debounceMs;
  /** 打字时整篇转 Markdown 每个按键都做太贵：每次编辑重置计时，停笔 `debounceMs` 后才序列化；失焦 / 按键处理前 / flush / 卸载时补发，发送读到的永远是最新内容 */
  const pendingChange = useRef<{ timer: ReturnType<typeof setTimeout>; doc: PMNode } | null>(null);
  /** 上一次回调给宿主的 Markdown；相同就不再回调（null = 宿主那边的值不是编辑器发的，下一次一定回调） */
  const lastEmitted = useRef<string | null>(null);
  const emitChange = (doc: PMNode) => {
    const md = lists ? richToMarkdown(doc.content) : fragmentToMarkdown(doc.content);
    if (md === lastEmitted.current) return;
    lastEmitted.current = md;
    handlers.current.onChange(md);
  };
  const flushChange = () => {
    const p = pendingChange.current;
    if (!p) return;
    clearTimeout(p.timer);
    pendingChange.current = null;
    emitChange(p.doc);
  };
  const dropChange = () => {
    if (pendingChange.current) clearTimeout(pendingChange.current.timer);
    pendingChange.current = null;
  };
  const flushRef = useRef(flushChange);
  flushRef.current = flushChange;
  useEffect(() => () => flushRef.current(), []);
  /** 编辑器聚焦过：光标是用户放的，回形针 / 外圈拖入的文件落在那里；没聚焦过接在末尾 */
  const touched = useRef(false);
  const resolver = useRef(resolveIssueRef);
  resolver.current = resolveIssueRef;
  const [linkOpen, setLinkOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const linkCard = useLinkHoverCard(box);
  const [autolink] = useState(() => (resolveIssueRef ? [issueAutolink(MENTION_NODE, resolver)] : []));

  /** 每个文件当场在光标处放占位，传完原位换掉（照 Multica uploadAndInsertFile） */
  const startUploads = (view: EditorView, files: File[]) => {
    const upload = handlers.current.onUploadFile;
    if (!upload) return;
    for (const file of files) {
      const id = newUploadId();
      insertPlaceholder(view, id, file.name);
      upload(file).then(
        (blob) => {
          if (blob) settlePlaceholder(view, id, blob);
          else removePlaceholder(view, id);
        },
        (e) => {
          failPlaceholder(view, id);
          toast.error(handlers.current.t('upload.failed', { filename: file.name, reason: e instanceof Error ? e.message : String(e) }));
        },
      );
    }
  };

  /** 粘贴 / 拖进来的文件：能原位嵌的（有 onUploadFile 时的图片）放占位上传，其余交给 onFiles；返回是否接管 */
  const routeFiles = (view: EditorView, list: FileList | undefined, at?: { left: number; top: number }) => {
    const files = list?.length ? dedupFiles(list) : [];
    const inline = lists && handlers.current.onUploadFile ? files.filter(isImageFile) : [];
    const rest = files.filter((f) => !inline.includes(f));
    if (!files.length || (rest.length && !handlers.current.onFiles)) return false;
    if (inline.length) {
      // 拖进来的图片落在鼠标放开的位置
      const pos = at && view.posAtCoords(at);
      if (pos) view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(pos.pos))));
      startUploads(view, inline);
    }
    if (rest.length) handlers.current.onFiles?.(rest);
    return true;
  };

  const editor = useEditor({
    autofocus: autoFocus ? 'end' : false,
    extensions: [
      Document,
      Paragraph,
      Text,
      HardBreak,
      History,
      Placeholder.configure({ placeholder: () => shownPlaceholder.current }),
      TeamMention,
      ...autolink,
      ...(lists ? LIST_EXTENSIONS : []),
    ],
    content: markdownToDoc(initial, lists),
    editorProps: {
      attributes: {
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-label': label,
        placeholder: shownPlaceholder.current,
        class: cn(
          'w-full whitespace-pre-wrap break-words text-sm outline-none',
          lists && RICH_EDITOR_CLASS,
          className ?? 'max-h-[40vh] min-h-[72px] overflow-y-auto p-3',
        ),
      },
      // 打字优先（照 Solo ChatInput）：真实键入、删除键、输入法组合开窗，期间对话流式刷新放慢到 250ms
      handleTextInput: () => {
        markComposerTypingActivity();
        return false;
      },
      handleKeyDown: (view, event) => {
        if (event.key === 'Backspace' || event.key === 'Delete') markComposerTypingActivity();
        // 回车发送这类按键处理读的是父组件的最新内容：先把还没发出去的变更同步落进去
        if (pendingChange.current) flushSync(flushChange);
        if (handlers.current.onKeyDown(event)) return true;
        if (lists && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
          event.preventDefault();
          if (!view.state.selection.empty || view.state.selection.$from.marks().some((m) => m.type.name === 'link')) setLinkOpen(true);
          return true;
        }
        if (!lists || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return false;
        if (richKeyDown(view, event)) return true;
        if (event.key === 'Enter' && !event.shiftKey) return taskItemEnter(view) || handleStructuredListBreak(view);
        if (event.key === 'Backspace') return handleStructuredListBackspace(view);
        return false;
      },
      clipboardTextSerializer: (slice) => (lists ? richToMarkdown(slice.content) : fragmentToMarkdown(slice.content)),
      handlePaste: (view, event, slice) => {
        if (routeFiles(view, event.clipboardData?.files)) return true;
        const text = event.clipboardData?.getData('text/plain') ?? '';
        if (text && handlers.current.onPasteText?.(text)) return true;
        if (lists) {
          const mode = classifyPaste({
            text,
            html: event.clipboardData?.getData('text/html') ?? '',
            insideCode: view.state.selection.$from.parent.type.spec.code === true,
          });
          if (mode === 'native') return pasteNative(view, slice);
          if (mode === 'literal' || !(text.includes('\n') || MARKDOWN_HINT.test(text) || new RegExp(MENTION_RE.source).test(text))) {
            // 单行没有 Markdown 结构的（含 VS Code 的 <pre><span> 外壳）按纯文字插，不让 ProseMirror 按 html 变成代码块
            view.dispatch(insertLiteral(view.state, text));
            return true;
          }
          const { from, to } = view.state.selection;
          insertMarkdown(view, from, to, paragraphize(text), true);
          return true;
        }
        // 带结构化提及的文本按提及插入；其余交给默认粘贴
        if (!new RegExp(MENTION_RE.source).test(text)) return false;
        const { from, to } = view.state.selection;
        insertMarkdown(view, from, to, text);
        return true;
      },
      handleDOMEvents: {
        click: (_view, event) => {
          // 在实际 click 中取消浏览器打开新页的默认操作。
          const a = (event.target as HTMLElement | null)?.closest?.('a[href]');
          if (!lists || !a || !(event.metaKey || event.ctrlKey)) return false;
          const href = a.getAttribute('href') ?? '';
          const blobId = previewBlobId(href);
          event.preventDefault();
          if (blobId) {
            if (!handlers.current.openPreviewItem?.(blobId)) setAttachmentPreview(blobId);
          } else {
            void window.electronAPI?.openExternal(href);
          }
          return true;
        },
      },
      handleDrop: (view, event) => {
        const drag = event as DragEvent;
        if (!routeFiles(view, drag.dataTransfer?.files, { left: drag.clientX, top: drag.clientY })) return false;
        // 标记已处理，外层输入框的投放区（useFileDropZone）不再传一遍
        event.preventDefault();
        return true;
      },
    },
    onUpdate: ({ editor: e, transaction }) => {
      if (transaction.docChanged && (e.view.composing || transaction.getMeta('composition') === true)) markComposerTypingActivity();
      const active = docHasUploads(e.state.doc);
      if (active !== uploading.current) {
        uploading.current = active;
        handlers.current.onUploadingChange?.(active);
      }
      // 只动了上传占位：正文 Markdown 没变，不触发 onChange（描述不会白存一次）
      if (transaction.getMeta(PLACEHOLDER_META)) return;
      if (pendingChange.current) clearTimeout(pendingChange.current.timer);
      if (!delay.current) {
        pendingChange.current = null;
        emitChange(e.state.doc);
      } else pendingChange.current = { timer: setTimeout(flushChange, delay.current), doc: e.state.doc };
      handlers.current.onTrigger(triggerAt(e.view));
    },
    onSelectionUpdate: ({ editor: e }) => handlers.current.onTrigger(triggerAt(e.view)),
    onFocus: () => {
      touched.current = true;
    },
    onBlur: () => {
      flushChange();
      handlers.current.onTrigger(null);
    },
  });

  useImperativeHandle(
    ref,
    () => ({
      replace(from, to, md) {
        if (!editor) return;
        insertMarkdown(editor.view, from, to, md, lists);
        editor.view.focus();
      },
      flush: () => flushRef.current(),
      readCommentRouting() {
        const mentions: RoutingMention[] = [];
        const doc = editor?.state.doc;
        doc?.descendants((node) => {
          if (node.type.name === 'blockquote' || node.type.name === 'codeBlock') return false;
          if (node.type.name === MENTION_NODE && node.attrs.id) mentions.push(node.attrs as RoutingMention);
        });
        return { mentions, note: !!doc && isNote(doc.textBetween(0, doc.content.size, '\n', leafText)), pendingMarkdown: !!pendingChange.current };
      },
      clear() {
        lastEmitted.current = null;
        editor?.commands.clearContent(true);
      },
      setContent(md) {
        dropChange();
        lastEmitted.current = null;
        editor?.commands.setContent(markdownToDoc(md, lists), { emitUpdate: false });
      },
      insertText(text) {
        if (editor) editor.view.dispatch(insertLiteral(editor.state, text));
      },
      focus() {
        editor?.commands.focus('end');
      },
      blur() {
        editor?.commands.blur();
      },
      inBlock() {
        if (!editor) return false;
        const { $from } = editor.state.selection;
        for (let d = $from.depth; d > 0; d--) if (['listItem', 'codeBlock', 'rawBlock', 'blockquote', 'tableCell', 'tableHeader'].includes($from.node(d).type.name)) return true;
        return false;
      },
      hasActiveUploads() {
        return Boolean(editor && docHasUploads(editor.state.doc));
      },
      insertAttachment(blob) {
        if (!editor) return;
        const ref = attachmentRef(blob.id);
        if (blob.content_type.startsWith('image/')) editor.chain().focus().setImage({ src: ref, alt: blob.filename }).run();
        else {
          // 文件卡片是块：放在光标所在段落后面
          const { $to } = editor.state.selection;
          editor.chain().focus().insertContentAt($to.after($to.depth > 0 ? 1 : 0), { type: 'fileCard', attrs: { id: blob.id, name: blob.filename } }).run();
        }
      },
      insertMarkdown(md, at) {
        if (!editor) return;
        if (at === 'end') appendMarkdown(editor.view, md, lists);
        else {
          if (!touched.current) selectEnd(editor.view);
          const { from, to } = editor.state.selection;
          insertMarkdown(editor.view, from, to, md, lists);
        }
        editor.view.focus();
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [editor],
  );

  // 占位文字、只读态随宿主变：DOM 上的 placeholder / aria-disabled 同步，空文档重画一次占位装饰
  useEffect(() => {
    if (!editor) return;
    const apply = () => {
      editor.setEditable(!disabled, false);
      editor.view.dom.setAttribute('placeholder', shownPlaceholder.current);
      if (disabled) editor.view.dom.setAttribute('aria-disabled', 'true');
      else editor.view.dom.removeAttribute('aria-disabled');
      editor.view.dispatch(editor.state.tr);
    };
    // 视图还没挂上（编辑器刚建、EditorContent 还没接）就等 create 事件
    if (editor.isInitialized) apply();
    else editor.on('create', apply);
    return () => {
      editor.off('create', apply);
    };
  }, [editor, disabled, placeholder ?? label]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    // contents：只为挂悬停监听，不占布局
    <div ref={box} className="contents">
      {linkCard}
      <EditorContent editor={editor} />
      {lists && editor && <RichBubbleMenu editor={editor} linkOpen={linkOpen} onLinkOpenChange={setLinkOpen} onCreateSubIssue={onCreateSubIssue} />}
      {attachmentPreview && <AttachmentReferencePreview blobId={attachmentPreview} onClose={() => setAttachmentPreview(null)} />}
    </div>
  );
});
