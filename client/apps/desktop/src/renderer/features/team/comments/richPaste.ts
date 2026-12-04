/**
 * 富文本编辑器（CommentEditor `lists`）的粘贴分类，照 Multica extensions/markdown-paste.ts：
 * 浏览器剪贴板常同时带 text/html 和 text/plain，ProseMirror 看到 html 就按它解析——从 VS Code、终端、.md 复制时会得到一个个代码块。
 * 所以先分类：
 * - native：带语义的 HTML（加粗、链接、标题、列表、表格、图片……，网页、Word 复制出来的）交给 ProseMirror 按我们的文档结构解析；
 * - literal：光标在代码块里、整段是 JSON、超过 5 万字——原样插入，不解析 Markdown；
 * - markdown：其余（VS Code / 终端的 `<pre><span>` 只是语法高亮外壳，不算）按 text/plain 当 Markdown 解析（见 CommentEditor 的 insertMarkdown）。
 * 本编辑器自己复制出来的内容（html 带 data-pm-slice）也走 markdown：text/plain 是 richToMarkdown 的结果，比 html 往返更完整（代码块语言、提及）。
 */
import { Fragment, Slice, type Node as PMNode } from '@tiptap/pm/model';
import type { EditorState, Transaction } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';

/** 超过这么多字不再当 Markdown 解析（照 Multica LARGE_PASTE_TEXT_THRESHOLD） */
export const LARGE_PASTE_TEXT_THRESHOLD = 50_000;

const SEMANTIC_RICH_HTML_SELECTOR = [
  'a[href]', 'b', 'blockquote', 'del', 'details', 'em', 'figcaption', 'figure', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'li', 'mark',
  'ol', 's', 'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'u', 'ul',
].join(',');

export type PasteMode = 'native' | 'literal' | 'markdown';

function hasRichStyle(style: string): boolean {
  const s = style.toLowerCase();
  return /font-weight\s*:\s*(bold|[6-9]00)\b/.test(s) || /font-style\s*:\s*italic\b/.test(s) || /text-decoration[^;]*(line-through|underline)/.test(s);
}

/** html 里有加粗、链接、列表这类语义标签（光有 `<pre><code><span><div>` 语法高亮外壳不算） */
export function hasSemanticRichHtml(html: string): boolean {
  if (!html.trim() || typeof DOMParser === 'undefined') return false;
  const { body } = new DOMParser().parseFromString(html, 'text/html');
  if (!body) return false;
  if (body.querySelector(SEMANTIC_RICH_HTML_SELECTOR)) return true;
  // 行内 <code> 是语义；<pre><code> 多半只是编辑器的高亮外壳
  if (Array.from(body.querySelectorAll('code')).some((c) => !c.closest('pre'))) return true;
  return Array.from(body.querySelectorAll<HTMLElement>('[style]')).some((el) => hasRichStyle(el.getAttribute('style') ?? ''));
}

function isJsonDocument(text: string): boolean {
  const t = text.trim();
  if (!((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']')))) return false;
  try {
    JSON.parse(t);
    return true;
  } catch {
    return false;
  }
}

export function classifyPaste({ text, html, insideCode }: { text: string; html: string; insideCode: boolean }): PasteMode {
  if (!text) return 'native';
  if (insideCode) return 'literal';
  if (html && !html.includes('data-pm-slice') && hasSemanticRichHtml(html)) return 'native';
  if (text.length > LARGE_PASTE_TEXT_THRESHOLD || isJsonDocument(text)) return 'literal';
  return 'markdown';
}

/** 粘贴要打上和 ProseMirror 自己的粘贴一样的标记（下游靠它区分「粘贴」和「打字」，比如任务编号自动链接） */
export function pasteMeta(tr: Transaction): Transaction {
  return tr.setMeta('paste', true).setMeta('uiEvent', 'paste');
}

/** 原样插入：代码块里直接插文字；段落里换行变软换行（插进去的 `\n` 存成 Markdown 会并成一行） */
export function insertLiteral(state: EditorState, text: string): Transaction {
  const plain = text.replace(/\r\n?/g, '\n');
  if (state.selection.$from.parent.type.spec.code) return pasteMeta(state.tr.insertText(plain));
  const { hardBreak } = state.schema.nodes;
  const nodes: PMNode[] = [];
  plain.split('\n').forEach((line, i) => {
    if (i) nodes.push(hardBreak.create());
    if (line) nodes.push(state.schema.text(line, state.selection.$from.marks()));
  });
  return pasteMeta(state.tr.replaceSelection(new Slice(Fragment.fromArray(nodes), 0, 0)).scrollIntoView());
}

/** 有些来源（Word、部分网页）把一个有序列表的每一项各写成一个 `<ol>`，粘贴后是一串从 1 开始的单项列表；并回一个 */
function canJoinOrderedLists(left: PMNode, right: PMNode): boolean {
  if (left.type.name !== 'orderedList' || right.type !== left.type) return false;
  const start = (n: PMNode) => (Number.isFinite(Number(n.attrs.start)) ? Number(n.attrs.start) : 1);
  return start(right) === 1 || start(right) === start(left) + left.childCount;
}

function repairOrderedLists(fragment: Fragment): Fragment {
  const out: PMNode[] = [];
  fragment.forEach((node) => {
    const content = node.isLeaf ? node.content : repairOrderedLists(node.content);
    const fixed = content.eq(node.content) ? node : node.copy(content);
    const prev = out[out.length - 1];
    if (prev && canJoinOrderedLists(prev, fixed)) out[out.length - 1] = prev.copy(prev.content.append(fixed.content));
    else out.push(fixed);
  });
  return Fragment.fromArray(out);
}

/** native 粘贴：外部 HTML 里被拆开的有序列表并回去；没拆过就交还给 ProseMirror（返回 false） */
export function pasteNative(view: EditorView, slice: Slice): boolean {
  const content = repairOrderedLists(slice.content);
  if (content.eq(slice.content)) return false;
  view.dispatch(pasteMeta(view.state.tr.replaceSelection(new Slice(content, slice.openStart, slice.openEnd))).scrollIntoView());
  return true;
}
